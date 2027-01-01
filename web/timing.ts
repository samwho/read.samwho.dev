import type { Passage, SpeechClip } from "./types.ts";

type Words = { value: string }[];
type Paragraph = { paragraph: Passage["paragraph"]; text?: string };

// Speech can have padding at both ends of each utterance. Only shorten quiet edges, never
// pauses within speech. Leave room for breaths, soft consonants and releases.
export function trimPadding(pcm: Float32Array, rate: number, part: Paragraph, next?: Paragraph) {
  const frame = Math.round(rate / 100); // 10 ms
  const threshold = 10 ** (-55 / 10); // mean square, -55 dBFS
  function quiet(start: number) {
    let energy = 0;
    for (let i = start; i < start + frame; i++) energy += pcm[i] ** 2;
    return energy < frame * threshold;
  }

  let start = 0,
    end = pcm.length;
  while (start + frame <= end && quiet(start)) start += frame;
  while (end - frame >= start && quiet(end - frame)) end -= frame;
  if (end - start < frame) return pcm;

  const paragraphBreak = next && next.paragraph !== part.paragraph;
  // The next clip already retains 60 ms before speech starts.
  const tail = paragraphBreak ? 42 : 9;
  return pcm.subarray(Math.max(0, start - 6 * frame), end + tail * frame);
}

// Phonon can produce a short transient even in the quiet leading padding.
// Taper after trimming, without shifting the word clock or adding silence.
export function softenEdges(samples: Float32Array, rate: number) {
  const n = Math.min(Math.round(rate * 0.015), Math.floor(samples.length / 2));
  for (let i = 0; i < n; i++) {
    const gain = 0.5 - 0.5 * Math.cos((Math.PI * i) / n);
    samples[i] *= gain;
    samples[samples.length - 1 - i] *= gain;
  }
}

// Fallback when a clip lacks timestamps: share the *voiced* frames of this actual
// utterance among its words. A pause shouldn't eat into the next word.
export function estimate(pcm: Float32Array, words: Words) {
  const energy: number[] = [];
  for (let i = 0; i < pcm.length; i += 480) {
    let sum = 0;
    for (let j = i; j < Math.min(i + 480, pcm.length); j++) sum += pcm[j] ** 2;
    energy.push(Math.min(1, Math.sqrt(sum / 480) * 80));
  }
  const weights = words.map((w) => 1 + w.value.replace(/[^\p{L}\p{N}]/gu, "").length ** 0.8);
  const total = weights.reduce((a, b) => a + b, 0);
  const voiced = energy.reduce((a, b) => a + b, 0);
  let frame = 0,
    elapsed = 0,
    weight = 0;
  return weights.map((w) => {
    while (elapsed < (weight * voiced) / total && frame < energy.length) elapsed += energy[frame++];
    weight += w;
    return frame * 0.02;
  });
}

// Let the eye lead the audio slightly without advancing sentence focus.
// Measure in real milliseconds and shorten the lead for quick words.
export function wordFrame(starts: number[], time: number, rate: number) {
  let word = 0;
  while (word + 1 < starts.length && starts[word + 1] <= time) word++;
  const onset = starts[word + 1];
  if (onset !== undefined) {
    const remaining = ((onset - time) * 1000) / rate;
    const duration = ((onset - starts[word]) * 1000) / rate;
    const lead = Math.min(40, duration / 8);
    if (remaining <= Math.min(lead + 60, duration / 3)) {
      let target = word + 1;
      while (starts[target + 1] === onset) target++;
      return { word, target, slideMs: Math.max(0, remaining - lead) };
    }
  }
  return { word, target: word, slideMs: 0 };
}

// Phonon returns normalized words, not character offsets. Most match our
// whitespace spans one-to-one. When punctuation joins words or a long word
// splits, match their letters in order without shifting later highlights.
export function wordStarts(
  { words }: { words: Words },
  timestamps: SpeechClip["wordTimestamps"] | undefined,
  samples: Float32Array,
  rate: number,
) {
  if (!timestamps?.length) return estimate(samples, words);
  const removed = samples.byteOffset / samples.BYTES_PER_ELEMENT / rate;
  const clean = (text: string) =>
    text
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]/gu, "")
      .toLowerCase();
  const direct = timestamps.length === words.length;
  const pieces = direct ? [] : timestamps.map((t) => clean(t.text));
  const joined = pieces.join("");
  let i = 0,
    offset = 0,
    position = 0,
    last = 0;
  return words.map(({ value }, index) => {
    if (direct) i = index;
    else {
      const needle = clean(value);
      const next = joined.indexOf(needle, position);
      if (!needle || next < 0) return last;
      while (i + 1 < pieces.length && offset + pieces[i].length <= next)
        offset += pieces[i++].length;
      position = next + needle.length;
    }
    return (last = Math.max(last, timestamps[i].start - removed));
  });
}
