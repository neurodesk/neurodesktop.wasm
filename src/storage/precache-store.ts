/**
 * Atomic, generation-versioned CacheStorage precache store with cross-tab Web Locks,
 * per-generation scoped pointer keys (`?gen=<cacheName>`), rescan-before-fallback resolution,
 * fail-fast sibling abort, and SHA-256 + byte-length verification.
 *
 * Powers:
 *   - JupyterLite air-gapped shell precache (`cacheJupyterLiteShell` / `auditJupyterShellCache`)
 *   - Multi-view Host App Shells precache (`cacheHostAppShells` / `auditHostShellCache`)
 *   - Local AI Runtime (Transformers.js + ONNX Runtime Web) precache (`cacheLocalAiRuntime` / `auditLocalAiRuntimeCache`)
 */
import {
  HOST_PRECACHE_ACTIVE_REL,
  HOST_PRECACHE_MANIFEST_REL,
  HOST_SHELL_ACTIVE_CACHE_NAME,
  HOST_SHELL_GEN_PREFIX,
  JUPYTER_PRECACHE_ACTIVE_REL,
  JUPYTER_PRECACHE_MANIFEST_REL,
  JUPYTER_SHELL_ACTIVE_CACHE_NAME,
  JUPYTER_SHELL_CACHE_NAME,
  JUPYTER_SHELL_GEN_PREFIX,
  LOCAL_AI_RUNTIME_ACTIVE_REL,
  LOCAL_AI_RUNTIME_CACHE_NAME,
  LOCAL_AI_RUNTIME_FILES,
  LOCAL_AI_RUNTIME_GEN_PREFIX,
  parseHostPrecacheManifest,
  parseJupyterPrecacheManifest,
  sha256HexBuffer,
  type CacheJupyterShellResult,
  type JupyterPrecacheManifest,
  type JupyterShellCacheAudit,
  type LocalAiRuntimeCacheAudit,
} from "./precache-manifest.ts";

interface PrecacheStoreConfig {
  label: string;
  activeCacheName: string;
  genPrefix: string;
  legacyCacheName?: string;
  manifestRel: string;
  activePtrRel: string;
  assetBaseRel: string;
  lockName: string;
  parseManifest: (raw: unknown) => JupyterPrecacheManifest;
}

const JUPYTER_STORE_CONFIG: PrecacheStoreConfig = {
  label: "JupyterLite",
  activeCacheName: JUPYTER_SHELL_ACTIVE_CACHE_NAME,
  genPrefix: JUPYTER_SHELL_GEN_PREFIX,
  legacyCacheName: JUPYTER_SHELL_CACHE_NAME,
  manifestRel: JUPYTER_PRECACHE_MANIFEST_REL,
  activePtrRel: JUPYTER_PRECACHE_ACTIVE_REL,
  assetBaseRel: "./jupyter/",
  lockName: "neurodesk-jupyter-precache-v1",
  parseManifest: parseJupyterPrecacheManifest,
};

const HOST_STORE_CONFIG: PrecacheStoreConfig = {
  label: "Host App Shell",
  activeCacheName: HOST_SHELL_ACTIVE_CACHE_NAME,
  genPrefix: HOST_SHELL_GEN_PREFIX,
  manifestRel: HOST_PRECACHE_MANIFEST_REL,
  activePtrRel: HOST_PRECACHE_ACTIVE_REL,
  assetBaseRel: "./",
  lockName: "neurodesk-host-precache-v1",
  parseManifest: parseHostPrecacheManifest,
};

interface ActivePointerCandidate {
  ptrUrl: string;
  cacheName: string;
  publishedAtMs: number;
}

function comparePointerPrecedence(
  a: { publishedAtMs: number; cacheName: string },
  b: { publishedAtMs: number; cacheName: string },
): number {
  if (a.publishedAtMs !== b.publishedAtMs) {
    return a.publishedAtMs - b.publishedAtMs;
  }
  return a.cacheName < b.cacheName ? -1 : a.cacheName > b.cacheName ? 1 : 0;
}

