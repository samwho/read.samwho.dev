import type { Installation } from "./offline/install.ts";
import { DownloadEstimate } from "./estimates.ts";
import { ReloadRequired } from "./offline/packs.ts";
import { setupFailure } from "./offline/errors.ts";

import type { Progress } from "../components/Progress";

const $ = (id: string) => document.getElementById(id)!;
const setup = $("setup");
const status = $("status");
const progress = $("progress") as Progress;
const retry = $("retry");
const details = $("setup-error");
const prompt = $("download-prompt");
const downloadButton = $("download");
const downloadMessage = $("download-message");

function amount(bytes: number, total: number) {
  return (bytes / 1e6).toFixed(1) + " / " + (total / 1e6).toFixed(1) + " MB";
}

export class DownloadCancelled extends Error {}

// Both buttons are outside the form. Cancelling unwinds the paused import
// without reporting an error or losing the selected file.
async function waitForChoice(button: HTMLElement, cancel: HTMLElement | null) {
  if (cancel) cancel.hidden = false;
  try {
    await new Promise<void>((resolve, reject) => {
      button.onclick = () => resolve();
      if (cancel) cancel.onclick = () => reject(new DownloadCancelled());
    });
  } finally {
    button.onclick = null;
    if (cancel) {
      cancel.onclick = null;
      cancel.hidden = true;
    }
  }
}

// Report stages as they actually start. Sample bytes on a clock instead of
// updating the DOM on every chunk (or announcing every file to screen readers).
export function loading() {
  const started = performance.now();
  let step = started;
  let message = "";
  let transfer:
    | { label: string; bytes: number; total: number; estimate: DownloadEstimate }
    | undefined;
  details.textContent = "";
  retry.hidden = true;
  setup.hidden = true;

  function clearTransfer() {
    transfer = undefined;
    progress.hidden = true;
    $("elapsed").textContent = $("amount").textContent = $("estimate").textContent = "";
  }

  function report(text: string) {
    if (text === message && !transfer) return;
    // PDF extraction continues in this task after the tools have downloaded.
    if (transfer) clearTransfer();
    message = text;
    step = performance.now();
  }

  function download(label: string, bytes: number, total: number) {
    if (transfer) {
      transfer.bytes = bytes;
      return;
    }
    transfer = { label, bytes, total, estimate: new DownloadEstimate(performance.now(), bytes) };
    progress.label = label + " download";
    progress.max = total;
    progress.hidden = false;
    tick();
  }

  function tick() {
    const now = performance.now();
    // Keep fast cached launches and quick article fetches completely silent.
    if (prompt.hidden && !transfer && now - started < 350) return;
    setup.hidden = false;
    if (transfer) {
      const { bytes, total, estimate } = transfer;
      progress.value = bytes;
      $("amount").textContent = amount(bytes, total);
      $("estimate").textContent = estimate.sample(now, bytes, total);
      return;
    }
    const seconds = Math.floor((now - step) / 1000);
    $("elapsed").textContent = seconds ? seconds + "s elapsed" : "";
    if (status.textContent !== message) status.textContent = message;
  }

  let timer = setInterval(tick, 200);
  function finish(error?: unknown, retryAction?: () => void) {
    clearInterval(timer);
    const stage = transfer ? "Downloading " + transfer.label : message;
    const received = transfer && amount(transfer.bytes, transfer.total);
    clearTransfer();
    setup.hidden = !error;
    status.textContent = details.textContent = "";
    retry.hidden = true;
    if (!error) return;
    console.warn(error);
    const failure = setupFailure(error, stage, performance.now() - started, received);
    status.textContent = failure.message;
    details.textContent = failure.details;
    const reload = error instanceof ReloadRequired;
    retry.textContent = reload ? "Reload" : "Retry";
    retry.hidden = false;
    retry.onclick = reload ? () => location.reload() : (retryAction ?? null);
  }

  // Keep the importer suspended, including across retries, so a remote PDF
  // only needs fetching once. No timer should run while waiting for a choice.
  async function install(plan: Installation | null) {
    if (!plan) return;
    const pdf = plan.kind === "pdf";
    try {
      if (plan.bytes) {
        finish();
        const size =
          plan.bytes < 1e6
            ? Math.ceil(plan.bytes / 1e3) + " kB"
            : (plan.bytes / 1e6).toFixed(1) + " MB";
        $("speech-description").hidden = pdf;
        $("pdf-description").hidden = !pdf;
        downloadButton.textContent = `Download (${size})`;
        prompt.hidden = false;
        if (pdf) downloadMessage.focus();
        await waitForChoice(downloadButton, pdf ? $("cancel-download") : null);
        timer = setInterval(tick, 200);
      }
      for (;;) {
        report("Preparing download…");
        tick();
        try {
          await plan.start(download);
          return;
        } catch (error) {
          if (error instanceof ReloadRequired) throw error;
          finish(error);
          retry.focus();
          await waitForChoice(retry, pdf ? $("cancel-retry") : null);
          retry.hidden = true;
          details.textContent = "";
          timer = setInterval(tick, 200);
        }
      }
    } finally {
      prompt.hidden = setup.hidden = true;
    }
  }

  return { report, install, finish };
}
