import { defaultVoice } from "./voices.ts";
import { wordFrame, wordStarts, trimPadding, softenEdges } from "./timing.ts";

import { compressClip } from "./clips.ts";
import { mediaControls } from "./media.ts";
import { Mp3Stream } from "./stream.ts";

import type {
  EncodeRequest,
  EncodeResult,
  Metadata,
  Passage,
  Report,
  SpeechClip,
  SpeechMessage,
  SpeechRequest,
} from "./types.ts";

interface PlayerEvents {
  state: Report;
  move(index: number, ended: boolean): void;
  preparing(): void;
  generating(index: number, words: number): void;
  buffered(index: number, count: number, duration: number): void;
  progress(value: number, offset: number): void;
  word(index: number, frame: ReturnType<typeof wordFrame>): void;
  playable(): void;
  download(mp3: Blob): void;
  failed(message: string): void;
}

interface Clip {
  blob: Blob | null;
  duration: number;
  start: number;
  starts: number[];
}

export function speechSettings(search: string) {
  const query = new URLSearchParams(search);
  const settings: SpeechRequest["settings"] = {};
  const temperature = query.get("temperature")?.trim();
  const seed = query.get("seed")?.trim();
  if (temperature && /^(?:\d+\.?\d*|\.\d+)$/.test(temperature) && Number(temperature) <= 1)
    settings.temperature = Number(temperature);
  if (seed && /^\d+$/.test(seed) && Number(seed) <= 0xffffffff) settings.seed = Number(seed);
  return settings;
}

// The MP3 worker consumes lossless 24 kHz mono PCM16.
export function encodeWav(samples: Float32Array) {
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) data.setUint8(offset + i, text.charCodeAt(i));
  };
  tag(0, "RIFF");
  data.setUint32(4, data.byteLength - 8, true);
  tag(8, "WAVEfmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, 24000, true);
  data.setUint32(28, 48000, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  tag(36, "data");
  data.setUint32(40, samples.length * 2, true);
  samples.forEach((value, i) =>
    data.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true),
  );
  return new Blob([data], { type: "audio/wav" });
}

// LAME's encoder delay plus Layer III decoder priming in the untagged
// 24 kHz stream. Keep the reader clock in the original speech timeline.
const priming = 1105 / 24000;

export function passageAt(clips: { start: number }[], time: number) {
  let low = 0,
    high = clips.length;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (clips[mid].start <= time) low = mid;
    else high = mid;
  }
  return low;
}

export class Player {
  audio = new Audio();
  index = 0;
  voice = defaultVoice;
  rate = 1;
  playing = false;
  duration = 0;
  parts: Passage[] = [];
  readonly events: PlayerEvents;
  #worker: Worker | null = null;
  #settings = speechSettings(location.search);
  #cpuOnly = false;
  #clips: Clip[] = [];
  #encoder: Worker | null = null;
  #article: Metadata | null = null;
  #stream: Mp3Stream | null = null;
  #file: Blob | null = null;
  #autoplay = true;
  #session: ReturnType<typeof mediaControls> | null = null;
  // Until the first play gesture, scrubbing selects a start position without
  // touching the decoder. Once started, the native element owns the clock.
  #startPosition: number | null = 0;
  #ended = false;
  #job = new AbortController();
  #tick = 0;
  #request = 0;

