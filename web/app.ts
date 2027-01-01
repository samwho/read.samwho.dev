import "../components/index.ts";
import { importArticle, sharedInput } from "./articles.ts";
import { loadArtwork } from "./artwork.ts";
import { loading } from "./loading.ts";
import { checkForUpdate, installPdf, installPacks, startOffline } from "./storage.ts";
import { groups } from "./voices.ts";
import { Player } from "./player.ts";
import { ArticleClock, GenerationEstimate } from "./clock.ts";
import { remaining } from "./download.ts";
import { buffered, clearBuffered, clearWord, highlight, markGeneration, moveTo, render, reset, selectSentence, setFollowing } from "./reading.ts";

import type { Button } from "../components/Button";
import type { Select } from "../components/Select";
import type { Inventory } from "./packs.ts";
import type { Article, Metadata, Passage, SplitResult } from "./types.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const setup = $("setup");
const form = $<HTMLFormElement>("input");
const url = $<HTMLInputElement>("url");
const file = $<HTMLInputElement>("file");
const clearFile = $<Button>("clear-file");
const submit = $<Button>("submit");
const voice = $<Select>("voice");
const source = $<HTMLTextAreaElement>("source");
let inventory: Inventory;
let pendingShare: ReturnType<typeof sharedInput> | null = null;

const seek = $<HTMLInputElement>("seek");
const save = $<HTMLAnchorElement>("save");
let scrubbing = false;

let clock: ArticleClock | null = null;
let metadata: Metadata | null = null;
let artworkRequest: AbortController | null = null;
let offset = 0;
const timeLabel = $("position");

function showTime() {
  if (!clock || !save.hasAttribute("href")) return;
  const label = clock.label(offset);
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
  markGeneration(null);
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
  markGeneration(Math.min(count, length - 1));
  generationLabel.textContent = count < length ? "Audio generation" : "Finishing audio…";
}

// Match the seek slider's scale: one unit per passage, including partial speech.
function fillGenerated(value: number) {
  seek.style.setProperty("--generated", `${(100 * value) / Number(seek.max)}%`);
}

function showGeneration(index: number, words: number) {
  if (!clock) return;
  const now = performance.now();
  estimate ??= new GenerationEstimate(now, clock.generated);
  const { done, seconds } = estimate.sample(now, clock, index, words);
  fillGenerated(index + (done - clock.generated) / clock.words[index]);
  generationProgress.value = done;
  const label = seconds == null ? "Audio generation" : `Audio generation · about ${remaining(seconds)} left`;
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
  player.clear();
  clearBuffered();
  clock = null;
  scrubbing = false;
  seek.style.removeProperty("--generated");
  seek.removeAttribute("title");
  timeLabel.textContent = "";
  if (save.hasAttribute("href")) URL.revokeObjectURL(save.href);
  save.removeAttribute("href");
}

function showGenerated(index: number, count: number, duration: number) {
  clock!.add(index, duration);
  buffered(index);
  fillGenerated(count);
  generationProgress.value = clock!.generated;
  showGenerationAt(count);
}

