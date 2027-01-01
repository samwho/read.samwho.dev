import type { Report } from "../types.ts";
import { ReloadRequired, packCache, type Inventory, type Pack } from "./packs.ts";
import { fetchFile, fetchParts, response, type Part } from "./download.ts";

type DownloadProgress = (label: string, bytes: number, total: number, phase?: string) => void;

type Job =
  | { file: Part }
  | { cache: Cache; key: string; size: number; stage: string; parts: Part[] };

const url = (path: string) => new URL(path, import.meta.url).href;

// Count cached files before measuring transfer speed. A resumed download
// should neither count a cache hit as a burst nor include it in the ETA.
async function missing(pack: Pack) {
  const cache = await caches.open(packCache(pack));
  const keys = new Set((await cache.keys()).map((request) => request.url));
  return pack.files.filter(([path]) => !keys.has(url(path)));
}

export async function installSpeech(packs: Inventory, progress: DownloadProgress, report: Report) {
  report("Checking saved speech model…");
  await install([packs.runtime, packs.phonon], "speech model", progress);
}

export async function installPdf(pack: Pack, progress: DownloadProgress, report: Report) {
  report("Checking saved PDF tools…");
  await install([pack], "PDF tools", progress);
}

// Serialize competing tabs, not the connections within one transfer. Recheck
// inside the lock: another tab may have just finished the entire installation.
function install(packs: Pack[], label: string, progress: DownloadProgress) {
  const run = () => download(packs, label, progress);
  return navigator.locks ? navigator.locks.request("reader:" + label, run) : run();
}

// Plan the entire installation first so progress includes any saved checkpoints.
async function plan(packs: Pack[]) {
  const jobs: Job[] = [];
  const singles: Part[] = [];
  let total = 0,
    received = 0;
  for (const pack of packs) {
    const files = await missing(pack);
    if (!files.length) continue;
    const cache = await caches.open(packCache(pack));
    for (const [path, size, hash] of files) {
      const key = url(path);
      const remote = pack.remote?.[hash];
      const chunks = (remote || typeof DecompressionStream === "function") && pack.chunks?.[hash];
      if (remote && !chunks)
        throw new ReloadRequired("Missing model download details. Reload the reader.");
      if (!chunks) {
        total += size;
        jobs.push({
          file: {
            path: key + "?install=" + pack.key,
            useContentType: true,
            length: size,
            checkpoint: key,
            digest: hash,
            cache,
          },
        });
        continue;
      }
      // Small remote assets (voices, tokenizer and catalogue) are one
      // verified response each. Save them directly, four at a time.
      if (remote && chunks.length === 1) {
        singles.push({
          path: remote,
          checkpoint: key,
          length: size,
          digest: hash,
          range: { start: 0, end: size - 1, size },
          cache,
        });
        total += size;
        continue;
      }
      const stage = "read-parts-" + pack.key + "-" + hash;
      const partial = await caches.open(stage);
      const saved = new Set((await partial.keys()).map((request) => request.url));
      let start = 0;
      const parts = chunks.map(([length, digest], index) => {
        const path = remote || url(`vendor/chunks/${hash}/${index}.bin?install=${pack.key}`);
        const range = remote ? { start, end: start + length - 1, size } : undefined;
        start += length;
        // A rebuild may change the compressed representation of the same model.
        const checkpoint = url("vendor/chunks/" + hash + "/" + index + "-" + digest);
        const done = saved.has(checkpoint);
        total += length;
        if (done) received += length;
        return { path, checkpoint, done, length, digest, range, cache: partial };
      });
      jobs.push({ cache, key, size, stage, parts });
    }
  }
  // When resuming a split file, keep the same scale as a clean install,
  // including files that finished before the interruption.
  if (received) {
    const saved = packs
      .flatMap((pack) =>
        pack.files.map(
          ([, size, hash]) => pack.chunks?.[hash]?.reduce((n, [bytes]) => n + bytes, 0) ?? size,
        ),
      )
      .reduce((n, bytes) => n + bytes, 0);
    received += saved - total;
    total = saved;
  }
  return { singles, jobs, received, total };
}

async function download(packs: Pack[], label: string, progress: DownloadProgress) {
  const { singles, jobs, total, received: saved } = await plan(packs);
  if (!jobs.length && !singles.length) return;
  let received = saved;
  const report = (phase?: string) => progress(label, received, total, phase);
  const advance = (bytes: number) => {
    received += bytes;
    report();
  };
  report();
  if (singles.length) await fetchParts(singles, advance, label);
  for (const job of jobs) {
    if ("file" in job) {
      await fetchFile(job.file, advance, label, { report });
      continue;
    }
    const { cache, key, size, parts, stage } = job;
    await fetchParts(parts, advance, label);
    report("Saving");
    // Assemble in order without allocating another model-sized buffer.
    const body = assemble(parts, size);
    const type = key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream";
    await cache.put(key, response(body, size, type));
    await caches.delete(stage);
  }
  report("Checking");
  for (const pack of packs) {
    if ((await missing(pack)).length)
      throw new Error("Not enough storage. Free some space, then retry.");
  }
}

function assemble(parts: Part[], size: number) {
  let index = 0,
    bytes = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (index === parts.length) {
        if (bytes !== size) throw new Error("Incomplete model");
        controller.close();
        return;
      }
      const { checkpoint, range, cache } = parts[index++];
      const saved = await cache.match(checkpoint);
      if (!saved) throw new Error("Missing model checkpoint");
      const decoded = range
        ? saved
        : new Response(saved.body!.pipeThrough(new DecompressionStream("gzip")));
      const chunk = new Uint8Array(await decoded.arrayBuffer());
      bytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
}
