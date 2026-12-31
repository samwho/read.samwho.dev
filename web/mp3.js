import { restoreClip } from "./clips.js";
import { Mp3Encoder } from "@breezystack/lamejs";

// One continuous mono stream: flushing between passages would insert padding.
const encoder = new Mp3Encoder(1, 24000, 64);
const chunks = [];
let work = Promise.resolve();

async function append({ blob, last }) {
  // The player writes a fixed 44-byte WAV header followed by 24 kHz PCM16.
  const wav = await restoreClip(blob);
  const pcm = new Int16Array(await wav.slice(44).arrayBuffer());
  for (let i = 0; i < pcm.length; i += 1152) {
    const chunk = encoder.encodeBuffer(pcm.subarray(i, i + 1152));
    if (chunk.length) chunks.push(chunk);
  }
  if (last) {
    chunks.push(encoder.flush());
    self.postMessage(new Blob(chunks, { type: "audio/mpeg" }));
  }
}

// Several clips can arrive together after a seek. Serialize the blob reads.
self.onmessage = ({ data }) => {
  work = work
    .then(() => append(data))
    .catch((error) => {
      self.postMessage({ error: String(error) });
      self.close();
    });
};
