import init, { extract } from "./vendor/extractor/article.js";

import type { ExtractRequest, ExtractedArticle } from "../import.ts";

declare const self: DedicatedWorkerGlobalScope;

// Parse untrusted documents in an isolated worker. No browser DOM, scripts,
// subresource requests or user-supplied markup on the reader's origin.
self.onmessage = async ({ data: { bytes, url } }: MessageEvent<ExtractRequest>) => {
  try {
    await init();
    const article: ExtractedArticle = JSON.parse(extract(new TextDecoder().decode(bytes), url));
    self.postMessage(article);
  } catch {
    self.postMessage({ error: "Could not extract this page. Try pasting its text." });
  }
};