async function listScopedActivePointers(
  cfg: Pick<PrecacheStoreConfig, "activeCacheName" | "activePtrRel" | "genPrefix">,
  baseHref: string,
  cs: CacheStorage,
): Promise<{ candidates: ActivePointerCandidate[]; sawVanishedPointer: boolean }> {
  if (!(await cs.has(cfg.activeCacheName))) {
    return { candidates: [], sawVanishedPointer: false };
  }
  const ptrCache = await cs.open(cfg.activeCacheName);
  const exactBasePtrUrl = new URL(`./${cfg.activePtrRel}`, baseHref).href;
  const scopedPrefix = `${exactBasePtrUrl}?gen=`;
  const reqs = await ptrCache.keys();
  const candidates: ActivePointerCandidate[] = [];
  let sawVanishedPointer = false;
  for (const req of reqs) {
    if (req.url !== exactBasePtrUrl && !req.url.startsWith(scopedPrefix)) continue;
    try {
      const resp = await ptrCache.match(req);
      if (!resp) {
        sawVanishedPointer = true;
        continue;
      }
      const data = (await resp.clone().json()) as {
        cacheName?: unknown;
        publishedAtMs?: unknown;
      };
      if (typeof data?.cacheName === "string" && data.cacheName.startsWith(cfg.genPrefix)) {
        const ts =
          typeof data.publishedAtMs === "number" && Number.isFinite(data.publishedAtMs)
            ? data.publishedAtMs
            : 0;
        candidates.push({ ptrUrl: req.url, cacheName: data.cacheName, publishedAtMs: ts });
      }
    } catch {
      // Ignore malformed pointer entry
    }
  }
  candidates.sort((a, b) => comparePointerPrecedence(b, a));
  return { candidates, sawVanishedPointer };
}

async function resolveActiveGenerationCacheName(
  cfg: Pick<PrecacheStoreConfig, "activeCacheName" | "activePtrRel" | "genPrefix" | "legacyCacheName">,
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<string | undefined> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return undefined;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const { candidates, sawVanishedPointer } = await listScopedActivePointers(cfg, baseHref, cs);
      if (sawVanishedPointer && pass === 0) {
        continue;
      }
      let sawMissing = false;
      for (const c of candidates) {
        if (await cs.has(c.cacheName)) {
          if (sawMissing && pass === 0) {
            break;
          }
          return c.cacheName;
        }
        sawMissing = true;
      }
      if (!sawMissing) break;
    }
    if (cfg.legacyCacheName && (await cs.has(cfg.legacyCacheName))) {
      return cfg.legacyCacheName;
    }
  } catch {
    // Ignore pointer probe errors
  }
  return undefined;
}

/** Resolves the currently active verified JupyterLite precache bucket name. */
export async function resolveActiveJupyterShellCacheName(
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<string | undefined> {
  return resolveActiveGenerationCacheName(JUPYTER_STORE_CONFIG, baseHref, cacheStorage);
}

/** Resolves the currently active verified Host App Shell precache bucket name. */
export async function resolveActiveHostShellCacheName(
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<string | undefined> {
  return resolveActiveGenerationCacheName(HOST_STORE_CONFIG, baseHref, cacheStorage);
}

async function auditManifestPrecache(
  cfg: PrecacheStoreConfig,
  baseHref: string,
  cacheStorage?: CacheStorage,
  opts?: { deployedVersion?: string },
): Promise<JupyterShellCacheAudit> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) {
    return { manifestCached: false, manifestFiles: 0, cachedFiles: 0, totalBytes: 0, complete: false, missingPaths: [] };
  }
  try {
    const activeCacheName = await resolveActiveGenerationCacheName(cfg, baseHref, cs);
    if (!activeCacheName) {
      return { manifestCached: false, manifestFiles: 0, cachedFiles: 0, totalBytes: 0, complete: false, missingPaths: [] };
    }
    const cache = await cs.open(activeCacheName);
    const manifestUrl = new URL(`./${cfg.manifestRel}`, baseHref).href;
    const manifestResp = await cache.match(manifestUrl);
    if (!manifestResp) {
      const keys = await cache.keys();
      return {
        manifestCached: false,
        activeCacheName,
        manifestFiles: 0,
        cachedFiles: keys.length,
        totalBytes: 0,
        complete: false,
        missingPaths: [],
      };
    }
    const manifest = cfg.parseManifest(await manifestResp.clone().json());
    const keys = await cache.keys();
    const cachedSet = new Set(keys.map((req) => req.url));
    const assetBase = new URL(cfg.assetBaseRel, baseHref).href;
    let cachedFiles = 0;
    const missingPaths: string[] = [];
    for (const file of manifest.files) {
      const fileUrl = new URL(file.path, assetBase).href;
      if (!cachedSet.has(fileUrl)) {
        missingPaths.push(file.path);
        continue;
      }
      const resp = await cache.match(fileUrl);
      const lenHdr = resp?.headers.get("content-length");
      if (lenHdr !== null && lenHdr !== undefined) {
        const len = Number(lenHdr);
        if (!Number.isFinite(len) || len !== file.bytes) {
          missingPaths.push(file.path);
          continue;
        }
      }
      cachedFiles += 1;
    }
    const stale = Boolean(opts?.deployedVersion && opts.deployedVersion !== manifest.version);
    return {
      manifestCached: true,
      version: manifest.version,
      ...(opts?.deployedVersion ? { deployedVersion: opts.deployedVersion } : {}),
      stale,
      activeCacheName,
      manifestFiles: manifest.files.length,
      cachedFiles,
      totalBytes: manifest.totalBytes,
      complete: !stale && manifest.files.length > 0 && cachedFiles === manifest.files.length,
      missingPaths,
    };
  } catch {
    return { manifestCached: false, manifestFiles: 0, cachedFiles: 0, totalBytes: 0, complete: false, missingPaths: [] };
  }
}

