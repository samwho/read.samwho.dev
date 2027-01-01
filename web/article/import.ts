import type { Article, Report, WorkerResult } from "../types.ts";
import { siteIcons } from "./artwork.ts";
import { extractPdf } from "./pdf.ts";
import { loadUrl, readDocument } from "./source.ts";
import { checkLength } from "./validate.ts";

// HTML extraction can return a null title. The importer normalises it before rendering.
export interface ExtractedArticle {
  title?: string | null;
  author?: string | null;
  icons?: string[];
  text: string;
}

export type ExtractRequest = { bytes: Uint8Array<ArrayBuffer>; url?: string };
type ExtractResult = WorkerResult<ExtractedArticle>;

function extractHtml(bytes: Uint8Array<ArrayBuffer>, url?: string) {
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
  preparePdf: () => void | Promise<void> = () => {},
): Promise<Article> {
  url = url.trim();
  text = text.trim();
  if (!url && !file && !text)
    throw new Error("Enter an article URL, choose an HTML or PDF file, or paste some text.");
  if ([url, file, text].filter(Boolean).length > 1)
    throw new Error("Choose one: an article URL, a file, or pasted text.");
  checkLength(text.length);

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
      result = await extractHtml(bytes, source.page?.href);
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
  checkLength(article.text.length);
  return article;
}
