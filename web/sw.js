// A new build changes shell.js. Only take over immediately if the model
// files are unchanged, so an open reader can keep playing.
importScripts("./vendor/shell.js");
const root = self.registration.scope;
const prefix = "read-shell-";
const cacheName = prefix + self.shell.key;
const url = (path) => new URL(path, root).href;
const assets = new Set(self.shell.files.map(([path]) => url(path)));

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const previous = await caches.match(url("vendor/packs.json"));
      const cache = await caches.open(cacheName);
      await cache.addAll([...assets].map((path) => new Request(path, { cache: "reload" })));
      // Packs have independent content hashes. Don't evict a model
      // in use by another tab until all clients using that version close.
      if (previous) {
        const old = (await previous.json()).packs;
        const current = (await (await cache.match(url("vendor/packs.json"))).json()).packs;
        if (old && Object.keys(old).every((name) => old[name].key === current[name]?.key))
          await self.skipWaiting();
      }
    })(),
  );
});

let packs;
async function bundles() {
  const cache = await caches.open(cacheName);
  const manifest = await (await cache.match(url("vendor/packs.json"))).json();
  const map = new Map();
  for (const { key, files } of Object.values(manifest.packs)) {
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

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || !request.url.startsWith(root)) return;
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
