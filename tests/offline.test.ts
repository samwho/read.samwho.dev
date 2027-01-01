import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import { recordFetch, restoreGlobals, stub } from "./stubs.ts";
import { createHash } from "node:crypto";
import { ReloadRequired, type Pack } from "../web/offline/packs.ts";
import { planPdf, planSpeech } from "../web/offline/install.ts";
import { SetupError, setupFailure } from "../web/offline/errors.ts";
import { DownloadEstimate } from "../web/estimates.ts";

afterEach(restoreGlobals);

function mockCaches() {
  const stores = new Map<string, Map<string, Response>>();
  stub("caches", {
    has: (name: string) => stores.has(name),
    open(name: string) {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        keys: () => Array.from(store.keys(), (url) => ({ url })),
        match: (url: string) => store.get(url),
        put: (url: string, response: Response) => store.set(url, response),
      };
    },
    delete: (name: string) => stores.delete(name),
  });
  return stores;
}

test("speech and PDF downloads independently count missing files and checkpoints", async () => {
  const stores = mockCaches();
  const runtime: Pack = {
    key: "runtime",
    files: [["extractor.wasm", 50, "wasm"]],
    remote: {},
    chunks: { wasm: [[12, "chunk"]] },
  };
  const phonon: Pack = {
    key: "phonon",
    files: [["speech.bin", 100, "speech"]],
    remote: {},
    chunks: {},
  };
  const pdf: Pack = {
    key: "pdf",
    files: [
      ["pdf.js", 3, "script"],
      ["layout.bin", 8, "model"],
    ],
    remote: { model: "https://example.org/layout.bin" },
    chunks: {
      model: [
        [5, "first"],
        [3, "last"],
      ],
    },
  };
  const speech = () => planSpeech({ runtime, phonon, pdf });
  assert.equal((await speech())?.bytes, 112);
  assert.equal((await planPdf(pdf))?.bytes, 11);
  assert.equal(stores.size, 0);
  const save = async (cache: string, path: string) => {
    const store = await caches.open(cache);
    const url = new URL(path, import.meta.resolve("../web/offline/install.ts"));
    await store.put(url.href, new Response());
  };
  await save("read-pack-pdf", "pdf.js");
  await save("read-parts-pdf-model", "vendor/chunks/model/0-first");
  await save("read-pack-phonon", "speech.bin");
  assert.equal((await speech())?.bytes, 12);
  assert.equal((await planPdf(pdf))?.bytes, 3);
  await save("read-pack-runtime", "extractor.wasm");
  assert.equal(await speech(), null);
  assert.equal((await planPdf(pdf))?.bytes, 3);
});

test("a CDN that ignores Range streams verified checkpoints and resumes at the first gap", async () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const pack: Pack = {
    key: "test",
    files: [["model.bin", 8, "model"]],
    remote: { model: "https://example.org/model.bin" },
    chunks: { model: ["abc", "def", "gh"].map((s) => [s.length, hash(s)]) },
  };
  const stores = mockCaches();

  const requests: (string | null)[] = [];
  recordFetch((_, options) => {
    requests.push(new Headers(options.headers).get("Range"));
    // The first response crosses a checkpoint boundary, then fails verification.
    const pieces = requests.length === 1 ? ["abcd", "XXgh"] : ["ab", "cdefg", "h"];
    return new Response(
      new ReadableStream({
        start(controller) {
          for (const piece of pieces) controller.enqueue(new TextEncoder().encode(piece));
          controller.close();
        },
      }),
    );
  });
  const progress: number[] = [];
  const track = (_: string, bytes: number) => progress.push(bytes);
  const install = async () => (await planPdf(pack))!.start(track);
  await assert.rejects(install, ReloadRequired);
  const partial = stores.get("read-parts-test-model")!;
  assert.equal(partial.size, 1);
  const saved = [...partial.values()][0];
  progress.length = 0;
  await install();
  assert.deepEqual(requests, ["bytes=0-2", "bytes=3-5"]);
  assert.equal([...partial.values()][0], saved);
  assert.equal(progress[0], 3);
  assert.equal(Math.max(...progress), 8);
  assert.equal(await [...stores.get("read-pack-test")!.values()][0].text(), "abcdefgh");
  assert.equal(stores.has("read-parts-test-model"), false);
});

