import { Phonon } from "./vendor/audio/phonon.js";

let engine;
let delegate = "CPU";
self.onmessage = async ({ data: { voiceId, text, cpuOnly, settings } }) => {
  let stage = "load Phonon";
  try {
    if (!engine) {
      const adapter = !cpuOnly && (await navigator.gpu?.requestAdapter().catch(() => null));
      if (adapter && !adapter.info?.isFallbackAdapter) delegate = "GPU";
      engine = await Phonon.load({
        backend: delegate === "GPU" ? "webgpu" : "cpu",
        threads: self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1,
      });
    }
    stage = "generate speech";
    self.postMessage({ generating: true, delegate, backend: engine.backend });
    const {
      audio: pcm,
      sampleRate,
      words,
    } = await engine.speak(text, { voice: voiceId, ...settings });
    if (!pcm.length || sampleRate !== 24000) throw new Error("Invalid speech audio.");
    const wordTimestamps = words.map(({ text, start }) => ({ text, start }));
    self.postMessage({ pcm, wordTimestamps }, [pcm.buffer]);
  } catch (error) {
    self.postMessage({ delegate, error: `Couldn’t ${stage}: ${error.message || error}` });
  }
};
