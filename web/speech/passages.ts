import type { Passage, WorkerResult } from "../types.ts";

export type SplitResult = WorkerResult<{ parts: Passage[] }>;

export async function split(text: string) {
  const worker = new Worker("./split.js", { type: "module" });
  try {
    return await new Promise<Passage[]>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<SplitResult>) =>
        "error" in data ? reject(new Error(data.error)) : resolve(data.parts);
      worker.onerror = (event) =>
        reject(new Error(event.message || "Couldn’t start the speech tokenizer."));
      worker.postMessage(text);
    });
  } finally {
    worker.terminate();
  }
}

// Leave headroom below Phonon's 240-token ceiling: very long utterances
// can hit its independent audio-frame limit, especially at a slow cadence.
const passageLimit = 160;

export function passages(
  text: string,
  tokenizer: { encode(text: string): { length: number } },
): Passage[] {
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
  const out = [];
  for (const [paragraph, p] of text.split("\n\n").entries()) {
    const ends = Array.from(sentences.segment(p), ({ index, segment }) => index + segment.length);
    const fits = (piece: string) => tokenizer.encode(piece.trim()).length <= passageLimit;
    let start = 0,
      sentence = 0,
      wordSentence = 0;
    while (start < p.length) {
      // Grow a bounded prefix first: never repeatedly tokenize the entire
      // remaining article, even for input with no spaces or punctuation.
      let length = 256;
      while (start + length < p.length && fits(p.slice(start, start + length))) length *= 2;
      const prefix = p.slice(start, start + length);
      let end = start + prefix.length;
      if (!fits(prefix)) {
        const chars = Array.from(prefix);
        let low = 1,
          high = chars.length;
        while (low + 1 < high) {
          const mid = (low + high) >> 1;
          if (fits(chars.slice(0, mid).join(""))) low = mid;
          else high = mid;
        }
        end = start + chars.slice(0, low).join("").length;
      }
      if (end < p.length) {
        while (ends[sentence] <= end) sentence++;
        const boundary = ends[sentence - 1];
        const segment = p.slice(start, end);
        const clause = Math.max(
          ...[", ", "; ", ": ", " — "].map((mark) => segment.lastIndexOf(mark)),
        );
        const word = segment.lastIndexOf(" ");
        const cut =
          boundary > start
            ? boundary
            : clause > segment.length / 3
              ? start + clause + 1
              : word > 0
                ? start + word
                : end;
        // A different ending can change the final SentencePiece token.
        if (cut < end && fits(p.slice(start, cut))) end = cut;
      }
      const piece = p.slice(start, end).trimEnd();
      // Sentence boundaries belong to the paragraph, not the audio clips.
      const words = Array.from(piece.matchAll(/\S+/gu), (m) => {
        const position = start + m.index;
        while (ends[wordSentence] <= position) wordSentence++;
        return { value: m[0], start: position, sentence: wordSentence };
      });
      if (/[\p{L}\p{N}]/u.test(piece)) out.push({ paragraph, words, text: piece });
      start = end;
      while (start < p.length && /\s/u.test(p[start])) start++;
    }
  }
  return out;
}
