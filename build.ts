// Build the application and runtimes only. Model weights go directly from
// pinned Hugging Face revisions to the browser, never through this server.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { writeNotices } from "./scripts/notices.ts";
import type { Chunk, Inventory, Pack, Shell } from "./web/offline/packs.ts";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  copyFileSync,
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, resolve } from "node:path";

interface Model {
  size: number;
  hash: string;
  source: string;
  chunks: Chunk[];
}
const models: Record<string, Model> = await Bun.file("models.json").json();

const sha = () => createHash("sha256");
async function digest(path: string) {
  const hash = sha();
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

rmSync("public", { recursive: true, force: true });
// Keep workers separate. Ship the UI and its dependencies as one versioned
// module so a hard refresh can't mix last week's cached JS with today's HTML.
mkdirSync("public");
for (const entry of readdirSync("web", { withFileTypes: true })) {
  if (entry.isFile() && !entry.name.endsWith(".ts"))
    copyFileSync("web/" + entry.name, "public/" + entry.name);
}

async function compile(entrypoints: string[], options: Partial<Bun.BuildConfig> = {}) {
  const result = await Bun.build({
    entrypoints,
    target: "browser",
    format: "esm",
    minify: true,
    external: ["./vendor/*"],
    loader: { ".svg": "text" },
    ...options,
  });
  return result.outputs;
}

const [app] = await compile(["web/app.ts"], {
  outdir: "public",
  naming: "app-[hash].js",
});
// Worker URLs are relative to the page, regardless of source directory.
await compile(
  [
    "web/article/workers/extract.ts",
    "web/article/workers/layout.ts",
    "web/speech/workers/mp3.ts",
    "web/speech/workers/speech.ts",
    "web/speech/workers/split.ts",
  ],
  {
    outdir: "public",
    naming: "[name].js",
    // Keep the LGPL encoder replaceable instead of bundling it into mp3.js.
    plugins: [
      {
        name: "external-lamejs",
        setup(build) {
          build.onResolve({ filter: /^@breezystack\/lamejs$/ }, () => ({
            path: "./lamejs.js",
            external: true,
          }));
        },
      },
    ],
  },
);
copyFileSync("node_modules/@breezystack/lamejs/dist/lamejs.js", "public/lamejs.js");

// The first load and hard refreshes can bypass the service worker. Give
// stylesheets and the favicon a fresh URL whenever their contents change.
const versionedLinks = new Map<string, string>();
for (const path of ["controls.css", "style.css", "icon.svg"]) {
  const hash = (await digest(`public/${path}`)).slice(0, 16);
  const versioned = path.replace(/\.[^.]+$/, `-${hash}$&`);
  renameSync(`public/${path}`, `public/${versioned}`);
  versionedLinks.set(path, versioned);
}

// Keep the loading and retry UI inline so it works even when the app fails to load.
const [script] = await compile(["web/index.ts"], {
  define: { __APP_URL__: JSON.stringify(`./${basename(app.path)}`) },
  external: ["./app-*"],
});
const code = await script.text();
let html = readFileSync("web/index.html", "utf8");
for (const [path, versioned] of versionedLinks) html = html.replace(`./${path}`, `./${versioned}`);
writeFileSync(
  "public/index.html",
  html.replace("<!-- script -->", () => `<script type="module">${code}</script>`),
);

// Rust panic locations can otherwise include the build machine's home directory.
const cargoHome = resolve(process.env.CARGO_HOME || resolve(homedir(), ".cargo"));
const flags =
  process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ??
  process.env.RUSTFLAGS?.split(/\s+/).filter(Boolean) ??
  [];
flags.push(
  `--remap-path-prefix=${cargoHome}=/cargo`,
  `--remap-path-prefix=${resolve(".")}=/reader`,
);
execFileSync(
  "wasm-pack",
  [
    "build",
    "--target",
    "web",
    "--no-opt",
    "--no-typescript",
    "--no-pack",
    "--no-gitignore",
    "--out-dir",
    "../public/vendor/extractor",
    "extractor",
    "--",
    "--locked",
    "-j2",
  ],
  // Cloud keeps target/ out of the runtime image, including the WASM build tree.
  {
    stdio: "inherit",
    env: {
      ...process.env,
      CARGO_TARGET_DIR: resolve("target"),
      CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
    },
  },
);

mkdirSync("public/vendor/audio");
for (const [source, name] of [
  ["index", "phonon"],
  ["cpu-worker", "phonon-cpu"],
]) {
  await compile([`vendor/phonon/${source}.ts`], {
    naming: name + ".js",
    define: { __PROFILE__: "false" },
    outdir: "public/vendor/audio",
  });
}
for (const file of ["phonon-cpu-simd.wasm", "phonon-cpu-relaxed.wasm", "LICENSE", "NOTICE"])
  copyFileSync("vendor/phonon/" + file, "public/vendor/audio/" + file);

mkdirSync("public/vendor/pdf");
copyFileSync("node_modules/pdfjs-dist/LICENSE", "public/vendor/pdf/LICENSE");
for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"])
  copyFileSync("node_modules/pdfjs-dist/build/" + file, "public/vendor/pdf/" + file);
for (const file of [
  "ort.wasm.min.mjs",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.wasm",
])
  copyFileSync("node_modules/onnxruntime-web/dist/" + file, "public/vendor/pdf/" + file);
// Keep the notices available offline with the exact release they describe.
writeNotices();
// Separate content hashes keep reader updates from invalidating 200 MB of models.
const assets = readdirSync("public", { recursive: true, encoding: "utf8" })
  .filter((path) => statSync("public/" + path).isFile() && !path.includes("LICENSE"))
  .sort();
// Transport metadata is deliberately separate from the installed file key.
// A different compression level or chunk size must not evict a working model.
async function split(path: string, hash: string) {
  const dir = "public/vendor/chunks/" + hash;
  mkdirSync(dir, { recursive: true });
  const parts: Chunk[] = [];
  for await (const bytes of createReadStream("public/" + path, {
    highWaterMark: 2 * 1024 * 1024,
  })) {
    const compressed = gzipSync(bytes, { level: 4 });
    const digest = sha().update(compressed).digest("hex");
    // Opaque extension: the browser, not the HTTP server, decodes the gzip.
    writeFileSync(dir + "/" + parts.length + ".bin", compressed);
    parts.push([compressed.length, digest]);
  }
  return parts;
}

async function bundle(prefix: RegExp, source = ""): Promise<Shell> {
  const files: Shell["files"] = [];
  // Preserve the original logical paths, order and hashes so existing
  // verified model caches remain usable after changing transport.
  for (const path of [...assets, ...Object.keys(models)]
    .filter((path) => prefix.test(path))
    .sort()) {
    const model = models[path];
    if (model) {
      files.push([path, model.size, model.hash]);
      continue;
    }
    const file = "public/" + path;
    files.push([path, statSync(file).size, await digest(file)]);
  }
  const key = sha().update(source).update(JSON.stringify(files)).digest("hex").slice(0, 16);
  return { key, files };
}

async function pack(prefix: RegExp): Promise<Pack> {
  return { ...(await bundle(prefix)), chunks: {}, remote: {} };
}

const packs: Inventory = {
  phonon: await pack(/^vendor\/phonon\//),
  pdf: await pack(/^vendor\/pdf\//),
  runtime: await pack(/^vendor\/(audio\/(?!NOTICE)|extractor\/)/),
};
for (const pack of Object.values(packs)) {
  for (const [path, size, hash] of pack.files) {
    const model = models[path];
    if (model) {
      if (
        !model.source.startsWith("https://huggingface.co/") ||
        model.chunks.reduce((n, [length]) => n + length, 0) !== size
      )
        throw new Error("Invalid model manifest: " + path);
      pack.remote[hash] = model.source;
      pack.chunks[hash] = model.chunks;
    } else if (size >= 4 * 1024 * 1024) pack.chunks[hash] = await split(path, hash);
  }
}
writeFileSync("public/vendor/packs.json", JSON.stringify({ packs }, null, 2) + "\n");
assets.push("vendor/packs.json");
// Keep sw.js available for already-installed readers. New clients also use
// the shell key in the registration URL to bypass long-lived HTTP caches.
const [serviceWorker] = await compile(["web/offline/sw.ts"], { format: "iife" });
const worker = await serviceWorker.text();
const shell = await bundle(/^(?!vendor\/)|^vendor\/packs\.json$/, worker);
writeFileSync("public/sw.js", "self.shell = " + JSON.stringify(shell) + ";\n" + worker);
// Intentionally outside the offline inventory: this must always check the network.
writeFileSync("public/version.json", JSON.stringify({ version: shell.key }) + "\n");
