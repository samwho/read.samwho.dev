import { compressClip, encodeClip } from "./clips.ts";
import { softenEdges, trimPadding, wordStarts } from "./timing.ts";
import { sampleRate, type Passage } from "../types.ts";
import type {
  EncodeRequest,
  EncodeResult,
  SpeechClip,
  SpeechMessage,
  SpeechRequest,
} from "./messages.ts";

interface GenerationEvents {
  preparing(): void;
  generating(index: number, words: number): void;
  buffered(duration: number, starts: number[]): void;
  encoded(bytes: ArrayBuffer, first: boolean, file?: Blob): void;
  failed(message: string): void;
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

// The speech engine stays warm between articles. A fresh encoder is needed
// for each attempt, but a retry can replay all previously synthesised clips.
export class Narrator {
  #worker: Worker | null = null;
  #settings = speechSettings(location.search);
  #cpuOnly = new URLSearchParams(location.search).get("backend") === "cpu";
  #encoder: Worker | null = null;
  #job = new AbortController();
  #clips: Blob[] = [];
  #retry?: () => void;

  constructor(private events: GenerationEvents) {}

  async #speak(
    text: string,
    voiceId: string,
    index: number,
    signal: AbortSignal,
  ): Promise<SpeechClip> {
    signal.throwIfAborted();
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
        this.#unload();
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
        text,
        cpuOnly: this.#cpuOnly,
        settings: this.#settings,
      } satisfies SpeechRequest);
    }).catch((error) => {
      signal.throwIfAborted();
      if (error.cause !== "GPU" || this.#cpuOnly) throw error;
      // Drop the failed delegate and its WASM heap before loading the CPU engine.
      this.#unload();
      this.#cpuOnly = true;
      return null;
    });
    return result ?? this.#speak(text, voiceId, index, signal);
  }

  start(parts: Passage[], voice: string) {
    this.cancel();
    this.#generate(parts, voice);
  }

  async #generate(parts: Passage[], voice: string) {
    this.#job = new AbortController();
    const signal = this.#job.signal;
    this.events.preparing();

    const fail = (message: string) => {
      if (signal.aborted) return;
      this.#stop();
      this.#retry = () => this.#generate(parts, voice);
      this.events.failed(message);
    };

    try {
      const worker = (this.#encoder = new Worker("./mp3.js", { type: "module" }));
      const chunks: Blob[] = [];
      worker.onerror = () => fail("Couldn’t encode audio.");
      worker.onmessage = ({ data }: MessageEvent<EncodeResult>) => {
        if (signal.aborted) return;
        if ("error" in data) return fail("Couldn’t encode audio.");
        const { bytes, last } = data;
        chunks.push(new Blob([bytes]));
        if (last) {
          worker.terminate();
          this.#encoder = null;
          this.#clips = [];
        }
        const file = last ? new Blob(chunks, { type: "audio/mpeg" }) : undefined;
        this.events.encoded(bytes, chunks.length === 1, file);
      };

      const encode = (blob: Blob, index: number) => {
        worker.postMessage({ blob, last: index === parts.length - 1 } satisfies EncodeRequest);
      };
      const clips = this.#clips;
      clips.forEach(encode);
      for (let index = clips.length; index < parts.length; index++) {
        const part = parts[index];
        const { pcm, wordTimestamps } = await this.#speak(part.text, voice, index, signal);
        signal.throwIfAborted();
        const samples = trimPadding(pcm, sampleRate, part, parts[index + 1]);
        softenEdges(samples, sampleRate);
        const starts = wordStarts(part, wordTimestamps, samples, sampleRate);
        const blob = encodeClip(samples);
        clips.push(blob);
        this.events.buffered(samples.length / sampleRate, starts);
        encode(blob, index);
        // Compression is optional and must never hold up the next passage.
        compressClip(blob)
          .then((packed) => {
            if (clips === this.#clips) clips[index] = packed;
          })
          .catch(() => {}); // Keep the original PCM on failure.
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : "Couldn’t generate speech.");
    }
  }

  retry() {
    if (!this.#retry) return;
    const retry = this.#retry;
    this.#retry = undefined;
    this.#unload();
    retry();
  }

  #stop() {
    this.#job.abort();
    this.#encoder?.terminate();
    this.#encoder = null;
  }

  cancel() {
    this.#stop();
    this.#retry = undefined;
    this.#clips = [];
  }

  #unload() {
    this.#worker?.terminate();
    this.#worker = null;
  }
}
