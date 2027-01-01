// Only the MP3 encoder consumes these clips. Keep the exact mono PCM16
// samples for retries, without wrapping each passage in a WAV file.
export function encodeClip(samples: Float32Array) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
  }
  return new Blob([pcm]);
}

// Store low and high bytes of successive differences separately: the
// high bytes of neighboring speech samples are highly predictable.
const packed = "application/x-reader-delta-gzip";

export async function compressClip(blob: Blob) {
  if (
    typeof CompressionStream !== "function" ||
    typeof DecompressionStream !== "function" ||
    blob.size < 4096
  )
    return blob;
  const pcm = new Int16Array(await blob.arrayBuffer());
  const bytes = new Uint8Array(pcm.byteLength);
  for (let i = 0, previous = 0; i < pcm.length; i++) {
    const delta = pcm[i] - previous;
    previous = pcm[i];
    bytes[i] = delta;
    bytes[pcm.length + i] = delta >> 8;
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  const result = await new Response(stream).blob();
  return result.size < blob.size ? result.slice(0, result.size, packed) : blob;
}

export async function restoreClip(blob: Blob) {
  if (blob.type !== packed) return blob;
  const input = await new Response(
    blob.stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  const bytes = new Uint8Array(input);
  const pcm = new Int16Array(bytes.length / 2);
  for (let i = 0, previous = 0; i < pcm.length; i++) {
    pcm[i] = previous + bytes[i] + (bytes[pcm.length + i] << 8);
    previous = pcm[i];
  }
  return new Blob([pcm]);
}
