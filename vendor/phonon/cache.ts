// Modified for read.samwho.dev: Read only files verified by the reader’s offline installer.
// Reader adapter: only read assets verified by the installer. Resolve the
// upstream filenames against the service worker's offline pack, not the Hub.
export async function cached(source: string) {
  const name = new URL(source).pathname.split("/").pop();
  const response = await fetch(new URL("../phonon/" + name, import.meta.url));
  if (!response.ok) throw new Error("Missing offline Phonon asset: " + name);
  return response.arrayBuffer();
}

export async function fetchCached(source: string, _progress?: (percent: number) => void) {
  return { buffer: await cached(source), stored: Promise.resolve() };
}

