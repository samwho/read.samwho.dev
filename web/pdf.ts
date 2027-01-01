import type { PDFPageProxy } from "pdfjs-dist";
import type { LayoutResult, Report } from "./types.ts";

interface Run {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

// PP-DocLayoutV3: abstract, document title, paragraph title, text, vertical text.
const prose = new Set([0, 6, 17, 22, 23]);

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

function paragraph(runs: Run[]) {
  runs.sort((a, b) => a.y - b.y);
  const lines: Run[][] = [];
  for (const run of runs) {
    const line = lines.at(-1);
    if (!line || run.y - line[0].y > run.h * 0.5) lines.push([run]);
    else line.push(run);
  }
  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      let text = "",
        end = -Infinity;
      for (const run of line) {
        if (run.x - end > run.h * 0.15) text += " ";
        text += run.text;
        end = run.x + run.w;
      }
      return text.trim();
    })
    .join("\n")
    .replace(/(\p{L})[-\u00ad]\n(?=\p{Ll})/gu, "$1")
    .replace(/\s+/g, " ");
}

export function pageBlocks(boxes: Float32Array, runs: Run[]) {
  const blocks = [];
  let detected = false;
  for (let i = 0; i < boxes.length; i += 7) {
    const [type, score, left, top, right, bottom, order] = boxes.subarray(i, i + 7);
    if (score < 0.4) continue;
    detected = true;
    if (prose.has(type)) blocks.push({ type, left, top, right, bottom, order, runs: [] as Run[] });
  }
  // A sparse page may have no confident detections at all. Preserve its
  // embedded text, but don't undo an explicit table/figure exclusion.
  if (!detected && runs.length) return [{ type: 22, text: paragraph(runs) }];
  // Detections arrive in confidence order. Assign each text run only once,
  // even when a heading and its containing section overlap.
  for (const run of runs) {
    const x = run.x + run.w / 2;
    const block = blocks.find(
      (b) => x >= b.left - 2 && x <= b.right + 2 && run.y >= b.top - 2 && run.y <= b.bottom + 2,
    );
    block?.runs.push(run);
  }
  return blocks
    .filter((b) => b.runs.length)
    .sort((a, b) => a.order - b.order)
    .map((b) => ({ type: b.type, text: paragraph(b.runs) }));
}

async function readPage(page: PDFPageProxy, worker: Worker, canvas: HTMLCanvasElement) {
  const viewport = page.getViewport({ scale: 1 });
  const sx = 800 / viewport.width,
    sy = 800 / viewport.height;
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
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, 800, 800).data;
  return pageBlocks(await analyse(worker, pixels), runs);
}

export async function extractPdf(bytes: Uint8Array<ArrayBuffer>, report: Report) {
  report("Opening PDF…");
  const pdfjs = await import("./vendor/pdf/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "./vendor/pdf/pdf.worker.min.mjs";
  const task = pdfjs.getDocument({ data: bytes, isEvalSupported: false, maxImageSize: 16000000 });
  const worker = new Worker("./layout.js", { type: "module" });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 800;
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
      if (text.length > 100000) throw new Error("Please keep articles under 100,000 characters.");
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
