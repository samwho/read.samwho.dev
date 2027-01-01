// Feed a single, continuous MP3 to the native player. Support is only a hint:
// some browsers accept the MIME type but reject the buffer or the first append.
const mime = "audio/mpeg";
const managed = (globalThis as typeof globalThis & { ManagedMediaSource?: typeof MediaSource })
  .ManagedMediaSource;

export class Mp3Stream {
  static open(audio: HTMLAudioElement, update: () => void, fail: () => void) {
    const Source = [managed, globalThis.MediaSource].find((s) => s?.isTypeSupported?.(mime));
    if (!Source) return null;
    const stream = new Mp3Stream(new Source(), update, fail);
    // Safari on iPhone needs either an AirPlay alternative or local-only playback.
    // There is no remote URL for speech generated on this device.
    if (Source === managed) {
      audio.disableRemotePlayback = true;
      audio.setAttribute("x-webkit-airplay", "deny");
    }
    audio.src = URL.createObjectURL(stream.source);
    audio.load();
    return stream;
  }

  #queue: ArrayBuffer[] = [];
  #buffer?: SourceBuffer;
  #last = false;
  failed = false;
  end = 0;
  finished = false;

  private constructor(
    private source: MediaSource,
    private update: () => void,
    private fail: () => void,
  ) {
    source.onsourceclose = fail;
    source.onsourceopen = () => {
      if (this.#buffer) return;
      try {
        // Raw MP3 otherwise starts at Infinity (a live stream to iOS).
        // A finite initial duration lets MSE extend the native scrubber to
        // the last frame on each append, without resetting the playhead.
        source.duration = 0;
        const buffer = (this.#buffer = source.addSourceBuffer(mime));
        buffer.onerror = fail;
        buffer.onupdateend = () => {
          const ranges = buffer.buffered;
          if (ranges.length) this.end = ranges.end(ranges.length - 1);
          this.#pump();
          this.update();
        };
        this.#pump();
      } catch {
        fail();
      }
    };
  }

  append(bytes: ArrayBuffer, last: boolean) {
    if (this.failed) return;
    if (bytes.byteLength) this.#queue.push(bytes);
    this.#last = last;
    this.#pump();
  }

  #pump() {
    if (this.#buffer?.updating || this.finished) return;
    try {
      if (this.#queue.length) {
        // Timers and updateend can be delayed independently while locked.
        // A late callback isn't evidence the audio has stopped playing.
        if (!this.#buffer) return;
        this.#buffer.appendBuffer(this.#queue.shift()!);
      } else if (this.#last) {
        this.source.endOfStream();
        this.finished = true;
      }
    } catch {
      this.fail();
    }
  }

  // ManagedMediaSource may discard older ranges under memory pressure.
  contains(time: number) {
    if (this.source.readyState === "closed") return false;
    const ranges = this.#buffer?.buffered;
    if (!ranges) return false;
    for (let i = 0; i < ranges.length; i++)
      if (ranges.start(i) <= time && time <= ranges.end(i)) return true;
    return false;
  }

  // Stop writing, but keep the element and its existing buffer playable.
  stopAppending() {
    this.failed = true;
    this.source.onsourceclose = this.source.onsourceopen = null;
    if (this.#buffer) this.#buffer.onerror = this.#buffer.onupdateend = null;
    this.#queue.length = 0;
  }
}
