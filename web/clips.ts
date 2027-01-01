// Compress the player's exact PCM16 WAV, never the floating-point model
// output. Store low and high bytes of successive differences separately:
// the high bytes of neighboring speech samples are highly predictable.
const packed = "application/x-reader-delta-gzip";
const header = 44;
export async function compressClip(blob: Blob) {
  if (
    typeof CompressionStream !== "function" ||
    typeof DecompressionStream !== "function" ||
    blob.size < 4096
  )
    return blob;
  const input = await blob.arrayBuffer();
  const pcm = new Int16Array(input, header);
  const bytes = new Uint8Array(input.byteLength);
  bytes.set(new Uint8Array(input, 0, header));
  for (let i = 0, previous = 0; i < pcm.length; i++) {
    const delta = pcm[i] - previous;
    previous = pcm[i];
    bytes[header + i] = delta;
    bytes[header + pcm.length + i] = delta >> 8;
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
  const bytes = new Uint8Array(input, header);
  const pcm = new Int16Array(bytes.length / 2);
  for (let i = 0, previous = 0; i < pcm.length; i++) {
    pcm[i] = previous + bytes[i] + (bytes[pcm.length + i] << 8);
    previous = pcm[i];
  }
  return new Blob([new Uint8Array(input, 0, header), pcm], { type: "audio/wav" });
}
