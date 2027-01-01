# Third-party software and models

The reader's code, the libraries it ships and the models it downloads have different licences. `bun run build` writes the notices and licence texts for the browser build to `public/third-party.txt`. Serve that file alongside the app. You can also open it from the homepage.

## Speech and voices

- Gradium's [Phonon 40M Multilingual](https://huggingface.co/gradium/phonon-40m-multilingual) **weights and tokenizer are for noncommercial use only** under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). [Blixt's conversion](https://huggingface.co/blixt/phonon-40m-webgpu) quantises the large matrices to INT8 and repacks the tensors. The reader uses that conversion without further changes. A different licence for the app doesn't change those terms.
- Gradium's [voice catalogue and voice files](https://huggingface.co/gradium/phonon-voices) are Apache-2.0. The browser downloads these and the model files from Hugging Face. `models.json` contains URLs, sizes and hashes, not weights.
- [Blixt's browser runtime](https://github.com/blixt/phonon/tree/592d1985b76096c8244cc4cc0107d336bc78ad4d/phonon-31m) is Apache-2.0. `vendor/phonon/` contains the shared engine, its CPU WebAssembly kernels and a subset of the 40M model registry. See [local changes](vendor/phonon/README.md), [licence](vendor/phonon/LICENSE) and [notice](vendor/phonon/NOTICE).

## MP3 encoding

The reader uses [LAME](https://lame.sourceforge.net/) via Alex Zhukov's lamejs and the `@breezystack/lamejs` 1.2.7 fork, distributed under [LGPL-3.0](licenses/lamejs-LGPL-3.0.txt). That file includes GPL-3.0. The encoder is a separate, unmodified ES module, `lamejs.js`. You may replace it with a compatible version and reverse engineer the combined work to debug your changes.

[Corresponding source and build scripts for 1.2.7](https://github.com/shijinyu/lamejs/tree/1fb0ef5fa177413107e2e107d054a9b994e3f79c). To replace the encoder, build that checkout with `pnpm install --frozen-lockfile` and `pnpm run build`. Copy `dist/lamejs.js` over `node_modules/@breezystack/lamejs/dist/lamejs.js` in the reader checkout, then run `bun run build` to update the offline file hashes. Keep the source for the version you serve available to recipients.

## HTML and PDF extraction

- The Rust extractor is compiled to WebAssembly. The generated notices list its Cargo dependencies with links to the exact source archives on crates.io. The MPL-2.0 files from cssparser, cssparser-macros, dtoa-short and selectors are unmodified. Their source is available under the MPL at those links. See also the [Rust standard library](https://github.com/rust-lang/rust/tree/master/library) and its [MIT licence](licenses/rust-MIT.txt).
- Mozilla's [PDF.js](https://github.com/mozilla/pdf.js) is Apache-2.0. [ONNX Runtime Web 1.24.3](https://github.com/microsoft/onnxruntime/tree/v1.24.3) is [MIT](licenses/onnxruntime-MIT.txt) with [additional notices](licenses/onnxruntime-ThirdPartyNotices.txt).
- PaddlePaddle's [PP-DocLayoutV3 ONNX model](https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_onnx) is Apache-2.0. It's downloaded separately for PDFs.

## Interface

- The controls are adapted from [samwho.dev](https://github.com/samwho/visualisations) ([MIT](licenses/visualisations-MIT.txt)) and use [Lit](https://lit.dev/) (BSD-3-Clause). The cropped `arrow_2_circlepath.svg` comes from [Framework7 Icons](https://github.com/framework7io/framework7-icons) ([MIT](licenses/framework7-icons-MIT.txt)).
- The download estimate uses the approach in [hls.js’s bandwidth estimator](https://github.com/video-dev/hls.js/blob/master/src/utils/ewma-bandwidth-estimator.ts) ([notice](licenses/hls.js.txt), Apache-2.0).

## Build tools

The [wasm-pack installer patch](patches/wasm-pack@0.15.2.patch) adapts the Node.js launcher from [wasm-pack 0.15.2](https://github.com/wasm-bindgen/wasm-pack/tree/v0.15.2) ([MIT](licenses/wasm-pack-MIT.txt)) to the `tar` 8 extraction API. Bun applies it before the launcher downloads the compiler. Remove the patch and the `tar` override together when upgrading to a launcher that supports the new API.

## Updating dependencies

Check the licences again when updating a dependency. In particular, update the pinned encoder source link and the ONNX Runtime notices when those versions change. The browser notices don't cover redistribution of a compiled server. If you ship the server binary, review its separate `Cargo.lock` and include the notices for the dependencies you build into it.
