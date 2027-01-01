function timestamp(seconds: number) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(whole % 60)}`;
}

interface Clip {
  start: number;
  duration: number;
  starts: number[];
}

// One set of measured passage boundaries for playback, seeking and the time label.
export class ArticleClock {
  generated = 0;
  duration = 0;
  readonly clips: Clip[] = [];
  readonly words: number[];
  readonly total: number;

  constructor(parts: { words: { length: number } }[]) {
    this.words = parts.map((part) => part.words.length);
    this.total = this.words.reduce((sum, count) => sum + count, 0);
  }

  add(duration: number, starts: number[]) {
    this.generated += this.words[this.clips.length];
    this.clips.push({ start: this.duration, duration, starts });
    this.duration += duration;
  }

  label(index: number, offset: number) {
    if (this.clips.length !== this.words.length) return "";
    const start = this.clips[index]?.start ?? this.duration;
    const elapsed = Math.max(0, Math.min(start + offset, this.duration));
    return `${timestamp(elapsed)} / ${timestamp(this.duration)}`;
  }
}

export function passageAt(clips: { start: number }[], time: number) {
  let low = 0,
    high = clips.length;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (clips[mid].start <= time) low = mid;
    else high = mid;
  }
  return low;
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
