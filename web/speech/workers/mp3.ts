import { restoreClip } from "../clips.ts";
import { Mp3Encoder } from "@breezystack/lamejs";

import { sampleRate } from "../../types.ts";
import type { EncodeRequest, EncodeResult } from "../messages.ts";
declare const self: DedicatedWorkerGlobalScope;

// One continuous mono stream: flushing between passages would insert padding.
const encoder = new Mp3Encoder(1, sampleRate, 64);
let work = Promise.resolve();

async function append({ blob, last }: EncodeRequest) {
  const chunks: BlobPart[] = [];
  const clip = await restoreClip(blob);
  const pcm = new Int16Array(await clip.arrayBuffer());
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
