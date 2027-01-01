import { digest, ReloadRequired } from "./packs.ts";
import { attempt, SetupError } from "./errors.ts";

export interface Part {
  // Logical model filename and part number, never the CDN URL.
  asset: string;
  path: string;
  length: number;
  // Only complete local files need their HTTP content type preserved.
  useContentType?: boolean;
  range?: { start: number; end: number; size: number };
  done?: boolean;
  counted?: number;
  checkpoint: string;
  digest: string;
  cache: Cache;
}

type Advance = (bytes: number) => void;

export function response(body: BodyInit, size: number, type: string | null) {
  return new Response(body, {
    headers: {
      "Content-Type": type ?? "application/octet-stream",
      "Content-Length": String(size),
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}

// Both full files and checkpoints must be verified before becoming visible
// in Cache Storage. Only standalone files use the origin's content type.
export async function fetchFile(
  file: Part,
  advance: Advance,
  label: string,
  {
    report,
    signal,
    fallback,
  }: {
    report?: (phase: string) => void;
    signal?: AbortSignal;
    fallback?: Part[];
  },
) {
  for await (const { target, data, type } of transfer(file, advance, label, signal, fallback)) {
    report?.("Verifying");
    const hash = await attempt(
      `Couldn’t verify the ${label}. Retry to resume.`,
      `SHA-256 · ${target.asset}`,
      () => digest(data),
    );
    if (hash !== target.digest)
      throw new ReloadRequired(`Couldn’t verify ${label}. Reload to get matching files.`, {
        cause: new Error(`SHA-256 mismatch · ${target.asset}`),
      });
    report?.("Saving");
    await attempt(
      `Couldn’t save the ${label}. Retry, then refresh if it happens again.`,
      `Cache.put · ${target.asset}`,
      () =>
        target.cache.put(
          target.checkpoint,
          response(data, target.length, target.useContentType ? type : null),
        ),
    );
    target.done = true;
  }
}

export async function fetchParts(parts: Part[], advance: Advance, label: string) {
  const cancel = new AbortController();
  async function fetchPart(part: Part, fallback?: Part[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        await fetchFile(part, advance, label, { signal: cancel.signal, fallback });
        return;
      } catch (error) {
        const cause = error instanceof SetupError ? error.cause : error;
        if (
          cancel.signal.aborted ||
          attempt >= 2 ||
          navigator.onLine === false ||
          error instanceof ReloadRequired ||
          (cause instanceof Error && cause.name === "QuotaExceededError")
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

async function* transfer(
  part: Part,
  advance: Advance,
  label: string,
  signal?: AbortSignal,
  fallback?: Part[],
) {
  const { path, length: size, range } = part;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  let idle = setTimeout(abort, 30000);
  let asset = part.asset;
  try {
    // Follow Hugging Face's signed CDN redirect afresh on each attempt.
    // Don't forward credentials, a referrer, or any article data.
    const res = await fetch(path, {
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
      asset = target.asset;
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
    throw new SetupError(
      `Download of ${label}${source} ${reason}. Check your connection and retry to resume.`,
      `Fetch · ${asset}`,
      cause,
    );
  } finally {
    controller.abort();
    clearTimeout(idle);
    signal?.removeEventListener("abort", abort);
  }
}
