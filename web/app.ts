import "../components/index.ts";
import { importArticle } from "./article/import.ts";
import { sharedInput } from "./article/validate.ts";
import { loading } from "./loading.ts";
import { startOffline, watchUpdates } from "./offline/client.ts";
import { installPdf, installSpeech } from "./offline/install.ts";
import * as reader from "./reader.ts";
import { split } from "./speech/passages.ts";
import { defaultVoice, groups } from "./speech/voices.ts";

import type { Button } from "../components/Button";
import type { Select } from "../components/Select";
import type { Inventory } from "./offline/packs.ts";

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
let selectedVoice = defaultVoice;

async function prepare() {
  const task = loading();
  try {
    const packs = await startOffline(task.report);
    inventory = packs;
    voice.replaceChildren(
      ...groups.map(([label, voices]) => {
        const group = document.createElement("optgroup");
        group.label = label;
        group.append(...voices.map((name) => new Option(name, name)));
        return group;
      }),
    );
    voice.value = selectedVoice;
    await installSpeech(packs, task.download, task.report);
    task.finish();
    for (const field of [url, file, source, voice, submit]) field.removeAttribute("disabled");
    if (pendingShare && url.value === pendingShare.url && source.value === pendingShare.text)
      form.requestSubmit();
    pendingShare = null;
  } catch (error) {
    task.finish(error, prepare);
  }
}

voice.onchange = () => {
  if (!voice.value || voice.value === selectedVoice) return;
  selectedVoice = voice.value;
  reader.changeVoice(selectedVoice);
};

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

function closeArticle() {
  reader.closeArticle();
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

const reloadIfIdle = watchUpdates(
  () => !$("home").hidden && !hasDraft() && !submit.loading && !pendingShare,
);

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
  reader.preparePlayback();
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
    const parts = await split(article.text);
    resetInput();
    $("home").hidden = true;
    $("reader").hidden = false;
    $("toolbar").append(voice);
    reader.openArticle(article, parts, selectedVoice);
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
      if (navigator.userActivation?.isActive) reader.preparePlayback();
      pendingShare = { url: url.value, text: source.value };
    } else form.requestSubmit();
  } catch (error) {
    $("error").textContent = error instanceof Error ? error.message : String(error);
  }
}

window.addEventListener("hashchange", receiveShare);
receiveShare();
prepare();
