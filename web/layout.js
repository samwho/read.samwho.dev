import * as ort from "./vendor/pdf/ort.wasm.min.mjs";

ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);
ort.env.wasm.wasmPaths = new URL("./vendor/pdf/", import.meta.url).href;
let session;

// PP-DocLayoutV3 takes an 800-square RGB image, channel first. Request boxes
// in that same space so text and detections use one coordinate system.
self.onmessage = async ({ data }) => {
  try {
    session ??= await ort.InferenceSession.create("./vendor/pdf/layout.onnx");
    const pixels = 800 * 800;
    const rgb = new Float32Array(3 * pixels);
    for (let i = 0; i < pixels; i++) {
      for (let c = 0; c < 3; c++) rgb[c * pixels + i] = data[4 * i + c] / 255;
    }
    const result = await session.run(
      {
        image: new ort.Tensor("float32", rgb, [1, 3, 800, 800]),
        im_shape: new ort.Tensor("float32", [800, 800], [1, 2]),
        scale_factor: new ort.Tensor("float32", [1, 1], [1, 2]),
      },
      ["fetch_name_0"],
    );
    self.postMessage({ boxes: result.fetch_name_0.data });
  } catch (error) {
    console.error(error);
    self.postMessage({ error: "Couldn’t run the PDF layout model on this device." });
  }
};
