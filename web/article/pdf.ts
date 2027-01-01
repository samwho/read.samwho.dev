import type { PDFPageProxy } from "pdfjs-dist";
import type { Report, WorkerResult } from "../types.ts";
import { checkLength } from "./validate.ts";
import { layoutSize, pageBlocks } from "./layout.ts";

export type LayoutResult = WorkerResult<{ boxes: Float32Array }>;

function analyse(worker: Worker, pixels: Uint8ClampedArray) {
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<Float32Array>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error("PDF layout analysis timed out.")), 90000);
    worker.onerror = () => reject(new Error("Couldn’t start the PDF layout worker."));
    worker.onmessage = ({ data }: MessageEvent<LayoutResult>) =>
      "error" in data ? reject(new Error(data.error)) : resolve(data.boxes);
    worker.postMessage(pixels, [pixels.buffer]);
  }).finally(() => clearTimeout(timer));
}

async function readPage(page: PDFPageProxy, worker: Worker, canvas: HTMLCanvasElement) {
  const viewport = page.getViewport({ scale: 1 });
  const sx = layoutSize / viewport.width,
    sy = layoutSize / viewport.height;
  const { items } = await page.getTextContent();
  const runs = [];
  for (const item of items) {
    if (!("str" in item) || !item.str.trim()) continue;
    const [x, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
    const h = item.height * sy;
    runs.push({ text: item.str, x: x * sx, y: baseline * sy - h * 0.35, w: item.width * sx, h });
  }
  if (!runs.length) return null;
  await page.render({ canvas, viewport, transform: [sx, 0, 0, sy, 0, 0] }).promise;
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, layoutSize, layoutSize).data;
  return pageBlocks(await analyse(worker, pixels), runs);
}

export async function extractPdf(bytes: Uint8Array<ArrayBuffer>, report: Report) {
  report("Opening PDF…");
  const pdfjs = await import("./vendor/pdf/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "./vendor/pdf/pdf.worker.min.mjs";
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, maxImageSize: 16000000 });
  const worker = new Worker("./layout.js", { type: "module" });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = layoutSize;
  try {
    const pdf = await task.promise.catch((error) => {
      if (error.name === "PasswordException")
        throw new Error("Password-protected PDFs aren’t supported.");
      throw new Error("Couldn’t open this PDF.", { cause: error });
    });
    const { info } = (await pdf.getMetadata()) as { info: { Title?: string; Author?: string } };
    let title = info.Title?.trim(),
      text = "",
      hasText = false;
    for (let i = 1; i <= pdf.numPages; i++) {
      report(`Reading PDF page ${i} of ${pdf.numPages}…`);
      const page = await pdf.getPage(i);
      const blocks = await readPage(page, worker, canvas);
      page.cleanup();
      if (!blocks) continue;
      hasText = true;
      for (const [index, block] of blocks.entries()) {
        if (i === 1 && block.type === 6) {
          title = block.text;
          continue;
        }
        if (
          !index &&
          block.type === 22 &&
          /^\p{Ll}/u.test(block.text) &&
          /[\p{L},-]$/u.test(text)
        ) {
          text = text.endsWith("-") ? text.slice(0, -1) : text + " ";
        } else if (text) text += "\n\n";
        text += block.text;
      }
      checkLength(text.length);
    }
    if (!hasText)
      throw new Error("No embedded text found. Scanned PDFs need OCR and aren’t supported.");
    if (!text)
      throw new Error("No readable prose found in this PDF. Try pasting the text instead.");
    return { title, author: info.Author, text };
  } finally {
    worker.terminate();
    await task.destroy();
  }
}
