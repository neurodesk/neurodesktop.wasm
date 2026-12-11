import { ARCHIVE_RANGES_CACHE } from "../archives/ranges.ts";
import {
  DiskCache,
  getCvmfsBudgetPreset,
  resolveBudgetBytes,
  type CacheBudgetPreset,
  type PruneResult,
} from "../cvmfs/cache.ts";
import {
  errorText,
  getContainerSourceMode,
  isOpfsSupported,
  resolveExistingSlot,
  walkOpfsDir,
  type ContainerSourceMode,
  type OpfsState,
} from "./opfs-slots.ts";

export const ML_MODEL_CACHE_NAMES = ["lmlite-onnx-models", "transformers-cache"] as const;
export const PYODIDE_RUNTIME_CACHE_PREFIX = "neurodesk-pyodide-runtime-";

export interface OpfsSummaryReader {
  state(): OpfsState;
  isEnabled(): boolean;
  isReadOnly(): boolean;
  probeWriterLockAvailable(): Promise<boolean>;
  lastError(): string | undefined;
  /** True while OPFS writes are queued, flushing, or scheduled for retry. */
  hasPendingWrites?(): boolean;
  /** Drains pending OPFS writes up to `timeoutMs` before returning. */
  flushNow?(timeoutMs?: number): Promise<{ ok: boolean; pending: number; error?: string }>;
}

export interface StorageSummary {
  opfsSupported: boolean;
  persistEnabled: boolean;
  opfsState: OpfsState;
  /** True only in a read-only tab once the writer lock appears released (reload required to take lock). */
  writerLockAvailable?: boolean;
  storagePersisted?: boolean;
  opfsFiles: number;
  opfsBytes: number;
  usageBytes?: number;
  quotaBytes?: number;
  cvmfsObjects: number;
  cvmfsBytes: number;
  cvmfsBudgetPreset: CacheBudgetPreset;
  cvmfsBudgetBytes?: number;
  archiveRangeEntries: number;
  mlCacheEntries: number;
  mlCacheBytes: number;
  mlCacheUnknownSizeEntries: number;
  mlCacheError?: string;
  pyodideCacheEntries: number;
  pyodideCacheBytes: number;
  pyodideCacheUnknownSizeEntries: number;
  pyodideCacheError?: string;
  assetCacheEntries: number;
  assetCacheBytes: number;
  containerSource: ContainerSourceMode;
  lastError?: string;
}

async function measureCacheBuckets(names: readonly string[], requireHasCheck = false): Promise<{
  entries: number;
  bytes: number;
  unknownSizeEntries: number;
  error?: string;
}> {
  let entries = 0;
  let bytes = 0;
  let unknownSizeEntries = 0;
  if (typeof caches === "undefined") return { entries, bytes, unknownSizeEntries };
  try {
    for (const name of names) {
      if (requireHasCheck && !(await caches.has(name))) continue;
      const c = await caches.open(name);
      const reqs = await c.keys();
      for (const req of reqs) {
        entries++;
        // Read Content-Length header cheaply without materializing multi-hundred-MB bodies.
        const resp = await c.match(req);
        const lenHeader = resp?.headers.get("content-length");
        const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : Number.NaN;
        if (Number.isFinite(parsedLen) && parsedLen >= 0) {
          bytes += parsedLen;
        } else {
          unknownSizeEntries++;
        }
      }
    }
    return { entries, bytes, unknownSizeEntries };
  } catch (err) {
    return { entries, bytes, unknownSizeEntries, error: errorText(err) };
  }
}

/**
 * Gathers live storage statistics across OPFS `/data` persistence, browser quota, and CVMFS DiskCache.
 */