/**
 * Audits whether every asset listed in the cached `/jupyter/precache-manifest.json`
 * is present (with matching byte length) in the active JupyterLite shell generation cache.
 */
export async function auditJupyterShellCache(
  baseHref: string,
  cacheStorage?: CacheStorage,
  opts?: { deployedVersion?: string },
): Promise<JupyterShellCacheAudit> {
  return auditManifestPrecache(JUPYTER_STORE_CONFIG, baseHref, cacheStorage, opts);
}

/**
 * Audits whether every asset listed in `/app-precache-manifest.json` (`index.html`,
 * `containers.html`, `niivue.html`, `jupyter.html` + Vite/brand assets) is present
 * in the active Host App Shell generation cache.
 */
export async function auditHostShellCache(
  baseHref: string,
  cacheStorage?: CacheStorage,
  opts?: { deployedVersion?: string },
): Promise<JupyterShellCacheAudit> {
  return auditManifestPrecache(HOST_STORE_CONFIG, baseHref, cacheStorage, opts);
}

interface ActivePrecacheRun {
  promise: Promise<CacheJupyterShellResult>;
  ac: AbortController;
  listeners: Set<(done: number, total: number) => void>;
  subscribers: number;
  lastDone: number;
  lastTotal: number;
}

const activePrecacheRuns = new WeakMap<object, Map<string, ActivePrecacheRun>>();

function getRunMap(cs: CacheStorage): Map<string, ActivePrecacheRun> {
  let map = activePrecacheRuns.get(cs);
  if (!map) {
    map = new Map();
    activePrecacheRuns.set(cs, map);
  }
  return map;
}

async function withOptionalPrecacheLock<T>(
  lockName: string,
  signal: AbortSignal | undefined,
  fn: (heldExclusiveLock: boolean) => Promise<T>,
): Promise<T> {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator as unknown as {
          locks?: {
            request?: <R>(
              name: string,
              options: { mode: "exclusive"; signal?: AbortSignal },
              cb: () => Promise<R>,
            ) => Promise<R>;
          };
        }).locks
      : undefined;
  if (locks && typeof locks.request === "function") {
    return await locks.request(
      lockName,
      signal ? { mode: "exclusive", signal } : { mode: "exclusive" },
      () => fn(true),
    );
  }
  return await fn(false);
}

