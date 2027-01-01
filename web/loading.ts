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

function amount(bytes: number, total: number) {
  return (bytes / 1e6).toFixed(1) + " / " + (total / 1e6).toFixed(1) + " MB";
}

// Report stages as they actually start. Sample bytes on a clock instead of
// updating the DOM on every chunk (or announcing every file to screen readers).
export function loading() {
  const started = performance.now();
  let step = started;
  let message = "";
  let transfer:
    { label: string; bytes: number; total: number; phase: string; receiving: boolean } | undefined;
  let estimate: DownloadEstimate | undefined;
  details.textContent = "";
  retry.hidden = true;
  setup.hidden = true;

  function clearTransfer() {
    transfer = estimate = undefined;
    progress.hidden = true;
    $("percent").textContent = $("amount").textContent = $("estimate").textContent = "";
  }

  function report(text: string) {
    if (text === message && !transfer) return;
    // PDF extraction continues in this task after the tools have downloaded.
    if (transfer) clearTransfer();
    message = text;
    step = performance.now();
  }

  function download(label: string, bytes: number, total: number, phase = "Downloading") {
    const now = performance.now();
    const receiving = phase === "Downloading";
    if (!transfer || bytes !== transfer.bytes || phase !== transfer.phase) step = now;
    transfer = { label, bytes, total, phase, receiving };
    if (!estimate) {
      estimate = new DownloadEstimate(now, bytes);
      progress.label = label + " download";
      progress.max = total;
      progress.hidden = false;
      tick();
    }
  }

  function tick() {
    const now = performance.now();
    // Keep fast cached launches and quick article fetches completely silent.
    if (!transfer && now - started < 350) return;
    setup.hidden = false;
    const seconds = Math.floor((now - step) / 1000);
    const elapsed = seconds ? seconds + "s elapsed" : "";
    let title = message;
    if (transfer && estimate) {
      const { label, bytes, total, phase, receiving } = transfer;
      const speed = estimate.sample(now, bytes, total);
      // Tiny files alternate between checking and saving in milliseconds.
      // Don't flash those steps unless they're slow or the last bytes arrived.
      const local = !receiving && (now - step >= 400 || bytes === total);
      const waiting = receiving && seconds >= 5;
      title = local
        ? phase + " " + label + "…"
        : waiting
          ? "Waiting for " + label + "…"
          : "Downloading " + label;
      progress.value = bytes;
      $("percent").textContent = Math.floor((100 * bytes) / total) + "%";
      $("amount").textContent = amount(bytes, total);
      $("estimate").textContent = local ? elapsed : waiting ? `No data for ${seconds}s` : speed;
    } else {
      $("percent").textContent = elapsed;
    }
    if (status.textContent !== title) status.textContent = title;
  }

  const timer = setInterval(tick, 200);
  function finish(error?: unknown, retryAction?: () => void) {
    clearInterval(timer);
    const stage = transfer ? transfer.phase + " " + transfer.label : message;
    const received = transfer && amount(transfer.bytes, transfer.total);
    clearTransfer();
    setup.hidden = !error;
    status.textContent = "";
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
  return { report, download, finish };
}
