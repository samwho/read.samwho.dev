import { Phonon } from "./vendor/audio/phonon.js";

import { sampleRate as expectedRate } from "../../types.ts";
import type { SpeechMessage, SpeechRequest } from "../messages.ts";
declare const self: DedicatedWorkerGlobalScope;
let engine: Awaited<ReturnType<typeof Phonon.load>> | undefined;
let delegate = "CPU";
self.onmessage = async ({
  data: { voiceId, text, cpuOnly, settings },
}: MessageEvent<SpeechRequest>) => {
  let stage = "load Phonon";
  try {
    if (!engine) {
      const adapter = !cpuOnly && (await navigator.gpu?.requestAdapter().catch(() => null));
      if (adapter && !adapter.info?.isFallbackAdapter) delegate = "GPU";
      engine = await Phonon.load({
        backend: delegate === "GPU" ? "webgpu" : "cpu",
        // Leave two logical cores available for the browser and other work when possible.
        threads: self.crossOriginIsolated
          ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 1) - 2))
          : 1,
      });
    }
    stage = "generate speech";
    let completed = 0;
    let lastUpdate = performance.now();
    self.postMessage({ generating: true, words: 0 } satisfies SpeechMessage);
    const {
      audio: pcm,
      sampleRate,
      words,
    } = await engine.speak(text, {
      voice: voiceId,
      ...settings,
      onWord() {
        completed++;
        const now = performance.now();
        if (now - lastUpdate < 100) return;
        lastUpdate = now;
        self.postMessage({ generating: true, words: completed } satisfies SpeechMessage);
      },
    });
    if (!pcm.length || sampleRate !== expectedRate) throw new Error("Invalid speech audio.");
    const wordTimestamps = words.map(({ text, start }) => ({ text, start }));
    self.postMessage({ pcm, wordTimestamps } satisfies SpeechMessage, [pcm.buffer]);
  } catch (error) {
    self.postMessage({
      delegate,
      error: `Couldn’t ${stage}: ${error instanceof Error ? error.message : error}`,
    } satisfies SpeechMessage);
  }
};
