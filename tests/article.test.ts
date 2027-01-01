import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import { recordFetch, restoreGlobals, stub } from "./stubs.ts";
import type { Article } from "../web/types.ts";
import { importArticle } from "../web/article/import.ts";
import { readDocument } from "../web/article/source.ts";
import { siteIcons } from "../web/article/artwork.ts";
import { sharedInput } from "../web/article/validate.ts";
import { pageBlocks } from "../web/article/layout.ts";

afterEach(restoreGlobals);

test("shortcut links preserve query parameters and reject unsafe automatic requests", () => {
  const url = "https://example.org/story?one=a+b&two=%23a&token=a=b";
  const sharedLink = (hash: string) => sharedInput(hash).url;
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
