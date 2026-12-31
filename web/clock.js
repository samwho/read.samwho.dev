function timestamp(seconds) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(whole % 60)}`;
}

// Work in media time, like the downloaded MP3. Only ungenerated words are
// estimated; seeking past a gap must not treat that gap as zero seconds.
export class ArticleClock {
  index = 0;
  generated = 0;
  seconds = 0;
  before = 0;
  missingBefore = 0;

  constructor(parts) {
    this.words = parts.map((part) => part.words.length);
    this.total = this.words.reduce((sum, count) => sum + count, 0);
    this.durations = [];
  }

  add(index, duration) {
    this.durations[index] = duration;
    this.generated += this.words[index];
    this.seconds += duration;
    if (index < this.index) {
      this.before += duration;
      this.missingBefore -= this.words[index];
    }
  }

  move(index) {
    // Normal playback only advances by one passage.
    const direction = Math.sign(index - this.index);
    while (this.index !== index) {
      const i = direction > 0 ? this.index : this.index - 1;
      if (this.durations[i] === undefined) this.missingBefore += direction * this.words[i];
      else this.before += direction * this.durations[i];
      this.index += direction;
    }
  }

  label(offset) {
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
