import type { Inventory, Pack } from "./packs.ts";
import type { DownloadProgress, Report } from "./types.ts";

interface Transfer {
  path: string;
  length: number;
  range?: { start: number; end: number; size: number } | null;
  done?: boolean;
  counted?: number;
}

interface Part extends Transfer {
  checkpoint: string;
  digest: string;
  cache: Cache;
}

type Job = { pack: Pack; cache: Cache; key: string; size: number } & (
  | { hash: string }
  | { stage: string; partial: Cache; parts: Part[] }
);
type Advance = (bytes: number) => void;

export class ReloadRequired extends Error {}

const workerURL = new URL("./sw.js", import.meta.url).href;

function isReader(worker?: ServiceWorker | null) {
  return worker?.scriptURL.split("?")[0] === workerURL;
}

async function latestWorker() {
  const response = await fetch("./version.json", {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Couldn’t check the reader version.");
  const { version, installed } = await response.json();
  if (typeof version !== "string" || !/^[a-f0-9]{16}$/.test(version))
    throw new Error("Invalid reader version.");
  return { script: `${workerURL}?build=${version}`, current: installed === version };
}

let checking: Promise<void> | undefined;
export function checkForUpdate() {
  // Never block a cached launch or depend on navigator.onLine. A new script
  // URL updates the same registration (scope), not the model caches.
  checking ??= latestWorker()
    .then(async ({ script, current }) => {
      if (current) return;
      const workers = navigator.serviceWorker;
      const registration = await workers.getRegistration();
      if (!registration || registration.installing) return;
      if (registration.active?.scriptURL === script) {
        await registration.update();
        return;
      }
      await workers.register(script, { updateViaCache: "none" });
    })
    .catch(() => {}) // Offline or an incomplete deploy: keep the installed reader.
    .finally(() => {
      checking = undefined;
    });
}

// A forced refresh bypasses the worker for this navigation, even if every
// model is cached. Registering an already active worker won't fire activate.
async function connect(report: Report) {
  const workers = navigator.serviceWorker;
  const controlled = () => isReader(workers.controller);
  if (controlled()) {
    checkForUpdate();
    return;
  }

  report("Connecting to the offline reader…");
  let registration = await workers.getRegistration();
  const reconnect = isReader(registration?.active);
  if (!reconnect) {
    report("Starting the offline reader…");
    try {
      const { script } = await latestWorker();
      registration = await workers.register(script, { updateViaCache: "none" });
    } catch {
      throw new Error("Couldn’t start the reader. Check your connection and allow site storage.");
    }
    report("Saving the reader for offline use…");
  }
  if (controlled()) return;

  await new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const { signal } = listeners;
    const timeout = setTimeout(
      () =>
        finish(
          reconnect
            ? new ReloadRequired(
                "The offline reader didn’t respond. Try a normal reload, not a hard refresh.",
              )
            : new Error("Saving the offline reader timed out. Check your connection and retry."),
        ),
      reconnect ? 8000 : 60000,
    );
    function finish(error?: Error) {
      clearTimeout(timeout);
      listeners.abort();
      if (error) reject(error);
      else resolve();
    }
    workers.addEventListener(
      "controllerchange",
      () => {
        if (controlled()) finish();
      },
      { signal },
    );
    if (reconnect) {
      registration!.active!.postMessage("claim-reader");
      checkForUpdate(); // An older worker might not understand claim-reader yet.
    } else {
      registration!.installing?.addEventListener(
        "statechange",
        (event) => {
          if ((event.target as ServiceWorker).state === "redundant")
            finish(new Error("Couldn’t save the reader. Check your connection and free space."));
        },
        { signal },
      );
    }
  });
}

export async function startOffline(report: Report): Promise<Inventory> {
  if (!isSecureContext || !navigator.serviceWorker || !window.caches) {
    throw new Error("Open the reader over HTTPS or localhost to enable offline speech.");
  }
  await connect(report);
  report("Opening the model list…");
  try {
    const response = await fetch("./vendor/packs.json", { signal: AbortSignal.timeout(15000) });
    if (response.ok) {
      const { packs } = await response.json();
      if (packs?.runtime && packs.phonon) return packs;
    }
  } catch {
    // A missing or unreadable shell needs a reload, not another pack download.
  }
  throw new ReloadRequired("Couldn’t open the model list. Reconnect and reload the reader.");
}

