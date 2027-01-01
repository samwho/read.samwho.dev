import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import type { Pack } from "../web/packs.ts";
import type { Article, EncodeResult } from "../web/types.ts";
import { createHash } from "node:crypto";
import { installPdf, ReloadRequired } from "../web/storage.ts";
import { pageBlocks } from "../web/pdf.ts";
import {
  readDocument,
  passages,
  importArticle,
  sharedInput,
  sharedLink,
  siteIcons,
} from "../web/articles.ts";
import { wordFrame, wordStarts, estimate, trimPadding, softenEdges } from "../web/timing.ts";
import { DownloadEstimate } from "../web/download.ts";
import { ArticleClock, GenerationEstimate } from "../web/clock.ts";
import { compressClip, restoreClip } from "../web/clips.ts";
import { speechSettings, encodeWav, passageAt } from "../web/player.ts";

// Restore actual browser globals even when an assertion fails.
const originals = new Map<string, PropertyDescriptor | undefined>();
function stub(name: "Worker" | "fetch" | "caches", value: unknown) {
  originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  originals.clear();
});

function recordFetch(
  respond: (url: string | URL, options: RequestInit) => Response | Promise<Response>,
) {
  const calls: [string | URL, RequestInit][] = [];
  stub("fetch", async (url: string | URL, options: RequestInit = {}) => {
    calls.push([url, options]);
    return respond(url, options);
  });
  return calls;
}

