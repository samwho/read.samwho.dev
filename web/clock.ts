function timestamp(seconds: number) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(whole % 60)}`;
}

// Measure wall time only once the model starts speaking. Progress within a
// passage is provisional: Phonon can expand one written word into several.
export class GenerationEstimate {
  private started: number;
  private baseline: number;
  private done: number;

  constructor(now: number, generated: number) {
    this.started = now;
    this.done = this.baseline = generated;
  }

  sample(now: number, clock: ArticleClock, index: number, partial: number) {
    const within = Math.min(partial, Math.max(0, clock.words[index] - 1));
    this.done = Math.max(this.done, clock.generated + within);
    const elapsed = (now - this.started) / 1000;
    const measured = this.done - this.baseline;
    const seconds =
      elapsed >= 0.5 && measured >= 3 ? ((clock.total - this.done) * elapsed) / measured : null;
    return { done: this.done, seconds };
  }
}

// Generation and playback both proceed in article order. Keep the measured
// passage boundaries so a seek never needs an estimated word duration.
export class ArticleClock {
  index = 0;
  generated = 0;
  readonly starts = [0];
  readonly words: number[];
  readonly total: number;

  constructor(parts: { words: { length: number } }[]) {
    this.words = parts.map((part) => part.words.length);
    this.total = this.words.reduce((sum, count) => sum + count, 0);
  }

  add(index: number, duration: number) {
    this.generated += this.words[index];
    this.starts.push(this.starts[index] + duration);
  }

  move(index: number) {
    this.index = index;
  }

  label(offset: number) {
    if (this.starts.length <= this.words.length) return "";
    const total = this.starts[this.words.length];
    const elapsed = Math.max(0, Math.min(this.starts[this.index] + offset, total));
    return `${timestamp(elapsed)} / ${timestamp(total)}`;
  }
}
