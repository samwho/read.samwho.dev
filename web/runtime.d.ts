declare module "*.svg" {
  const markup: string;
  export default markup;
}

// Runtime imports are served from the reader's verified offline packs.
declare module "*/vendor/audio/phonon.js" {
  export const Phonon: typeof import("../vendor/phonon/index").Phonon;
}
declare module "*/vendor/extractor/article.js" {
  export default function init(): Promise<unknown>;
  export function extract(html: string, url?: string): string;
}
declare module "*/vendor/pdf/pdf.min.mjs" {
  export const getDocument: typeof import("pdfjs-dist").getDocument;
  export const GlobalWorkerOptions: typeof import("pdfjs-dist").GlobalWorkerOptions;
}
declare module "*/vendor/pdf/ort.wasm.min.mjs" {
  export * from "onnxruntime-web";
}