test("a CDN that ignores Range streams verified checkpoints and resumes at the first gap", async () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const pack: Pack = {
    key: "test",
    files: [["model.bin", 8, "model"]],
    remote: { model: "https://example.org/model.bin" },
    chunks: { model: ["abc", "def", "gh"].map((s) => [s.length, hash(s)]) },
  };
  const stores = new Map<string, Map<string, Response>>();
  stub("caches", {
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
  const install = () => installPdf(pack, track, () => {});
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

test("sampling overrides preserve defaults, zero and unsigned seed limits", () => {
  assert.deepEqual(speechSettings(""), {});
  assert.deepEqual(speechSettings("?temperature=0&seed=0"), { temperature: 0, seed: 0 });
  assert.deepEqual(speechSettings("?temperature=.25&seed=4294967295"), {
    temperature: 0.25,
    seed: 0xffffffff,
  });
  for (const pair of ["-1&seed=3.1", "1.1&seed=-1", "NaN&seed=4294967296", "&seed="])
    assert.deepEqual(speechSettings("?temperature=" + pair), {});
});

test("lossless clip storage preserves WAV bytes even across signed overflow", async () => {
  const pcm = Float32Array.from({ length: 24001 }, (_, i) => [-1, 1, 0, 0.125, -0.75][i % 5]);
  const wav = encodeWav(pcm);
  const packed = await compressClip(wav);
  assert.ok(packed.size < wav.size);
  const restored = await restoreClip(packed);
  assert.equal(restored.type, "audio/wav");
  assert.deepEqual(await restored.arrayBuffer(), await wav.arrayBuffer());
  const tiny = encodeWav(pcm.slice(0, 5));
  assert.equal(await compressClip(tiny), tiny);
  assert.equal(await restoreClip(tiny), tiny);
});

test("token budgets keep long ordinary paragraphs but split dense text at Unicode boundaries", () => {
  const text = "word ".repeat(110).trim();
  const tokenizer = { encode: (s: string) => s.split(/\s+/) };
  assert.deepEqual(
    passages(text, tokenizer).map((p) => p.text),
    [text],
  );
  const dense = "😀a".repeat(150);
  const parts = passages(dense, { encode: (s) => new TextEncoder().encode(s) });
  assert.equal(parts.map((p) => p.text).join(""), dense);
  assert.ok(
    parts.every((p) => p.text.isWellFormed() && new TextEncoder().encode(p.text).length <= 160),
  );
});

test("generation ETA measures words within passages, not passage count or playback time", () => {
  const clock = new ArticleClock([10, 90].map((length) => ({ words: Array(length) })));
  const estimate = new GenerationEstimate(5000, 0);
  assert.deepEqual(estimate.sample(5100, clock, 0, 1), { done: 1, seconds: null });
  assert.deepEqual(estimate.sample(5500, clock, 0, 5), { done: 5, seconds: 9.5 });
  // Expanded abbreviations can't make an unfinished passage appear complete.
  assert.equal(estimate.sample(5800, clock, 0, 13).done, 9);
  clock.add(0, 6);
  assert.deepEqual(estimate.sample(6000, clock, 1, 0), { done: 10, seconds: 9 });
  assert.deepEqual(estimate.sample(7000, clock, 1, 10), { done: 20, seconds: 8 });
  const retry = new GenerationEstimate(30000, clock.generated);
  assert.deepEqual(retry.sample(31000, clock, 1, 10), { done: 20, seconds: 8 });
});

test("article clock stays blank until the last passage has a measured duration", () => {
  const clock = new ArticleClock([2, 6, 4].map((length) => ({ words: Array(length) })));
  assert.equal(clock.label(0), "");
  clock.add(0, 1);
  assert.equal(clock.label(0), "");
  clock.move(2);
  clock.add(1, 8);
  assert.equal(clock.label(1.5), "");
  clock.add(2, 5);
  assert.equal(clock.label(1.5), "0:10 / 0:14");
  clock.move(3);
  assert.equal(clock.label(0), "0:14 / 0:14");
  clock.move(0);
  assert.equal(clock.label(0), "0:00 / 0:14");
});
test("the media clock can skip many passages in either direction after suspension", () => {
  const clips = [0, 1.25, 3, 4.5, 6].map((start) => ({ start }));
  assert.equal(passageAt(clips, 0), 0);
  assert.equal(passageAt(clips, 6.1), 4);
  assert.equal(passageAt(clips, 1.25), 1);
  assert.equal(passageAt(clips, 4.5), 3);
  assert.equal(passageAt(clips, 1.249), 0);
});

test("15 ms passage fades leave the timing and the interior of speech intact", () => {
  const samples = new Float32Array(24000).fill(1);
  softenEdges(samples, 24000);
  assert.equal(samples[0], 0);
  assert.equal(samples.at(-1), 0);
  assert.equal(samples[180], 0.5);
  assert.equal(samples.at(-181), 0.5);
  assert.ok(samples.subarray(360, -360).every((n) => n === 1));
});

test("intermediate MP3 frames concatenate byte-for-byte to one uninterrupted encode", async () => {
  const { Mp3Encoder } = await import("@breezystack/lamejs");
  const worker = new Worker(new URL("../web/mp3.ts", import.meta.url));
  const samples = Float32Array.from({ length: 24000 }, (_, i) => Math.sin(i / 10) / 2);
  function append(blob: Blob, last: boolean) {
    return new Promise<ArrayBuffer>((resolve, reject) => {
      worker.onerror = reject;
      worker.onmessage = ({ data }: MessageEvent<EncodeResult>) => {
        if ("error" in data) return reject(new Error(data.error));
        if (data.last !== last) return reject(new Error("Unexpected flush"));
        resolve(data.bytes);
      };
      worker.postMessage({ blob, last });
    });
  }
  const first = await append(encodeWav(samples.slice(0, 7300)), false);
  assert.ok(first.byteLength > 0);
  const second = await append(await compressClip(encodeWav(samples.slice(7300))), true);
  worker.terminate();
  const audio = new Blob([first, second]);
  const encoder = new Mp3Encoder(1, 24000, 64);
  const pcm = Int16Array.from(samples, (n) => Math.round(n * 32768));
  const expected = new Blob([encoder.encodeBuffer(pcm).slice(), encoder.flush().slice()]);
  assert.deepEqual(await audio.arrayBuffer(), await expected.arrayBuffer());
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
  assert.equal(sample(1000), "5.0 MB/s · 19s left");
  for (const ms of [1100, 1300, 1500, 1700, 1800, 2500, 3200]) sample(ms);
  assert.equal(sample(7000), "5.0 MB/s · 13s left");
  assert.equal(sample(20000), "Finishing…");
});

test("the ETA reacts faster to slowdowns than bursts, and drops stale estimates during stalls", () => {
  const transfer = new DownloadEstimate(0);
  assert.match(transfer.sample(10000, 100e6, 400e6), /^10\.0 MB/);
  // Two seconds at 2 MB/s: the lifetime average would still be 8.7 MB/s.
  assert.match(transfer.sample(12000, 104e6, 400e6), /^5\.9 MB/);
  // Two seconds at 20 MB/s: use the more cautious slow estimate.
  assert.match(transfer.sample(14000, 144e6, 400e6), /^11\.1 MB/);
  assert.equal(transfer.sample(19000, 144e6, 400e6), "Waiting for data…");
  assert.equal(transfer.sample(19200, 144e6, 400e6), "Waiting for data…");
  assert.equal(transfer.sample(20200, 144.5e6, 400e6), "500 kB/s · 8m 30s left");
});

test("sentence focus follows the text across audio clip boundaries", () => {
  const text = `First sentence. Second sentence. ${"Long ".repeat(60)}ending.`;
  const parts = passages(text, { encode: (piece) => Array.from(piece) });
  assert.ok(parts.length > 2);
  assert.deepEqual(
    parts[0].words.map((word) => word.sentence),
    [0, 0, 1, 1],
  );
  for (const part of parts.slice(1)) {
    assert.ok(part.words.every((word) => word.sentence === 2));
  }
});

test("passages keep offsets through punctuation, long words and paragraphs", () => {
  const text = `Wait… really? Yes.\n\nYou're on page 5. ${"😀test".repeat(65)} The end.`;
  const parts = passages(text, { encode: (text) => Array.from(text) });
  assert.equal(parts[0].text, "Wait… really? Yes.");
  assert.equal(parts[1].paragraph, 1);
  assert.ok(parts.length >= 3);
  for (const { text: chunk, words, paragraph } of parts) {
    assert.ok(Array.from(chunk).length <= 160 && chunk.isWellFormed());
    const original = text.split("\n\n")[paragraph];
    for (const { start, value } of words)
      assert.equal(original.slice(start, start + value.length), value);
  }
});

test("keep paragraphs together, wrapping long ones at sentence boundaries", () => {
  const first = "First sentence.  " + "more ".repeat(58) + "done.";
  const last = "Another sentence follows. One more.";
  assert.deepEqual(
    passages(first + " " + last + "\n\nNext.", {
      encode: (text) => ({ length: Math.ceil(text.length / 2) }),
    }).map((p) => p.text),
    [first, last, "Next."],
  );
});

test("shortcut links preserve query parameters and reject unsafe automatic requests", () => {
  const url = "https://example.org/story?one=a+b&two=%23a&token=a=b";
  const link = (value: string) => "#url=" + encodeURIComponent(value);
  assert.equal(sharedLink(link(url + "#section")), url);
  assert.equal(sharedLink(link("http://example.org/story")), "http://example.org/story");
  assert.throws(() => sharedLink(link(url) + "&url=https://example.net"));
  for (const value of [
    "",
    "pasted text",
    "javascript:alert(1)",
    "file:///a",
    "https://user:pass@example.org/",
    "http://127.1",
    "http://[::1]",
    "http://localhost/",
    "https://box.local",
    "https://example.org:8000/",
    "https://example.org/" + "a".repeat(4096),
  ])
    assert.throws(() => sharedLink(link(value)), /public/);
});

test("share targets distinguish standalone Android links from shared prose", () => {
  const url = "https://example.org/hello?a=b+c&next=%23";
  const hash = (fields: Record<string, string>) => "#" + new URLSearchParams(fields);
  assert.deepEqual(sharedInput(hash({ url })), { url, text: "" });
  assert.deepEqual(sharedInput(hash({ text: url + "#top" })), { url, text: "" });
  const text = "Look here: " + url + "\n\nMore text & ☕.";
  assert.deepEqual(sharedInput(hash({ text })), { url: "", text });
  assert.throws(() => sharedInput(hash({ text: "http://localhost/private" })), /public/);
  assert.throws(() => sharedInput(hash({ url: "javascript:alert(1)" })), /public/);
  assert.throws(() => sharedInput("#text=one&text=two"));
  assert.throws(() => sharedInput("#share-error=length"), /100,000/);
  assert.throws(() => sharedInput("#share-error=invalid"));
});

test("pasted text stays local, including embedded URLs", async () => {
  const fetch = recordFetch(() => {
    throw new Error("unexpected request");
  });
  const input = await importArticle({
    text: "A short   story.\n\nRead https://example.org for more.",
  });
  assert.equal(input.text, "A short story.\n\nRead https://example.org for more.");
  assert.equal(input.title, "");
  await assert.rejects(importArticle({ text: "x".repeat(100001) }));
  await assert.rejects(importArticle({ text: "  \n " }));
  await assert.rejects(importArticle({ url: "https://user:pass@example.org/private" }));
  const only = "https://example.org/story";
  assert.equal((await importArticle({ text: only })).text, only);
  await assert.rejects(importArticle({ url: only, text: "also pasted" }), /choose one/i);
  await assert.rejects(importArticle({ url: "not a URL" }), /valid URL/i);
  assert.equal(fetch.length, 0);
});

test("local HTML uses the extractor without a page URL or network artwork", async () => {
  const requests = recordFetch(() => {
    throw new Error("unexpected request");
  });
  const file = new File(["<article>A story.</article>"], "A walk.HTM");
  stub(
    "Worker",
    class {
      onmessage!: (event: { data: unknown }) => void;
      postMessage({ bytes, url }: { bytes: Uint8Array; url?: string }) {
        assert.equal(url, undefined);
        assert.equal(new TextDecoder().decode(bytes), "<article>A story.</article>");
        this.onmessage({ data: { author: "Sam", text: "A story.", icons: ["/icon.png"] } });
      }
      terminate() {}
    },
  );
  assert.deepEqual(await importArticle({ file }), {
    title: "A walk",
    author: "Sam",
    text: "A story.",
  });
  await assert.rejects(importArticle({ file, url: "https://example.org" }), /choose one/i);
  await assert.rejects(importArticle({ file, text: "also pasted" }), /choose one/i);
  assert.equal(requests.length, 0);
});

test("local files use the same PDF signature check and size limit as links", async () => {
  const pdf = new File(["%PDF-1.7"], "document.html", { type: "text/html" });
  assert.equal((await readDocument(pdf)).pdf, true);
  const invalid = new File(["not a PDF"], "document.pdf", { type: "application/pdf" });
  await assert.rejects(importArticle({ file: invalid }), /HTML or PDF/);
  const large = new File([], "large.html");
  Object.defineProperty(large, "size", { value: 100 * 1024 * 1024 + 1 });
  await assert.rejects(importArticle({ file: large }), /100 MiB/);
});

test("the URL field defaults to HTTPS and respects an explicit HTTP scheme", async () => {
  const requests = recordFetch(async () => new Response("not HTML"));
  for (const [input, expected] of [
    ["samwho.dev/memory-allocation", "https://samwho.dev/memory-allocation"],
    [" www.example.org ", "https://www.example.org/"],
    ["//example.org/path?q=test#intro", "https://example.org/path?q=test"],
    ["http://example.org/story", "http://example.org/story"],
  ]) {
    await assert.rejects(importArticle({ url: input }), /HTML/);
    assert.equal(String(requests.at(-1)![0]), expected);
  }
  for (const input of ["ftp://example.org", "javascript:alert(1)", "/example.org/story"]) {
    await assert.rejects(importArticle({ url: input }), /valid URL/);
  }
  assert.equal(requests.length, 4);
  assert.equal((await importArticle({ text: "example.org/story" })).text, "example.org/story");
  assert.equal(requests.length, 4);
});

test("artwork uses only public same-site icons, never the private article query", () => {
  const page = new URL("https://example.org/blog/post?token=private#heading");
  assert.deepEqual(
    siteIcons(page, [
      "https://tracker.example/f.png",
      "data:image/png,abc",
      "//localhost/",
      "#fragment",
      "https://user:pass@example.org/favicon.ico",
      "./touch.png#icon",
      "/icon.svg",
    ]),
    [
      "https://example.org/blog/touch.png",
      "https://example.org/icon.svg",
      "https://example.org/favicon.ico",
    ],
  );
  assert.deepEqual(siteIcons(new URL("http://127.0.0.1/news")), []);
});

test("a blocked page gets one same-origin POST containing only the URL without a fragment", async () => {
  const link = "https://samwho.dev/memory-allocation";
  const requests = recordFetch(async (url) => {
    if (url === "./article")
      return new Response("<html>Article</html>", { headers: { "x-article-type": "html" } });
    throw new TypeError("Failed to fetch");
  });
  const stages: string[] = [];
  stub(
    "Worker",
    class {
      onmessage!: (event: { data: Article }) => void;
      postMessage({ bytes }: { bytes: Uint8Array }) {
        assert.equal(new TextDecoder().decode(bytes), "<html>Article</html>");
        this.onmessage({ data: { title: "Memory Allocation", text: "A paragraph." } });
      }
      terminate() {}
    },
  );
  const result = await importArticle({ url: link + "#start" }, (stage) => stages.push(stage));
  assert.equal(result.title, "Memory Allocation");
  assert.equal(result.hostname, "samwho.dev");
  assert.equal(result.text, "A paragraph.");
  assert.equal(stages.length, 3);
  assert.match(stages[0], /browser/);
  assert.match(stages[1], /server/);
  assert.match(stages[2], /Extracting/);
  assert.equal(requests.length, 2);
  const [url, direct] = requests[0];
  assert.equal(String(url), link);
  assert.equal(direct.mode, "cors");
  const [endpoint, fallback] = requests[1];
  assert.equal(endpoint, "./article");
  assert.equal(fallback.method, "POST");
  assert.equal(fallback.mode, "same-origin");
  assert.equal(fallback.redirect, "error");
  assert.deepEqual(JSON.parse(String(fallback.body)), { url: link });
  for (const options of [direct, fallback]) {
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
  }
});

test("a failing fallback stops and suggests pasting text", async () => {
  const requests = recordFetch(async () => new Response(null, { status: 403 }));
  await assert.rejects(importArticle({ url: "https://example.org" }), /paste/i);
  assert.equal(requests.length, 2);
});

test("known non-HTML, oversized and local pages aren't sent to the server", async () => {
  const requests = recordFetch(async (url) => {
    assert.ok(url instanceof URL);
    if (url.hostname === "localhost") throw new TypeError();
    if (url.pathname === "/large")
      return new Response("large", {
        headers: { "Content-Type": "text/html", "Content-Length": String(100 * 1024 * 1024 + 1) },
      });
    return new Response("text");
  });
  await assert.rejects(importArticle({ url: "https://example.org/image" }), /HTML/);
  await assert.rejects(importArticle({ url: "https://example.org/large" }), /100 MiB/);
  await assert.rejects(importArticle({ url: "http://localhost/" }), /paste/i);
  assert.equal(requests.length, 3);
});

test("sniff PDFs across chunk boundaries, retain original bytes and reject other types", async () => {
  for (const type of ["application/octet-stream", "application/pdf", "text/html"]) {
    const body = new ReadableStream({
      start(controller) {
        for (const part of ["%", "PD", "F-1.7"]) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    const result = await readDocument(new Response(body, { headers: { "Content-Type": type } }));
    assert.equal(result.pdf, true);
    assert.equal(new TextDecoder().decode(result.bytes), "%PDF-1.7");
  }
  await assert.rejects(
    readDocument(new Response("other", { headers: { "Content-Type": "application/pdf" } })),
    /HTML page or PDF/,
  );
  const html = await readDocument(
    new Response(new Uint8Array(5 * 1024 * 1024), { headers: { "Content-Type": "text/html" } }),
  );
  assert.equal(html.pdf, false);
});

test("PDF blocks use model reading order, skip furniture and undo line hyphenation", () => {
  const boxes = new Float32Array([
    22, 0.99, 400, 50, 700, 300, 14, 12, 0.95, 0, 0, 700, 40, 1, 22, 0.8, 0, 50, 350, 300, 4,
  ]);
  const run = (x: number, y: number, text: string) => ({ x, y, w: 50, h: 10, text });
  const blocks = pageBlocks(boxes, [
    run(410, 60, "Second"),
    run(10, 20, "Header"),
    run(20, 75, "tence"),
    run(20, 60, "First sen-"),
  ]);
  assert.deepEqual(
    blocks.map((b) => b.text),
    ["First sentence", "Second"],
  );
  const sparse = [run(30, 30, "A short page.")];
  assert.equal(pageBlocks(new Float32Array(), sparse)[0].text, "A short page.");
  assert.deepEqual(pageBlocks(new Float32Array([21, 0.9, 0, 0, 500, 500, 1]), sparse), []);
});

test("trim padding only outside speech and keep longer breaks between paragraphs", () => {
  const rate = 24000;
  const ms = rate / 1000;
  const audio = new Float32Array(2200 * ms);
  audio.fill(0.08, 200 * ms, 400 * ms);
  audio.fill(0.003, 1200 * ms, 1400 * ms); // quiet final sound after an internal pause
  const part = { paragraph: 0, text: "A sentence." };
  for (const [current, next, tail] of [
    [part, part, 90],
    [part, { paragraph: 1 }, 420],
    [{ ...part, text: "Still speaking," }, part, 90],
  ] as const) {
    const clip = trimPadding(audio, rate, current, next);
    assert.deepEqual(clip, audio.slice(140 * ms, (1400 + tail) * ms));
  }
  const short = audio.slice(190 * ms, 410 * ms);
  assert.deepEqual(trimPadding(short, rate, part), short);
  const quiet = new Float32Array(rate).fill(0.0001);
  assert.deepEqual(trimPadding(quiet, rate, part), quiet);
});

test("native timestamps map multiple tokens to a word and account for leading trim", () => {
  const part = {
    words: [
      { value: "Re-read", start: 32 },
      { value: "this!", start: 40 },
    ],
  };
  const stamps = [
    { text: "Re", start: 0.25 },
    { text: "read", start: 0.5 },
    { text: "this", start: 1 },
  ];
  assert.deepEqual(
    wordStarts(part, stamps, new Float32Array(48000).subarray(3000), 24000),
    [0.125, 0.875],
  );
});

test("the box anticipates the next onset without advancing the spoken sentence", () => {
  const starts = [0, 0.5, 0.625, 0.625];
  assert.deepEqual(wordFrame(starts, 0.375, 1), { word: 0, target: 0, slideMs: 0 });
  assert.deepEqual(wordFrame(starts, 0.4375, 1), { word: 0, target: 1, slideMs: 22.5 });
  assert.deepEqual(wordFrame(starts, 0.46875, 1), { word: 0, target: 1, slideMs: 0 });
  assert.deepEqual(wordFrame(starts, 0.375, 2), { word: 0, target: 1, slideMs: 31.25 });
  assert.deepEqual(wordFrame(starts, 0.5, 1), { word: 1, target: 1, slideMs: 0 });
  assert.deepEqual(wordFrame(starts, 0.5625, 1), { word: 1, target: 1, slideMs: 0 });
  assert.deepEqual(wordFrame(starts, 0.59375, 1), { word: 1, target: 3, slideMs: 15.625 });
  assert.deepEqual(wordFrame(starts, 0.625, 1), { word: 3, target: 3, slideMs: 0 });
});

test("estimated highlights stay on the playback clock", () => {
  const pcm = new Float32Array(24000).fill(0.1);
  const times = estimate(pcm, [{ value: "One" }, { value: "two" }]);
  assert.deepEqual(times, [0, 0.5]);
});
