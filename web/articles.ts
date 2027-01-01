import { extractPdf } from "./pdf.ts";

import type {
  Article,
  ExtractedArticle,
  ExtractRequest,
  ExtractResult,
  Passage,
  Report,
} from "./types.ts";

type PreparePdf = () => void | Promise<void>;
const offline = () => navigator.onLine === false;
const limit = 100 * 1024 * 1024;
const tooLarge = "Document is larger than 100 MiB.";
const unsupported = "This link isn’t an HTML page or PDF.";

async function loadUrl(url: string, report: Report) {
  // Infer HTTPS only for a bare domain, not relative paths or other schemes.
  const address = url.replace(/^\/\//, "");
  if (/^[^/:?#\s]+\.[^/:?#\s]+/.test(address)) url = "https://" + address;
  if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) {
    throw new Error("Enter a valid URL, like samwho.dev/memory-allocation.");
  }
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
    throw new Error("Use a public HTTP or HTTPS link without credentials.");
  const offlineMessage = "Links need a connection. Open a file or paste text to read offline.";
  if (offline()) throw new Error(offlineMessage);
  target.hash = "";
  report("Fetching the article in your browser…");
  let response;
  let relay = false;
  try {
    response = await fetch(target, {
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: AbortSignal.timeout(180000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Article unavailable");
    }
  } catch {
    if (offline()) throw new Error(offlineMessage);
    response = await fetchArticle(target, report);
    relay = true;
  }
  const page = !relay && response.url ? new URL(response.url) : target;
  return { document: response, page, relay, fallbackTitle: target.hostname };
}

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

function publicLink(target: URL) {
  const name = target.hostname.replace(/\.+$/, "");
  const local = !name.includes(".") || /\.(localhost|local|internal)$|^[\d.]+$/.test(name);
  return !local && !target.port && target.href.length <= 4096;
}

// Unlike the editable URL field, a shared link can trigger a fetch without
// a click. Accept only one complete, public HTTP(S) article URL.
export function sharedLink(hash: string) {
  const params = new URLSearchParams(hash.slice(1));
  return validateSharedUrl(params.size === 1 ? params.get("url") : null);
}

function validateSharedUrl(raw: string | null) {
  if (raw && /^https?:\/\/\S+$/i.test(raw) && URL.canParse(raw)) {
    const target = new URL(raw);
    target.hash = "";
    if (!target.username && !target.password && publicLink(target)) return target.href;
  }
  throw new Error("Share a single public HTTP or HTTPS article link.");
}

// Android often puts a shared URL in the text field. Only promote a
// standalone link; prose containing links must stay local like pasted text.
export function sharedInput(hash: string) {
  if (hash.startsWith("#url=")) return { url: sharedLink(hash), text: "" };
  const params = new URLSearchParams(hash.slice(1));
  const text = params.get("text")?.trim();
  if (params.get("share-error") === "length" || (text?.length ?? 0) > 100000)
    throw new Error("Please keep articles under 100,000 characters.");
  if (params.size !== 1 || !text) throw new Error("Share an article link or some text.");
  if (/^https?:\/\/\S+$/i.test(text)) return { url: validateSharedUrl(text), text: "" };
  return { url: "", text };
}

async function fetchArticle(target: URL, report: Report) {
  // Only a standalone URL can reach here. Never put it in a query string,
  // follow a redirect with the POST body, or forward the browser's cookies.
  if (publicLink(target)) {
    report("Fetching the article via the reader server…");
    const response = await fetch("./article", {
      method: "POST",
      mode: "same-origin",
      credentials: "omit",
      referrerPolicy: "same-origin",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: target.href }),
      cache: "no-store",
      signal: AbortSignal.timeout(180000),
    }).catch(() => null);
    if (response?.status === 429)
      throw new Error("The reader is busy. Wait a minute or paste the text instead.");
    if (response?.status === 413) throw new Error(tooLarge);
    if (response?.status === 415) throw new Error(unsupported);
    if (response?.ok) return response;
  }
  throw new Error(
    `Couldn’t read ${target.hostname}. Copy the article text and paste it here instead.`,
  );
}

export async function readDocument(input: Response | File) {
  const local = input instanceof File;
  const body = local ? input.stream() : input.body;
  const invalid = local ? "Choose an HTML or PDF file." : unsupported;
  if (!body) throw new Error(invalid);
  const size = local ? input.size : Number(input.headers.get("content-length"));
  if (size > limit) {
    await body.cancel();
    throw new Error(tooLarge);
  }
  const type = local ? input.type : input.headers.get("content-type");
  const mime = type?.split(";")[0].trim().toLowerCase();
  const html =
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    (local ? /\.x?html?$/i.test(input.name) : input.headers.get("x-article-type") === "html");
  // Check the signature even for extensionless or mislabelled downloads.
  const signature = new TextEncoder().encode("%PDF-");
  let length = 0,
    pdf = true;
  const checked = body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        if (length + chunk.length > limit) throw new Error(tooLarge);
        for (let i = 0; length + i < signature.length && i < chunk.length; i++)
          if (chunk[i] !== signature[length + i]) pdf = false;
        // Stop early, but report the type error below: Response.arrayBuffer()
        // can replace stream errors with a generic TypeError.
        if (!pdf && !html) return controller.terminate();
        length += chunk.length;
        controller.enqueue(chunk);
      },
    }),
  );
  let bytes;
  try {
    bytes = new Uint8Array(await new Response(checked).arrayBuffer());
  } catch (error) {
    if (error instanceof Error && error.message === tooLarge) throw error;
    if (local) throw new Error("Couldn’t read the file. Choose it again.", { cause: error });
    throw new Error("Download interrupted or larger than 100 MiB. Try again.", { cause: error });
  }
  pdf &&= length >= signature.length;
  if (!pdf && !html) throw new Error(invalid);
  return { bytes, pdf };
}

