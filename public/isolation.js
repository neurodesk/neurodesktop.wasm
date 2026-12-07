importScripts("./desktop-stream.js");
importScripts("./guest-proxy.js");
// GitHub Pages cannot set custom response headers. Isolate this app's own
// responses so Unkernel can share Wasm memory between its CPU workers, and
// cache-first ONLY immutable content-hashed Vite assets under `<scope>assets/`.
const ASSET_CACHE_PREFIX = "neurodesk-vite-assets-";
const ASSET_CACHE_NAME = `${ASSET_CACHE_PREFIX}v1`;
const MAX_ASSET_CACHE_ENTRIES = 120;

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    try {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter(n => n.startsWith(ASSET_CACHE_PREFIX) && n !== ASSET_CACHE_NAME)
          .map(n => caches.delete(n)),
      );
    } catch {}
    await self.clients.claim();
  })());
});

function isCacheableHashedAsset(request, url) {
  if (request.method !== "GET") return false;
  if (request.mode === "navigate") return false;
  if (url.origin !== self.location.origin) return false;
  if (url.search) return false;
  if (request.headers.has("range")) return false;
  const assetsPrefix = new URL("assets/", self.registration.scope).pathname;
  if (!url.pathname.startsWith(assetsPrefix)) return false;
  const rel = url.pathname.slice(assetsPrefix.length);
  return Boolean(rel && !rel.includes("/") && !rel.endsWith(".html"));
}

function withIsolationHeaders(response) {
  if (response.type === "opaqueredirect" || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function putBoundedAsset(request, response) {
  try {
    const cache = await caches.open(ASSET_CACHE_NAME);
    await cache.put(request, response);
    const keys = await cache.keys();
    if (keys.length > MAX_ASSET_CACHE_ENTRIES) {
      const excess = keys.length - MAX_ASSET_CACHE_ENTRIES;
      for (let i = 0; i < excess; i++) {
        await cache.delete(keys[i]);
      }
    }
  } catch {
    // Never fail a fetch on storage quota errors.
  }
}

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;

  const needsIsolation =
    request.mode === "navigate" ||
    request.destination === "worker" ||
    request.destination === "sharedworker";
  const cacheableAsset = isCacheableHashedAsset(request, url);
  if (!needsIsolation && !cacheableAsset) return;

  // Single unified response owner so cached hashed worker scripts STILL receive COOP/COEP!
  event.respondWith((async () => {
    let response;
    if (cacheableAsset) {
      try {
        const cache = await caches.open(ASSET_CACHE_NAME);
        response = await cache.match(request);
      } catch {}
    }
    if (!response) {
      response = await fetch(request);
      if (
        cacheableAsset &&
        response.status === 200 &&
        response.type === "basic" &&
        !response.redirected
      ) {
        const ct = (response.headers.get("content-type") || "").toLowerCase();
        const cc = (response.headers.get("cache-control") || "").toLowerCase();
        if (!ct.startsWith("text/html") && !cc.includes("no-store") && !cc.includes("private")) {
          const clone = response.clone();
          event.waitUntil(putBoundedAsset(request, clone));
        }
      }
    }
    return needsIsolation ? withIsolationHeaders(response) : response;
  })());
});
