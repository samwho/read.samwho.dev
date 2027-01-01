import type { Report } from "../types.ts";
import { attempt, SetupError } from "./errors.ts";
import { ReloadRequired, type Inventory } from "./packs.ts";

const workerURL = new URL("./sw.js", import.meta.url).href;

function isReader(worker?: ServiceWorker | null) {
  return worker?.scriptURL.split("?")[0] === workerURL;
}

export async function resetOffline() {
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration && isReader(registration.active)) await registration.unregister();

  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => /^read-(shell|pack|parts)-/.test(name))
      .map((name) => caches.delete(name)),
  );
}

async function latestWorker() {
  const response = await fetch("./version.json", {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { version, installed } = await response.json();
  if (typeof version !== "string" || !/^[a-f0-9]{16}$/.test(version))
    throw new Error("Invalid reader version.");
  return { script: `${workerURL}?build=${version}`, current: installed === version };
}

let checking: Promise<void> | undefined;
function checkForUpdate() {
  // Never block a cached launch or depend on navigator.onLine. A new script
  // URL updates the same registration (scope), not the model caches.
  checking ??= latestWorker()
    .then(async ({ script, current }) => {
      if (current) return;
      const workers = navigator.serviceWorker;
      const registration = await workers.getRegistration();
      if (!registration || registration.installing) return;
      if (registration.active?.scriptURL === script) {
        await registration.update();
        return;
      }
      await workers.register(script, { updateViaCache: "none" });
    })
    .catch(() => {}) // Offline or an incomplete deploy: keep the installed reader.
    .finally(() => {
      checking = undefined;
    });
}

// Safari can leave registration pending before the activation timer even starts.
async function workerStep<T>(operation: string, run: () => Promise<T>) {
  return attempt(
    "Couldn’t start the offline reader. Retry, then refresh if it happens again.",
    `Service worker · ${operation}`,
    async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out after 30s")), 30000);
      });
      try {
        return await Promise.race([run(), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  );
}

// A forced refresh bypasses the worker for this navigation, even if every
// model is cached. Registering an already active worker won't fire activate.
async function connect(report: Report) {
  const workers = navigator.serviceWorker;
  const controlled = () => isReader(workers.controller);
  if (controlled()) {
    checkForUpdate();
    return;
  }

  report("Connecting to the offline reader…");
  let registration = await workerStep("getRegistration", () => workers.getRegistration());
  const reconnect = isReader(registration?.active);
  if (!reconnect) {
    report("Starting the offline reader…");
    const { script } = await attempt(
      "Couldn’t check the reader version. Check your connection and retry.",
      "Fetch · version.json",
      latestWorker,
    );
    registration = await workerStep("register", () =>
      workers.register(script, { updateViaCache: "none" }),
    );
    report("Saving the reader for offline use…");
  }
  if (controlled()) return;

  await new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const { signal } = listeners;
    const timeout = setTimeout(
      () =>
        finish(
          reconnect
            ? new ReloadRequired(
                "The offline reader didn’t respond. Try a normal reload, not a hard refresh.",
              )
            : new SetupError(
                "Saving the offline reader timed out. Check your connection and retry.",
                "Service worker · activation timeout",
              ),
        ),
      reconnect ? 8000 : 60000,
    );
    function finish(error?: Error) {
      clearTimeout(timeout);
      listeners.abort();
      if (error) reject(error);
      else resolve();
    }
    workers.addEventListener(
      "controllerchange",
      () => {
        if (controlled()) finish();
      },
      { signal },
    );
    if (reconnect) {
      registration!.active!.postMessage("claim-reader");
      checkForUpdate(); // An older worker might not understand claim-reader yet.
    } else {
      registration!.installing?.addEventListener(
        "statechange",
        (event) => {
          if ((event.target as ServiceWorker).state === "redundant")
            finish(
              new SetupError(
                "Couldn’t save the reader. Check your connection and free space.",
                "Service worker · install became redundant",
              ),
            );
        },
        { signal },
      );
    }
  });
}

export async function startOffline(report: Report): Promise<Inventory> {
  if (!isSecureContext || !navigator.serviceWorker || !window.caches) {
    const missing = !isSecureContext
      ? "Secure context"
      : !navigator.serviceWorker
        ? "Service workers"
        : "Cache Storage";
    throw new SetupError(
      "Open the reader over HTTPS in a browser that allows site storage.",
      missing + " unavailable",
    );
  }
  await connect(report);
  report("Opening the model list…");
  try {
    const response = await fetch("./vendor/packs.json", { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { packs } = await response.json();
    if (!packs?.runtime || !packs.phonon) throw new Error("Invalid model list");
    return packs;
  } catch (cause) {
    // A missing or unreadable shell needs a reload, not another pack download.
    throw new ReloadRequired("Couldn’t open the model list. Reconnect and reload the reader.", {
      cause,
    });
  }
}

// A draft or an open article can defer the reload. The page calls the
// returned function whenever it becomes idle again.
export function watchUpdates(isIdle: () => boolean) {
  let pending = false;
  function reloadIfIdle() {
    if (!pending || !isIdle()) return;
    pending = false;
    location.reload();
  }

  if (!navigator.serviceWorker) return reloadIfIdle;
  const workers = navigator.serviceWorker;
  let controller = workers.controller;
  function controllerChanged() {
    // The first claim installs offline support. Later ones replace the UI,
    // but must never interrupt playback or discard someone's input.
    if (controller && workers.controller && controller !== workers.controller) pending = true;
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
  return reloadIfIdle;
}
