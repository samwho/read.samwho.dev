import { loadArtwork } from "./article/artwork.ts";
import { GenerationEstimate, remaining } from "./estimates.ts";
import { Player } from "./player/player.ts";
import { preference, savePreference } from "./preferences.ts";
import * as reading from "./reading.ts";
import { Narrator } from "./speech/generation.ts";
import type { Article, Metadata, Passage } from "./types.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const seek = $<HTMLInputElement>("seek");
const save = $<HTMLAnchorElement>("save");
let scrubbing = false;

let metadata: Metadata | null = null;
let artworkRequest: AbortController | null = null;
let offset = 0;
const timeLabel = $("position");

function showTime() {
  if (!save.hasAttribute("href")) return;
  const label = player.label(offset);
  if (timeLabel.textContent !== label) timeLabel.textContent = label;
}

function position(value: number, time = 0) {
  offset = time;
  showTime();
  if (scrubbing) return;
  seek.valueAsNumber = value;
  seek.style.setProperty("--played", `${(100 * value) / Number(seek.max)}%`);
}

const play = $<HTMLButtonElement>("play");
const prev = $<HTMLButtonElement>("prev");
const next = $<HTMLButtonElement>("next");
const generationFailure = $("generation-failure");
const generationError = $("generation-error");
const retry = $("retry-generation");
const generationProgress = $<HTMLProgressElement>("generation-progress");
const generationLabel = $("generation-label");
let estimate: GenerationEstimate | null = null;

function hideGeneration() {
  estimate = null;
  reading.markGeneration(null);
  generationProgress.hidden = true;
}

function syncPlaybackControls() {
  const limit = player.limit;
  play.disabled = seek.disabled = limit === 0;
  prev.disabled = limit === 0 || player.index === 0;
  next.disabled = player.index + 1 >= limit;
}

function showGenerationAt(count: number) {
  const length = player.parts.length;
  reading.markGeneration(Math.min(count, length - 1));
  generationLabel.textContent = count < length ? "Audio generation" : "Finishing audio…";
}

// Match the seek slider's scale: one unit per passage, including partial speech.
function fillGenerated(value: number) {
  seek.style.setProperty("--generated", `${(100 * value) / Number(seek.max)}%`);
}

function showGeneration(index: number, words: number) {
  const { clock } = player;
  const now = performance.now();
  estimate ??= new GenerationEstimate(now, clock.generated);
  const { done, seconds } = estimate.sample(now, clock, index, words);
  fillGenerated(index + (done - clock.generated) / clock.words[index]);
  generationProgress.value = done;
  const label =
    seconds == null ? "Audio generation" : `Audio generation · about ${remaining(seconds)} left`;
  if (generationLabel.textContent !== label) generationLabel.textContent = label;
}

// Time spent suspended by the OS isn't a measure of synthesis speed.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) estimate = null;
});

function resetGeneration() {
  hideGeneration();
  generationFailure.hidden = true;
  generationError.textContent = "";
  narrator.cancel();
  player.clear();
  reading.clearBuffered();
  scrubbing = false;
  seek.style.removeProperty("--generated");
  timeLabel.textContent = "";
  if (save.hasAttribute("href")) URL.revokeObjectURL(save.href);
  save.removeAttribute("href");
}