const cacheName = (pack: Pack) => "read-pack-" + pack.key;
const url = (path: string) => new URL(path, import.meta.url).href;

// Count cached files before measuring transfer speed. A resumed download
// should neither count a cache hit as a burst nor include it in the ETA.
async function missing(pack: Pack) {
  const cache = await caches.open(cacheName(pack));
  const keys = new Set((await cache.keys()).map((request) => request.url));
  return pack.files.filter(([path]) => !keys.has(url(path)));
}

export async function installPacks(packs: Inventory, progress: DownloadProgress, report: Report) {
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

async function download(packs: Pack[], label: string, progress: DownloadProgress) {
  const jobs: Job[] = [];
  const singles: Part[] = [];
  let total = 0,
    received = 0;
  for (const pack of packs) {
    const files = await missing(pack);
    if (!files.length) continue;
    const cache = await caches.open(cacheName(pack));
    for (const [path, size, hash] of files) {
      const key = url(path);
      const remote = pack.remote?.[hash];
      const chunks = (remote || typeof DecompressionStream === "function") && pack.chunks?.[hash];
      if (remote && !chunks)
        throw new ReloadRequired("Missing model download details. Reload the reader.");
      if (!chunks) {
        total += size;
        jobs.push({ pack, cache, key, size, hash });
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
        const path = remote || url("vendor/chunks/" + hash + "/" + index + ".bin");
        const range = remote ? { start, end: start + length - 1, size } : null;
        start += length;
        // A rebuild may change the compressed representation of the same model.
        const checkpoint = url("vendor/chunks/" + hash + "/" + index + "-" + digest);
        const done = saved.has(checkpoint);
        total += length;
        if (done) received += length;
        return { path, checkpoint, done, length, digest, range, cache: partial };
      });
      jobs.push({ pack, cache, key, size, stage, partial, parts });
    }
  }
  if (!jobs.length && !singles.length) return;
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
  const report = (phase?: string) => progress(label, received, total, phase);
  const advance = (bytes: number) => {
    received += bytes;
    report();
  };
  report();
  if (singles.length) await fetchParts(singles, null, advance, label);
  for (const job of jobs) {
    const { pack, cache, key, size } = job;
    if ("parts" in job) {
      const { parts, partial, stage } = job;
      await fetchParts(parts, pack.key, advance, label);
      report("Saving");
      // Assemble in order without allocating another model-sized buffer.
      const body = assemble(parts, partial, size);
      await cache.put(
        key,
        response(
          body,
          size,
          key.endsWith(".wasm") ? "application/wasm" : "application/octet-stream",
        ),
      );
      await caches.delete(stage);
    } else {
      const file = { path: key, length: size };
      for await (const { data, type } of transfer(file, pack.key, advance, label)) {
        report("Verifying");
        await verify(data, job.hash, label);
        report("Saving");
        await cache.put(key, response(data, size, type));
      }
    }
  }
  report("Checking");
  for (const pack of packs) {
    if ((await missing(pack)).length)
      throw new Error("Not enough storage. Free some space, then retry.");
  }
}

