importScripts("./desktop-stream.js");
importScripts("./guest-proxy.js");
// GitHub Pages cannot set custom response headers. Isolate this app's own
// responses so Unkernel can share Wasm memory between its CPU workers, and
// cache-first ONLY immutable content-hashed Vite assets under `<scope>assets/`.
const ASSET_CACHE_PREFIX = "neurodesk-vite-assets-";
const ASSET_CACHE_NAME = `${ASSET_CACHE_PREFIX}v1`;
const MAX_ASSET_CACHE_ENTRIES = 800;
const SHELL_CACHE_PREFIX = "neurodesk-shell-";
const SHELL_CACHE_NAME = `${SHELL_CACHE_PREFIX}v1`;
const MAX_SHELL_CACHE_ENTRIES = 24;
// Explicit opt-in precache buckets for the embedded `/jupyter/` JupyterLite Lab runtime
// (populated atomically by `cacheJupyterLiteShell()`, never auto-populated on normal online browsing).
// Active pointer bucket stores `precache-active.json` -> `{ cacheName: "neurodesk-jupyter-shell-gen-..." }`,
// keeping in-progress or failed refreshes completely isolated from a working offline generation.
const JUPYTER_SHELL_CACHE_PREFIX = "neurodesk-jupyter-shell-";
const JUPYTER_SHELL_LEGACY_CACHE_NAME = `${JUPYTER_SHELL_CACHE_PREFIX}v1`;
const JUPYTER_SHELL_ACTIVE_CACHE_NAME = `${JUPYTER_SHELL_CACHE_PREFIX}active-v1`;
const JUPYTER_SHELL_GEN_PREFIX = `${JUPYTER_SHELL_CACHE_PREFIX}gen-`;
const HOST_SHELL_ACTIVE_CACHE_NAME = "neurodesk-host-shell-active-v1";
const HOST_SHELL_GEN_PREFIX = "neurodesk-host-shell-gen-";
const LOCAL_AI_RUNTIME_ACTIVE_CACHE_NAME = "neurodesk-local-ai-runtime-v1";
const LOCAL_AI_RUNTIME_GEN_PREFIX = "neurodesk-local-ai-runtime-gen-";

