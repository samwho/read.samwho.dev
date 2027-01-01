import * as ort from "./vendor/pdf/ort.wasm.min.mjs";

import { layoutSize } from "../layout.ts";
import type { LayoutResult } from "../pdf.ts";

ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);
ort.env.wasm.wasmPaths = new URL("./vendor/pdf/", import.meta.url).href;
declare const self: DedicatedWorkerGlobalScope;
let session: ort.InferenceSession | undefined;

// PP-DocLayoutV3 takes an 800-square RGB image, channel first. Request boxes
// in that same space so text and detections use one coordinate system.
self.onmessage = async ({ data }: MessageEvent<Uint8ClampedArray>) => {
  try {
    session ??= await ort.InferenceSession.create("./vendor/pdf/layout.onnx");
    const pixels = layoutSize * layoutSize;
    const rgb = new Float32Array(3 * pixels);
    for (let i = 0; i < pixels; i++) {
      for (let c = 0; c < 3; c++) rgb[c * pixels + i] = data[4 * i + c] / 255;
    }
    const result = await session.run(
      {
        image: new ort.Tensor("float32", rgb, [1, 3, layoutSize, layoutSize]),
        im_shape: new ort.Tensor("float32", [layoutSize, layoutSize], [1, 2]),
        scale_factor: new ort.Tensor("float32", [1, 1], [1, 2]),
      },
      ["fetch_name_0"],
    );
    const boxes = result.fetch_name_0.data;
    if (!(boxes instanceof Float32Array)) throw new Error("Invalid layout model output");
    self.postMessage({ boxes } satisfies LayoutResult);
  } catch (error) {
    console.error(error);
    self.postMessage({ error: "Couldn’t run the PDF layout model on this device." });
  }
};
