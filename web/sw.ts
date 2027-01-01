import type { Inventory, Shell } from "./packs.ts";
declare const self: ServiceWorkerGlobalScope & { shell: Shell };

// build.ts prepends the versioned shell inventory to this worker.
const root = self.registration.scope;
const prefix = "read-shell-";
const cacheName = prefix + self.shell.key;
const url = (path: string) => new URL(path, root).href;
const assets = new Set(self.shell.files.map(([path]) => url(path)));

// Fetch a fresh, content-addressed URL but keep the logical offline key.
// Reject a mixed release (e.g. two servers during a rollout) before activation.
async function precache(cache: Cache, files: Shell["files"]) {
  await Promise.all(
    files.map(async ([path, , hash]) => {
      const versioned = `${url(path)}?v=${hash}`;
      // Reuse verified bytes, especially the multi-megabyte extractor WASM.
      const saved = await caches.match(url(path));
      if (saved?.url === versioned) return cache.put(url(path), saved);
      const response = await fetch(versioned, { cache: "no-store" });
      if (!response.ok) throw new Error(`Couldn’t cache ${path}`);
      if (path.endsWith(".html")) {
        // Cloudflare injects a per-request script into HTML. Check the asset
        // references instead of expecting the origin's exact bytes here.
        const html = await response.clone().text();
        for (const [asset] of files) {
          if (asset.endsWith(".css") || (path === "index.html" && asset.startsWith("app-"))) {
            if (!html.includes(`./${asset}`)) throw new Error(`Missing ${asset} in ${path}`);
          }
        }
      } else {
        const digest = await crypto.subtle.digest("SHA-256", await response.clone().arrayBuffer());
        const actual = Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        if (actual !== hash) throw new Error(`Build mismatch: ${path}`);
      }
      await cache.put(url(path), response);
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      await precache(cache, self.shell.files);
      // A compiler change alone can change the small speech runtime. Stage it
      // before taking control so an open tab can still start a speech worker.
      // Never fetch the large speech or PDF models during a shell update.
      if (self.registration.active) {
        const current = await inventory(cache);
        // If a *model* actually changes, don't delete a pack that another
        // tab may still be using. Only those upgrades need to wait for close.
        const previous = await caches.match(url("vendor/packs.json"));
        if (previous) {
          const { packs }: { packs: Inventory } = await previous.json();
          for (const name of ["phonon", "pdf"] as const) {
            const key = packs[name]?.key;
            if (key && key !== current[name].key && (await caches.has(`read-pack-${key}`))) return;
          }
        }
        const { runtime } = current;
        const runtimeCache = await caches.open(`read-pack-${runtime.key}`);
        const saved = new Set((await runtimeCache.keys()).map((request) => request.url));
        await precache(
          runtimeCache,
          runtime.files.filter(([path]) => !saved.has(url(path))),
        );
      }
      await self.skipWaiting();
    })(),
  );
});

async function inventory(cache: Cache): Promise<Inventory> {
  const response = await cache.match(url("vendor/packs.json"));
  if (!response) throw new Error("Missing model inventory");
  return (await response.json()).packs;
}

let packs: Promise<Map<string, string>> | undefined;
async function bundles() {
  const manifest = await inventory(await caches.open(cacheName));
  const map = new Map<string, string>();
  for (const { key, files } of Object.values(manifest)) {
    for (const [path] of files) map.set(url(path), `read-pack-${key}`);
  }
  return map;
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const current = new Set((await (packs ??= bundles())).values());
      for (const name of await caches.keys()) {
        if (
          (name.startsWith(prefix) && name !== cacheName) ||
          (name.startsWith("read-parts-") && !current.has("read-pack-" + name.split("-")[2])) ||
          (name.startsWith("read-pack-") && !current.has(name))
        )
          await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

// A force-reloaded tab can have no controller even though this worker
// is already active. It needs to be claimed again to use the model cache.
self.addEventListener("message", (event) => {
  if (event.data === "claim-reader") event.waitUntil(self.clients.claim());
});

// The installed app receives a form submission. Redirect to a clean GET
// with a one-use fragment, not a query string, a cache entry or a server POST.
async function receiveShare(request: Request) {
  const destination = new URL(root);
  try {
    const form = await request.formData();
    function field(name: string) {
      const values = form.getAll(name);
      if (values.length > 1 || (values.length && typeof values[0] !== "string")) {
        throw new Error("Invalid share");
      }
      return typeof values[0] === "string" ? values[0].trim() : "";
    }
    const [link, text, title] = ["url", "text", "title"].map(field);
    const value = link || text || title;
    if (!value) throw new Error("Empty share");
    if (value.length > 100000) destination.hash = "share-error=length";
    else destination.hash = new URLSearchParams(link ? { url: link } : { text: value }).toString();
  } catch {
    destination.hash = "share-error=invalid";
  }
  return Response.redirect(destination, 303);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method === "POST" && request.mode === "navigate" && request.url === url("share")) {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== "GET" || !request.url.startsWith(root)) return;
  if (request.url === url("version.json")) {
    // A browser-initiated update can install new bytes at the previous
    // worker URL. Tell the page which build is actually serving it.
    event.respondWith(
      (async () => {
        const latest = await fetch(request, { cache: "no-store" });
        if (!latest.ok) return latest;
        const { version } = await latest.json();
        return Response.json({ version, installed: self.shell.key });
      })(),
    );
    return;
  }
  // Installation fetches are already verified and cached by the page.
  // Let the browser stream them directly instead of proxying through this worker.
  if (request.url.startsWith(url("vendor/")) && new URL(request.url).searchParams.has("install"))
    return;
  const navigation =
    request.mode === "navigate" && new URL(request.url).pathname === new URL(root).pathname;
  const key = navigation || request.url === root ? url("index.html") : request.url;
  // Exact asset URLs only. Article requests never enter the application caches.
  event.respondWith(
    (async () => {
      const name = assets.has(key) ? cacheName : (await (packs ??= bundles())).get(key);
      if (!name) return fetch(request);
      const hit = await caches.match(key, { cacheName: name });
      if (hit) return hit;
      if (name !== cacheName) return new Response("Download this pack first", { status: 503 });
      return fetch(request);
    })(),
  );
});
