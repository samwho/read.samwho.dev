import init, { extract } from "./vendor/extractor/article.js";

// Parse untrusted documents in an isolated worker. No browser DOM, scripts,
// subresource requests or user-supplied markup on the reader's origin.
self.onmessage = async ({ data: { bytes, url } }) => {
  try {
    await init();
    self.postMessage(JSON.parse(extract(new TextDecoder().decode(bytes), url)));
  } catch {
    self.postMessage({ error: "Could not extract this page. Try pasting its text." });
  }
};