const JUPYTER_GEN_CFG = {
  activeCacheName: JUPYTER_SHELL_ACTIVE_CACHE_NAME,
  genPrefix: JUPYTER_SHELL_GEN_PREFIX,
  ptrRel: "jupyter/precache-active.json",
  legacyCacheName: JUPYTER_SHELL_LEGACY_CACHE_NAME,
};
const HOST_GEN_CFG = {
  activeCacheName: HOST_SHELL_ACTIVE_CACHE_NAME,
  genPrefix: HOST_SHELL_GEN_PREFIX,
  ptrRel: "app-precache-active.json",
  legacyCacheName: null,
};
const LOCAL_AI_RUNTIME_GEN_CFG = {
  activeCacheName: LOCAL_AI_RUNTIME_ACTIVE_CACHE_NAME,
  genPrefix: LOCAL_AI_RUNTIME_GEN_PREFIX,
  ptrRel: "jupyter/vendor/transformers/runtime-active.json",
  legacyCacheName: null,
};
// Version-pinned, immutable Pyodide runtime & wheels on jsDelivr CDN.
// Populated strictly on demand (when a user starts Pyodide); never prefetched.
// Bucketed by Pyodide version (`neurodesk-pyodide-runtime-<version>`) so upgrading
// Pyodide automatically purges older versions.
const PYODIDE_CACHE_PREFIX = "neurodesk-pyodide-runtime-";
const MAX_PYODIDE_CACHE_ENTRIES = 120;
const PYODIDE_CDN_ORIGIN = "https://cdn.jsdelivr.net";
// Single-segment flat basenames with known Pyodide runtime/wheel extensions only
// (no nested paths, no percent-encoded separators, no HTML).
const PYODIDE_PATH_RE =
  /^\/pyodide\/(v\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\/full\/([A-Za-z0-9._-]+\.(?:mjs|js|wasm|json|zip|whl|so|data|tar))$/;
const PYODIDE_CORE_BASENAMES = new Set([
  "pyodide.mjs",
  "pyodide.asm.mjs",
  "pyodide.asm.js",
  "pyodide.asm.wasm",
  "python_stdlib.zip",
  "pyodide-lock.json",
]);

let pyodideCacheGen = 0;
let assetWriteChain = Promise.resolve();
let pyodideWriteChain = Promise.resolve();

async function listScopedActiveGenPointers(cfg) {
  if (!(await caches.has(cfg.activeCacheName))) {
    return { candidates: [], sawVanishedPointer: false };
  }
  const ptrCache = await caches.open(cfg.activeCacheName);
  const exactPtrUrl = new URL(cfg.ptrRel, self.registration.scope).href;
  const scopedPrefix = `${exactPtrUrl}?gen=`;
  const reqs = await ptrCache.keys();
  const candidates = [];
  let sawVanishedPointer = false;
  for (const req of reqs) {
    if (req.url !== exactPtrUrl && !req.url.startsWith(scopedPrefix)) continue;
    try {
      const resp = await caches.match(req, { cacheName: cfg.activeCacheName });
      if (!resp) {
        sawVanishedPointer = true;
        continue;
      }
      const data = await resp.clone().json();
      if (data && typeof data.cacheName === "string" && data.cacheName.startsWith(cfg.genPrefix)) {
        const ts = typeof data.publishedAtMs === "number" && Number.isFinite(data.publishedAtMs) ? data.publishedAtMs : 0;
        candidates.push({ cacheName: data.cacheName, publishedAtMs: ts });
      }
    } catch {}
  }
  candidates.sort((a, b) =>
    b.publishedAtMs !== a.publishedAtMs
      ? b.publishedAtMs - a.publishedAtMs
      : b.cacheName < a.cacheName
        ? -1
        : b.cacheName > a.cacheName
          ? 1
          : 0,
  );
  return { candidates, sawVanishedPointer };
}

async function resolveActiveGenCacheName(cfg) {
  try {
    // Re-scan once BEFORE returning any surviving older candidate if a pointer vanished
    // between keys()/match() OR a higher-precedence generation vanished at caches.has().
    for (let pass = 0; pass < 2; pass++) {
      const { candidates, sawVanishedPointer } = await listScopedActiveGenPointers(cfg);
      if (sawVanishedPointer && pass === 0) {
        continue;
      }
      let sawMissing = false;
      for (const c of candidates) {
        if (await caches.has(c.cacheName)) {
          if (sawMissing && pass === 0) {
            break;
          }
          return c.cacheName;
        }
        sawMissing = true;
      }
      if (!sawMissing) break;
    }
    if (cfg.legacyCacheName && (await caches.has(cfg.legacyCacheName))) {
      return cfg.legacyCacheName;
    }
  } catch {}
  return null;
}

/**
 * Looks up a request against an active verified precache generation using
 * `caches.match(..., { cacheName })` (so a concurrently retired cache is NEVER recreated empty)
 * and retries once if a refresh switched the active pointer mid-lookup.
 */
async function matchActiveGenCache(cfg, keys) {
  let prevActive = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const activeName = await resolveActiveGenCacheName(cfg);
    if (!activeName || activeName === prevActive) return undefined;
    prevActive = activeName;
    for (const key of keys) {
      if (!key) continue;
      const hit = await caches.match(key, { cacheName: activeName });
      if (hit) return hit;
    }
  }
  return undefined;
}