async function publishGenerationAndCleanup(opts: {
  cfg: Pick<PrecacheStoreConfig, "label" | "activeCacheName" | "activePtrRel" | "genPrefix" | "legacyCacheName">;
  cs: CacheStorage;
  baseHref: string;
  genCacheName: string;
  version: string;
  manifestUrl: string;
  previousActiveName: string | undefined;
  heldExclusiveLock: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  const { cfg, cs, baseHref, genCacheName, version, manifestUrl, previousActiveName, heldExclusiveLock, signal } = opts;
  const activePtrUrl = new URL(`./${cfg.activePtrRel}`, baseHref).href;
  const myPtrUrl = `${activePtrUrl}?gen=${encodeURIComponent(genCacheName)}`;
  const publishedAtMs = Date.now();
  const ptrCache = await cs.open(cfg.activeCacheName);
  // Check cancellation AFTER the final await before writing the active pointer so an abort
  // firing while opening the pointer cache can NEVER publish the staged generation.
  if (signal?.aborted) {
    throw new DOMException(`${cfg.label} precache aborted.`, "AbortError");
  }
  const ptrPayload = JSON.stringify({
    schemaVersion: 1,
    cacheName: genCacheName,
    publishedAtMs,
    version,
    manifestUrl,
    cachedAt: new Date(publishedAtMs).toISOString(),
  });
  await ptrCache.put(
    myPtrUrl,
    new Response(ptrPayload, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
  );

  // Re-verify AFTER pointer write: if cleared concurrently without Web Locks, delete ONLY `myPtrUrl`.
  if (!(await cs.has(genCacheName))) {
    try {
      if (await cs.has(cfg.activeCacheName)) {
        const livePtr = await cs.open(cfg.activeCacheName);
        await livePtr.delete(myPtrUrl).catch(() => false);
      }
    } catch {}
    throw new Error(`Staged ${cfg.label} precache generation was cleared concurrently during publication.`);
  }

  // Best-effort post-publish retirement of superseded pointers & generations for THIS deployment.
  try {
    if (await cs.has(cfg.activeCacheName)) {
      const livePtrCache = await cs.open(cfg.activeCacheName);
      const scopedPrefix = `${activePtrUrl}?gen=`;
      const allPtrReqs = await livePtrCache.keys();
      const myRank = { publishedAtMs, cacheName: genCacheName };
      const retiredGenNames = new Set<string>();
      if (previousActiveName && previousActiveName !== genCacheName && previousActiveName.startsWith(cfg.genPrefix)) {
        retiredGenNames.add(previousActiveName);
      }

      if (heldExclusiveLock) {
        for (const req of allPtrReqs) {
          if (req.url === myPtrUrl) continue;
          if (req.url === activePtrUrl || req.url.startsWith(scopedPrefix)) {
            await livePtrCache.delete(req).catch(() => false);
          }
        }
      } else {
        for (const req of allPtrReqs) {
          if (req.url === myPtrUrl) continue;
          if (req.url !== activePtrUrl && !req.url.startsWith(scopedPrefix)) continue;
          try {
            const resp = await livePtrCache.match(req);
            if (!resp) continue;
            const data = (await resp.clone().json()) as { cacheName?: unknown; publishedAtMs?: unknown };
            const otherName = typeof data?.cacheName === "string" ? data.cacheName : "";
            const otherTs =
              typeof data?.publishedAtMs === "number" && Number.isFinite(data.publishedAtMs)
                ? data.publishedAtMs
                : 0;
            if (
              otherName !== genCacheName &&
              comparePointerPrecedence({ publishedAtMs: otherTs, cacheName: otherName }, myRank) < 0
            ) {
              await livePtrCache.delete(req).catch(() => false);
              if (otherName.startsWith(cfg.genPrefix)) {
                retiredGenNames.add(otherName);
              }
            }
          } catch {
            // Ignore malformed pointer entry
          }
        }
      }

      const protectedCaches = new Set<string>([genCacheName]);
      const remainingReqs = await livePtrCache.keys();
      for (const req of remainingReqs) {
        try {
          const resp = await livePtrCache.match(req);
          if (!resp) continue;
          const data = (await resp.clone().json()) as { cacheName?: unknown };
          if (typeof data?.cacheName === "string" && data.cacheName.startsWith(cfg.genPrefix)) {
            protectedCaches.add(data.cacheName);
          }
        } catch {}
      }
      if (heldExclusiveLock) {
        const names = await cs.keys();
        await Promise.all(
          names
            .filter(
              (n) =>
                (n.startsWith(cfg.genPrefix) && !protectedCaches.has(n)) ||
                (cfg.legacyCacheName !== undefined && n === cfg.legacyCacheName),
            )
            .map((n) => cs.delete(n).catch(() => false)),
        );
      } else {
        await Promise.all(
          [...retiredGenNames]
            .filter((n) => !protectedCaches.has(n))
            .map((n) => cs.delete(n).catch(() => false)),
        );
        if (cfg.legacyCacheName && (await cs.has(cfg.legacyCacheName))) {
          await cs.delete(cfg.legacyCacheName).catch(() => false);
        }
      }
    }
  } catch {
    // Never fail after successful atomic publish.
  }
}

async function runStagedManifestPrecache(
  cfg: PrecacheStoreConfig,
  cs: CacheStorage,
  baseHref: string,
  fetchFn: typeof fetch,
  concurrency: number,
  internalAc: AbortController,
  emitProgress: (done: number, total: number) => void,
): Promise<CacheJupyterShellResult> {
  return await withOptionalPrecacheLock(cfg.lockName, internalAc.signal, async (heldExclusiveLock) => {
    const manifestUrl = new URL(`./${cfg.manifestRel}`, baseHref).href;
    const assetBase = new URL(cfg.assetBaseRel, baseHref).href;
    const previousActiveName = await resolveActiveGenerationCacheName(cfg, baseHref, cs);

    const manifestResp = await fetchFn(manifestUrl, {
      cache: "no-store",
      credentials: "same-origin",
      signal: internalAc.signal,
    });
    if (!manifestResp.ok) {
      throw new Error(`Failed to fetch ${cfg.label} precache manifest (HTTP ${manifestResp.status}).`);
    }
    const manifestRawText = await manifestResp.text();
    let manifestJson: unknown;
    try {
      manifestJson = JSON.parse(manifestRawText);
    } catch (err) {
      throw new Error(`Invalid ${cfg.label} precache manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const manifest = cfg.parseManifest(manifestJson);

    const safeVer = manifest.version.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "v1";
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const genCacheName = `${cfg.genPrefix}${safeVer}-${nonce}`;
    const genCache = await cs.open(genCacheName);

    const total = manifest.files.length;
    let done = 0;
    let cursor = 0;
    let firstError: unknown;

    try {
      const worker = async (): Promise<void> => {
        for (;;) {
          if (internalAc.signal.aborted) {
            throw firstError ?? new DOMException(`${cfg.label} precache aborted.`, "AbortError");
          }
          const idx = cursor++;
          if (idx >= total) return;
          const entry = manifest.files[idx];
          const fileUrl = new URL(entry.path, assetBase).href;
          if (!fileUrl.startsWith(assetBase)) {
            throw new Error(`Refusing to precache path escaping deployment root: ${entry.path}`);
          }
          try {
            const resp = await fetchFn(fileUrl, {
              cache: "no-cache",
              credentials: "same-origin",
              signal: internalAc.signal,
            });
            if (!resp.ok || resp.redirected) {
              throw new Error(
                `Failed to precache ${entry.path} (HTTP ${resp.status}${resp.redirected ? ", redirected" : ""}).`,
              );
            }
            const ct = (resp.headers.get("content-type") || "").toLowerCase();
            if (!entry.path.endsWith(".html") && ct.startsWith("text/html")) {
              throw new Error(`Refusing to cache HTML fallback response for ${entry.path}.`);
            }
            const buf = await resp.arrayBuffer();
            if (buf.byteLength !== entry.bytes) {
              throw new Error(
                `Precache byte-length mismatch for ${entry.path}: expected ${entry.bytes}, got ${buf.byteLength}.`,
              );
            }
            const actualSha = await sha256HexBuffer(buf);
            if (actualSha !== entry.sha256) {
              throw new Error(
                `Precache SHA-256 mismatch for ${entry.path}: expected ${entry.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}….`,
              );
            }
            const headers = new Headers();
            const respCt = resp.headers.get("content-type");
            if (respCt) headers.set("Content-Type", respCt);
            headers.set("Content-Length", String(buf.byteLength));
            await genCache.put(
              fileUrl,
              new Response(buf, {
                status: 200,
                statusText: "OK",
                headers,
              }),
            );
            done += 1;
            emitProgress(done, total);
          } catch (err) {
            if (firstError === undefined) {
              firstError = err;
              internalAc.abort();
            }
            throw err;
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));

      if (internalAc.signal.aborted) {
        throw firstError ?? new DOMException(`${cfg.label} precache aborted.`, "AbortError");
      }

      await genCache.put(
        manifestUrl,
        new Response(manifestRawText, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(new TextEncoder().encode(manifestRawText).byteLength),
          },
        }),
      );

      if (internalAc.signal.aborted) {
        throw firstError ?? new DOMException(`${cfg.label} precache aborted.`, "AbortError");
      }

      if (!(await cs.has(genCacheName)) || !(await genCache.match(manifestUrl))) {
        throw new Error(`Staged ${cfg.label} precache generation was removed before publication.`);
      }

      if (internalAc.signal.aborted) {
        throw firstError ?? new DOMException(`${cfg.label} precache aborted.`, "AbortError");
      }

      await publishGenerationAndCleanup({
        cfg,
        cs,
        baseHref,
        genCacheName,
        version: manifest.version,
        manifestUrl,
        previousActiveName,
        heldExclusiveLock,
        signal: internalAc.signal,
      });

      return {
        version: manifest.version,
        cacheName: genCacheName,
        cachedFiles: total,
        totalBytes: manifest.totalBytes,
      };
    } catch (err) {
      internalAc.abort();
      await cs.delete(genCacheName).catch(() => {});
      throw firstError ?? err;
    }
  });
}

async function runCoalescedPrecache(
  cfg: PrecacheStoreConfig,
  opts?: {
    baseHref?: string;
    fetchImpl?: typeof fetch;
    cacheStorage?: CacheStorage;
    concurrency?: number;
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
  },
): Promise<CacheJupyterShellResult> {
  const cs = opts?.cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) {
    throw new Error("CacheStorage API is unavailable in this browser.");
  }
  const baseHref = opts?.baseHref ?? (typeof location !== "undefined" ? location.href : "");
  if (!baseHref) {
    throw new Error(`Cannot determine base URL for ${cfg.label} precache manifest.`);
  }
  if (opts?.signal?.aborted) {
    throw new DOMException(`${cfg.label} precache aborted.`, "AbortError");
  }

  const fetchFn = opts?.fetchImpl ?? fetch;
  const concurrency = Math.max(1, Math.min(12, Math.trunc(opts?.concurrency ?? 8)));
  const runKey = `${cfg.activeCacheName}::${new URL(cfg.assetBaseRel, baseHref).href}`;
  const runMap = getRunMap(cs);
  let run = runMap.get(runKey);

  if (!run) {
    const ac = new AbortController();
    const listeners = new Set<(done: number, total: number) => void>();
    const active: ActivePrecacheRun = {
      promise: Promise.resolve({ version: "", cacheName: "", cachedFiles: 0, totalBytes: 0 }),
      ac,
      listeners,
      subscribers: 0,
      lastDone: 0,
      lastTotal: 0,
    };
    const emitProgress = (done: number, total: number) => {
      active.lastDone = done;
      active.lastTotal = total;
      for (const fn of [...active.listeners]) {
        try {
          fn(done, total);
        } catch {}
      }
    };
    active.promise = runStagedManifestPrecache(cfg, cs, baseHref, fetchFn, concurrency, ac, emitProgress).finally(() => {
      if (runMap.get(runKey) === active) {
        runMap.delete(runKey);
      }
    });
    run = active;
    runMap.set(runKey, run);
  }

  run.subscribers += 1;
  if (opts?.onProgress) {
    run.listeners.add(opts.onProgress);
    if (run.lastTotal > 0) {
      try {
        opts.onProgress(run.lastDone, run.lastTotal);
      } catch {}
    }
  }

  const cleanupSubscriber = () => {
    if (opts?.onProgress) run!.listeners.delete(opts.onProgress);
    run!.subscribers = Math.max(0, run!.subscribers - 1);
    if (run!.subscribers === 0 && !run!.ac.signal.aborted) {
      run!.ac.abort();
    }
  };

  if (!opts?.signal) {
    try {
      return await run.promise;
    } finally {
      cleanupSubscriber();
    }
  }

  const sig = opts.signal;
  return await new Promise<CacheJupyterShellResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupSubscriber();
      reject(new DOMException(`${cfg.label} precache aborted.`, "AbortError"));
    };
    if (sig.aborted) {
      onAbort();
      return;
    }
    sig.addEventListener("abort", onAbort, { once: true });
    run!.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        sig.removeEventListener("abort", onAbort);
        cleanupSubscriber();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        sig.removeEventListener("abort", onAbort);
        cleanupSubscriber();
        reject(err);
      },
    );
  });
}

async function clearPrecacheStore(cfg: PrecacheStoreConfig, cacheStorage?: CacheStorage): Promise<boolean> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return false;
  const runMap = activePrecacheRuns.get(cs);
  if (runMap) {
    for (const [key, run] of runMap.entries()) {
      if (key.startsWith(`${cfg.activeCacheName}::`)) {
        try {
          run.ac.abort();
        } catch {}
      }
    }
  }
  return await withOptionalPrecacheLock(cfg.lockName, undefined, async () => {
    let deletedAny = false;
    try {
      const names = await cs.keys();
      for (const name of names) {
        if (
          name === cfg.activeCacheName ||
          (cfg.legacyCacheName !== undefined && name === cfg.legacyCacheName) ||
          name.startsWith(cfg.genPrefix)
        ) {
          if (await cs.delete(name)) deletedAny = true;
        }
      }
    } catch {
      // Ignore CacheStorage deletion errors.
    }
    return deletedAny;
  });
}

/**
 * Fetches `/jupyter/precache-manifest.json`, stages every listed JupyterLite runtime asset
 * into an isolated generation cache with `cache: "no-cache"`, exact byte-length + SHA-256
 * verification, and fail-fast sibling abort, then atomically switches the active cache pointer.
 */
export async function cacheJupyterLiteShell(opts?: {
  baseHref?: string;
  fetchImpl?: typeof fetch;
  cacheStorage?: CacheStorage;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<CacheJupyterShellResult> {
  return runCoalescedPrecache(JUPYTER_STORE_CONFIG, opts);
}

/** Clears ONLY the opt-in JupyterLite shell caches (active pointer, versioned generations, and legacy v1). */
export async function clearJupyterLiteShellCache(cacheStorage?: CacheStorage): Promise<boolean> {
  return clearPrecacheStore(JUPYTER_STORE_CONFIG, cacheStorage);
}

/**
 * Fetches `/app-precache-manifest.json` and stages all host app shells (`index.html`,
 * `containers.html`, `niivue.html`, `jupyter.html` + Vite/brand assets) into an atomic
 * generation cache served offline by `isolation.js`.
 */
export async function cacheHostAppShells(opts?: {
  baseHref?: string;
  fetchImpl?: typeof fetch;
  cacheStorage?: CacheStorage;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<CacheJupyterShellResult> {
  return runCoalescedPrecache(HOST_STORE_CONFIG, opts);
}

/** Clears ONLY the opt-in Host App Shells precache buckets. */
export async function clearHostAppShellsCache(cacheStorage?: CacheStorage): Promise<boolean> {
  return clearPrecacheStore(HOST_STORE_CONFIG, cacheStorage);
}

const LOCAL_AI_RUNTIME_STORE_META = {
  label: "Local AI Runtime",
  activeCacheName: LOCAL_AI_RUNTIME_CACHE_NAME,
  activePtrRel: LOCAL_AI_RUNTIME_ACTIVE_REL,
  genPrefix: LOCAL_AI_RUNTIME_GEN_PREFIX,
};

/** Resolves the currently active verified Local AI Runtime generation cache name. */
export async function resolveActiveLocalAiRuntimeCacheName(
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<string | undefined> {
  return resolveActiveGenerationCacheName(LOCAL_AI_RUNTIME_STORE_META, baseHref, cacheStorage);
}

/**
 * Audits whether all 6 pinned Local AI runtime files (`transformers.min.js` + ONNX Runtime Web
 * `.mjs`/`.wasm`) are cached with exact byte lengths in the active Local AI runtime generation.
 */
export async function auditLocalAiRuntimeCache(
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<LocalAiRuntimeCacheAudit> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  const requiredFiles = LOCAL_AI_RUNTIME_FILES.length;
  if (!cs) {
    return {
      complete: false,
      cachedFiles: 0,
      requiredFiles,
      totalBytes: 0,
      missingFiles: LOCAL_AI_RUNTIME_FILES.map((f) => f.name),
    };
  }
  try {
    const activeCacheName = await resolveActiveLocalAiRuntimeCacheName(baseHref, cs);
    if (!activeCacheName) {
      return {
        complete: false,
        cachedFiles: 0,
        requiredFiles,
        totalBytes: 0,
        missingFiles: LOCAL_AI_RUNTIME_FILES.map((f) => f.name),
      };
    }
    const cache = await cs.open(activeCacheName);
    let cachedFiles = 0;
    let totalBytes = 0;
    const missingFiles: string[] = [];
    for (const file of LOCAL_AI_RUNTIME_FILES) {
      const url = new URL(`./${file.relPath}`, baseHref).href;
      const resp = await cache.match(url);
      if (!resp) {
        missingFiles.push(file.name);
        continue;
      }
      const lenHdr = resp.headers.get("content-length");
      if (lenHdr !== null && lenHdr !== undefined) {
        const len = Number(lenHdr);
        if (!Number.isFinite(len) || len !== file.bytes) {
          missingFiles.push(file.name);
          continue;
        }
      }
      cachedFiles += 1;
      totalBytes += file.bytes;
    }
    return {
      complete: cachedFiles === requiredFiles,
      cachedFiles,
      requiredFiles,
      totalBytes,
      activeCacheName,
      missingFiles,
    };
  } catch {
    return {
      complete: false,
      cachedFiles: 0,
      requiredFiles,
      totalBytes: 0,
      missingFiles: LOCAL_AI_RUNTIME_FILES.map((f) => f.name),
    };
  }
}

/**
 * Fetches and verifies (exact byte length + SHA-256) all 6 pinned Local AI runtime files
 * (`jupyter/vendor/transformers/*`) into an atomic generation cache so Local AI works 100% offline.
 */
export async function cacheLocalAiRuntime(opts?: {
  baseHref?: string;
  fetchImpl?: typeof fetch;
  cacheStorage?: CacheStorage;
  onProgress?: (done: number, total: number, fileName?: string) => void;
  signal?: AbortSignal;
}): Promise<CacheJupyterShellResult> {
  const cs = opts?.cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) throw new Error("CacheStorage API is unavailable in this browser.");
  const baseHref = opts?.baseHref ?? (typeof location !== "undefined" ? location.href : "");
  if (!baseHref) throw new Error("Cannot determine base URL for Local AI runtime caching.");
  if (opts?.signal?.aborted) {
    throw new DOMException("Local AI runtime precache aborted.", "AbortError");
  }
  const fetchFn = opts?.fetchImpl ?? fetch;
  return await withOptionalPrecacheLock("neurodesk-local-ai-runtime-precache-v1", opts?.signal, async (heldExclusiveLock) => {
    const previousActiveName = await resolveActiveLocalAiRuntimeCacheName(baseHref, cs);
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const genCacheName = `${LOCAL_AI_RUNTIME_GEN_PREFIX}${nonce}`;
    const genCache = await cs.open(genCacheName);
    const total = LOCAL_AI_RUNTIME_FILES.length;
    let done = 0;
    let totalBytes = 0;
    try {
      for (const file of LOCAL_AI_RUNTIME_FILES) {
        if (opts?.signal?.aborted) {
          throw new DOMException("Local AI runtime precache aborted.", "AbortError");
        }
        const url = new URL(`./${file.relPath}`, baseHref).href;
        const resp = await fetchFn(url, {
          cache: "no-cache",
          credentials: "same-origin",
          signal: opts?.signal,
        });
        if (!resp.ok || resp.redirected) {
          throw new Error(`Failed to fetch Local AI runtime file ${file.name} (HTTP ${resp.status}).`);
        }
        const ct = (resp.headers.get("content-type") || "").toLowerCase();
        if (ct.startsWith("text/html")) {
          throw new Error(`Refusing to cache HTML fallback response for Local AI runtime file ${file.name}.`);
        }
        const buf = await resp.arrayBuffer();
        if (buf.byteLength !== file.bytes) {
          throw new Error(
            `Byte-length mismatch for Local AI runtime file ${file.name}: expected ${file.bytes}, got ${buf.byteLength}.`,
          );
        }
        const actualSha = await sha256HexBuffer(buf);
        if (actualSha !== file.sha256) {
          throw new Error(
            `SHA-256 mismatch for Local AI runtime file ${file.name}: expected ${file.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}….`,
          );
        }
        const headers = new Headers();
        const respCt = resp.headers.get("content-type");
        if (respCt) {
          headers.set("Content-Type", respCt);
        } else if (file.name.endsWith(".wasm")) {
          headers.set("Content-Type", "application/wasm");
        } else {
          headers.set("Content-Type", "application/javascript; charset=utf-8");
        }
        headers.set("Content-Length", String(buf.byteLength));
        await genCache.put(
          url,
          new Response(buf, { status: 200, statusText: "OK", headers }),
        );
        done += 1;
        totalBytes += buf.byteLength;
        opts?.onProgress?.(done, total, file.name);
      }

      if (opts?.signal?.aborted) {
        throw new DOMException("Local AI runtime precache aborted.", "AbortError");
      }

      if (!(await cs.has(genCacheName))) {
        throw new Error("Staged Local AI runtime generation was removed before publication.");
      }

      if (opts?.signal?.aborted) {
        throw new DOMException("Local AI runtime precache aborted.", "AbortError");
      }

      await publishGenerationAndCleanup({
        cfg: LOCAL_AI_RUNTIME_STORE_META,
        cs,
        baseHref,
        genCacheName,
        version: "4.3.2-ort1.31",
        manifestUrl: new URL(`./${LOCAL_AI_RUNTIME_ACTIVE_REL}`, baseHref).href,
        previousActiveName,
        heldExclusiveLock,
        signal: opts?.signal,
      });

      return {
        version: "4.3.2-ort1.31",
        cacheName: genCacheName,
        cachedFiles: total,
        totalBytes,
      };
    } catch (err) {
      await cs.delete(genCacheName).catch(() => {});
      throw err;
    }
  });
}

/** Clears ONLY the Local AI Runtime caches (pointer + generation buckets). */
export async function clearLocalAiRuntimeCache(cacheStorage?: CacheStorage): Promise<boolean> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return false;
  return await withOptionalPrecacheLock("neurodesk-local-ai-runtime-precache-v1", undefined, async () => {
    let deletedAny = false;
    try {
      const names = await cs.keys();
      for (const name of names) {
        if (name === LOCAL_AI_RUNTIME_CACHE_NAME || name.startsWith(LOCAL_AI_RUNTIME_GEN_PREFIX)) {
          if (await cs.delete(name)) deletedAny = true;
        }
      }
    } catch {
      // Ignore deletion errors
    }
    return deletedAny;
  });
}
