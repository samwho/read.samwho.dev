import { sampleRate, type Metadata, type Passage, type Report } from "../types.ts";
import { ArticleClock, passageAt, wordFrame } from "./clock.ts";
import { mediaControls } from "./media.ts";
import { Mp3Stream } from "./stream.ts";

interface PlayerEvents {
  state: Report;
  move(index: number, ended: boolean): void;
  progress(value: number, offset: number): void;
  word(index: number, frame: ReturnType<typeof wordFrame>): void;
  playable(): void;
}

// LAME's encoder delay plus Layer III decoder priming in the untagged
// 24 kHz stream. Keep the reader clock in the original speech timeline.
const priming = 1105 / sampleRate;

export class Player {
  readonly audio = new Audio();
  index = 0;
  rate = 1;
  playing = false;
  clock = new ArticleClock([]);
  parts: Passage[] = [];
  #article: Metadata | null = null;
  #stream: Mp3Stream | null = null;
  #file: Blob | null = null;
  #autoplay = true;
  #session: ReturnType<typeof mediaControls> | null = null;
  // Until the first play gesture, scrubbing selects a start position without
  // touching the decoder. Once started, the native element owns the clock.
  #startPosition: number | null = 0;
  #ended = false;
  #tick = 0;
  #request = 0;

  constructor(private events: PlayerEvents) {
    this.audio.preload = "auto";
    // Native controls can start playback without going through play().
    this.audio.onplaying = () => this.#started();
    this.audio.ontimeupdate = () => {
      if (
        this.#stream?.failed &&
        this.#file &&
        !this.audio.paused &&
        this.audio.currentTime + this.rate * 0.5 >= this.#stream.end
      ) {
        this.#useFile(this.#file);
        return;
      }
      if (!this.#tick && !document.hidden && !this.audio.paused) this.#started();
    };
    this.audio.onwaiting = () => {
      // A suspended append may never finish. Only replace a stalled source
      // once the file exists, not when a background timer happens to fire.
      if (this.#file && this.#stream && !this.#stream.contains(this.audio.currentTime + 0.1))
        this.#useFile(this.#file);
    };
    this.audio.onpause = () => {
      if (!this.audio.ended && this.audio.paused && this.playing) this.pause();
    };
    this.audio.onended = () => {
      if (!this.audio.ended) return;
      this.pause();
      this.#ended = true;
      this.index = this.parts.length - 1;
      this.events.move(this.index, true);
    };
    this.audio.onseeking = () => {
      // A native scrub can bypass seek() after the stream has finished.
      // Reopen the retained file if Safari has since evicted the target.
      if (
        this.#file &&
        this.#stream &&
        !this.audio.ended &&
        this.audio.currentTime < this.clock.duration &&
        !this.#stream.contains(this.audio.currentTime)
      )
        this.#useFile(this.#file);
    };
    this.audio.onseeked = () => {
      if (this.#ended && !this.audio.ended) {
        this.#ended = false;
        this.events.state("");
        this.events.move(this.index, false);
      }
      this.#sync();
      this.#session?.update();
    };
    this.audio.onerror = () => {
      if (!this.audio.error) return;
      if (this.#stream) return this.#streamFailed();
      if (this.audio.src) {
        this.pause();
        this.events.state("Couldn’t play this audio. Try downloading the MP3.");
      }
    };
    document.addEventListener("visibilitychange", () => {
      // The native media clock keeps running even when rendering is suspended.
      this.#stopFollowing();
      if (!document.hidden && this.#session) {
        if (!this.audio.paused) this.#started();
        else {
          this.#session.update();
          this.#sync();
        }
      }
    });
  }

  // WebKit associates the user's playback gesture with the media element.
  // Load it synchronously in the gesture, before fetching or synthesising.
  preparePlayback() {
    if (!this.audio.src) this.audio.load();
  }

  start(article: Metadata, parts: Passage[], index = 0, play = true) {
    this.parts = parts;
    this.clock = new ArticleClock(parts);
    this.#article = article;
    this.#autoplay = play;
    this.seek(index);
  }

  label(offset: number) {
    return this.clock.label(this.#ended ? this.parts.length : this.index, offset);
  }

  // Only offer seeks into bytes the native decoder has actually received.
  get #streamDuration() {
    if (!this.#stream || this.#stream.finished) return null;
    // The full file can satisfy any seek while a rejected stream drains.
    if (this.#stream.failed && this.#file) return this.clock.duration + priming;
    return this.#stream.end;
  }

  get #seekableTime() {
    const end = this.#streamDuration;
    // Avoid seeking directly onto the last frame of a still-growing stream.
    return end === null ? this.clock.duration : Math.max(0, end - priming - 0.1);
  }

  get limit() {
    if (!this.#session) return 0;
    if (this.#streamDuration === null) return this.parts.length;
    const time = this.#seekableTime;
    const index = passageAt(this.clock.clips, time);
    const clip = this.clock.clips[index];
    return index + Math.min(1, (time - clip.start) / clip.duration);
  }

  #activate() {
    this.#session = mediaControls(this, this.#article!);
    if (this.index && !this.#startPosition)
      this.#startPosition = this.clock.clips[this.index].start + priming;
    this.events.playable();
    if (this.#autoplay) void this.play();
  }

  #appended() {
    const stream = this.#stream;
    if (!stream) return;
    if (!this.#session) {
      // Buffer eight seconds of listening at the current speed. A voice
      // change can start well into the article, not necessarily at zero.
      const start = this.clock.clips[this.index]?.start;
      if (start === undefined || stream.end < start + priming + 8 * this.rate) return;
      this.#activate();
    } else {
      this.events.playable();
      this.#session.update();
    }
  }

  suspend() {
    if (this.#session) {
      this.#autoplay = this.playing;
      this.#startPosition ??= this.audio.currentTime;
      this.pause();
    }
    this.#releaseSource();
  }

  // An append failure does not invalidate the minutes of audio Safari may
  // already have buffered. Keep the clock, controls and native source alive.
  #streamFailed() {
    this.#stream?.stopAppending();
    if (!this.#session) this.#releaseSource();
    else if (this.#file) {
      if (this.audio.error || !this.#stream?.contains(this.audio.currentTime + 0.1))
        this.#useFile(this.#file);
      else this.#appended();
    }
  }

  #useFile(file: Blob) {
    this.suspend();
    this.audio.src = URL.createObjectURL(file);
    this.#activate();
  }

  // The final chunk comes with the full, seekable file. Never swap out
  // an active stream at the final frame unless playback has already stalled.
  append(bytes: ArrayBuffer, first: boolean, file?: Blob) {
    if (file) {
      this.#file = file;
      if (
        !this.#session ||
        (!this.audio.paused &&
          !this.audio.seeking &&
          this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
          !this.#stream?.contains(this.audio.currentTime + 0.1))
      )
        return this.#useFile(file);
      if (this.#stream?.failed) return this.#streamFailed();
    } else if (first) {
      try {
        this.#stream = Mp3Stream.open(
          this.audio,
          () => this.#appended(),
          () => this.#streamFailed(),
        );
      } catch {
        this.#releaseSource();
      }
    }
    this.#stream?.append(bytes, !!file);
  }

  get time() {
    return Math.min(this.clock.duration, Math.max(0, this.audio.currentTime - priming));
  }

  async play() {
    if (this.playing || !this.#session) return;
    if (this.#ended && this.audio.ended) this.seek(0);
    const position = this.#startPosition;
    const request = ++this.#request;
    try {
      // Keep these together in the tap. Before metadata, currentTime sets
      // the native default playback start position. Don't start at zero
      // muted and try to move a running decoder afterwards.
      if (position) this.audio.currentTime = position;
      const started = this.audio.play();
      this.#startPosition = null;
      // The native clock can already be running while the play promise and
      // playing event are outstanding. Reflect the tap now; roll back on denial.
      this.#startFollowing();
      await started;
    } catch (error) {
      if (request !== this.#request) return;
      this.#startPosition = position;
      this.pause();
      // Blocked autoplay is an ordinary paused state, not a playback error.
      if (!(error instanceof Error && error.name === "NotAllowedError"))
        this.events.state("Couldn’t play audio. Try pressing play again.");
    }
  }

  #started() {
    if (!this.#session || this.audio.paused || this.audio.ended) return;
    this.#startPosition = null;
    this.#startFollowing();
  }

  #startFollowing() {
    if (!this.playing) {
      this.playing = true;
      this.#ended = false;
      this.events.state("");
    }
    if (!this.#tick && !document.hidden) this.#tick = requestAnimationFrame(() => this.#follow());
    this.#session?.update();
  }

  #sync() {
    if (
      this.#ended ||
      !this.#session ||
      this.#startPosition !== null ||
      this.audio.seeking ||
      document.hidden
    )
      return;
    const time = this.time;
    // A native seek can round the requested boundary down by a fraction
    // of a sample. Don't briefly highlight the previous passage.
    const index = passageAt(this.clock.clips, time + 0.5 / sampleRate);
    if (index !== this.index) {
      this.index = index;
      this.events.move(index, false);
    }
    const clip = this.clock.clips[index];
    const offset = Math.max(0, time - clip.start);
    if (this.playing)
      this.events.word(index, wordFrame(clip.starts, offset + 0.5 / sampleRate, this.rate));
    this.events.progress(index + Math.min(1, offset / clip.duration), offset);
  }

  #stopFollowing() {
    cancelAnimationFrame(this.#tick);
    this.#tick = 0;
  }

  #follow() {
    this.#tick = 0;
    this.#sync();
    if (this.playing && !document.hidden) this.#tick = requestAnimationFrame(() => this.#follow());
  }

  setRate(rate: number) {
    this.rate = rate;
    this.audio.defaultPlaybackRate = this.audio.playbackRate = rate;
    this.#session?.update();
  }

  pause() {
    this.#request++;
    this.playing = false;
    this.#stopFollowing();
    this.audio.pause();
    this.events.state("");
    this.#session?.update();
  }

  seekSentence(index: number, sentence: number) {
    const limit = this.limit;
    if (index >= limit) return false;
    const { paragraph } = this.parts[index];
    // A long sentence may start in an earlier clip in the same paragraph.
    while (
      this.parts[index - 1]?.paragraph === paragraph &&
      this.parts[index - 1].words.at(-1)?.sentence === sentence
    )
      index--;
    const word = this.parts[index].words.findIndex((word) => word.sentence === sentence);
    const clip = this.clock.clips[index];
    const seconds = word === 0 ? 0 : clip.starts[word];
    if (seconds === undefined || seconds >= clip.duration) return false;
    const value = index + seconds / clip.duration;
    if (value >= limit) return false;
    this.seek(value);
    return true;
  }

  // Media Session positions are on the MP3 clock. seek() adds priming
  // back when converting the passage offset to an audio.currentTime.
  seekTime(position: number) {
    if (!this.#session || !Number.isFinite(position)) return;
    const target = Math.max(0, Math.min(position - priming, this.#seekableTime));
    const index = passageAt(this.clock.clips, target);
    const clip = this.clock.clips[index];
    this.seek(index + (target - clip.start) / clip.duration);
  }

  seek(value: number) {
    this.#ended = false;
    const target = Math.max(0, Math.min(value, this.#session ? this.limit : this.parts.length));
    this.index = Math.min(Math.floor(target), this.parts.length - 1);
    this.events.move(this.index, false);
    if (!this.playing) this.events.state("");
    if (!this.#session) return;

    const offset = (target - this.index) * this.clock.clips[this.index].duration;
    const time = this.clock.clips[this.index].start + offset;
    const position = time ? time + priming : 0;
    if (offset) this.events.progress(target, offset);
    if (this.#file && this.#stream && !this.#stream.contains(position)) {
      this.#startPosition = position;
      this.#useFile(this.#file);
    } else if (this.#startPosition !== null) {
      this.#startPosition = position;
    } else {
      this.audio.currentTime = position;
      this.#session.update();
    }
  }

  #releaseSource() {
    this.#request++;
    this.#stopFollowing();
    this.#session?.close();
    this.#session = null;
    this.#stream?.stopAppending();
    this.#stream = null;
    this.audio.disableRemotePlayback = false;
    this.audio.removeAttribute("x-webkit-airplay");
    if (this.audio.src) {
      URL.revokeObjectURL(this.audio.src);
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
  }

  clear() {
    this.playing = false;
    this.#releaseSource();
    this.#file = this.#article = null;
    this.parts = [];
    this.clock = new ArticleClock([]);
    this.#startPosition = 0;
    this.#ended = false;
  }
}