test("a cache failure names the operation, not just the current download phase", async () => {
  const pack: Pack = {
    key: "test",
    files: [["vendor/pdf/layout.onnx", 1, "hash"]],
    chunks: {},
    remote: {},
  };
  stub("caches", {
    has: () => true,
    open: () => {
      throw new TypeError("Internal error");
    },
  });
  await assert.rejects(planPdf(pack), (error) => {
    const { message, details } = setupFailure(error, "Checking saved PDF tools…", 2400);
    assert.match(message, /PDF tools/);
    assert.match(details, /caches.open · vendor\/pdf\nTypeError: Internal error\n2s/);
    return true;
  });
});

test("a failed checkpoint keeps quota advice and identifies the part without exposing URLs", async () => {
  const digest = createHash("sha256").update("a").digest("hex");
  const pack: Pack = {
    key: "test",
    files: [["vendor/pdf/layout.onnx", 2, "model"]],
    remote: { model: "https://example.org/layout?secret=123" },
    chunks: {
      model: [
        [1, digest],
        [1, digest],
      ],
    },
  };
  const calls = recordFetch(() => new Response("aa"));
  let writes = 0;
  stub("caches", {
    has: () => false,
    open: () => ({
      keys: () => [],
      put() {
        if (++writes === 2)
          throw new DOMException(`Storage full at ${pack.remote.model}`, "QuotaExceededError");
      },
    }),
  });
  await assert.rejects(
    async () => (await planPdf(pack))!.start(() => {}),
    (error) => {
      const { message, details } = setupFailure(error, "Downloading PDF tools", 8000, "1 / 2 MB");
      assert.match(message, /Free some space/);
      assert.match(details, /Cache.put · layout.onnx · part 2\/2/);
      assert.match(details, /QuotaExceededError/);
      assert.match(details, /1 \/ 2 MB · 8s/);
      assert.doesNotMatch(details, /example.org|secret/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test("a failed fetch retains HTTP status and retry advice", async () => {
  const pack: Pack = { key: "test", files: [["runtime.js", 1, "hash"]], chunks: {}, remote: {} };
  stub("caches", { has: () => false });
  recordFetch(() => new Response(null, { status: 503 }));
  await assert.rejects(
    async () => (await planPdf(pack))!.start(() => {}),
    (error) => {
      assert.ok(error instanceof SetupError);
      const { message, details } = setupFailure(error, "Downloading PDF tools", 500);
      assert.match(message, /retry to resume/);
      assert.match(details, /Fetch · runtime.js\nError: HTTP 503/);
      return true;
    },
  );
});

test("saved checkpoints do not inflate the transfer rate", () => {
  const estimator = new DownloadEstimate(0, 80e6);
  assert.equal(
    estimator.sample(1000, 85e6, 100e6),
    new DownloadEstimate(0).sample(1000, 5e6, 20e6),
  );
});

test("download estimates weight elapsed time, not stream callback frequency", () => {
  const estimator = new DownloadEstimate(0);
  const sample = (ms: number) => estimator.sample(ms, ms * 5_000, 100e6);
  assert.equal(sample(400), "Estimating…");
  assert.equal(sample(1000), "19s left");
  for (const ms of [1100, 1300, 1500, 1700, 1800, 2500, 3200]) sample(ms);
  assert.equal(sample(7000), "13s left");
  assert.equal(sample(20000), "Finishing…");
});

test("the ETA reacts faster to slowdowns than bursts, and drops stale estimates during stalls", () => {
  const transfer = new DownloadEstimate(0);
  assert.equal(transfer.sample(10000, 100e6, 400e6), "30s left");
  // Two seconds at 2 MB/s: the lifetime average would still be 8.7 MB/s.
  assert.equal(transfer.sample(12000, 104e6, 400e6), "50s left");
  // Two seconds at 20 MB/s: use the more cautious slow estimate.
  assert.equal(transfer.sample(14000, 144e6, 400e6), "24s left");
  assert.equal(transfer.sample(19000, 144e6, 400e6), "No data for 5s");
  assert.equal(transfer.sample(19200, 144e6, 400e6), "No data for 5s");
  assert.equal(transfer.sample(20200, 144.5e6, 400e6), "8m 30s left");
});
