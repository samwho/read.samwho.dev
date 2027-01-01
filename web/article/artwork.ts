import type { Article } from "../types.ts";
import { relayRequest } from "./source.ts";
import { publicLink } from "./validate.ts";

// Never follow arbitrary third-party artwork links or forward the article's
// query string to a favicon service. Prefer an Apple touch icon if provided.
export function siteIcons(page: URL, links: string[] = []) {
  if (!publicLink(page) || !/^https?:$/.test(page.protocol)) return [];
  const urls = new Set<string>();
  for (const link of links) {
    if (!link.trim() || /^[?#]/.test(link) || !URL.canParse(link, page)) continue;
    const icon = new URL(link, page);
    if (icon.origin !== page.origin || icon.username || icon.password || !publicLink(icon))
      continue;
    icon.hash = "";
    urls.add(icon.href);
    if (urls.size === 2) break;
  }
  urls.add(new URL("/favicon.ico", page).href);
  return [...urls];
}

const limit = 512 * 1024;

// Keep the same privacy boundary as the article. A browser-only import
// never sends even the site's hostname to the reader server for artwork.
async function icon(url: string, relay: boolean, signal: AbortSignal) {
  const response = relay
    ? await relayRequest(url, signal, true)
    : await fetch(url, {
        mode: "cors",
        referrerPolicy: "no-referrer",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal,
      });
  const type = response.headers
    .get(relay ? "x-article-type" : "content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (
    !response.ok ||
    !response.body ||
    !type?.startsWith("image/") ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }

  // Decode as an image only, never insert source markup. Give the OS a
  // square local PNG even when the source is an ICO, SVG or a tiny bitmap.
  const image = new Image();
  const src = URL.createObjectURL(new Blob(chunks, { type }));
  try {
    image.src = src;
    await image.decode();
    const { naturalWidth: w, naturalHeight: h } = image;
    if (signal.aborted || !w || !h || Math.max(w, h) > 4096) return;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 512;
    const scale = 512 / Math.max(w, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(image, (512 - w * scale) / 2, (512 - h * scale) / 2, w * scale, h * scale);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(src);
  }
}

export async function loadArtwork(
  { urls, relay }: NonNullable<Article["icons"]>,
  signal: AbortSignal,
) {
  for (const url of urls) {
    if (signal.aborted) return;
    try {
      const src = await icon(url, relay, AbortSignal.any([signal, AbortSignal.timeout(3500)]));
      if (src) return src;
    } catch {
      // Missing, blocked or invalid icon. Try the next candidate, then use the app icon.
    }
  }
}