  constructor(events: PlayerEvents) {
    this.events = events;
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
      this.events.state("Finished");
    };
    this.audio.onseeking = () => {
      // A native scrub can bypass seek() after the stream has finished.
      // Reopen the retained file if Safari has since evicted the target.
      if (
        this.#file &&
        this.#stream &&
        !this.audio.ended &&
        this.audio.currentTime < this.duration &&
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
    this.#article = article;
    this.#autoplay = play;
    this.seek(index);
    this.#generate();
  }

  async #speak(index: number, signal: AbortSignal): Promise<Clip & { blob: Blob }> {
    signal.throwIfAborted();
    const part = this.parts[index];
    const voiceId = this.voice;
    if (!this.#worker) {
      this.#worker = new Worker("./speech.js", { type: "module" });
    }
    const worker = this.#worker;
    const result = await new Promise<SpeechClip>((resolve, reject) => {
      const finish = (data: Exclude<SpeechMessage, { generating: true }>) => {
        worker.onmessage = worker.onerror = null;
        signal.removeEventListener("abort", abort);
        if ("error" in data) reject(new Error(data.error, { cause: data.delegate }));
        else resolve(data);
      };
      const abort = () => {
        this.unload();
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      worker.onerror = (event) =>
        finish({
          error: `Speech worker stopped: ${event.message || "reload the reader and retry."}`,
        });
      worker.onmessage = ({ data }: MessageEvent<SpeechMessage>) => {
        if ("generating" in data) {
          this.events.generating(index, data.words);
        } else finish(data);
      };
      worker.postMessage({
        voiceId,
        text: part.text,
        cpuOnly: this.#cpuOnly,
        settings: this.#settings,
      } satisfies SpeechRequest);
    }).catch((error) => {
      signal.throwIfAborted();
      if (error.cause !== "GPU" || this.#cpuOnly) throw error;
      // Drop the failed delegate and its WASM heap before loading the CPU engine.
      this.unload();
      this.#cpuOnly = true;
      return null;
    });
    if (!result) return this.#speak(index, signal);
    const { pcm, wordTimestamps } = result;
    signal.throwIfAborted();
    const samples = trimPadding(pcm, 24000, part, this.parts[index + 1]);
    softenEdges(samples, 24000);
    return {
      start: this.duration,
      blob: encodeWav(samples),
      duration: samples.length / 24000,
      starts: wordStarts(part, wordTimestamps, samples, 24000),
    };
  }

  // Only offer seeks into bytes the native decoder has actually received.
  get #streamDuration() {
    if (!this.#stream || this.#stream.finished) return null;
    // The full file can satisfy any seek while a rejected stream drains.
    if (this.#stream.failed && this.#file) return this.duration + priming;
    return this.#stream.end;
  }

  get #seekableTime() {
    const end = this.#streamDuration;
    // Avoid seeking directly onto the last frame of a still-growing stream.
    return end === null ? this.duration : Math.max(0, end - priming - 0.1);
  }

  get limit() {
    if (!this.#session) return 0;
    if (this.#streamDuration === null) return this.parts.length;
    const time = this.#seekableTime;
    const index = passageAt(this.#clips, time);
    const clip = this.#clips[index];
    return index + Math.min(1, (time - clip.start) / clip.duration);
  }

  #activate() {
    this.#session = mediaControls(this, this.#article!);
    if (this.index && !this.#startPosition)
      this.#startPosition = this.#clips[this.index].start + priming;
    this.events.playable();
    if (this.#autoplay) void this.play();
  }

  #appended() {
    const stream = this.#stream;
    if (!stream) return;
    if (!this.#session) {
      // Buffer eight seconds of listening at the current speed. A voice
      // change can start well into the article, not necessarily at zero.
      const start = this.#clips[this.index]?.start;
      if (start === undefined || stream.end < start + priming + 8 * this.rate) return;
      this.#activate();
    } else {
      this.events.playable();
      this.#session.update();
    }
  }

  #remember() {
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
    this.#remember();
    this.audio.src = URL.createObjectURL(file);
    this.#activate();
  }

  async #generate() {
    this.#job = new AbortController();
    const signal = this.#job.signal;
    this.events.preparing();
    try {
      const worker = (this.#encoder = new Worker("./mp3.js", { type: "module" }));
      worker.onerror = () => {
        if (!signal.aborted) this.#fail("Couldn’t encode audio.");
      };
      const chunks: Blob[] = [];
      worker.onmessage = ({ data }: MessageEvent<EncodeResult>) => {
        if (signal.aborted) return;
        if ("error" in data) return this.#fail("Couldn’t encode audio.");
        const { bytes, last } = data;
        chunks.push(new Blob([bytes]));
        if (last) {
          worker.terminate();
          this.#encoder = null;
          for (const clip of this.#clips) clip.blob = null;
          this.#file = new Blob(chunks, { type: "audio/mpeg" });
          this.events.download(this.#file);
          // Short articles and unsupported browsers use a seekable file.
          // Never swap out an active stream at the final frame.
          // A waiting event can also precede the encoder's last message.
          if (
            !this.#session ||
            (!this.audio.paused &&
              !this.audio.seeking &&
              this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
              !this.#stream?.contains(this.audio.currentTime + 0.1))
          )
            return this.#useFile(this.#file);
          if (this.#stream?.failed) return this.#streamFailed();
        } else if (chunks.length === 1) {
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
        this.#stream?.append(bytes, last);
      };
      const encode = (clip: Clip, index: number) => {
        worker.postMessage({
          blob: clip.blob!,
          last: index === this.parts.length - 1,
        } satisfies EncodeRequest);
      };
      // Retry from retained lossless clips without synthesising them again.
      this.#clips.forEach(encode);
      while (this.#clips.length < this.parts.length) {
        const index = this.#clips.length;
        const clip = await this.#speak(index, signal);
        signal.throwIfAborted();
        this.duration += clip.duration;
        this.#clips.push(clip);
        this.events.buffered(index, this.#clips.length, clip.duration);
        encode(clip, index);
        compressClip(clip.blob)
          .then((blob) => {
            if (clip.blob) clip.blob = blob;
          })
          .catch(() => {
            /* Keep the original WAV on failure. */
          });
      }
    } catch (error) {
      if (!signal.aborted)
        this.#fail(error instanceof Error ? error.message : "Couldn’t generate speech.");
    }
  }

  #fail(message: string) {
    this.#remember();
    this.#job.abort();
    this.#encoder?.terminate();
    this.#encoder = null;
    this.events.failed(message);
  }

  retry() {
    if (!this.#job.signal.aborted || !this.parts.length) return;
    this.unload();
    this.#generate();
  }

  get time() {
    return Math.min(this.duration, Math.max(0, this.audio.currentTime - priming));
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
    if (this.#ended || !this.#session || this.#startPosition !== null ||
      this.audio.seeking || document.hidden) return;
    const time = this.time;
    // A native seek can round the requested boundary down by a fraction
    // of a sample. Don't briefly highlight the previous passage.
    const index = passageAt(this.#clips, time + 0.5 / 24000);
    if (index !== this.index) {
      this.index = index;
      this.events.move(index, false);
    }
    const clip = this.#clips[index];
    const offset = Math.max(0, time - clip.start);
    if (this.playing) this.events.word(index, wordFrame(clip.starts, offset + 0.5 / 24000, this.rate));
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
    while (this.parts[index - 1]?.paragraph === paragraph &&
      this.parts[index - 1].words.at(-1)?.sentence === sentence) index--;
    const word = this.parts[index].words.findIndex((word) => word.sentence === sentence);
    const clip = this.#clips[index];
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
    const index = passageAt(this.#clips, target);
    const clip = this.#clips[index];
    this.seek(index + (target - clip.start) / clip.duration);
  }

  seek(value: number) {
    this.#ended = false;
    const target = Math.max(0, Math.min(value, this.#session ? this.limit : this.parts.length));
    this.index = Math.min(Math.floor(target), this.parts.length - 1);
    this.events.move(this.index, false);
    if (!this.playing) this.events.state("");
    if (!this.#session) return;

    const offset = (target - this.index) * this.#clips[this.index].duration;
    const time = this.#clips[this.index].start + offset;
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
    this.#job.abort();
    this.#encoder?.terminate();
    this.#encoder = null;
    this.#releaseSource();
    this.#file = this.#article = null;
    this.#clips = [];
    this.#startPosition = 0;
    this.duration = 0;
    this.#ended = false;
  }

  unload() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
