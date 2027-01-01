import { defaultVoice } from "./voices.ts";
import { wordFrame, wordStarts, trimPadding } from "./timing.ts";

import { compressClip } from "./clips.ts";
import { mediaControls } from "./media.ts";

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
  #autoplay = true;
  #session: ReturnType<typeof mediaControls> | null = null;
  #pending: { position: number; attempts: number; retryAt: number } | null = null;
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
      if (this.#pending) this.#checkStart();
      if (!this.#tick && !document.hidden && !this.audio.paused) this.#started();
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
    return {
      start: this.duration,
      blob: encodeWav(samples),
      duration: samples.length / 24000,
      starts: wordStarts(part, wordTimestamps, samples, 24000),
    };
  }

  // Encode as speech arrives, but expose a single seekable file to both
  // the player and the system media controls only after the final flush.
  async #generate() {
    this.#job = new AbortController();
    const signal = this.#job.signal;
    this.events.preparing();
    try {
      const worker = (this.#encoder = new Worker("./mp3.js", { type: "module" }));
      worker.onerror = () => {
        if (!signal.aborted) this.#fail("Couldn’t encode audio.");
      };
      worker.onmessage = ({ data }: MessageEvent<EncodeResult>) => {
        if (signal.aborted) return;
        if ("error" in data) return this.#fail("Couldn’t encode audio.");
        worker.terminate();
        this.#encoder = null;
        for (const clip of this.#clips) clip.blob = null;
        this.#session = mediaControls(this, this.#article!);
        this.audio.src = URL.createObjectURL(data);
        this.events.download(data);
        if (this.index) this.#queueStart(this.#clips[this.index].start + priming);
        if (this.#autoplay) this.play();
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
    // Start inside the tap, even if Safari hasn't loaded metadata yet. Don't
    // let the opening words escape while the decoder starts up for a seek.
    if (this.#pending) this.audio.muted = true;
    const request = ++this.#request;
    try {
      this.audio.playbackRate = this.rate;
      const started = this.audio.play();
      // The native clock can already be running while the play promise and
      // playing event are outstanding. Reflect the tap now; roll back on denial.
      this.#startFollowing();
      await started;
    } catch (error) {
      if (request !== this.#request) return;
      this.pause();
      // Blocked autoplay is an ordinary paused state, not a playback error.
      if (!(error instanceof Error && error.name === "NotAllowedError"))
        this.events.state("Couldn’t play audio. Try pressing play again.");
    }
  }

  #started() {
    if (!this.#session || this.audio.paused || this.audio.ended) return;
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
    if (this.#ended || !this.#session || document.hidden) return;
    if (this.#pending) {
      this.#checkStart();
      if (this.#pending) return;
    }
    const time = this.time;
    const index = passageAt(this.#clips, time);
    if (index !== this.index) {
      this.index = index;
      this.events.move(index, false);
    }
    const clip = this.#clips[index];
    const offset = time - clip.start;
    if (this.playing) this.events.word(index, wordFrame(clip.starts, offset, this.rate));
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
    if (this.#pending) {
      this.audio.muted = false;
      this.#queueStart(this.#pending.position);
    }
    this.events.state("");
    this.#session?.update();
  }

  seekTime(time: number) {
    if (!this.#clips.length || !Number.isFinite(time)) return;
    const target = Math.max(0, Math.min(time, this.duration));
    const index = passageAt(this.#clips, target);
    this.seek(index, target - this.#clips[index].start);
  }

  seek(index: number, offset = 0) {
    this.#ended = false;
    this.index = Math.max(0, Math.min(index, this.parts.length - 1));
    this.events.move(this.index, false);
    if (!this.playing) this.events.state("");
    if (!this.#session) return;

    const time = this.#clips[this.index].start + offset;
    const position = time ? time + priming : 0;
    if (this.#pending || !this.audio.readyState || (!this.playing && !this.audio.played.length)) {
      // A paused seek before first playback can appear to succeed on iOS
      // even though the decoder subsequently starts at zero.
      this.#queueStart(position);
    } else {
      this.audio.currentTime = position;
      this.#session.update();
    }
  }

  #queueStart(position: number) {
    this.#pending = { position, attempts: 0, retryAt: 0 };
    if (this.playing) this.audio.muted = true;
  }

  #checkStart() {
    const seek = this.#pending;
    const audio = this.audio;
    if (!seek || !this.playing || audio.paused) return;
    const now = performance.now();
    const time = audio.currentTime;
    // While seeking, WebKit's currentTime can simply echo the assignment.
    // Require progress beyond timestamp rounding, even if seeked never fires.
    const progress = time - seek.position;
    if (seek.attempts && progress >= 0.002 && progress < 1.5 * this.rate) {
      this.#pending = null;
      audio.muted = false;
      return;
    }
    // Wait for a running decoder, not just metadata or a resolved play().
    if (!seek.attempts && (!audio.readyState || !time)) {
      if (!seek.retryAt) seek.retryAt = now + 3000;
      if (now < seek.retryAt) return;
    } else if (seek.attempts < 2) {
      if (seek.attempts && now < seek.retryAt) return;
      // Retry one MP3 frame earlier: a seek to the exact time WebKit is
      // already reporting can be discarded as a no-op.
      const preroll = seek.attempts ? 576 / 24000 : 0;
      seek.attempts++;
      seek.retryAt = now + 750;
      audio.currentTime = Math.max(0, seek.position - preroll);
      return;
    }
    if (now < seek.retryAt) return;
    this.pause();
    this.events.state("Couldn’t seek to this passage. Try pressing play again.");
  }

  #releaseSource() {
    this.#request++;
    this.#stopFollowing();
    if (this.audio.src) {
      URL.revokeObjectURL(this.audio.src);
      this.audio.pause();
      this.audio.muted = false;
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
    this.#session?.close();
    this.#session = this.#article = null;
    this.#clips = [];
    this.#pending = null;
    this.duration = 0;
    this.#ended = false;
  }

  unload() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
