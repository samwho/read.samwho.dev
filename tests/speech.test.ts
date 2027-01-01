import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import { restoreGlobals, stub } from "./stubs.ts";
import { encodeClip, compressClip, restoreClip } from "../web/speech/clips.ts";
import { Narrator, speechSettings } from "../web/speech/generation.ts";
import type { EncodeRequest, EncodeResult, SpeechRequest } from "../web/speech/messages.ts";
import { wordStarts, estimate, trimPadding, softenEdges } from "../web/speech/timing.ts";
import { passages } from "../web/speech/passages.ts";
import { preferredVoice } from "../web/speech/voices.ts";

afterEach(restoreGlobals);

test("voice selection prioritises a saved voice, then browser languages and regional accents", () => {
  assert.equal(preferredVoice("Old Mortlake", ["de-DE"]), "Old Mortlake");
  assert.equal(preferredVoice("Removed voice", ["ja-JP", "fr-CA", "en-US"]), "Coralie");
  assert.equal(preferredVoice(null, ["en-GB"]), "Reuben");
  assert.equal(preferredVoice(null, ["en-US"]), "Miles");
  assert.equal(preferredVoice(null, ["es-ES"]), "Alba");
  assert.equal(preferredVoice(null, ["es-MX"]), "Aldo");
  assert.equal(preferredVoice(null, ["es-419"]), "Aldo");
  assert.equal(preferredVoice(null, ["de"]), "Anton");
  assert.equal(preferredVoice(null, ["pt-BR"]), "Davi");
  assert.equal(preferredVoice(null, ["invalid locale", "ja-JP"]), "Reuben");
});

test("a GPU error retries on CPU and an encoder retry reuses completed speech", async () => {
  await checkSpeechRetry("", [false, true]);
});

test("the CPU override skips the GPU attempt from the first passage", async () => {
  await checkSpeechRetry("?seed=42&backend=cpu", [true]);
});

async function checkSpeechRetry(search: string, expectedCpuOnly: boolean[]) {
  stub("location", { search });
  const requests: SpeechRequest[] = [];
  let encodes = 0;
  stub(
    "Worker",
    class {
      onmessage!: (event: { data: unknown }) => void;
      postMessage(request: SpeechRequest | EncodeRequest) {
        if ("voiceId" in request) {
          requests.push(request);
          const data = request.cpuOnly
            ? {
                pcm: new Float32Array(2400).fill(0.1),
                wordTimestamps: [{ text: "Hello", start: 0 }],
              }
            : { error: "GPU unavailable", delegate: "GPU" };
          this.onmessage({ data });
        } else {
          const data =
            ++encodes === 1
              ? { error: "Encoder stopped" }
              : { bytes: new Uint8Array([42]).buffer, last: request.last };
          this.onmessage({ data });
        }
      }
      terminate() {}
    },
  );

  const timings: number[] = [];
  const failure = Promise.withResolvers<string>();
  const download = Promise.withResolvers<Blob>();
  const narrator = new Narrator({
    preparing() {},
    generating() {},
    buffered(duration) {
      timings.push(duration);
    },
    encoded(_, __, file) {
      if (file) download.resolve(file);
    },
    failed: failure.resolve,
  });
  narrator.start(passages("Hello", { encode: Array.from }), "Reuben");
  assert.match(await failure.promise, /encode/);
  narrator.retry();
  const file = await download.promise;
  assert.equal(file.type, "audio/mpeg");
  assert.deepEqual(
    requests.map((request) => request.cpuOnly),
    expectedCpuOnly,
  );
  assert.equal(encodes, 2);
  assert.deepEqual(timings, [0.1]);
}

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

test("15 ms passage fades leave the timing and the interior of speech intact", () => {
  const samples = new Float32Array(24000).fill(1);
  softenEdges(samples, 24000);
  assert.equal(samples[0], 0);
  assert.equal(samples.at(-1), 0);
  assert.equal(samples[180], 0.5);
  assert.equal(samples.at(-181), 0.5);
  assert.ok(samples.subarray(360, -360).every((n) => n === 1));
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

test("estimated highlights stay on the playback clock", () => {
  const pcm = new Float32Array(24000).fill(0.1);
  const times = estimate(pcm, [{ value: "One" }, { value: "two" }]);
  assert.deepEqual(times, [0, 0.5]);
});

test("lossless clip storage preserves PCM samples even across signed overflow", async () => {
  const pcm = Float32Array.from({ length: 24001 }, (_, i) => [-1, 1, 0, 0.125, -0.75][i % 5]);
  const original = encodeClip(pcm);
  const packed = await compressClip(original);
  assert.ok(packed.size < original.size);
  const restored = await restoreClip(packed);
  assert.deepEqual(
    new Int16Array(await restored.arrayBuffer()).slice(0, 5),
    new Int16Array([-32768, 32767, 0, 4096, -24576]),
  );
  assert.deepEqual(await restored.arrayBuffer(), await original.arrayBuffer());
  const tiny = encodeClip(pcm.slice(0, 5));
  assert.equal(await compressClip(tiny), tiny);
  assert.equal(await restoreClip(tiny), tiny);
});

test("intermediate MP3 frames concatenate byte-for-byte to one uninterrupted encode", async () => {
  const { Mp3Encoder } = await import("@breezystack/lamejs");
  const worker = new Worker(new URL("../web/speech/workers/mp3.ts", import.meta.url));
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
  const first = await append(encodeClip(samples.slice(0, 7300)), false);
  assert.ok(first.byteLength > 0);
  const second = await append(await compressClip(encodeClip(samples.slice(7300))), true);
  worker.terminate();
  const audio = new Blob([first, second]);
  const encoder = new Mp3Encoder(1, 24000, 64);
  const pcm = Int16Array.from(samples, (n) => Math.round(n * 32768));
  const expected = new Blob([encoder.encodeBuffer(pcm).slice(), encoder.flush().slice()]);
  assert.deepEqual(await audio.arrayBuffer(), await expected.arrayBuffer());
});