export async function getStorageSummary(
  repository: string,
  opfs: OpfsSummaryReader,
  activeCache?: DiskCache,
): Promise<StorageSummary> {
  const opfsSupported = isOpfsSupported();
  let opfsFiles = 0;
  let opfsBytes = 0;
  if (opfsSupported) {
    try {
      const resolved = await resolveExistingSlot();
      if (resolved) {
        if (resolved.filesDir) {
          await walkOpfsDir(
            resolved.filesDir,
            "",
            async (_rel, file) => {
              opfsFiles++;
              opfsBytes += file.size;
            },
            { skipLegacyManifest: resolved.layout !== "v2", tolerateMissing: true },
          );
        }
        opfsFiles += Object.keys(resolved.symlinks).length;
      }
    } catch {}
  }

  let usageBytes: number | undefined;
  let quotaBytes: number | undefined;
  let storagePersisted: boolean | undefined;
  try {
    const est = await navigator.storage?.estimate?.();
    usageBytes = est?.usage;
    quotaBytes = est?.quota;
    storagePersisted = await navigator.storage?.persisted?.();
  } catch {}

  let cvmfsObjects = 0;
  let cvmfsBytes = 0;
  try {
    if (activeCache) {
      const st = await activeCache.stats();
      cvmfsObjects = st.count;
      cvmfsBytes = st.bytes;
    } else {
      const cache = await DiskCache.open(repository);
      try {
        const st = await cache.stats();
        cvmfsObjects = st.count;
        cvmfsBytes = st.bytes;
      } finally {
        cache.close();
      }
    }
  } catch {}

  const cvmfsBudgetPreset = getCvmfsBudgetPreset();
  const cvmfsBudgetBytes = await resolveBudgetBytes(cvmfsBudgetPreset);

  let archiveRangeEntries = 0;
  try {
    if (typeof caches !== "undefined") {
      const hasCache = await caches.has(ARCHIVE_RANGES_CACHE);
      if (hasCache) {
        const c = await caches.open(ARCHIVE_RANGES_CACHE);
        archiveRangeEntries = (await c.keys()).length;
      }
    }
  } catch {}

  let mlCacheEntries = 0;
  let mlCacheBytes = 0;
  let mlCacheUnknownSizeEntries = 0;
  let mlCacheError: string | undefined;
  {
    const measured = await measureCacheBuckets(ML_MODEL_CACHE_NAMES, true);
    mlCacheEntries = measured.entries;
    mlCacheBytes = measured.bytes;
    mlCacheUnknownSizeEntries = measured.unknownSizeEntries;
    mlCacheError = measured.error;
  }

  let pyodideCacheEntries = 0;
  let pyodideCacheBytes = 0;
  let pyodideCacheUnknownSizeEntries = 0;
  let pyodideCacheError: string | undefined;
  try {
    if (typeof caches !== "undefined") {
      const names = (await caches.keys()).filter((n) => n.startsWith(PYODIDE_RUNTIME_CACHE_PREFIX));
      const measured = await measureCacheBuckets(names);
      pyodideCacheEntries = measured.entries;
      pyodideCacheBytes = measured.bytes;
      pyodideCacheUnknownSizeEntries = measured.unknownSizeEntries;
      pyodideCacheError = measured.error;
    }
  } catch (err) {
    pyodideCacheError = errorText(err);
  }

  let assetCacheEntries = 0;
  let assetCacheBytes = 0;
  try {
    if (typeof caches !== "undefined") {
      const names = (await caches.keys()).filter((n) => n.startsWith("neurodesk-vite-assets-"));
      const measured = await measureCacheBuckets(names);
      assetCacheEntries = measured.entries;
      assetCacheBytes = measured.bytes;
    }
  } catch {}

  const writerLockAvailable = opfs.isReadOnly() ? await opfs.probeWriterLockAvailable() : false;

  return {
    opfsSupported,
    persistEnabled: opfs.isEnabled(),
    opfsState: opfs.state(),
    writerLockAvailable,
    storagePersisted,
    opfsFiles,
    opfsBytes,
    usageBytes,
    quotaBytes,
    cvmfsObjects,
    cvmfsBytes,
    cvmfsBudgetPreset,
    cvmfsBudgetBytes,
    archiveRangeEntries,
    mlCacheEntries,
    mlCacheBytes,
    mlCacheUnknownSizeEntries,
    mlCacheError,
    pyodideCacheEntries,
    pyodideCacheBytes,
    pyodideCacheUnknownSizeEntries,
    pyodideCacheError,
    assetCacheEntries,
    assetCacheBytes,
    containerSource: getContainerSourceMode(),
    lastError: opfs.lastError(),
  };
}

/**
 * Clears ONLY the exact lmLite / Transformers.js model caches without touching
 * unrelated origin caches (such as Pyodide runtime, archive ranges, CVMFS, or OPFS).
 */
export async function clearMlModelCache(): Promise<void> {
  if (typeof caches !== "undefined") {
    for (const name of ML_MODEL_CACHE_NAMES) {
      await caches.delete(name);
    }
  }
}

/**
 * Clears ONLY the Service Worker Pyodide runtime caches (`neurodesk-pyodide-runtime-*`)
 * without touching OPFS, CVMFS, ML models, archive ranges, or hashed Vite assets.
 * Coordinates with the active Service Worker first so any in-flight Pyodide fetch started
 * prior to this clear cannot repopulate the cache after deletion.
 */
export async function clearPyodideRuntimeCache(): Promise<void> {
  const sw = typeof navigator !== "undefined" ? navigator.serviceWorker?.controller : undefined;
  if (sw && typeof MessageChannel !== "undefined") {
    await new Promise<void>((resolve) => {
      const ch = new MessageChannel();
      const timer = setTimeout(resolve, 1500);
      ch.port1.onmessage = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        sw.postMessage({ type: "neurodesk:clear-pyodide-cache" }, [ch.port2]);
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
  if (typeof caches !== "undefined") {
    const names = (await caches.keys()).filter((n) => n.startsWith(PYODIDE_RUNTIME_CACHE_PREFIX));
    for (const name of names) {
      await caches.delete(name);
    }
  }
}

export async function clearCvmfsDiskCache(repository: string, activeCache?: DiskCache): Promise<void> {
  if (activeCache) {
    await activeCache.clear();
    return;
  }
  const cache = await DiskCache.open(repository);
  try {
    await cache.clear();
  } finally {
    cache.close();
  }
}

export async function pruneCvmfsDiskCache(repository: string, activeCache?: DiskCache): Promise<PruneResult> {
  if (activeCache) {
    return activeCache.pruneToBudget(0);
  }
  const cache = await DiskCache.open(repository);
  try {
    return await cache.pruneToBudget(0);
  } finally {
    cache.close();
  }
}
