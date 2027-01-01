# read.samwho.dev

[Read aloud](https://read.samwho.dev/) reads articles to you and highlights each word as it goes. Give it a link, an HTML or PDF file, or some text. You can listen while it’s still generating the audio and download the whole thing as an MP3 when it’s done.

The text-to-speech model runs in your browser. Try it: choose **Download** (about 83 MB), wait for the form to unlock, disconnect from the internet, paste a paragraph and press **Read aloud**. You can switch between 107 voices without downloading anything else.

The first time you open a PDF, you’ll be asked to download another 136 MB of tools to work out which bits of the page to read and in what order. You’ll need a PDF with selectable text. There’s no OCR.

The reader’s own code is [MIT licensed](LICENSE). **The speech model and tokenizer are [noncommercial only](https://creativecommons.org/licenses/by-nc/4.0/).** The model files aren’t in this repository. See [third-party software and models](THIRD_PARTY.md) for the separate licences.

## What leaves my device?

- **Pasted text and local files** stay on your device. The reader doesn’t keep a library or reading history. Reloading or choosing **New article** discards the article. Your voice and speed preferences are saved locally.
- **Links** go directly to the site you’re reading first. If the browser can’t fetch the page, it sends the URL, including its query string but not its fragment, to `POST /article` on the reader’s server. The server fetches the page on your behalf. The reader can also fetch the site’s icon for the lock screen. If you don’t want to share a private link, paste the text instead.
- **Model downloads** come from Hugging Face and its CDN. They see your IP address and normal request metadata, not what you’re reading. The browser caches the models for offline use.

More on [the server fallback and logs](docs/how-it-works.md#how-links-work), [sharing from other apps](docs/how-it-works.md#sharing-links-and-text) and [offline storage](docs/how-it-works.md#offline-files-and-updates).

## Run it locally

You’ll need Rust 1.99 or newer via rustup, [Bun](https://bun.sh/) 1.4.4 and Node.js 22.13 or newer for the `wasm-pack` launcher. From the root of the checkout:

```sh
bun install --frozen-lockfile
bun run build
cargo build --locked --release
export APP_KEY="$(target/release/reader key:generate --show)"
SERVER_PORT=8766 target/release/reader
```

Open <http://localhost:8766/>. Stick to that address. Switching to `127.0.0.1` gives you a different browser cache and another model download.

Run `bun run build` again after changing the frontend or the HTML extractor. It rebuilds `public/` from scratch. For changes in `src/`, rebuild and restart the Rust server. You don’t need PHP, a database, a GPU or a checkout of any other repository.

## Where things live

Start in [web/app.ts](web/app.ts). It handles setup and the input form. Once there’s an article, [web/reader.ts](web/reader.ts) connects the player to the controls and [highlighted text](web/reading.ts).

| If you’re interested in… | Start here |
| --- | --- |
| Turning a link, file or pasted text into an article | [web/article/import.ts](web/article/import.ts). HTML goes through a [Rust extractor](extractor/src/lib.rs) compiled to WebAssembly. [PDF extraction](web/article/pdf.ts) matches text to regions on each page. |
| Turning text into speech | [web/speech/](web/speech/). The tokenizer splits text into passages. [generation.ts](web/speech/generation.ts) coordinates the speech and MP3 workers. [vendor/phonon/](vendor/phonon/) runs the model using WebGPU or a CPU fallback. |
| Playing audio and highlighting words | [web/player/](web/player/). [stream.ts](web/player/stream.ts) feeds MP3 frames to one audio element. [clock.ts](web/player/clock.ts) maps its playback position back to words. |
| Resuming downloads and working offline | [web/offline/](web/offline/). The [installer](web/offline/install.ts) checks and assembles model files. The [service worker](web/offline/sw.ts) serves the cached reader and models. |
| The interface | [web/index.html](web/index.html), [web/style.css](web/style.css) and the Lit controls in [components/](components/). |
| The build | [build.ts](build.ts) bundles the app, compiles the extractor and writes the offline inventories. [models.json](models.json) pins the download URLs, sizes and checksums. |
| The server | [src/main.rs](src/main.rs) configures Laravel Rust. [relay.rs](src/relay.rs) streams documents and icons. [fetch.rs](src/fetch.rs) checks destinations, DNS results and redirects. |

The `workers/` directories contain entry points that run off the main thread. The build puts them at the root of `public/`, so `new Worker("./speech.js")` loads the code in [web/speech/workers/speech.ts](web/speech/workers/speech.ts).

See [how the reader works](docs/how-it-works.md) for the details of model downloads, updates, word timings, streaming playback and [deployment on Laravel Cloud](docs/how-it-works.md#laravel-cloud).

## Tests

```sh
bun run typecheck
bun test
cargo test --locked
cargo test --locked --manifest-path extractor/Cargo.toml
```

The browser tests use [uv](https://docs.astral.sh/uv/), Playwright and Chromium. Run `bun run build` first. The first two checks don’t download the models.

```sh
uv run --with playwright playwright install chromium
uv run tests/word-highlight.py
uv run tests/updates.py

# With the local server running. This downloads the models into a temporary profile.
uv run tests/browser.py
```

Set `READER_URL` to test a different address, or `LIVE_ARTICLE=1` to exercise the server fallback against a real article on samwho.dev.

To test a fresh install manually, close the other reader tabs and open [localhost:8766/?reset=1](http://localhost:8766/?reset=1) while online. After confirmation, this removes the service worker, cached app, model files, partial downloads and preferences for that origin.
