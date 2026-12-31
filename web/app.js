import "../components/index.ts";
import { importArticle, sharedInput } from "./articles.js";
import { loading } from "./loading.js";
import { checkForUpdate, installPdf, installPacks, startOffline } from "./storage.js";
import { groups } from "./voices.js";
import { Player } from "./player.js";
import { ArticleClock } from "./clock.js";
import {
  buffered,
  clearBuffered,
  clearWord,
  generating,
  highlight,
  moveTo,
  render,
  reset,
} from "./reading.js";

const $ = (id) => document.getElementById(id);
const setup = $("setup");
const form = $("input");
const url = $("url");
const submit = $("submit");
const voice = $("voice");
const source = $("source");
let inventory;
let pendingShare;

const seek = $("seek");
const save = $("save");
const pending = $("save-pending");
const hint = $("save-hint");
const retryExport = $("retry-export");

// Native popover activation handles taps, keyboard activation and light dismiss.
// Align to the timer even when the player wraps onto another row.
hint.onbeforetoggle = (event) => {
  if (event.newState !== "open") return;
  const rect = pending.getBoundingClientRect();
  hint.style.right = `${document.documentElement.clientWidth - rect.right}px`;
  hint.style.bottom = `${innerHeight - rect.top}px`;
};
hint.ontoggle = () => pending.setAttribute("aria-expanded", hint.matches(":popover-open"));
pending.onpointerenter = (event) => {
  if (event.pointerType === "mouse") hint.showPopover();
};
pending.onfocus = () => {
  if (pending.matches(":focus-visible")) hint.showPopover();
};
$("audio-download").onpointerleave = (event) => {
  if (event.pointerType === "mouse" && !pending.matches(":focus-visible")) hint.hidePopover();
};
pending.onblur = () => hint.hidePopover();
window.addEventListener("resize", () => hint.hidePopover());

function showDownloadControl(control) {
  hint.hidePopover();
  for (const item of [pending, save, retryExport]) item.hidden = item !== control;
}

retryExport.onclick = () => {
  showDownloadControl(pending);
  player.retryExport();
};
let scrubbing = false;
let ranges = [];

let clock;
let offset = 0;
const timeLabel = $("position");

function showTime() {
  const label = clock.label(offset);
  if (timeLabel.textContent !== label) timeLabel.textContent = label;
}

function position(value, time = 0) {
  offset = time;
  showTime();
  if (scrubbing) return;
  seek.value = value;
  seek.style.setProperty("--played", `${(100 * value) / seek.max}%`);
}

function resetGeneration() {
  player.clear();
  clearBuffered();
  ranges = [];
  clock = null;
  scrubbing = false;
  seek.style.removeProperty("--generated");
  seek.removeAttribute("title");
  $("retry-generation").hidden = true;
  showDownloadControl(pending);
  if (save.hasAttribute("href")) URL.revokeObjectURL(save.href);
  save.removeAttribute("href");
}

// Seeking can leave gaps. Merge neighbouring passages so the gradient
// normally needs just one pair of stops, even for very long articles.
function showGenerated(index, count, duration) {
  clock.add(index, duration);
  showTime();
  buffered(index);
  const length = player.parts.length;
  const percent = (n) => (100 * n) / length + "%";
  let i = 0;
  while (i < ranges.length && ranges[i].end < index) i++;
  if (ranges[i]?.end === index) ranges[i].end++;
  else ranges.splice(i, 0, { start: index, end: index + 1 });
  if (ranges[i + 1]?.start === index + 1) {
    ranges[i].end = ranges.splice(i + 1, 1)[0].end;
  }
  const stops = ranges.map(
    ({ start, end }) =>
      `transparent ${percent(start)}, var(--muted-fill) ${percent(start)} ${percent(end)}, transparent ${percent(end)}`,
  );
  seek.style.setProperty("--generated", `linear-gradient(to right, ${stops.join(", ")})`);
  seek.title = `Audio generated for ${count} of ${length} passages`;
  if (count === length) $("retry-generation").hidden = true;
}