const player = new Player({
  state(message) {
    const running = player.playing;
    play.setAttribute("aria-label", running ? "Pause" : "Play");
    play
      .querySelector("path")!
      .setAttribute("d", running ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M6 4l13 8-13 8Z");
    reading.setFollowing(running);
    $("playing").textContent = message;
  },
  move(index, ended) {
    const length = player.parts.length;
    seek.setAttribute("aria-valuetext", `Passage ${index + 1} of ${length}`);
    syncPlaybackControls();
    position(ended ? length : index);
    if (!ended && !player.playing) reading.clearWord();
    reading.moveTo(ended ? null : index);
  },
  playable: syncPlaybackControls,
  progress: position,
  word: reading.highlight,
});

const narrator = new Narrator({
  preparing() {
    const { clock } = player;
    generationFailure.hidden = true;
    generationError.textContent = "";
    generationProgress.max = clock.total;
    generationProgress.value = clock.generated;
    generationProgress.hidden = false;
    showGenerationAt(clock.clips.length);
    syncPlaybackControls();
  },
  generating: showGeneration,
  buffered(duration, starts) {
    const { clock } = player;
    clock.add(duration, starts);
    const count = clock.clips.length;
    reading.buffered(count - 1);
    fillGenerated(count);
    generationProgress.value = clock.generated;
    showGenerationAt(count);
  },
  encoded(bytes, first, file) {
    if (file) {
      hideGeneration();
      const title = metadata?.title || "Article";
      save.download = title.replace(/[\\/:*?"<>|]/g, "-").slice(0, 100) + ".mp3";
      save.href = URL.createObjectURL(file);
      showTime();
    }
    player.append(bytes, first, file);
  },
  failed(message) {
    player.suspend();
    hideGeneration();
    generationFailure.hidden = false;
    generationError.textContent = message;
    syncPlaybackControls();
  },
});

const speed = $("speed");
const options = $("speed-options");
options.ontoggle = (event) => {
  if (event.newState !== "open") return;
  const selected = options.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!;
  selected.focus({ preventScroll: true });
  options.scrollTop = selected.offsetTop - (options.clientHeight - selected.offsetHeight) / 2;
};
options.onkeydown = (event) => {
  const item = event.target;
  if (!(item instanceof HTMLElement)) return;
  const next = {
    ArrowUp: item.previousElementSibling ?? options.lastElementChild,
    ArrowDown: item.nextElementSibling ?? options.firstElementChild,
    Home: options.firstElementChild,
    End: options.lastElementChild,
  }[event.key];
  if (!(next instanceof HTMLElement)) return;
  event.preventDefault();
  next.focus();
};
function selectSpeed(choice: HTMLButtonElement) {
  player.setRate(Number(choice.value));
  options.querySelector('[aria-pressed="true"]')!.ariaPressed = "false";
  choice.ariaPressed = "true";
  speed.textContent = choice.textContent;
  speed.ariaLabel = `Playback speed: ${choice.textContent}`;
}

const savedSpeed = preference("speed");
const savedOption = Array.from(options.querySelectorAll("button")).find(
  (option) => option.value === savedSpeed,
);
if (savedOption) selectSpeed(savedOption);

options.onclick = (event) => {
  if (!(event.target instanceof Element)) return;
  const choice = event.target.closest("button");
  if (!choice) return;
  selectSpeed(choice);
  savePreference("speed", choice.value);
  options.hidePopover();
};
retry.onclick = () => {
  $("back").focus({ preventScroll: true });
  player.preparePlayback();
  narrator.retry();
};
seek.oninput = () => {
  scrubbing = true;
  seek.valueAsNumber = Math.min(seek.valueAsNumber, player.limit);
  seek.style.setProperty("--played", `${(100 * seek.valueAsNumber) / Number(seek.max)}%`);
};
seek.onchange = () => {
  scrubbing = false;
  player.seek(seek.valueAsNumber);
};
seek.onpointercancel = () => {
  scrubbing = false;
};
seek.onkeydown = (event) => {
  const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
  if (!direction) return;
  event.preventDefault();
  if (player.index + direction < player.limit) player.seek(player.index + direction);
};
prev.onclick = () => player.seek(player.index - 1);
next.onclick = () => player.seek(player.index + 1);
play.onclick = () => {
  if (player.playing) player.pause();
  else player.play();
};
$("copy").onclick = (event) => {
  if (!(event.target instanceof Element) || !getSelection()?.isCollapsed) return;
  const span = event.target.closest<HTMLElement>("[data-sentence]");
  const clip = span?.closest<HTMLElement>("[data-index]");
  if (!span || !clip) return;
  const index = Number(clip.dataset.index);
  const sentence = Number(span.dataset.sentence);
  if (player.seekSentence(index, sentence)) reading.selectSentence(index, sentence);
};

export function preparePlayback() {
  player.preparePlayback();
}

export function openArticle(article: Article, parts: Passage[], voice: string) {
  $("title").textContent = article.title;
  $("title").hidden = !article.title;
  metadata = { title: article.title, hostname: article.hostname, author: article.author };
  if (article.icons?.urls.length && navigator.mediaSession && globalThis.MediaMetadata) {
    artworkRequest = new AbortController();
    metadata.artwork = loadArtwork(article.icons, artworkRequest.signal);
  }
  reading.render(article, parts);
  seek.max = String(parts.length);
  window.scrollTo(0, 0);
  document.querySelector("article")!.focus({ preventScroll: true });
  player.start(metadata, parts);
  narrator.start(parts, voice);
}

export function changeVoice(voice: string) {
  if (!metadata) return;
  const { parts, index, playing } = player;
  resetGeneration();
  player.start(metadata, parts, index, playing);
  narrator.start(parts, voice);
}

export function closeArticle() {
  options.hidePopover();
  resetGeneration();
  metadata = null;
  artworkRequest?.abort();
  artworkRequest = null;
  reading.reset();
  $("title").textContent = "";
}