function parse(bytes: Uint8Array<ArrayBuffer>, url?: string) {
  const worker = new Worker("./extract.js", { type: "module" });
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<ExtractedArticle>((resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("Extraction timed out. Paste the text instead.")),
      20000,
    );
    worker.onmessage = ({ data }: MessageEvent<ExtractResult>) =>
      "error" in data ? reject(new Error(data.error)) : resolve(data);
    worker.onerror = () =>
      reject(new Error("The offline extractor could not start. Reconnect and reload."));
    worker.postMessage({ bytes, url } satisfies ExtractRequest, [bytes.buffer]);
  }).finally(() => {
    clearTimeout(timer);
    worker.terminate();
  });
}

export async function importArticle(
  { url = "", file, text = "" }: { url?: string; file?: File; text?: string },
  report: Report = () => {},
  preparePdf: PreparePdf = () => {},
): Promise<Article> {
  url = url.trim();
  text = text.trim();
  if (!url && !file && !text)
    throw new Error("Enter an article URL, choose an HTML or PDF file, or paste some text.");
  if ([url, file, text].filter(Boolean).length > 1)
    throw new Error("Choose one: an article URL, a file, or pasted text.");
  if (text.length > 100000) throw new Error("Please keep articles under 100,000 characters.");

  const article: Article = { title: "", text };
  if (file || url) {
    if (file) report("Reading the file…");
    const source = file
      ? {
          document: file,
          page: undefined,
          fallbackTitle: file.name.replace(/\.(?:x?html?|pdf)$/i, ""),
        }
      : await loadUrl(url, report);
    const { bytes, pdf } = await readDocument(source.document);
    let result: ExtractedArticle;
    if (pdf) {
      await preparePdf();
      result = await extractPdf(bytes, report);
    } else {
      report("Extracting the article text…");
      result = await parse(bytes, source.page?.href);
    }
    article.title = (result.title?.trim() || source.fallbackTitle).slice(0, 250);
    article.author = result.author?.trim().slice(0, 250);
    if (source.page) {
      article.hostname = source.page.hostname;
      article.icons = { urls: siteIcons(source.page, result.icons), relay: source.relay };
    }
    article.text = result.text;
  }
  article.text = article.text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
  if (!/[\p{L}\p{N}]/u.test(article.text))
    throw new Error("No readable text found. Try pasting the article.");
  if (article.text.length > 100000) throw new Error("Please keep articles under 100,000 characters.");
  return article;
}

// Leave headroom below Phonon's 240-token ceiling: very long utterances
// can hit its independent audio-frame limit, especially at a slow cadence.
export const passageLimit = 160;

export function passages(
  text: string,
  tokenizer: { encode(text: string): { length: number } },
): Passage[] {
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
  const out = [];
  for (const [paragraph, p] of text.split("\n\n").entries()) {
    const ends = Array.from(sentences.segment(p), ({ index, segment }) => index + segment.length);
    const fits = (piece: string) => tokenizer.encode(piece.trim()).length <= passageLimit;
    let start = 0,
      sentence = 0,
      wordSentence = 0;
    while (start < p.length) {
      // Grow a bounded prefix first: never repeatedly tokenize the entire
      // remaining article, even for input with no spaces or punctuation.
      let length = 256;
      while (start + length < p.length && fits(p.slice(start, start + length))) length *= 2;
      const prefix = p.slice(start, start + length);
      let end = start + prefix.length;
      if (!fits(prefix)) {
        const chars = Array.from(prefix);
        let low = 1,
          high = chars.length;
        while (low + 1 < high) {
          const mid = (low + high) >> 1;
          if (fits(chars.slice(0, mid).join(""))) low = mid;
          else high = mid;
        }
        end = start + chars.slice(0, low).join("").length;
      }
      if (end < p.length) {
        while (ends[sentence] <= end) sentence++;
        const boundary = ends[sentence - 1];
        const segment = p.slice(start, end);
        const clause = Math.max(
          ...[", ", "; ", ": ", " — "].map((mark) => segment.lastIndexOf(mark)),
        );
        const word = segment.lastIndexOf(" ");
        const cut =
          boundary > start
            ? boundary
            : clause > segment.length / 3
              ? start + clause + 1
              : word > 0
                ? start + word
                : end;
        // A different ending can change the final SentencePiece token.
        if (cut < end && fits(p.slice(start, cut))) end = cut;
      }
      const piece = p.slice(start, end).trimEnd();
      // Sentence boundaries belong to the paragraph, not the audio clips.
      const words = Array.from(piece.matchAll(/\S+/gu), (m) => {
        const position = start + m.index;
        while (ends[wordSentence] <= position) wordSentence++;
        return { value: m[0], start: position, sentence: wordSentence };
      });
      if (/[\p{L}\p{N}]/u.test(piece)) out.push({ paragraph, words, text: piece });
      start = end;
      while (start < p.length && /\s/u.test(p[start])) start++;
    }
  }
  return out;
}
