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

// Work in media time, like the downloaded MP3. Only ungenerated words are
// estimated; seeking past a gap must not treat that gap as zero seconds.
export class ArticleClock {
  index = 0;
  generated = 0;
  seconds = 0;
  before = 0;
  missingBefore = 0;

  readonly words: number[];
  readonly total: number;
  readonly durations: number[] = [];

  constructor(parts: { words: { length: number } }[]) {
    this.words = parts.map((part) => part.words.length);
    this.total = this.words.reduce((sum, count) => sum + count, 0);
  }

  add(index: number, duration: number) {
    this.durations[index] = duration;
    this.generated += this.words[index];
    this.seconds += duration;
    if (index < this.index) {
      this.before += duration;
      this.missingBefore -= this.words[index];
    }
  }

  move(index: number) {
    // Normal playback only advances by one passage.
    const direction = Math.sign(index - this.index);
    while (this.index !== index) {
      const i = direction > 0 ? this.index : this.index - 1;
      if (this.durations[i] === undefined) this.missingBefore += direction * this.words[i];
      else this.before += direction * this.durations[i];
      this.index += direction;
    }
  }

  label(offset: number) {
    if (!this.generated) return `${this.index ? "--:--" : "0:00"} / --:--`;
    const pace = this.seconds / this.generated;
    const total = this.seconds + (this.total - this.generated) * pace;
    const elapsed =
      this.index === this.words.length ? total : this.before + this.missingBefore * pace + offset;
    const current = timestamp(Math.max(0, Math.min(elapsed, total)));
    const remaining = this.generated < this.total;
    return `${this.missingBefore ? "≈" : ""}${current} / ${remaining ? "≈" : ""}${timestamp(total)}`;
  }
}
