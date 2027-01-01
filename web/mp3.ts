import { restoreClip } from "./clips.ts";
import { Mp3Encoder } from "@breezystack/lamejs";

import type { EncodeRequest, EncodeResult } from "./types.ts";
declare const self: DedicatedWorkerGlobalScope;

// One continuous mono stream: flushing between passages would insert padding.
const encoder = new Mp3Encoder(1, 24000, 64);
const chunks: BlobPart[] = [];
let work = Promise.resolve();

async function append({ blob, last, stream }: EncodeRequest) {
  const first = chunks.length;
  // The player writes a fixed 44-byte WAV header followed by 24 kHz PCM16.
  const wav = await restoreClip(blob);
  const pcm = new Int16Array(await wav.slice(44).arrayBuffer());
  for (let i = 0; i < pcm.length; i += 1152) {
    const chunk = encoder.encodeBuffer(pcm.subarray(i, i + 1152));
    if (chunk.length) chunks.push(chunk as Uint8Array<ArrayBuffer>);
  }
  if (last) chunks.push(encoder.flush() as Uint8Array<ArrayBuffer>);
  if (stream && chunks.length > first) {
    const bytes = await new Blob(chunks.slice(first)).arrayBuffer();
    self.postMessage({ bytes } satisfies EncodeResult, [bytes]);
  }
  if (last) self.postMessage(new Blob(chunks, { type: "audio/mpeg" }));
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