function matchActiveJupyterShell(keys) {
  return matchActiveGenCache(JUPYTER_GEN_CFG, keys);
}

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    try {
      const names = await caches.keys();
      // Never sweep `neurodesk-jupyter-shell-gen-*` or `neurodesk-jupyter-shell-active-v1`
      // on SW activation: an open tab may be actively staging or switching a generation.
      // Generation lifecycle and cleanup are coordinated by `cacheJupyterLiteShell()`
      // (under Web Locks) and explicit `clearJupyterLiteShellCache()`.
      await Promise.all(
        names
          .filter(
            n =>
              (n.startsWith(ASSET_CACHE_PREFIX) && n !== ASSET_CACHE_NAME) ||
              (n.startsWith(SHELL_CACHE_PREFIX) && n !== SHELL_CACHE_NAME) ||
              // Retire unversioned legacy v1 Pyodide bucket name if present.
              n === `${PYODIDE_CACHE_PREFIX}v1`,
          )
          .map(n => caches.delete(n)),
      );
    } catch {}
    await self.clients.claim();
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type !== "neurodesk:clear-pyodide-cache") return;
  const replyPort = event.ports?.[0];
  // Bump generation synchronously so any in-flight Pyodide fetch that started
  // before this clear CANNOT repopulate the cache after deletion.
  pyodideCacheGen++;
  const task = (pyodideWriteChain = pyodideWriteChain
    .catch(() => {})
    .then(async () => {
      try {
        const names = (await caches.keys()).filter(n => n.startsWith(PYODIDE_CACHE_PREFIX));
        await Promise.all(names.map(n => caches.delete(n)));
      } catch {}
    })
    .finally(() => {
      try {
        replyPort?.postMessage({ ok: true });
      } catch {}
    }));
  event.waitUntil(task);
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

function isBrandAsset(request, url) {
  if (request.method !== "GET") return false;
  if (request.mode === "navigate") return false;
  if (url.origin !== self.location.origin) return false;
  if (url.search) return false;
  if (request.headers.has("range")) return false;
  const brandPrefix = new URL("brand/", self.registration.scope).pathname;
  if (!url.pathname.startsWith(brandPrefix)) return false;
  const rel = url.pathname.slice(brandPrefix.length);
  return Boolean(rel && !rel.includes("/") && /\.(?:svg|png)$/i.test(rel));
}

function isJupyterShellRequest(request, url) {
  if (request.method !== "GET") return false;
  if (url.origin !== self.location.origin) return false;
  if (request.headers.has("range")) return false;
  const jupyterPrefix = new URL("jupyter/", self.registration.scope).pathname;
  return url.pathname.startsWith(jupyterPrefix);
}

function matchCacheablePyodideAsset(request, url) {
  if (request.method !== "GET") return null;
  if (request.mode !== "cors") return null;
  if (request.credentials === "include") return null;
  if (url.origin !== PYODIDE_CDN_ORIGIN) return null;
  if (url.search) return null;
  if (request.headers.has("range")) return null;
  const m = PYODIDE_PATH_RE.exec(url.pathname);
  if (!m) return null;
  return { version: m[1], basename: m[2] };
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

function putBoundedAsset(request, response) {
  assetWriteChain = assetWriteChain
    .catch(() => {})
    .then(async () => {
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
    });
  return assetWriteChain;
}

function parsePyodideSemver(ver) {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9.-]+))?$/.exec(ver);
  if (!m) return null;
  return { major: BigInt(m[1]), minor: BigInt(m[2]), patch: BigInt(m[3]), pre: m[4] || "" };
}

function comparePrerelease(a, b) {
  const aParts = a.split(".");
  const bParts = b.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) {
      const da = BigInt(ap);
      const db = BigInt(bp);
      if (da !== db) return da < db ? -1 : 1;
      continue;
    }
    // SemVer 2.0.0: numeric identifiers always have lower precedence than non-numeric.
    if (aNum) return -1;
    if (bNum) return 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

