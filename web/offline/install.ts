import type { Report } from "../types.ts";
import { ReloadRequired, packCache, type Inventory, type Pack } from "./packs.ts";
import { fetchFile, fetchParts, response, type Part } from "./download.ts";
import { attempt, SetupError } from "./errors.ts";

type DownloadProgress = (label: string, bytes: number, total: number, phase?: string) => void;

type Job =
  { file: Part } | { cache: Cache; key: string; size: number; stage: string; parts: Part[] };

const url = (path: string) => new URL(path, import.meta.url).href;

// Count cached files before measuring transfer speed. A resumed download
// should neither count a cache hit as a burst nor include it in the ETA.
async function inspect(name: string, label: string, target: string) {
  const message = `Couldn’t check saved files for the ${label}. Retry, then refresh if it happens again.`;
  const cache = await attempt(message, `caches.open · ${target}`, () => caches.open(name));
  const requests = await attempt(message, `Cache.keys · ${target}`, () => cache.keys());
  return { cache, keys: new Set(requests.map((request) => request.url)) };
}

async function missing(pack: Pack, label: string) {
  const target = pack.files[0]?.[0].split("/").slice(0, -1).join("/") || label;
  const { cache, keys } = await inspect(packCache(pack), label, target);
  return { cache, files: pack.files.filter(([path]) => !keys.has(url(path))) };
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
async function plan(packs: Pack[], label: string) {
  const jobs: Job[] = [];
  const singles: Part[] = [];
  let total = 0,
    received = 0;
  for (const pack of packs) {
    const { cache, files } = await missing(pack, label);
    for (const [path, size, hash] of files) {
      const key = url(path);
      const asset = path.split("/").at(-1)!;
      const remote = pack.remote?.[hash];
      const chunks = (remote || typeof DecompressionStream === "function") && pack.chunks?.[hash];
      if (remote && !chunks)
        throw new ReloadRequired("Missing model download details. Reload the reader.");
      if (!chunks) {
        total += size;
        jobs.push({
          file: {
            asset,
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
          asset,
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
      const { cache: partial, keys: saved } = await inspect(stage, label, `parts of ${asset}`);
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
        return {
          asset: `${asset} · part ${index + 1}/${chunks.length}`,
          path,
          checkpoint,
          done,
          length,
          digest,
          range,
          cache: partial,
        };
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
  const { singles, jobs, total, received: saved } = await plan(packs, label);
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
    const asset = key.split("/").at(-1)!;
    const body = assemble(parts, size, label);
    const type = key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream";
    await attempt(
      `Couldn’t save the assembled ${label}. Retry to resume.`,
      `Cache.put · assembled ${asset}`,
      () => cache.put(key, response(body, size, type)),
    );
    await attempt(
      `Couldn’t remove temporary files for the ${label}. Retry to continue.`,
      `caches.delete · parts of ${asset}`,
      () => caches.delete(stage),
    );
  }
  report("Checking");
  for (const pack of packs) {
    const { files } = await missing(pack, label);
    if (files.length)
      throw new SetupError(
        `Couldn’t find the saved ${label}. Check your free space and retry.`,
        "Check saved files",
        new Error(`Missing ${files[0][0]}`),
      );
  }
}

function assemble(parts: Part[], size: number, label: string) {
  let index = 0,
    bytes = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (index === parts.length) {
        if (bytes !== size) throw new Error("Incomplete model");
        controller.close();
        return;
      }
      const { checkpoint, range, cache, asset } = parts[index++];
      const message = `Couldn’t assemble the ${label}. Retry to resume.`;
      const saved = await attempt(message, `Cache.match · ${asset}`, async () => {
        const result = await cache.match(checkpoint);
        if (!result) throw new Error("Missing model checkpoint");
        return result;
      });
      const chunk = await attempt(
        message,
        `${range ? "Read" : "Decompress"} · ${asset}`,
        async () => {
          const decoded = range
            ? saved
            : new Response(saved.body!.pipeThrough(new DecompressionStream("gzip")));
          return new Uint8Array(await decoded.arrayBuffer());
        },
      );
      bytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
}
