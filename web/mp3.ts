import { restoreClip } from "./clips.ts";
import { Mp3Encoder } from "@breezystack/lamejs";

import type { EncodeRequest, EncodeResult } from "./types.ts";
declare const self: DedicatedWorkerGlobalScope;

// One continuous mono stream: flushing between passages would insert padding.
const encoder = new Mp3Encoder(1, 24000, 64);
let work = Promise.resolve();

async function append({ blob, last }: EncodeRequest) {
  // The player writes a fixed 44-byte WAV header followed by 24 kHz PCM16.
  const chunks: BlobPart[] = [];
  const wav = await restoreClip(blob);
  const pcm = new Int16Array(await wav.slice(44).arrayBuffer());
  for (let i = 0; i < pcm.length; i += 1152) {
    const chunk = encoder.encodeBuffer(pcm.subarray(i, i + 1152));
    if (chunk.length) chunks.push(chunk as Uint8Array<ArrayBuffer>);
  }
  if (last) chunks.push(encoder.flush() as Uint8Array<ArrayBuffer>);
  const bytes = await new Blob(chunks).arrayBuffer();
  self.postMessage({ bytes, last } satisfies EncodeResult, [bytes]);
}

// Several clips can arrive together on retry. Serialize the blob reads.
self.onmessage = ({ data }: MessageEvent<EncodeRequest>) => {
  work = work
    .then(() => append(data))
    .catch((error) => {
      self.postMessage({ error: String(error) } satisfies EncodeResult);
      self.close();
    });
};