const player = new Player({
  state(message) {
    const running = player.playing;
    $("play").setAttribute("aria-label", running ? "Pause" : "Play");
    $("play")
      .querySelector("path")
      .setAttribute("d", running ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M6 4l13 8-13 8Z");
    if (!running) clearWord();
    $("playing").textContent = message;
  },
  move(index, ended) {
    const length = player.parts.length;
    clock ??= new ArticleClock(player.parts);
    clock.move(ended ? length : index);
    seek.setAttribute("aria-valuetext", `Passage ${index + 1} of ${length}`);
    $("prev").disabled = index === 0;
    $("next").disabled = index === length - 1;
    position(ended ? length : index);
    moveTo(ended ? null : index);
  },
  generating,
  buffered: showGenerated,
  download(mp3) {
    const title = $("title").textContent || "Article";
    save.download = title.replace(/[\\/:*?"<>|]/g, "-").slice(0, 100) + ".mp3";
    save.href = URL.createObjectURL(mp3);
    showDownloadControl(save);
  },
  exportFailed() {
    showDownloadControl(retryExport);
  },
  progress: position,
  failed() {
    $("retry-generation").hidden = false;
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
    for (const field of [url, source, voice, submit]) field.removeAttribute("disabled");
    if (pendingShare && url.value === pendingShare.url && source.value === pendingShare.text)
      form.requestSubmit();
    pendingShare = null;
  } catch (error) {
    task.finish(error, prepare);
  }
}

// All supported voices are installed with the model.
voice.onchange = () => {
  if (voice.value === player.voice) return;
  const resume = player.playing;
  resetGeneration();
  player.voice = voice.value;
  if (!$("reader").hidden) {
    player.seek(player.index);
    if (resume) player.play();
  }
};
const speed = $("speed");
const options = $("speed-options");
options.ontoggle = (event) => {
  if (event.newState !== "open") return;
  const selected = options.querySelector('[aria-pressed="true"]');
  selected.focus({ preventScroll: true });
  options.scrollTop = selected.offsetTop - (options.clientHeight - selected.offsetHeight) / 2;
};
options.onkeydown = (event) => {
  const item = event.target;
  const next = {
    ArrowUp: item.previousElementSibling ?? options.lastElementChild,
    ArrowDown: item.nextElementSibling ?? options.firstElementChild,
    Home: options.firstElementChild,
    End: options.lastElementChild,
  }[event.key];
  if (!next) return;
  event.preventDefault();
  next.focus();
};
options.onclick = (event) => {
  const choice = event.target.closest("button");
  if (!choice) return;
  player.setRate(Number(choice.value));
  options.querySelector('[aria-pressed="true"]').ariaPressed = "false";
  choice.ariaPressed = "true";
  speed.textContent = choice.textContent;
  speed.ariaLabel = `Playback speed: ${choice.textContent}`;
  options.hidePopover();
};
$("retry-generation").onclick = () => {
  $("retry-generation").hidden = true;
  player.retry();
};
seek.oninput = () => {
  scrubbing = true;
  seek.style.setProperty("--played", `${(100 * seek.valueAsNumber) / seek.max}%`);
};
seek.onchange = () => {
  scrubbing = false;
  player.seek(Math.min(Math.floor(seek.valueAsNumber), player.parts.length - 1));
};
seek.onpointercancel = () => {
  scrubbing = false;
};
seek.onkeydown = (event) => {
  const direction = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
  if (!direction) return;
  event.preventDefault();
  player.seek(Math.max(0, Math.min(player.index + direction, player.parts.length - 1)));
};
$("prev").onclick = () => player.seek(player.index - 1);
$("next").onclick = () => player.seek(player.index + 1);
$("play").onclick = () => {
  if (player.playing) player.pause();
  else player.play();
};
$("copy").onclick = (event) => {
  const span = event.target.closest("[data-index]");
  if (span && getSelection().isCollapsed) player.seek(Number(span.dataset.index));
};

async function split(text) {
  const worker = new Worker("./split.js", { type: "module" });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) =>
        data.error ? reject(new Error(data.error)) : resolve(data.parts);
      worker.onerror = (event) =>
        reject(new Error(event.message || "Couldn’t start the speech tokenizer."));
      worker.postMessage(text);
    });
  } finally {
    worker.terminate();
  }
}

