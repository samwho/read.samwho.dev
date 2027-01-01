import type { Report } from "../types.ts";
import { articleUrl, publicLink } from "./validate.ts";

const offline = () => navigator.onLine === false;
const limit = 100 * 1024 * 1024;
const tooLarge = "Document is larger than 100 MiB.";
const unsupported = "This link isn’t an HTML page or PDF.";

const offlineMessage = "Links need a connection. Open a file or paste text to read offline.";

// The relay only accepts same-origin JSON. Never forward cookies, follow
// redirects with the POST body, or put the requested URL in a query string.
export function relayRequest(url: string, signal: AbortSignal, icon = false) {
  return fetch("./article", {
    method: "POST",
    mode: "same-origin",
    credentials: "omit",
    referrerPolicy: "same-origin",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(icon ? { url, icon } : { url }),
    cache: "no-store",
    signal,
  });
}

export async function loadUrl(url: string, report: Report) {
  const target = articleUrl(url);
  if (offline()) throw new Error(offlineMessage);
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
    response = await viaRelay(target, report);
    relay = true;
  }
  const page = !relay && response.url ? new URL(response.url) : target;
  return { document: response, page, relay, fallbackTitle: target.hostname };
}

async function viaRelay(target: URL, report: Report) {
  if (publicLink(target)) {
    report("Fetching the article via the reader server…");
    const response = await relayRequest(target.href, AbortSignal.timeout(180000)).catch(() => null);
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
