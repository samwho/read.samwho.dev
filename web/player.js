import { defaultVoice, voices } from "./voices.js";
import { wordFrame, wordStarts, trimPadding } from "./timing.js";

import { compressClip, restoreClip } from "./clips.js";

export function speechSettings(search) {
  const query = new URLSearchParams(search);
  const settings = {};
  const temperature = query.get("temperature")?.trim();
  const seed = query.get("seed")?.trim();
  if (temperature && /^(?:\d+\.?\d*|\.\d+)$/.test(temperature) && Number(temperature) <= 1)
    settings.temperature = Number(temperature);
  if (seed && /^\d+$/.test(seed) && Number(seed) <= 0xffffffff) settings.seed = Number(seed);
  return settings;
}

// Keep lossless 24 kHz mono PCM16 for playback and the MP3 worker.
export function encodeWav(samples) {
  const data = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const tag = (offset, text) => {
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

export class Player {
  audio = new Audio();
  index = 0;
  voice = defaultVoice;
  rate = 1;
  playing = false;
  #worker;
  #settings = speechSettings(location.search);
  #cpuOnly = false;
  #current;
  #queue = [];
  #clips = new Map();
  #encoder;
  #sent = 0;
  #cursor = 0;
  #failed = false;
  #ended = false;
  #job = new AbortController();
  #tick;
  #request = 0;

  constructor(events) {
    this.events = events;
    this.audio.onended = () => {
      if (this.audio.ended && this.playing) {
        this.seek(this.index + 1);
      }
    };
    this.audio.onpause = () => {
      if (!this.audio.ended && this.audio.paused && this.playing && this.#current) this.pause();
    };
  }

  async #speak(index, signal, report) {
    signal.throwIfAborted();
    const part = this.parts[index];
    const voiceId = this.voice;
    if (!this.#worker) {
      report("Loading the speech model…");
      this.#worker = new Worker("./speech.js", { type: "module" });
    }
    const worker = this.#worker;
    const { pcm, wordTimestamps } = await new Promise((resolve, reject) => {
      const finish = (data) => {
        worker.onmessage = worker.onerror = null;
        signal.removeEventListener("abort", abort);
        if (data.error) reject(new Error(data.error, { cause: data.delegate }));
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
      worker.onmessage = ({ data }) => {
        if (data.generating) {
          this.events.generating(index);
          report(`Generating speech with ${voices.get(voiceId)}…`);
        } else finish(data);
      };
      worker.postMessage({
        voiceId,
        text: part.text,
        cpuOnly: this.#cpuOnly,
        settings: this.#settings,
      });
    }).catch((error) => {
      signal.throwIfAborted();
      if (error.cause !== "GPU" || this.#cpuOnly) throw error;
      // Drop the failed delegate and its WASM heap before loading the CPU engine.
      this.unload();
      this.#cpuOnly = true;
      return {};
    });
    if (!pcm) return this.#speak(index, signal, report);
    signal.throwIfAborted();
    const samples = trimPadding(pcm, 24000, part, this.parts[index + 1]);
    return {
      blob: encodeWav(samples),
      duration: samples.length / 24000,
      starts: wordStarts(part, wordTimestamps, samples, 24000),
    };
  }

  // Synthesis now supplies the timestamps too. Keep one worker busy,
  // storing only encoded clips and their word starts for replay/download.
  #fill() {
    const signal = this.#job.signal;
    while (
      !this.#failed &&
      this.#queue.length < 1 &&
      this.#clips.size + this.#queue.length < this.parts.length
    ) {
      const index = this.#cursor;
      this.#cursor = (index + 1) % this.parts.length;
      if (this.#clips.has(index) || this.#queue.some((item) => item.index === index)) continue;

      const entry = { index, status: "Preparing speech…" };
      const report = (message) => {
        entry.status = message;
        if (this.playing && index === this.index && !signal.aborted) this.events.state(message);
      };
      entry.ready = this.#speak(index, signal, report)
        .then((clip) => {
          signal.throwIfAborted();
          this.#clips.set(index, clip);
          this.events.buffered(index, this.#clips.size, clip.duration);
          this.#encode();
          // Don't block playback or the encoder on cache compression. An
          // active object URL keeps the original WAV alive until #stop().
          compressClip(clip.blob)
            .then((blob) => {
              clip.blob = blob;
            })
            .catch(() => {
              /* Keep WAV on failure. */
            });
          return clip;
        })
        .catch((error) => {
          if (!signal.aborted) {
            this.#failed = true;
            this.events.failed();
            console.warn(error);
          }
          return { error };
        })
        .finally(() => {
          if (signal.aborted) return;
          this.events.generating(null);
          this.#queue.splice(this.#queue.indexOf(entry), 1);
          this.#fill();
        });
      this.#queue.push(entry);
    }
  }

  #cancelQueue() {
    this.#job.abort();
    this.events.generating(null);
    this.#job = new AbortController();
    this.#queue = [];
  }

  retry() {
    if (!this.#failed) return;
    const resume = !this.playing && !this.#clips.has(this.index);
    this.#cancelQueue();
    this.unload();
    this.#failed = false;
    this.#cursor = this.index;
    this.#fill();
    if (resume) this.play();
  }

  #prioritize() {
    if (this.#clips.has(this.index) || this.#queue.some((e) => e.index === this.index)) return;
    // Jump to the requested text, then wrap around and fill any skipped gaps.
    this.#cancelQueue();
    this.#cursor = this.index;
    this.#fill();
  }

  // Generation can jump ahead on seek. Feed only the contiguous prefix to
  // the encoder so the downloaded narration is always in article order.
  #encode() {
    if (!this.#clips.has(this.#sent)) return;
    const fail = (error) => {
      console.warn("MP3 export failed", error);
      this.#encoder?.terminate();
      this.#encoder = null;
      this.events.exportFailed();
    };
    try {
      if (this.#encoder === undefined) {
        const worker = new Worker("./mp3.js", { type: "module" });
        this.#encoder = worker;
        worker.onerror = fail;
        worker.onmessage = ({ data }) => {
          if (worker !== this.#encoder) return;
          if (data.error) return fail(data.error);
          worker.terminate();
          this.#encoder = null;
          this.events.download(data);
        };
      }
      while (this.#encoder && this.#clips.has(this.#sent)) {
        const { blob } = this.#clips.get(this.#sent++);
        this.#encoder.postMessage({ blob, last: this.#sent === this.parts.length });
      }
    } catch (error) {
      fail(error);
    }
  }

  retryExport() {
    this.#sent = 0;
    this.#encoder = undefined;
    this.#encode();
  }

  async #buffer(request) {
    if (this.#clips.has(this.index)) return this.#clips.get(this.index);
    if (this.#failed) this.retry();
    this.#prioritize();
    const current = this.#queue.find((entry) => entry.index === this.index);
    this.events.state(current.status);
    const clip = await current.ready;
    // Give short opening passages a little runway at high playback rates.
    if (request === this.#request && clip.duration < 2 * this.rate && this.#clips.size === 1) {
      const next = this.#queue.find((entry) => entry.index === this.index + 1);
      if (next) {
        this.events.state("Buffering speech…");
        let timer;
        const limit = new Promise((resolve) => {
          timer = setTimeout(resolve, 1500);
        });
        await Promise.race([next.ready, limit]);
        clearTimeout(timer);
      }
    }
    return clip;
  }

  async play() {
    if (this.playing) return;
    if (this.#ended) this.seek(0);
    this.playing = true;
    const request = ++this.#request;
    try {
      if (!this.#current) {
        const clip = await this.#buffer(request);
        if (request !== this.#request) return;
        if (clip.error) throw clip.error;
        const wav = await restoreClip(clip.blob);
        if (request !== this.#request) return;
        this.#current = clip;
        this.audio.src = URL.createObjectURL(wav);
      }
      this.audio.playbackRate = this.rate;
      await this.audio.play();
      if (request !== this.#request) return;
      this.events.state("");
      this.#follow();
    } catch (e) {
      if (request !== this.#request) return;
      this.pause();
      if (e.name === "NotAllowedError") {
        this.events.state("Audio ready. Tap play to start.");
      } else {
        this.#stop();
        console.warn(e);
        const message = String(e.message || e)
          .replace(/\s+/g, " ")
          .slice(0, 200);
        this.events.state(this.#failed ? message : `Couldn’t play this passage: ${message}`);
      }
    }
  }

  #follow() {
    const starts = this.#current.starts;
    const time = this.audio.currentTime;
    this.events.word(this.index, wordFrame(starts, time, this.rate));
    this.events.progress(this.index + Math.min(1, time / this.#current.duration), time);
    this.#tick = requestAnimationFrame(() => this.#follow());
  }

  setRate(rate) {
    this.rate = rate;
    this.audio.playbackRate = rate;
  }

  pause() {
    this.#request++;
    this.playing = false;
    cancelAnimationFrame(this.#tick);
    if (this.#current) this.audio.pause();
    this.events.state("Paused");
  }

  seek(index) {
    const resume = this.playing;
    const ended = index >= this.parts.length;
    this.#stop();
    this.#ended = ended;
    this.index = ended ? this.parts.length - 1 : Math.max(0, index);
    this.events.move(this.index, ended);
    if (!ended) this.#prioritize();
    if (resume && !ended) this.play();
    else this.events.state(ended ? "Finished" : "Ready");
  }

  clear() {
    this.#stop();
    this.#cancelQueue();
    this.#encoder?.terminate();
    this.#encoder = undefined;
    this.#sent = 0;
    this.#clips.clear();
    this.#failed = this.#ended = false;
    this.#cursor = 0;
  }

  #stop() {
    this.#request++;
    this.playing = false;
    cancelAnimationFrame(this.#tick);
    if (this.#current) {
      this.#current = null;
      this.audio.pause();
      URL.revokeObjectURL(this.audio.src);
      this.audio.removeAttribute("src");
      this.audio.load();
    }
  }

  unload() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
