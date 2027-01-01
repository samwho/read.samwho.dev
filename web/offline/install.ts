import { ReloadRequired, packCache, type Inventory, type Pack } from "./packs.ts";
import { fetchFile, fetchParts, response, type Part } from "./download.ts";
import { attempt, SetupError } from "./errors.ts";

type DownloadProgress = (label: string, bytes: number, total: number) => void;

type Job =
  | { file: Part }
  | { openCache: () => Promise<Cache>; key: string; size: number; stage: string; parts: Part[] };

const url = (path: string) => new URL(path, import.meta.url).href;

// Inspect existing caches without creating empty ones while waiting for consent.
async function inspect(name: string, label: string, target: string) {
  const message = `Couldn’t check saved files for the ${label}. Retry, then refresh if it happens again.`;
  let cache: Promise<Cache> | undefined;
  const openCache = () =>
    (cache ??= attempt(message, `caches.open · ${target}`, () => caches.open(name)));
  const exists = await attempt(message, `caches.has · ${target}`, () => caches.has(name));
  if (!exists) return { openCache, keys: new Set<string>() };
  const saved = await openCache();
  const requests = await attempt(message, `Cache.keys · ${target}`, () => saved.keys());
  return { openCache, keys: new Set(requests.map((request) => request.url)) };
}

async function missing(pack: Pack, label: string) {
  const target = pack.files[0]?.[0].split("/").slice(0, -1).join("/") || label;
  const { openCache, keys } = await inspect(packCache(pack), label, target);
  return { openCache, files: pack.files.filter(([path]) => !keys.has(url(path))) };
}

export interface Installation {
  kind: "speech" | "pdf";
  bytes: number;
  start(progress: DownloadProgress): Promise<void>;
}

export function planSpeech(packs: Inventory) {
  return prepare([packs.runtime, packs.phonon], "speech");
}

export function planPdf(pack: Pack) {
  return prepare([pack], "pdf");
}

// Never hold the install lock while waiting for a click. Check again under
// the lock when starting, since another tab might have finished in between.
async function prepare(packs: Pack[], kind: Installation["kind"]): Promise<Installation | null> {
  const label = kind === "pdf" ? "PDF tools" : "speech model";
  const { total, received } = await plan(packs, label);
  if (!total) return null;
  return {
    kind,
    // Zero bytes means all checkpoints are saved but still need assembling.
    bytes: total - received,
    start(progress) {
      const run = () => download(packs, label, progress);
      return navigator.locks ? navigator.locks.request("reader:" + label, run) : run();
    },
  };
}

// Plan the entire installation first so progress includes any saved checkpoints.
async function plan(packs: Pack[], label: string) {
  const jobs: Job[] = [];
  const singles: Part[] = [];
  let total = 0,
    received = 0;
  for (const pack of packs) {
    const { openCache, files } = await missing(pack, label);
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
            openCache,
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
          openCache,
        });
        total += size;
        continue;
      }
      const stage = "read-parts-" + pack.key + "-" + hash;
      const { openCache: partial, keys: saved } = await inspect(stage, label, `parts of ${asset}`);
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
          openCache: partial,
        };
      });
      jobs.push({ openCache, key, size, stage, parts });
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
  progress(label, received, total);
  const advance = (bytes: number) => {
    received += bytes;
    progress(label, received, total);
  };
  if (singles.length) await fetchParts(singles, advance, label);
  for (const job of jobs) {
    if ("file" in job) {
      await fetchFile(job.file, advance, label);
      continue;
    }
    const { openCache, key, size, parts, stage } = job;
    await fetchParts(parts, advance, label);
    // Assemble in order without allocating another model-sized buffer.
    const asset = key.split("/").at(-1)!;
    const body = assemble(parts, size, label);
    const type = key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream";
    const cache = await openCache();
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
      const { checkpoint, range, openCache, asset } = parts[index++];
      const cache = await openCache();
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
