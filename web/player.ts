import { defaultVoice } from "./voices.ts";
import { wordFrame, wordStarts, trimPadding } from "./timing.ts";

import { compressClip } from "./clips.ts";
import { Mp3Stream, mediaControls } from "./media.ts";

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
  generating(index: number | null, words?: number): void;
  buffered(index: number, count: number, duration: number): void;
  progress(value: number, offset: number): void;
  word(index: number, frame: ReturnType<typeof wordFrame>): void;
  download(mp3: Blob): void;
  exportFailed(): void;
  failed(): void;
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
  #encoder?: Worker | null;
  #stream: Mp3Stream | null = null;
  #file: Blob | null = null;
  #session: ReturnType<typeof mediaControls> | null = null;
  #pending: number | null = null;
  #failed = false;
  #ended = false;
  #job = new AbortController();
  #tick = 0;
  #request = 0;

  constructor(events: PlayerEvents) {
    this.events = events;
    this.audio.preload = "auto";
    this.audio.onloadedmetadata = () => this.#applySeek();
    this.audio.ondurationchange = () => this.#session?.update();
    this.audio.onplaying = () => {
      if (this.audio.paused || this.#pending != null) return;
      this.playing = true;
      this.#ended = false;
      this.events.state("");
      this.#session?.update();
      this.#follow();
    };
    this.audio.onpause = () => {
      if (!this.audio.ended && this.audio.paused && this.playing && this.#pending == null)
        this.pause();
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
      if (this.#stream) this.#fallback();
      else if (this.audio.src) {
        this.pause();
        this.events.state("Couldn’t play this audio. Try downloading the MP3.");
      }
    };
    document.addEventListener("visibilitychange", () => {
      // The native media clock keeps running even when rendering is suspended.
      cancelAnimationFrame(this.#tick);
      if (!document.hidden && this.#session) {
        this.#session.update();
        this.#follow();
      }
    });
  }

  start(article: Metadata, parts: Passage[], index = 0, play = true) {
    this.parts = parts;
    this.#session = mediaControls(this, article);
    this.#job = new AbortController();
    this.playing = play;
    this.seek(index);
    this.#generate();
  }

  async #speak(index: number, signal: AbortSignal, report: Report): Promise<Clip & { blob: Blob }> {
    signal.throwIfAborted();
    const part = this.parts[index];
    const voiceId = this.voice;
    if (!this.#worker) {
      report("Loading the speech model…");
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
          if (!data.words) report("");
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
    if (!result) return this.#speak(index, signal, report);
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

  // A single encoder needs the passages in reading order. A seek beyond
  // the generated prefix waits for that point rather than splicing tracks.
  async #generate() {
    const signal = this.#job.signal;
    this.#failed = false;
    try {
      while (this.#clips.length < this.parts.length) {
        const index = this.#clips.length;
        const clip = await this.#speak(index, signal, (message) => {
          if (this.playing && this.#pending != null && !signal.aborted) this.events.state(message);
        });
        signal.throwIfAborted();
        this.duration += clip.duration;
        this.#clips.push(clip);
        this.events.buffered(index, this.#clips.length, clip.duration);
        this.events.generating(null);
        this.#encode(clip, index);
        // Keep compressed lossless clips only until export succeeds, for retry.
        compressClip(clip.blob)
          .then((blob) => {
            if (clip.blob) clip.blob = blob;
          })
          .catch(() => {
            /* Keep the original WAV on failure. */
          });
      }
      if (this.playing && this.#pending != null) this.events.state("Preparing audio…");
    } catch (error) {
      if (signal.aborted) return;
      this.#failed = true;
      this.events.generating(null);
      this.events.failed();
      this.pause();
      this.events.state(error instanceof Error ? error.message : "Couldn’t generate speech.");
    }
  }

  retry() {
    if (!this.#failed) return;
    this.unload();
    this.#generate();
    this.play();
  }

  #encode(clip: Clip, index: number) {
    if (this.#encoder === null || !clip.blob) return;
    const fail = (error: unknown) => {
      console.warn("MP3 encoding failed", error);
      this.#encoder?.terminate();
      this.#encoder = null;
      this.pause();
      this.events.exportFailed();
      this.events.state("Couldn’t encode audio.");
    };
    try {
      if (!this.#encoder) {
        const worker = new Worker("./mp3.js", { type: "module" });
        this.#encoder = worker;
        worker.onerror = (error) => {
          if (worker === this.#encoder) fail(error);
        };
        worker.onmessage = ({ data }: MessageEvent<EncodeResult>) => {
          if (worker !== this.#encoder) return;
          if ("error" in data) return fail(data.error);
          if (!(data instanceof Blob)) {
            this.#stream?.append(data.bytes);
            return;
          }
          worker.terminate();
          this.#encoder = null;
          for (const item of this.#clips) item.blob = null;
          this.#file = data;
          this.events.download(data);
          if (this.#stream) this.#stream.finish();
          else this.#loadFile();
        };
        if (Mp3Stream.supported()) {
          try {
            this.#stream = new Mp3Stream(
              () => {
                this.#applySeek();
                this.#session?.update();
              },
              () => this.#fallback(),
            );
            this.audio.src = this.#stream.url;
          } catch {
            this.#fallback();
          }
        }
      }
      this.#encoder.postMessage({
        blob: clip.blob,
        last: index === this.parts.length - 1,
        stream: !!this.#stream,
      } satisfies EncodeRequest);
    } catch (error) {
      fail(error);
    }
  }

  retryExport() {
    if (this.#file || this.#encoder !== null) return;
    this.#fallback();
    this.#encoder = undefined;
    this.#clips.forEach((clip, index) => this.#encode(clip, index));
    if (this.#encoder) this.play();
  }

  #loadFile() {
    this.audio.src = URL.createObjectURL(this.#file!);
    // A browser can defer metadata until play() on mobile. Starting at zero
    // needs no seek, so let play() request the media (or prompt for a tap).
    if (this.index === 0 && this.#pending === 0) {
      this.#pending = null;
      if (this.playing) this.#startAudio();
    } else this.audio.load();
  }

  // Unsupported or exhausted SourceBuffer: resume the same position from
  // the completed native file. No second synthesis pass is needed.
  #fallback() {
    if (this.#pending == null)
      this.#pending = Math.max(0, this.time - this.#clips[this.index].start);
    this.#releaseSource();
    if (this.#file) this.#loadFile();
    else if (this.playing) this.events.state("Preparing audio…");
  }

  get time() {
    return Math.min(this.duration, Math.max(0, this.audio.currentTime - priming));
  }

  async play() {
    if (this.playing) return;
    if (this.#failed) return this.retry();
    if (this.#encoder === null && !this.#file) return this.retryExport();
    if (this.#ended && this.audio.ended) this.seek(0);
    this.playing = true;
    if (this.#pending != null) {
      this.events.state("Preparing audio…");
      this.#applySeek();
    } else {
      await this.#startAudio();
    }
  }

  async #startAudio() {
    const request = ++this.#request;
    try {
      this.audio.playbackRate = this.rate;
      await this.audio.play();
    } catch (error) {
      if (request !== this.#request) return;
      if (error instanceof Error && error.name === "NotSupportedError" && this.#stream)
        return this.#fallback();
      this.pause();
      this.events.state(
        error instanceof Error && error.name === "NotAllowedError"
          ? "Audio ready. Tap play to start."
          : "Couldn’t play audio. Try pressing play again.",
      );
    }
  }

  #sync() {
    if (this.#pending != null || this.#ended || !this.#clips.length || document.hidden) return;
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

  #follow() {
    cancelAnimationFrame(this.#tick);
    this.#sync();
    if (this.playing && !document.hidden && this.#pending == null)
      this.#tick = requestAnimationFrame(() => this.#follow());
  }

  setRate(rate: number) {
    this.rate = rate;
    this.audio.defaultPlaybackRate = this.audio.playbackRate = rate;
    this.#session?.update();
  }

  pause() {
    this.#request++;
    this.playing = false;
    cancelAnimationFrame(this.#tick);
    this.audio.pause();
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
    this.#pending = offset;
    this.events.move(this.index, false);
    this.#applySeek();
    if (this.#pending != null) {
      this.#request++;
      this.audio.pause();
      this.events.state(this.playing ? "Preparing audio…" : "");
    } else if (!this.playing) this.events.state("");
  }

  #applySeek() {
    const clip = this.#clips[this.index];
    if (this.#pending == null || !clip || !this.audio.readyState) return;
    const time = clip.start + this.#pending;
    const position = time ? time + priming : 0;
    if (this.#stream) {
      const ranges = this.audio.buffered;
      if (!ranges.length || position >= ranges.end(ranges.length - 1)) return;
      if (position < ranges.start(0)) return this.#fallback();
    }
    this.#pending = null;
    this.audio.currentTime = position;
    this.audio.playbackRate = this.rate;
    if (this.playing && this.audio.paused) this.#startAudio();
    else this.#follow();
    this.#session?.update();
  }

  #releaseSource() {
    this.#request++;
    cancelAnimationFrame(this.#tick);
    if (this.#stream) this.#stream.close();
    else if (this.audio.src) URL.revokeObjectURL(this.audio.src);
    this.#stream = null;
    if (this.audio.src) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
  }

  clear() {
    this.playing = false;
    this.#job?.abort();
    this.events.generating(null);
    this.#encoder?.terminate();
    this.#encoder = undefined;
    this.#releaseSource();
    this.#session?.close();
    this.#session = this.#file = null;
    this.#clips = [];
    this.#pending = null;
    this.duration = 0;
    this.#failed = this.#ended = false;
  }

  unload() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
