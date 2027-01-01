# read.samwho.dev

Enter an **Article URL**, choose an **HTML or PDF file**, or paste text. Choose a voice and press **Read aloud**. Speech and word highlighting run on the device. **New article** and reload discard the current article. There is no account, article library, upload endpoint or inference API.

Local files stay on your device. They skip the article and icon requests and use the same extraction and size limits as links. HTML files work offline after initial setup. For PDFs, open one while online first to install the PDF tools.

## How links work

1. The browser fetches the link without cookies or a referrer. If that fails (including CORS), it sends just the URL, **including its query string but not its fragment**, to the same-origin Laravel Rust `POST /article` endpoint. The server streams the document back as non-cacheable, inert bytes without buffering the whole response.
2. The browser buffers up to 100 MiB and checks for the `%PDF-` signature regardless of URL or MIME type. Otherwise it accepts only HTML/XHTML. [rs-trafilatura](https://crates.io/crates/rs-trafilatura) extracts HTML in a WebAssembly worker. Fetched markup is never displayed or executed.
3. The first PDF prompts you to download an optional ~136 MB checksum-verified pack: [PDF.js](https://mozilla.github.io/pdf.js/), [ONNX Runtime Web](https://onnxruntime.ai/) and [PP-DocLayoutV3](https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_onnx). The browser matches embedded text to predicted prose regions in reading order, one page at a time. Layout errors can omit or reorder text. Scans need OCR and password-protected files aren't supported.
4. For system playback artwork, the reader tries same-origin Apple touch icons, favicons and finally `/favicon.ico`. It uses the same route as the article (browser only or the guarded relay), limits each image to 512 KiB and converts it to a square PNG locally. No third-party icon service is used. If no icon works, or for pasted text, the reader uses its own icon.
5. Login walls, JavaScript-only pages and bot challenges may still fail. Pasted text never leaves the browser.

The fallback accepts JSON from the reader's origin, checks HTTP(S) DNS names on default ports only, and rejects credentials, IP literals and non-public DNS results. The connector checks the actual addresses used to connect. Redirects are revalidated, up to four hops. Limits: 100 MiB per document, 100,000 extracted characters, 15 s for upstream headers and 30 s read timeout, three concurrent requests and 12 requests/minute per client IP per process. In-memory rate limits reset on restart and are not shared across replicas.

Application and framework logs stay enabled. The reader excludes transport diagnostics that can expose upstream hosts and URLs. Laravel Cloud generates [access logs](https://laravel.com/cloud/docs/logs) separately, including the request path, time, IP address, country, user agent, status, duration and response size. For a relayed URL, the logged path is `/article`. The submitted URL is in the POST body, not the path. The reader doesn't log submitted URLs or article content.

## Sharing links and text

Install Read aloud in a browser that supports Web Share Target (for example, Chrome on Android). Share a public article URL or selected text and choose **Read aloud**. The service worker handles the form POST to `./share` locally and redirects to the reader with a one-use fragment. A standalone HTTP(S) link goes through the same validation as a bookmark; shared prose stays local, even if it contains links. Text works offline once setup is complete.

On the homepage, drag the **Read aloud** bookmarklet to your bookmarks bar or copy its URL into a bookmark. Click the bookmark on an article to open it in the reader. It uses the origin of the homepage you dragged it from; recreate it when moving from localhost to HTTPS. Some sites block bookmarklets.

On iPhone or iPad, choose [Get Shortcut](https://www.icloud.com/shortcuts/e6dbaf5b4fa54ee8af8f61d21e263851) on the homepage and add **Read Aloud**. On an article, choose **Share → Read Aloud**. The shortcut opens the production reader in a browser, not necessarily in the Home Screen app or its storage.

The reader consumes the fragment once, clears it from the current history entry, and requests the article via the normal browser-first flow after setup. It won't replace typed text or an active article. The same privacy rules for article URLs apply, including the server fallback. Playback starts automatically when the browser allows it. Opening a link from Shortcuts doesn’t reliably count as a playback gesture in Safari. If the browser blocks autoplay, **Play** starts the buffered audio without regenerating it.

## Run locally

Use Rust 1.99+ via rustup, Bun 1.4.4 (pinned in `mise.toml`) and Node 22+ for the `wasm-pack` launcher. No Python or GitHub CLI is required to build. From the repository root:

```sh
bun install --frozen-lockfile
bun run build
cargo build --locked --release
export APP_KEY="$(target/release/reader key:generate --show)"
SERVER_PORT=8766 target/release/reader
```

Open <http://localhost:8766/> or <http://127.0.0.1:8766/>. Stick to one address: browsers keep separate offline storage for each origin. `web/` contains the TypeScript sources, including the workers and the homepage’s inline module. `components/` contains the reader’s subset of samwho.dev’s Lit controls. `build.ts` uses `Bun.build` to bundle the browser modules and controls into the offline shell. The build does not require a sibling checkout. `bun run build` compiles `extractor/` with wasm-pack, reads pinned model metadata from `models.json` and creates the service worker inventories under `public/`. Only `public/` is served as static files. Rebuild after frontend changes. The build fingerprints the app and stylesheets and writes the shell key to `sw.js` and `version.json`. On launch and when a tab resumes, the reader checks `version.json` without using the HTTP cache or blocking offline startup. A new build gets a versioned worker URL and installs its assets before taking over. UI and speech runtime updates reload an empty home page automatically, preserving downloaded models. Tabs with an open article or draft wait until the reader is idle. If an installed speech or PDF model pack itself changes, close all reader windows before switching models. Recompile the server after editing `src/`; extractor changes require only the frontend build.

## Where to change things

Start with [web/app.ts](web/app.ts) for setup, sharing and the input form. Once an article is ready, [web/reader.ts](web/reader.ts) connects the controls, narration, player and [highlighted text](web/reading.ts).

- **Article import** — [web/article/import.ts](web/article/import.ts) turns a URL, file or pasted text into an article. [source.ts](web/article/source.ts) fetches documents and checks their size and format. HTML goes through the [Rust extractor](extractor/src/lib.rs) in a worker. [pdf.ts](web/article/pdf.ts) reads PDF pages; [layout.ts](web/article/layout.ts) puts their text in reading order.
- **Speech** — [web/speech/passages.ts](web/speech/passages.ts) splits text into passages. [generation.ts](web/speech/generation.ts) runs the speech and MP3 workers, keeps clips for retries and emits timings, MP3 chunks and the finished file. It doesn't control playback.
- **Playback** — [web/player/player.ts](web/player/player.ts) drives one native audio element. [clock.ts](web/player/clock.ts) maps measured passage and word times to the text, [stream.ts](web/player/stream.ts) appends MP3 frames, and [media.ts](web/player/media.ts) handles system controls.
- **Offline files** — [web/offline/install.ts](web/offline/install.ts) plans model installs and assembles cached parts. [download.ts](web/offline/download.ts) handles ranges, retries and verification. [client.ts](web/offline/client.ts) connects to the [service worker](web/offline/sw.ts) and coordinates updates. Article content never goes through the model installer.
- **Server** — [src/main.rs](src/main.rs) configures Laravel and routing. [relay.rs](src/relay.rs) handles `POST /article` and streams bounded responses. [fetch.rs](src/fetch.rs) checks upstream destinations, DNS and redirects.

The `workers/` directories contain browser entry points, not modules to import on the main thread. [build.ts](build.ts) emits them at the root of `public/` so their URLs stay stable. The Bun tests in `tests/` follow the same article, speech, player and offline boundaries.

## Laravel Cloud

Use an **existing repository** and **process** serving mode, from the repository root. Cloud [detects Laravel Rust](https://laravel.com/cloud/docs/deploy-guides/laravel-rust) from `Cargo.toml`. Include `Cargo.lock`, `extractor/Cargo.lock` and `bun.lock` in the repository; don't upload generated assets. The commands below use `npx` to run the pinned Bun version without a global installation. Cloud's Rust toolchain does not include rustup, so the build installs the matching WebAssembly standard library from Rust's distribution server and checks its SHA-256. Use these build commands (not a static `public/` deployment):

```sh
npx --yes bun@1.4.4 install --frozen-lockfile
sh scripts/install-wasm-target.sh
npx --yes bun@1.4.4 run build
cargo build --release --locked
```

- **Start:** `/var/www/bin/reader` with no arguments. **Health:** `GET /up`.
- Leave deploy and post-deploy commands empty. No migrations, PHP, database, queue, bucket, Redis or persistent disk are required. The built assets total about 24 MB including local runtimes, PDF tools and compressed runtime chunks, but no model weights. The build needs outbound access to package registries and Rust tools; the running server needs outbound access for public article requests.
- Cloud supplies `APP_KEY`, `APP_URL`, `APP_ENV`, `APP_DEBUG`, `LARAVEL_CLOUD` and `PORT`. Leave `SERVER_HOST` and `SERVER_PORT` unset: Laravel Rust handles IPv6, proxy headers and SIGTERM. Allow at least 20 s for shutdown. Keep edge cache purging on deploy enabled for service worker updates.

## Offline playback

Choose **Download** to install the speech models, then wait for the form to unlock before disconnecting. The button shows the remaining download size and only appears when files are missing. Slow startup steps are shown beneath the logo, with elapsed time for local work. Fast cached starts stay silent. Hard refreshes reconnect to the installed service worker; the reader UI and its dependencies ship together in a content-hashed module to avoid mixing versions.

Choosing **Download** transfers about 83.2 MB: 1.7 MB of speech runtime and HTML extraction tools from the reader, plus 81.5 MB of Phonon weights, tokenizer, catalogue and voice files directly from Hugging Face. The first PDF adds about 135.5 MB, including 130.5 MB directly from Hugging Face. The reader asks separately before downloading PDF tools and resumes processing the same document once they're installed. Each banner shows only the remaining download, excluding saved files and checkpoints. No model weights are built, served or proxied by the reader server. Hugging Face and its CDN receive the visitor’s network address and normal browser request metadata (including Origin), but no cookies, referrer, article URL or text from the installer.

`models.json` pins each revision, size, full SHA-256 and ordered 4 MiB range sizes and SHA-256s. To update it, verify the new file against its published hash before computing the per-range hashes. The browser checks the byte count and digest before saving each part. It requests the first missing range before starting parallel transfers and validates each 206 Content-Range. If a redirect drops the Range header (as in Safari) and the CDN returns 200, the reader streams the full file into the same verified checkpoints. Resuming in this mode transfers the saved prefix again, but skips storing or counting it twice. Small files such as voice embeddings use a single GET each. The service worker maps logical local model paths to completed offline responses. The paths are not server assets. If Hugging Face is unreachable, retry when online; there is no server fallback.

Cache Storage contains only app assets and models. Large local runtime files are split into independently gzip-compressed 2 MiB pieces. Up to four pieces or model ranges are fetched concurrently with two automatic retries for transient errors. Verified checkpoints survive reloads and browser restarts. The reader assembles them into one offline response, then drops the checkpoints; allow extra space during assembly. Completed install keys are independent of transport. The progress bar includes restored checkpoints, but rate and ETA exclude them. The rate and time remaining use the lower of two duration-weighted moving averages (2 s and 5 s half-lives), adapted from [hls.js’s bandwidth estimator](https://github.com/video-dev/hls.js/blob/master/src/utils/ewma-bandwidth-estimator.ts). After five seconds without data, the reader shows the stall duration instead of an ETA. After 30 seconds it offers Retry, keeping verified files. Browser storage is best-effort. On iPhone, use Safari → Share → Add to Home Screen, then open the installed app online once; it may not share Safari’s storage. New links need a connection; pasted text works offline.

### Speech and voices

[Phonon 40M Multilingual](https://huggingface.co/gradium/phonon-40m-multilingual) runs locally via [Blixt’s runtime](https://github.com/blixt/phonon/tree/main/phonon-40m) on WebGPU with CPU/WASM fallback. The [converted INT8 weights and tokenizer](https://huggingface.co/blixt/phonon-40m-webgpu) are **noncommercial only ([CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/))**. See `vendor/phonon/` for source and notices. All 107 [voices](https://huggingface.co/gradium/phonon-voices) are installed together: 15 British, 15 American, 12 English characters, 15 French, 13 German, 25 Spanish (Spain and Mexico) and 12 Brazilian Portuguese. Pick a voice matching the text language.

`web/speech/voices.ts` groups the voices by locale and gender. The initial voice follows the browser’s preferred languages and regional accents where available, falling back to Reuben. The reader saves only your explicit voice and playback speed choices in local storage, not article content or reading history. Switching voices requires no further downloads and does not translate text. When upgrading from another model, refresh, close all reader tabs, then reopen online once.

Playback supports 0.8× to 4×. A separate worker runs Phonon’s actual tokenizer on each paragraph and splits above 160 tokens, preferring sentence, clause and word boundaries. The budget leaves room below the 240-token model window and its independent audio duration limit. Blixt returns PCM and attention-derived word timing estimates in one pass. We match normalized words to the visible spans and subtract trimmed leading padding. If the runtime omits timestamps we estimate them using audio energy and word length. No second model is needed. A worker encodes the passages in order as one MP3 for native playback and download. Until encoding completes, the reader retains losslessly compressed PCM clips in memory for retries. You can cancel generation or retry if it fails.

On browsers that can stream MP3 through ManagedMediaSource or MediaSource, playback starts after about eight seconds of listening are buffered at the selected speed. Synthesis continues at full speed. The lighter fill shows generation progress; the darker fill tracks playback. You can seek within the buffered audio. The encoder softens passage edges over 15 ms and flushes only once. When it finishes, the exact time display and download appear without restarting playback. The download contains the same MP3 frames as the stream. Short articles, unsupported browsers and stream failures use the complete file instead.

Keep the tab open. If you switch apps or lock the screen, the OS may still suspend generation; playback can continue until the buffer runs out. ManagedMediaSource playback is local only (no AirPlay alternative for the generated stream). The reader requests a playback audio session and supplies the title, author (if available), icon and controls to the device's media session. Returning to the tab resyncs the text to the native playback clock.

On CPU, cross-origin isolated workers benchmark the codec kernels with up to eight hardware threads, preferring fewer cores when performance is close. Other contexts use one thread. To experiment without changing the UI, add `?temperature=0.25&seed=42` to the reader address. Temperature accepts 0–1 (default 0.3); seed accepts unsigned 32-bit integers (default 1). Invalid values are ignored. These options are not persisted.

## Checks

To test first-time setup, close the other reader tabs, go online and open [`?reset=1`](http://localhost:8766/?reset=1) on the origin you want to reset. Confirm to remove the reader’s voice and speed preferences, service worker, cached app, models and partial downloads. The reader reloads without the flag and waits for **Download**.

```sh
cargo test --locked
cargo test --locked --manifest-path extractor/Cargo.toml
bun run typecheck
bun test
uv run tests/word-highlight.py           # check wrapped highlights in Chromium without models
uv run tests/updates.py                  # simulate two deployments with Chromium after building
uv run tests/browser.py                  # with Chromium and the local preview running
LIVE_ARTICLE=1 uv run tests/browser.py   # also exercises the real samwho.dev fallback
```

`READER_URL` overrides the preview URL. The browser check downloads models from Hugging Face and uses a temporary profile, verifies direct extraction and server restrictions, restarts offline, exercises real speech and alignment and checks that the article isn't persisted.
