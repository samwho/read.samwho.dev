// Build the application and runtimes only. Model weights go directly from
// pinned Hugging Face revisions to the browser, never through this server.
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  copyFileSync,
  cpSync,
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
const models = JSON.parse(readFileSync("models.json", "utf8"));

const sha = () => createHash("sha256");
async function digest(path) {
  const hash = sha();
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

rmSync("public", { recursive: true, force: true });
// Keep workers separate. Ship the UI and its dependencies as one versioned
// module so a hard refresh can't mix last week's cached JS with today's HTML.
cpSync("web", "public", {
  recursive: true,
  filter: (path) => !path.endsWith(".js") || /\/(extract|speech|layout)\.js$/.test(path),
});
const app = await build({
  entryPoints: ["web/app.js"],
  outdir: "public",
  entryNames: "[name]-[hash]",
  metafile: true,
  external: ["./vendor/*"],
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  loader: { ".svg": "text" },
  tsconfigRaw: {
    compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false },
  },
});
// The offline shell includes the encoder, but only the export worker loads it.
await build({
  entryPoints: ["web/mp3.js", "web/split.js"],
  external: ["./vendor/pdf/*"],
  outdir: "public",
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
});
copyFileSync("node_modules/@breezystack/lamejs/LICENSE", "public/lamejs-LICENSE");
const [entry] = Object.keys(app.metafile.outputs);
const html = readFileSync("web/index.html", "utf8");
writeFileSync("public/index.html", html.replace("./app.js", "./" + entry.slice("public/".length)));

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
  { stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: resolve("target") } },
);

mkdirSync("public/vendor/audio");
await build({
  entryPoints: { phonon: "vendor/phonon/index.ts", "phonon-cpu": "vendor/phonon/cpu-worker.ts" },
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  define: { __PROFILE__: "false" },
  outdir: "public/vendor/audio",
});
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
// Separate content hashes keep reader updates from invalidating 200 MB of models.
const assets = readdirSync("public", { recursive: true })
  .filter((path) => statSync("public/" + path).isFile() && !path.includes("LICENSE"))
  .sort();
// Transport metadata is deliberately separate from the installed file key.
// A different compression level or chunk size must not evict a working model.
async function split(path, hash) {
  const dir = "public/vendor/chunks/" + hash;
  mkdirSync(dir, { recursive: true });
  const parts = [];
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

async function bundle(prefix, source = "") {
  const files = [];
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

const packs = {
  phonon: await bundle(/^vendor\/phonon\//),
  pdf: await bundle(/^vendor\/pdf\//),
  runtime: await bundle(/^vendor\/audio\/(?!NOTICE)/),
};
for (const pack of Object.values(packs)) {
  pack.chunks = {};
  pack.remote = {};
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
// Keep the registration URL stable, but change the worker bytes whenever the
// app changes. Don't rely on browsers noticing an updated importScripts file.
const worker = readFileSync("web/sw.js", "utf8");
const shell = await bundle(/^(?!vendor\/)|^vendor\/(extractor\/|packs\.json$)/, worker);
writeFileSync("public/sw.js", "self.shell = " + JSON.stringify(shell) + ";\n" + worker);