const player = new Player({
  state(message) {
    const running = player.playing;
    play.setAttribute("aria-label", running ? "Pause" : "Play");
    play
      .querySelector("path")!
      .setAttribute("d", running ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M6 4l13 8-13 8Z");
    setFollowing(running);
    $("playing").textContent = message;
  },
  move(index, ended) {
    const length = player.parts.length;
    clock ??= new ArticleClock(player.parts);
    clock.move(ended ? length : index);
    seek.setAttribute("aria-valuetext", `Passage ${index + 1} of ${length}`);
    syncPlaybackControls();
    position(ended ? length : index);
    if (!ended && !player.playing) clearWord();
    moveTo(ended ? null : index);
  },
  preparing() {
    generationFailure.hidden = true;
    generationError.textContent = "";
    generationProgress.max = clock!.total;
    generationProgress.value = clock!.generated;
    generationProgress.hidden = false;
    showGenerationAt(clock!.starts.length - 1);
    syncPlaybackControls();
  },
  generating: showGeneration,
  buffered: showGenerated,
  playable: syncPlaybackControls,
  download(mp3) {
    hideGeneration();
    const title = $("title").textContent || "Article";
    save.download = title.replace(/[\\/:*?"<>|]/g, "-").slice(0, 100) + ".mp3";
    save.href = URL.createObjectURL(mp3);
    showTime();
  },
  progress: position,
  failed(message) {
    hideGeneration();
    generationFailure.hidden = false;
    generationError.textContent = message;
    syncPlaybackControls();
  },
  word: highlight,
});

async function prepare() {
  const task = loading();
  try {
    const packs = await startOffline(task.report);
    inventory = packs;
    voice.replaceChildren(
      ...groups.map(([label, voices]) => {
        const group = document.createElement("optgroup");
        group.label = label;
        group.append(...voices.map(({ name, id }) => new Option(name, id)));
        return group;
      }),
    );
    voice.value = player.voice;
    await installPacks(packs, task.download, task.report);
    task.finish();
    for (const field of [url, file, source, voice, submit]) field.removeAttribute("disabled");
    if (pendingShare && url.value === pendingShare.url && source.value === pendingShare.text)
      form.requestSubmit();
    pendingShare = null;
  } catch (error) {
    task.finish(error, prepare);
  }
}

// All supported voices are installed with the model.
voice.onchange = () => {
  if (!voice.value || voice.value === player.voice) return;
  const resume = player.playing;
  resetGeneration();
  player.voice = voice.value;
  if (metadata) {
    player.start(metadata, player.parts, player.index, resume);
  }
};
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
options.onclick = (event) => {
  if (!(event.target instanceof Element)) return;
  const choice = event.target.closest("button");
  if (!choice) return;
  player.setRate(Number(choice.value));
  options.querySelector('[aria-pressed="true"]')!.ariaPressed = "false";
  choice.ariaPressed = "true";
  speed.textContent = choice.textContent;
  speed.ariaLabel = `Playback speed: ${choice.textContent}`;
  options.hidePopover();
};
retry.onclick = () => {
  $("back").focus({ preventScroll: true });
  player.preparePlayback();
  player.retry();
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
  if (player.seekSentence(index, sentence)) selectSentence(index, sentence);
};

async function split(text: string) {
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

function showFile() {
  const selected = file.files?.[0];
  $("file-prompt").classList.toggle("sr", !!selected);
  $("file-name").textContent = selected?.name ?? "";
  clearFile.hidden = !selected;
}

function resetInput() {
  source.value = file.value = url.value = "";
  showFile();
}

function read(article: Article, parts: Passage[]) {
  resetInput();
  $("home").hidden = true;
  $("reader").hidden = false;
  $("toolbar").append(voice);
  $("title").textContent = article.title;
  $("title").hidden = !article.title;
  metadata = { title: article.title, hostname: article.hostname, author: article.author };
  if (article.icons?.urls.length && navigator.mediaSession && globalThis.MediaMetadata) {
    artworkRequest = new AbortController();
    metadata.artwork = loadArtwork(article.icons, artworkRequest.signal);
  }
  const rendered = render(article, parts);
  seek.max = String(rendered.length);
  window.scrollTo(0, 0);
  document.querySelector("article")!.focus({ preventScroll: true });
  player.start(metadata, rendered);
}

function closeArticle() {
  options.hidePopover();
  resetGeneration();
  player.parts = [];
  metadata = null;
  artworkRequest?.abort();
  artworkRequest = null;
  reset();
  $("title").textContent = "";
  $("actions").prepend(voice);
  $("reader").hidden = true;
  $("home").hidden = false;
  window.scrollTo(0, 0);
}
function newArticle() {
  closeArticle();
  reloadIfIdle();
  url.focus({ preventScroll: true });
}
$("back").onclick = newArticle;
window.addEventListener("pagehide", () => {
  pendingShare = null;
  resetInput();
  if (!$("reader").hidden) closeArticle();
});

// The shared button's native button is inside its shadow root, outside
// the form. Route its activation through the same submit path as Enter.
submit.onclick = () => form.requestSubmit();
source.onkeydown = (event) => {
  if (event.key === "Enter" && !event.isComposing && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    form.requestSubmit();
  }
};
function clearError() {
  $("error").textContent = "";
  for (const field of [url, file, source]) field.removeAttribute("aria-invalid");
}
function hasDraft() {
  return url.value || file.value || source.value;
}

let updatePending = false;
function reloadIfIdle() {
  if (!updatePending || $("home").hidden || hasDraft() || submit.loading || pendingShare) return;
  updatePending = false;
  location.reload();
}

if (navigator.serviceWorker) {
  const workers = navigator.serviceWorker;
  let controller = workers.controller;
  function controllerChanged() {
    // The first claim installs offline support. Later ones replace the UI,
    // but must never interrupt playback or discard someone's input.
    if (controller && workers.controller && controller !== workers.controller) updatePending = true;
    controller = workers.controller;
    reloadIfIdle();
  }
  workers.addEventListener("controllerchange", controllerChanged);
  function resume() {
    controllerChanged();
    checkForUpdate();
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) resume();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resume();
  });
}

clearFile.onclick = () => {
  file.value = "";
  file.dispatchEvent(new Event("input", { bubbles: true }));
  file.focus();
};
file.oninput = showFile;
form.oninput = () => {
  reloadIfIdle();
  clearError();
  if (!submit.disabled && !submit.loading) setup.hidden = true;
};
form.onsubmit = async (event) => {
  event.preventDefault();
  if (submit.disabled || submit.loading) return;
  player.preparePlayback();
  clearError();
  submit.loading = true;
  voice.disabled = file.disabled = clearFile.disabled = true;
  source.readOnly = url.readOnly = true;
  const task = loading();
  let installError: unknown;
  async function preparePdf() {
    try {
      await installPdf(inventory.pdf, task.download, task.report);
    } catch (error) {
      installError = error;
      throw error;
    }
  }
  try {
    const article = await importArticle(
      { url: url.value, file: file.files?.[0], text: source.value },
      task.report,
      preparePdf,
    );
    task.report("Preparing speech passages…");
    read(article, await split(article.text));
  } catch (error) {
    if (installError) return;
    $("error").textContent = error instanceof Error ? error.message : String(error);
    file.disabled = false;
    const field = file.value ? file : source.value.trim() && !url.value.trim() ? source : url;
    field.setAttribute("aria-invalid", "true");
    field.focus();
  } finally {
    task.finish(installError, () => form.requestSubmit());
    submit.loading = false;
    voice.disabled = file.disabled = clearFile.disabled = false;
    source.readOnly = url.readOnly = false;
  }
};

// The fragment stays out of HTTP requests. Consume it once, before any
// setup downloads, so a reload doesn't reopen an article or repeat a fetch.
function receiveShare() {
  const hash = location.hash;
  if (!/^#(url|text|share-error)=/.test(hash)) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  if (window !== window.top || $("home").hidden || submit.loading || hasDraft()) return;
  try {
    const input = sharedInput(hash);
    url.value = input.url;
    source.value = input.text;
    if (submit.disabled) {
      // Setup can outlast any activation carried into this navigation.
      if (navigator.userActivation?.isActive) player.preparePlayback();
      pendingShare = { url: url.value, text: source.value };
    } else form.requestSubmit();
  } catch (error) {
    $("error").textContent = error instanceof Error ? error.message : String(error);
  }
}

window.addEventListener("hashchange", receiveShare);
receiveShare();
prepare();