function read(article, parts) {
  source.value = url.value = "";
  $("home").hidden = true;
  $("reader").hidden = false;
  $("toolbar").append(voice);
  $("title").textContent = article.title;
  $("title").hidden = !article.title;
  player.parts = render(article, parts);
  player.index = 0;
  seek.max = player.parts.length;
  seek.disabled = player.parts.length === 1;
  window.scrollTo(0, 0);
  document.querySelector("article").focus({ preventScroll: true });
  player.events.move(0, false);
  player.play();
}

function closeArticle() {
  options.hidePopover();
  resetGeneration();
  player.parts = [];
  reset();
  $("title").textContent = "";
  $("actions").prepend(voice);
  $("reader").hidden = true;
  $("home").hidden = false;
  window.scrollTo(0, 0);
}
$("back").onclick = () => {
  closeArticle();
  url.focus({ preventScroll: true });
};
window.addEventListener("pagehide", () => {
  pendingShare = null;
  source.value = url.value = "";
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
  url.removeAttribute("aria-invalid");
  source.removeAttribute("aria-invalid");
}
if (navigator.serviceWorker) {
  // Safari can restore a tab without a navigation or a fresh startup check.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") checkForUpdate();
  });
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // Ignore the first claim. A compatible update can fix a broken setup, so
    // allow a reload there, but never discard input or interrupt an article.
    if (controlled && !$("home").hidden && !url.value && !source.value && !submit.loading) {
      location.reload();
    }
    controlled = true;
  });
}

form.oninput = () => {
  clearError();
  if (!submit.disabled && !submit.loading) setup.hidden = true;
};
form.onsubmit = async (event) => {
  event.preventDefault();
  if (submit.disabled || submit.loading) return;
  clearError();
  submit.loading = true;
  voice.disabled = true;
  source.readOnly = url.readOnly = true;
  const task = loading();
  let installError;
  async function preparePdf() {
    try {
      await installPdf(inventory.pdf, task.download, task.report);
    } catch (error) {
      installError = error;
      throw error;
    }
  }
  try {
    const article = await importArticle({ url: url.value, text: source.value }, task.report, preparePdf);
    task.report("Preparing speech passages…");
    read(article, await split(article.text));
  } catch (error) {
    if (installError) return;
    $("error").textContent = error.message;
    const field = url.value.trim() || !source.value.trim() ? url : source;
    field.setAttribute("aria-invalid", "true");
    field.focus();
  } finally {
    task.finish(installError, () => form.requestSubmit());
    submit.loading = false;
    voice.disabled = false;
    source.readOnly = url.readOnly = false;
  }
};

// The fragment stays out of HTTP requests. Consume it once, before any
// setup downloads, so a reload doesn't reopen an article or repeat a fetch.
function receiveShare() {
  const hash = location.hash;
  if (!/^#(url|text|share-error)=/.test(hash)) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  if (window !== window.top || $("home").hidden || submit.loading || url.value || source.value)
    return;
  try {
    const input = sharedInput(hash);
    url.value = input.url;
    source.value = input.text;
    if (submit.disabled) pendingShare = { url: url.value, text: source.value };
    else form.requestSubmit();
  } catch (error) {
    $("error").textContent = error.message;
  }
}

window.addEventListener("hashchange", receiveShare);
receiveShare();
prepare();