function response(body: BodyInit, size: number, type: string | null) {
  return new Response(body, {
    headers: {
      "Content-Type": type ?? "application/octet-stream",
      "Content-Length": String(size),
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}

async function verify(data: Uint8Array<ArrayBuffer>, hash: string, label: string) {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  if (Array.from(sum, (b) => b.toString(16).padStart(2, "0")).join("") !== hash)
    throw new ReloadRequired(`Couldn’t verify ${label}. Reload to get matching files.`);
}

async function fetchParts(parts: Part[], key: string | null, advance: Advance, label: string) {
  const cancel = new AbortController();
  async function fetchPart(part: Part, fallback?: Part[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        const stream = transfer(part, key, advance, label, cancel.signal, fallback);
        for await (const { target, data } of stream) {
          await verify(data, target.digest, label);
          await target.cache.put(
            target.checkpoint,
            response(data, target.length, "application/octet-stream"),
          );
          target.done = true;
        }
        return;
      } catch (error) {
        if (
          cancel.signal.aborted ||
          attempt >= 2 ||
          navigator.onLine === false ||
          error instanceof ReloadRequired ||
          (error instanceof Error && error.name === "QuotaExceededError")
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  }

  // WebKit can drop Range on the CDN redirect. Let one real request establish
  // whether we can parallelize, rather than starting four full model downloads.
  const first = parts.find((part) => !part.done);
  if (first?.range && first.length !== first.range.size) await fetchPart(first, parts);

  const todo = parts.filter((part) => !part.done);
  async function next() {
    while (todo.length) {
      cancel.signal.throwIfAborted();
      await fetchPart(todo.shift()!);
    }
  }
  const workers = Array.from({ length: Math.min(4, todo.length) }, next);
  try {
    await Promise.all(workers);
  } catch (error) {
    cancel.abort();
    await Promise.allSettled(workers);
    throw error;
  }
}

function assemble(parts: Part[], cache: Cache, size: number) {
  let index = 0,
    bytes = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (index === parts.length) {
        if (bytes !== size) throw new Error("Incomplete model");
        controller.close();
        return;
      }
      const { checkpoint, range } = parts[index++];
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

async function* transfer<T extends Transfer>(
  part: T,
  key: string | null,
  advance: Advance,
  label: string,
  signal?: AbortSignal,
  fallback?: T[],
) {
  const { path, length: size, range } = part;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  let idle = setTimeout(abort, 30000);
  try {
    // Follow Hugging Face's signed CDN redirect afresh on each attempt.
    // Don't forward credentials, a referrer, or any article data.
    const res = await fetch(range ? path : path + "?install=" + key, {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: range && size !== range.size ? { Range: `bytes=${range.start}-${range.end}` } : {},
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const full = fallback && res.status === 200 && !res.headers.has("content-range");
    if (
      !full &&
      range &&
      size !== range.size &&
      (res.status !== 206 ||
        res.headers.get("content-range") !== `bytes ${range.start}-${range.end}/${range.size}`)
    )
      throw new Error("Unexpected model range response");

    // A full response starts at byte zero, even if we requested a later range
    // to resume. Consume saved spans without rewriting or counting them again.
    const targets = full ? fallback : [part];
    if (!res.body) throw new Error("Missing response body");
    const reader = res.body.getReader();
    let pending: Uint8Array = new Uint8Array();
    for (const target of targets) {
      const data = target.done ? null : new Uint8Array(target.length);
      let offset = 0;
      while (offset < target.length) {
        if (!pending.length) {
          const { value, done } = await reader.read();
          if (done) throw new Error("Incomplete response");
          clearTimeout(idle);
          idle = setTimeout(abort, 30000);
          pending = value;
        }
        const n = Math.min(pending.length, target.length - offset);
        data?.set(pending.subarray(0, n), offset);
        pending = pending.subarray(n);
        offset += n;
        // A retry may replay part of a checkpoint that wasn't saved yet.
        if (data && offset > (target.counted ?? 0)) {
          advance(offset - (target.counted ?? 0));
          target.counted = offset;
        }
      }
      if (target === targets.at(-1) && (pending.length || !(await reader.read()).done))
        throw new Error("Oversized response");
      if (data) yield { target, data, type: res.headers.get("Content-Type") };
    }
  } catch (cause) {
    const reason = controller.signal.aborted ? "stalled" : "failed";
    const source = range ? " from Hugging Face" : "";
    throw new Error(
      `Download of ${label}${source} ${reason}. Check your connection and retry to resume.`,
      {
        cause,
      },
    );
  } finally {
    controller.abort();
    clearTimeout(idle);
    signal?.removeEventListener("abort", abort);
  }
}
