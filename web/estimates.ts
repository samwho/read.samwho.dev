import type { ArticleClock } from "./player/clock.ts";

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

// Duration-weighted fast and slow EWMAs, as in hls.js's bandwidth estimator.
// Use the lower rate: respond quickly to slowdowns without promising an
// implausible finish time on the strength of a single burst.
export class DownloadEstimate {
  private start: number;
  private last: number;
  private active: number;
  private bytes: number;
  private fast: number;
  private slow: number;

  constructor(now: number, saved = 0) {
    this.start = this.last = this.active = now;
    this.bytes = saved;
    this.fast = this.slow = 0;
  }

  // Sample cumulative network bytes on a timer, not once per stream chunk.
  sample(now: number, bytes: number, total: number) {
    if (bytes >= total) return "Finishing…";
    if (bytes > this.bytes) this.active = now;
    if (now - this.active >= 5000) {
      this.start = this.last = now;
      this.fast = this.slow = 0;
      return "Waiting for data…";
    }

    const elapsed = (now - this.last) / 1000;
    if (elapsed >= 0.5) {
      const rate = (bytes - this.bytes) / elapsed;
      this.fast += (rate - this.fast) * (1 - 2 ** (-elapsed / 2));
      this.slow += (rate - this.slow) * (1 - 2 ** (-elapsed / 5));
      this.last = now;
      this.bytes = bytes;
    }
    // Normalize the initial weights rather than assuming a zero starting rate.
    const age = (this.last - this.start) / 1000;
    if (age < 1 || !this.fast) return "Estimating…";
    const speed = Math.min(this.fast / (1 - 2 ** (-age / 2)), this.slow / (1 - 2 ** (-age / 5)));
    const rate =
      speed >= 1e6
        ? (speed / 1e6).toFixed(1) + " MB/s"
        : Math.max(1, Math.round(speed / 1000)) + " kB/s";
    return rate + " · " + remaining((total - bytes) / speed) + " left";
  }
}

export function remaining(seconds: number) {
  if (seconds < 1) return "<1s";
  if (seconds < 60) return Math.ceil(seconds) + "s";
  // Round longer estimates so individual chunks don't churn the countdown.
  const rounded = Math.round(seconds / 5) * 5;
  const minutes = Math.floor(rounded / 60);
  if (minutes >= 60) return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
  return minutes + "m" + (rounded % 60 ? " " + (rounded % 60) + "s" : "");
}