function comparePyodideVersions(a, b) {
  const pa = parsePyodideSemver(a);
  const pb = parsePyodideSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  // Release (empty pre) sorts higher than any prerelease of the same X.Y.Z.
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

function putBoundedPyodide(cacheName, version, request, response, gen) {
  pyodideWriteChain = pyodideWriteChain
    .catch(() => {})
    .then(async () => {
      if (gen !== pyodideCacheGen) return;
      try {
        const existingNames = (await caches.keys()).filter(n => n.startsWith(PYODIDE_CACHE_PREFIX));
        // Never let a delayed fetch from an older Pyodide version evict or sit alongside a newer runtime.
        for (const name of existingNames) {
          if (name === cacheName) continue;
          const existingVer = name.slice(PYODIDE_CACHE_PREFIX.length);
          if (comparePyodideVersions(existingVer, version) > 0) {
            return;
          }
        }
        // Purge strictly older (or non-semver legacy) Pyodide version buckets before writing.
        const olderNames = existingNames.filter(name => {
          if (name === cacheName) return false;
          const existingVer = name.slice(PYODIDE_CACHE_PREFIX.length);
          return comparePyodideVersions(existingVer, version) < 0;
        });
        await Promise.all(olderNames.map(n => caches.delete(n)));
        if (gen !== pyodideCacheGen) return;

        const cache = await caches.open(cacheName);
        await cache.put(request, response);
        const keys = await cache.keys();
        if (keys.length > MAX_PYODIDE_CACHE_ENTRIES) {
          let toDrop = keys.length - MAX_PYODIDE_CACHE_ENTRIES;
          // Prefer evicting non-core wheels before core Pyodide runtime files.
          for (const key of keys) {
            if (toDrop <= 0) break;
            const base = new URL(key.url).pathname.split("/").pop() || "";
            if (!PYODIDE_CORE_BASENAMES.has(base)) {
              await cache.delete(key);
              toDrop--;
            }
          }
          if (toDrop > 0) {
            const rem = await cache.keys();
            for (let i = 0; i < Math.min(toDrop, rem.length); i++) {
              await cache.delete(rem[i]);
            }
          }
        }
      } catch {
        // Never fail a fetch on storage quota errors.
      }
    });
  return pyodideWriteChain;
}

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;

  const pyMatch = matchCacheablePyodideAsset(request, url);
  if (pyMatch) {
    const cacheName = `${PYODIDE_CACHE_PREFIX}${pyMatch.version}`;
    const gen = pyodideCacheGen;
    event.respondWith((async () => {
      let response;
      try {
        if (await caches.has(cacheName)) {
          const cache = await caches.open(cacheName);
          response = await cache.match(request);
        }
      } catch {}
      if (!response) {
        response = await fetch(request);
        if (
          gen === pyodideCacheGen &&
          response.status === 200 &&
          response.type === "cors" &&
          !response.redirected
        ) {
          const ct = (response.headers.get("content-type") || "").toLowerCase();
          const cc = (response.headers.get("cache-control") || "").toLowerCase();
          if (!ct.startsWith("text/html") && !cc.includes("no-store") && !cc.includes("private")) {
            const clone = response.clone();
            event.waitUntil(putBoundedPyodide(cacheName, pyMatch.version, request, clone, gen));
          }
        }
      }
      return response;
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  const needsIsolation =
    request.mode === "navigate" ||
    request.destination === "worker" ||
    request.destination === "sharedworker";
  const cacheableAsset = isCacheableHashedAsset(request, url);
  const brandAsset = isBrandAsset(request, url);
  const jupyterShellAsset = isJupyterShellRequest(request, url);
  if (!needsIsolation && !cacheableAsset && !brandAsset && !jupyterShellAsset) return;

  // Same-origin GET HTML navigations: network-first with bounded CacheStorage fallback
  // so reopening any Neurodesk shell (or precached `/jupyter/lab/index.html`) offline
  // succeeds with COOP/COEP intact.
  // Keep `/jupyter/` iframe navigations strictly isolated from `neurodesk-shell-v1` so
  // offline reloads always pair `lab/index.html` with the exact same verified precache generation.
  if (request.mode === "navigate" && request.method === "GET") {
    const shellKey = `${url.origin}${url.pathname}`;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (!jupyterShellAsset && response.status === 200 && response.type === "basic" && !response.redirected) {
          const ct = (response.headers.get("content-type") || "").toLowerCase();
          const cc = (response.headers.get("cache-control") || "").toLowerCase();
          if (ct.includes("text/html") && !cc.includes("no-store") && !cc.includes("private")) {
            const clone = response.clone();
            event.waitUntil((async () => {
              try {
                const cache = await caches.open(SHELL_CACHE_NAME);
                await cache.put(shellKey, clone);
                const keys = await cache.keys();
                if (keys.length > MAX_SHELL_CACHE_ENTRIES) {
                  for (let i = 0; i < keys.length - MAX_SHELL_CACHE_ENTRIES; i++) {
                    await cache.delete(keys[i]);
                  }
                }
              } catch {}
            })());
          }
        }
        return withIsolationHeaders(response);
      } catch (networkErr) {
        try {
          if (jupyterShellAsset) {
            const cached = await matchActiveJupyterShell([
              shellKey,
              url.pathname.endsWith("/") ? `${shellKey}index.html` : null,
            ]);
            if (cached) return withIsolationHeaders(cached);
          }
          if (!jupyterShellAsset) {
            const hostCached = await matchActiveGenCache(HOST_GEN_CFG, [
              shellKey,
              url.pathname.endsWith("/") ? `${shellKey}index.html` : null,
            ]);
            if (hostCached) return withIsolationHeaders(hostCached);
            if (await caches.has(SHELL_CACHE_NAME)) {
              const cache = await caches.open(SHELL_CACHE_NAME);
              const cached =
                (await cache.match(shellKey)) ||
                (url.pathname.endsWith("/") ? await cache.match(`${shellKey}index.html`) : undefined);
              if (cached) return withIsolationHeaders(cached);
            }
          }
        } catch {}
        throw networkErr;
      }
    })());
    return;
  }

  // Static brand icons/logos under `<scope>brand/`: network-first with bounded shell-cache
  // fallback so offline reloads render the outer Neurodesk header with zero broken images.
  if (brandAsset) {
    const brandKey = `${url.origin}${url.pathname}`;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.status === 200 && response.type === "basic" && !response.redirected) {
          const ct = (response.headers.get("content-type") || "").toLowerCase();
          const cc = (response.headers.get("cache-control") || "").toLowerCase();
          if (!ct.startsWith("text/html") && !cc.includes("no-store") && !cc.includes("private")) {
            const clone = response.clone();
            event.waitUntil((async () => {
              try {
                const cache = await caches.open(SHELL_CACHE_NAME);
                await cache.put(brandKey, clone);
                const keys = await cache.keys();
                if (keys.length > MAX_SHELL_CACHE_ENTRIES) {
                  for (let i = 0; i < keys.length - MAX_SHELL_CACHE_ENTRIES; i++) {
                    await cache.delete(keys[i]);
                  }
                }
              } catch {}
            })());
          }
        }
        return response;
      } catch (networkErr) {
        try {
          const hostBrand = await matchActiveGenCache(HOST_GEN_CFG, [brandKey]);
          if (hostBrand) return hostBrand;
          if (await caches.has(SHELL_CACHE_NAME)) {
            const cache = await caches.open(SHELL_CACHE_NAME);
            const cached = await cache.match(brandKey);
            if (cached) return cached;
          }
        } catch {}
        throw networkErr;
      }
    })());
    return;
  }

  // Same-origin GET requests under `<scope>jupyter/`: network-first (zero online staleness)
  // with offline fallback to the active verified JupyterLite precache generation,
  // preserving COOP/COEP headers on JupyterLite/Pyodide workers.
  if (jupyterShellAsset) {
    const canonicalKey = `${url.origin}${url.pathname}`;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        return needsIsolation ? withIsolationHeaders(response) : response;
      } catch (networkErr) {
        try {
          const localAiRuntimePrefix = new URL("jupyter/vendor/transformers/", self.registration.scope).pathname;
          const isLocalAiRuntimeAsset = url.pathname.startsWith(localAiRuntimePrefix);
          const cached =
            (isLocalAiRuntimeAsset
              ? await matchActiveGenCache(LOCAL_AI_RUNTIME_GEN_CFG, [request, url.search ? canonicalKey : null])
              : undefined) ||
            (await matchActiveJupyterShell([
              request,
              url.search ? canonicalKey : null,
              url.pathname.endsWith("/") ? `${canonicalKey}index.html` : null,
            ]));
          if (cached) {
            return needsIsolation ? withIsolationHeaders(cached) : cached;
          }
        } catch {}
        throw networkErr;
      }
    })());
    return;
  }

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
      let fromNetwork = false;
      try {
        response = await fetch(request);
        fromNetwork = true;
      } catch (networkErr) {
        if (cacheableAsset) {
          const canonicalKey = `${url.origin}${url.pathname}`;
          response = await matchActiveGenCache(HOST_GEN_CFG, [request, url.search ? canonicalKey : null]);
        }
        if (!response) throw networkErr;
      }
      if (
        fromNetwork &&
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
