import assert from "node:assert/strict";
import { test } from "bun:test";
import { ArticleClock, passageAt, wordFrame } from "../web/player/clock.ts";
import { GenerationEstimate } from "../web/estimates.ts";

test("generation ETA measures words within passages, not passage count or playback time", () => {
  const clock = new ArticleClock([10, 90].map((length) => ({ words: Array(length) })));
  const estimate = new GenerationEstimate(5000, 0);
  assert.deepEqual(estimate.sample(5100, clock, 0, 1), { done: 1, seconds: null });
  assert.deepEqual(estimate.sample(5500, clock, 0, 5), { done: 5, seconds: 9.5 });
  // Expanded abbreviations can't make an unfinished passage appear complete.
  assert.equal(estimate.sample(5800, clock, 0, 13).done, 9);
  clock.add(6, []);
  assert.deepEqual(estimate.sample(6000, clock, 1, 0), { done: 10, seconds: 9 });
  assert.deepEqual(estimate.sample(7000, clock, 1, 10), { done: 20, seconds: 8 });
  const retry = new GenerationEstimate(30000, clock.generated);
  assert.deepEqual(retry.sample(31000, clock, 1, 10), { done: 20, seconds: 8 });
});

test("article clock stays blank until the last passage has a measured duration", () => {
  const clock = new ArticleClock([2, 6, 4].map((length) => ({ words: Array(length) })));
  assert.equal(clock.label(0, 0), "");
  clock.add(1, []);
  assert.equal(clock.label(0, 0), "");
  clock.add(8, []);
  assert.equal(clock.label(2, 1.5), "");
  clock.add(5, []);
  assert.equal(clock.label(2, 1.5), "0:10 / 0:14");
  assert.equal(clock.label(3, 0), "0:14 / 0:14");
  assert.equal(clock.label(0, 0), "0:00 / 0:14");
});

test("the media clock can skip many passages in either direction after suspension", () => {
  const clips = [0, 1.25, 3, 4.5, 6].map((start) => ({ start }));
  assert.equal(passageAt(clips, 0), 0);
  assert.equal(passageAt(clips, 6.1), 4);
  assert.equal(passageAt(clips, 1.25), 1);
  assert.equal(passageAt(clips, 4.5), 3);
  assert.equal(passageAt(clips, 1.249), 0);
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
