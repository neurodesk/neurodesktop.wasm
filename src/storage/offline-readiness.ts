/**
 * Offline / Air-Gapped Workshop Readiness Inspector & Preparation Service.
 *
 * Inspects all five browser-local caching layers needed for offline neuroimaging
 * workshops with strict, honest verification:
 *   1. App Shell & Service Worker: requires controlling SW + cached launch HTML
 *      in `neurodesk-shell-v1` + EVERY entry `<script src>` / `<link rel="modulepreload|stylesheet" href>`
 *      referenced by that launch HTML verified present in CacheStorage (and honestly marks
 *      `jupyter.html` partial when its inner `/jupyter/` iframe assets are not SW-cached).
 *   2. Pyodide Offline Runtime: verifies the EXACT configured Pyodide version bucket
 *      (`neurodesk-pyodide-runtime-<version>`) contains `pyodide.(m)js`, `pyodide.asm.wasm`,
 *      `python_stdlib.zip`, and `pyodide-lock.json`.
 *   3. Built-in Offline Tutorials 1–12 in non-mounted `/data` memory + persisted via OPFS
 *      (`opfsState === "writing"`) so they survive offline reloads.
 *   4. Complete OPFS `.simg` Container Archives + CVMFS IndexedDB objects.
 *   5. Optional Browser-Local AI/ML ONNX weights.
 *
 * `prepareOfflineWorkspace` preloads tutorial definitions before staging and commits
 * absent files via `Workspace.commitStagedMemoryFiles` with `{ existed: false }`
 * preconditions so it NEVER writes into mounted host folders or overwrites concurrent edits.
 */
import { formatSize, type Workspace } from "../app/files.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { resolveMemoryTutorialsDir, TUTORIALS } from "../jupyter/tutorials.ts";
import {
  getStorageSummary,
  PYODIDE_RUNTIME_CACHE_PREFIX,
  type OpfsSummaryReader,
  type StorageSummary,
} from "./storage-summary.ts";

export const SHELL_CACHE_NAME = "neurodesk-shell-v1";
export const VITE_ASSET_CACHE_NAME = "neurodesk-vite-assets-v1";
export const JUPYTER_SHELL_CACHE_NAME = "neurodesk-jupyter-shell-v1";
export const JUPYTER_SHELL_ACTIVE_CACHE_NAME = "neurodesk-jupyter-shell-active-v1";
export const JUPYTER_SHELL_GEN_PREFIX = "neurodesk-jupyter-shell-gen-";
export const JUPYTER_PRECACHE_MANIFEST_REL = "jupyter/precache-manifest.json";
export const JUPYTER_PRECACHE_ACTIVE_REL = "jupyter/precache-active.json";
export const REQUIRED_JUPYTER_BOOT_FILES: readonly string[] = [
  "index.html",
  "lab/index.html",
  "jupyter-lite.json",
  "overrides.json",
  "config-utils.js",
  "bootstrap.js",
];
/** Configured Pyodide CDN version bundled by `@jupyterlite/pyodide-kernel-extension` 0.8.7. */
export const EXPECTED_PYODIDE_VERSION = "v314.0.6";
/** Exact built-in Browser-Local AI model catalog (kept in 1:1 parity with `BROWSER_LOCAL_MODELS`). */
export const LOCAL_AI_OFFLINE_MODELS: readonly string[] = [
  "onnx-community/Qwen2.5-0.5B-Instruct",
  "HuggingFaceTB/SmolLM2-360M-Instruct",
  "HuggingFaceTB/SmolLM2-135M-Instruct",
];

/** Exact WebGPU/WASM ONNX dtypes requested by `ai-local-model.ts` (`BROWSER_LOCAL_MODEL_DTYPES`). */
export const LOCAL_AI_OFFLINE_MODEL_DTYPES: Readonly<Record<string, { readonly webgpu: string; readonly wasm: string }>> = {
  "onnx-community/Qwen2.5-0.5B-Instruct": { webgpu: "q4f16", wasm: "q4" },
  "HuggingFaceTB/SmolLM2-360M-Instruct": { webgpu: "q4f16", wasm: "q4" },
  "HuggingFaceTB/SmolLM2-135M-Instruct": { webgpu: "q4f16", wasm: "q4" },
};

/** Explicit CacheStorage bucket name(s) used by Browser-Local AI (Transformers.js) model weights. */
export const LOCAL_AI_CACHE_NAMES: readonly string[] = ["transformers-cache"];

/** Exact default Hugging Face origin used by vendored `transformers.min.js` (`env.remoteHost`). */
const LOCAL_AI_HF_ORIGIN = "https://huggingface.co";

async function detectUsableWebGpu(): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
    const gpu = (navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown | null> } }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== "function") return false;
    return Boolean(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

/**
 * Detects which built-in Neurodesk Local AI ONNX models have all 5 exact, case-sensitive CacheStorage
 * keys fetched by vendored `transformers.min.js` (`remoteHost: "https://huggingface.co/"`,
 * `remotePathTemplate: "{model}/resolve/{revision}/"`, default `revision: "main"`):
 * - `https://huggingface.co/<modelId>/resolve/main/config.json`
 * - `https://huggingface.co/<modelId>/resolve/main/tokenizer.json`
 * - `https://huggingface.co/<modelId>/resolve/main/tokenizer_config.json`
 * - `https://huggingface.co/<modelId>/resolve/main/generation_config.json`
 * - `https://huggingface.co/<modelId>/resolve/main/onnx/model_<dtype>.onnx` usable on the current
 *   device (`wasm` dtype always works; `webgpu` dtype is accepted only when `opts.hasWebGpu === true`).
 */
export function detectCachedLocalAiModels(
  urls: readonly string[],
  opts?: { hasWebGpu?: boolean },
): string[] {
  const urlSet = new Set(urls);
  const hasWebGpu = opts?.hasWebGpu === true;
  const found: string[] = [];
  for (const modelId of LOCAL_AI_OFFLINE_MODELS) {
    const dtypes = LOCAL_AI_OFFLINE_MODEL_DTYPES[modelId];
    if (!dtypes) continue;
    const base = `${LOCAL_AI_HF_ORIGIN}/${modelId}/resolve/main`;
    if (
      !urlSet.has(`${base}/config.json`) ||
      !urlSet.has(`${base}/tokenizer.json`) ||
      !urlSet.has(`${base}/tokenizer_config.json`) ||
      !urlSet.has(`${base}/generation_config.json`)
    ) {
      continue;
    }
    const hasWasmGraph = urlSet.has(`${base}/onnx/model_${dtypes.wasm}.onnx`);
    const hasWebGpuGraph = hasWebGpu && urlSet.has(`${base}/onnx/model_${dtypes.webgpu}.onnx`);
    if (hasWasmGraph || hasWebGpuGraph) {
      found.push(modelId);
    }
  }
  return found;
}

/** Clears ONLY Browser-Local AI CacheStorage buckets (`LOCAL_AI_CACHE_NAMES`), never touching app shell, Pyodide, lmLite, or OPFS. */
export async function clearLocalAiModelCache(cacheStorage?: CacheStorage): Promise<number> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return 0;
  let deleted = 0;
  try {
    const allowed = new Set(LOCAL_AI_CACHE_NAMES);
    const names = await cs.keys();
    for (const name of names) {
      if (allowed.has(name)) {
        if (await cs.delete(name)) deleted += 1;
      }
    }
  } catch {
    // Ignore CacheStorage deletion errors.
  }
  return deleted;
}

export interface OfflineSavedArchiveLike {
  build: string;
  complete: boolean;
  bytesOnDisk: number;
}

export interface JupyterPrecacheManifestFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface JupyterPrecacheManifest {
  schemaVersion: 1;
  version: string;
  totalBytes: number;
  files: JupyterPrecacheManifestFile[];
}

export interface JupyterShellCacheAudit {
  manifestCached: boolean;
  version?: string;
  deployedVersion?: string;
  stale?: boolean;
  activeCacheName?: string;
  manifestFiles: number;
  cachedFiles: number;
  totalBytes: number;
  complete: boolean;
  missingPaths: string[];
}

export interface CacheJupyterShellResult {
  version: string;
  cacheName: string;
  cachedFiles: number;
  totalBytes: number;
}

function isSafeRelativeManifestPath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s !== raw) return false;
  if (s.startsWith("/") || s.includes("\\") || s.includes("\0") || s.includes("?") || s.includes("#")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return false;
  const parts = s.split("/");
  for (const p of parts) {
    if (!p || p === "." || p === "..") return false;
    let decoded = p;
    try {
      decoded = decodeURIComponent(p);
    } catch {
      return false;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

async function sha256HexBuffer(buf: ArrayBuffer): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("WebCrypto SHA-256 is unavailable to verify JupyterLite precache assets.");
  }
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Validates a build-time `/jupyter/precache-manifest.json` payload. */
export function parseJupyterPrecacheManifest(raw: unknown): JupyterPrecacheManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid JupyterLite precache manifest: expected JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`Unsupported JupyterLite precache manifest schemaVersion: ${String(obj.schemaVersion)}`);
  }
  if (typeof obj.version !== "string" || !obj.version.trim()) {
    throw new Error("Invalid JupyterLite precache manifest: missing version.");
  }
  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new Error("Invalid JupyterLite precache manifest: files list is empty.");
  }
  const files: JupyterPrecacheManifestFile[] = [];
  const seen = new Set<string>();
  const seenNormalizedUrls = new Set<string>();
  let computedTotal = 0;
  for (const item of obj.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid JupyterLite precache manifest file entry.");
    }
    const rec = item as Record<string, unknown>;
    if (!isSafeRelativeManifestPath(rec.path)) {
      throw new Error(`Unsafe JupyterLite precache manifest path: ${String(rec.path)}`);
    }
    const sentinelPrefix = "/_s1/_s2/jupyter/";
    const normalizedPathname = new URL(rec.path, `https://precache.local${sentinelPrefix}`).pathname;
    if (!normalizedPathname.startsWith(sentinelPrefix) || normalizedPathname === sentinelPrefix) {
      throw new Error(`Unsafe JupyterLite precache manifest path: ${rec.path}`);
    }
    if (seen.has(rec.path) || seenNormalizedUrls.has(normalizedPathname)) {
      throw new Error(`Duplicate JupyterLite precache manifest path: ${rec.path}`);
    }
    seen.add(rec.path);
    seenNormalizedUrls.add(normalizedPathname);
    if (typeof rec.bytes !== "number" || !Number.isInteger(rec.bytes) || rec.bytes < 0) {
      throw new Error(`Invalid byte length in JupyterLite precache manifest for ${rec.path}.`);
    }
    if (typeof rec.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(rec.sha256)) {
      throw new Error(`Missing or invalid sha256 digest in JupyterLite precache manifest for ${rec.path}.`);
    }
    const sha256 = rec.sha256.toLowerCase();
    computedTotal += rec.bytes;
    files.push({
      path: rec.path,
      bytes: rec.bytes,
      sha256,
    });
  }
  const missingBoot = REQUIRED_JUPYTER_BOOT_FILES.filter((p) => !seen.has(p));
  if (missingBoot.length > 0) {
    throw new Error(
      `Invalid JupyterLite precache manifest: missing required boot file(s): ${missingBoot.join(", ")}.`,
    );
  }
  const totalBytes =
    typeof obj.totalBytes === "number" && Number.isInteger(obj.totalBytes) && obj.totalBytes >= 0
      ? obj.totalBytes
      : computedTotal;
  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    totalBytes,
    files,
  };
}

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
  baseHref: string,
  cs: CacheStorage,
): Promise<{ candidates: ActivePointerCandidate[]; sawVanishedPointer: boolean }> {
  if (!(await cs.has(JUPYTER_SHELL_ACTIVE_CACHE_NAME))) {
    return { candidates: [], sawVanishedPointer: false };
  }
  const ptrCache = await cs.open(JUPYTER_SHELL_ACTIVE_CACHE_NAME);
  const exactBasePtrUrl = new URL(`./${JUPYTER_PRECACHE_ACTIVE_REL}`, baseHref).href;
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
      if (
        typeof data?.cacheName === "string" &&
        data.cacheName.startsWith(JUPYTER_SHELL_GEN_PREFIX)
      ) {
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

/** Resolves the currently active verified JupyterLite precache bucket name. */
export async function resolveActiveJupyterShellCacheName(
  baseHref: string,
  cacheStorage?: CacheStorage,
): Promise<string | undefined> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return undefined;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const { candidates, sawVanishedPointer } = await listScopedActivePointers(baseHref, cs);
      if (sawVanishedPointer && pass === 0) {
        // A pointer vanished between keys() and match() (live refresh in progress):
        // re-scan before returning any surviving older candidate.
        continue;
      }
      let sawMissing = false;
      for (const c of candidates) {
        if (await cs.has(c.cacheName)) {
          if (sawMissing && pass === 0) {
            // A higher-precedence generation vanished at has(): re-scan once before accepting an older candidate.
            break;
          }
          return c.cacheName;
        }
        sawMissing = true;
      }
      if (!sawMissing) break;
    }
    if (await cs.has(JUPYTER_SHELL_CACHE_NAME)) {
      return JUPYTER_SHELL_CACHE_NAME;
    }
  } catch {
    // Ignore pointer probe errors
  }
  return undefined;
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
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) {
    return { manifestCached: false, manifestFiles: 0, cachedFiles: 0, totalBytes: 0, complete: false, missingPaths: [] };
  }
  try {
    const activeCacheName = await resolveActiveJupyterShellCacheName(baseHref, cs);
    if (!activeCacheName) {
      return { manifestCached: false, manifestFiles: 0, cachedFiles: 0, totalBytes: 0, complete: false, missingPaths: [] };
    }
    const cache = await cs.open(activeCacheName);
    const manifestUrl = new URL(`./${JUPYTER_PRECACHE_MANIFEST_REL}`, baseHref).href;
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
    const manifest = parseJupyterPrecacheManifest(await manifestResp.clone().json());
    const keys = await cache.keys();
    const cachedSet = new Set(keys.map((req) => req.url));
    const jupyterBase = new URL("./jupyter/", baseHref).href;
    let cachedFiles = 0;
    const missingPaths: string[] = [];
    for (const file of manifest.files) {
      const fileUrl = new URL(file.path, jupyterBase).href;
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

const JUPYTER_PRECACHE_LOCK_NAME = "neurodesk-jupyter-precache-v1";

async function withOptionalPrecacheLock<T>(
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
      JUPYTER_PRECACHE_LOCK_NAME,
      signal ? { mode: "exclusive", signal } : { mode: "exclusive" },
      () => fn(true),
    );
  }
  return await fn(false);
}

async function runStagedJupyterPrecache(
  cs: CacheStorage,
  baseHref: string,
  fetchFn: typeof fetch,
  concurrency: number,
  internalAc: AbortController,
  emitProgress: (done: number, total: number) => void,
): Promise<CacheJupyterShellResult> {
  return await withOptionalPrecacheLock(internalAc.signal, async (heldExclusiveLock) => {
    const manifestUrl = new URL(`./${JUPYTER_PRECACHE_MANIFEST_REL}`, baseHref).href;
    const activePtrUrl = new URL(`./${JUPYTER_PRECACHE_ACTIVE_REL}`, baseHref).href;
    const jupyterBase = new URL("./jupyter/", baseHref).href;
    const previousActiveName = await resolveActiveJupyterShellCacheName(baseHref, cs);

    const manifestResp = await fetchFn(manifestUrl, {
      cache: "no-store",
      credentials: "same-origin",
      signal: internalAc.signal,
    });
    if (!manifestResp.ok) {
      throw new Error(`Failed to fetch JupyterLite precache manifest (HTTP ${manifestResp.status}).`);
    }
    const manifestRawText = await manifestResp.text();
    let manifestJson: unknown;
    try {
      manifestJson = JSON.parse(manifestRawText);
    } catch (err) {
      throw new Error(`Invalid JupyterLite precache manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    const manifest = parseJupyterPrecacheManifest(manifestJson);

    const safeVer = manifest.version.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 32) || "v1";
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const genCacheName = `${JUPYTER_SHELL_GEN_PREFIX}${safeVer}-${nonce}`;
    const genCache = await cs.open(genCacheName);

    const total = manifest.files.length;
    let done = 0;
    let cursor = 0;
    let firstError: unknown;

    try {
      const worker = async (): Promise<void> => {
        for (;;) {
          if (internalAc.signal.aborted) {
            throw firstError ?? new DOMException("JupyterLite precache aborted.", "AbortError");
          }
          const idx = cursor++;
          if (idx >= total) return;
          const entry = manifest.files[idx];
          const fileUrl = new URL(entry.path, jupyterBase).href;
          if (!fileUrl.startsWith(jupyterBase)) {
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
                `Failed to precache /jupyter/${entry.path} (HTTP ${resp.status}${resp.redirected ? ", redirected" : ""}).`,
              );
            }
            const ct = (resp.headers.get("content-type") || "").toLowerCase();
            if (!entry.path.endsWith(".html") && ct.startsWith("text/html")) {
              throw new Error(`Refusing to cache HTML fallback response for /jupyter/${entry.path}.`);
            }
            const buf = await resp.arrayBuffer();
            if (buf.byteLength !== entry.bytes) {
              throw new Error(
                `Precache byte-length mismatch for /jupyter/${entry.path}: expected ${entry.bytes}, got ${buf.byteLength}.`,
              );
            }
            const actualSha = await sha256HexBuffer(buf);
            if (actualSha !== entry.sha256) {
              throw new Error(
                `Precache SHA-256 mismatch for /jupyter/${entry.path}: expected ${entry.sha256.slice(0, 12)}…, got ${actualSha.slice(0, 12)}….`,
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
        throw firstError ?? new DOMException("JupyterLite precache aborted.", "AbortError");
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

      // Verify our staged generation bucket still exists before switching the active pointer.
      if (!(await cs.has(genCacheName)) || !(await genCache.match(manifestUrl))) {
        throw new Error("Staged JupyterLite precache generation was removed before publication.");
      }

      // Atomically publish this generation under its OWN unique pointer key (`precache-active.json?gen=...`)
      // so rollback cleanup on concurrent clear can NEVER delete another publisher's pointer entry.
      const myPtrUrl = `${activePtrUrl}?gen=${encodeURIComponent(genCacheName)}`;
      const publishedAtMs = Date.now();
      const ptrCache = await cs.open(JUPYTER_SHELL_ACTIVE_CACHE_NAME);
      const ptrPayload = JSON.stringify({
        schemaVersion: 1,
        cacheName: genCacheName,
        publishedAtMs,
        version: manifest.version,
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

      // Re-verify AFTER pointer write: if cleared concurrently without Web Locks, delete ONLY
      // `myPtrUrl` (unique to `genCacheName`, never touching any peer publisher's pointer!) and fail.
      if (!(await cs.has(genCacheName))) {
        try {
          if (await cs.has(JUPYTER_SHELL_ACTIVE_CACHE_NAME)) {
            const livePtr = await cs.open(JUPYTER_SHELL_ACTIVE_CACHE_NAME);
            await livePtr.delete(myPtrUrl).catch(() => false);
          }
        } catch {}
        throw new Error("Staged JupyterLite precache generation was cleared concurrently during publication.");
      }

      // Best-effort cleanup AFTER publish:
      // 1. Retire older pointer keys belonging strictly to THIS deployment (`activePtrUrl`),
      //    never touching pointers belonging to other deployment paths on the same origin.
      // 2. Collect ALL remaining live generation names referenced across ALL deployments
      //    into `protectedCaches` before sweeping superseded `gen-*` buckets.
      try {
        if (await cs.has(JUPYTER_SHELL_ACTIVE_CACHE_NAME)) {
          const livePtrCache = await cs.open(JUPYTER_SHELL_ACTIVE_CACHE_NAME);
          const scopedPrefix = `${activePtrUrl}?gen=`;
          const allPtrReqs = await livePtrCache.keys();
          const myRank = { publishedAtMs, cacheName: genCacheName };
          const retiredGenNames = new Set<string>();
          if (previousActiveName && previousActiveName !== genCacheName && previousActiveName.startsWith(JUPYTER_SHELL_GEN_PREFIX)) {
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
            // Without Web Locks, retire EVERY strictly superseded pointer belonging to THIS
            // deployment (lower precedence than our newly published `(publishedAtMs, genCacheName)`)
            // and queue only those retired pointers' generation buckets for deletion, preserving
            // newer peer publishers, still-staging peers, and other deployments on the origin.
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
                  if (otherName.startsWith(JUPYTER_SHELL_GEN_PREFIX)) {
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
              if (typeof data?.cacheName === "string" && data.cacheName.startsWith(JUPYTER_SHELL_GEN_PREFIX)) {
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
                    (n.startsWith(JUPYTER_SHELL_GEN_PREFIX) && !protectedCaches.has(n)) ||
                    n === JUPYTER_SHELL_CACHE_NAME,
                )
                .map((n) => cs.delete(n).catch(() => false)),
            );
          } else {
            await Promise.all(
              [...retiredGenNames]
                .filter((n) => !protectedCaches.has(n))
                .map((n) => cs.delete(n).catch(() => false)),
            );
            if (await cs.has(JUPYTER_SHELL_CACHE_NAME)) {
              await cs.delete(JUPYTER_SHELL_CACHE_NAME).catch(() => false);
            }
          }
        }
      } catch {
        // Never fail after successful atomic publish.
      }

      return {
        version: manifest.version,
        cacheName: genCacheName,
        cachedFiles: total,
        totalBytes: manifest.totalBytes,
      };
    } catch (err) {
      internalAc.abort();
      // Delete ONLY the failed staging generation so any previously verified offline cache stays intact.
      await cs.delete(genCacheName).catch(() => {});
      throw firstError ?? err;
    }
  });
}

/**
 * Fetches `/jupyter/precache-manifest.json`, stages every listed JupyterLite runtime asset
 * into an isolated generation cache with `cache: "no-cache"`, exact byte-length + SHA-256
 * verification, and fail-fast sibling abort, then atomically switches the active cache
 * pointer (`neurodesk-jupyter-shell-active-v1`) so a failed or concurrent refresh NEVER
 * corrupts a previously working offline installation.
 */
export async function cacheJupyterLiteShell(opts?: {
  baseHref?: string;
  fetchImpl?: typeof fetch;
  cacheStorage?: CacheStorage;
  concurrency?: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}): Promise<CacheJupyterShellResult> {
  const cs = opts?.cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) {
    throw new Error("CacheStorage API is unavailable in this browser.");
  }
  const baseHref = opts?.baseHref ?? (typeof location !== "undefined" ? location.href : "");
  if (!baseHref) {
    throw new Error("Cannot determine base URL for JupyterLite precache manifest.");
  }
  if (opts?.signal?.aborted) {
    throw new DOMException("JupyterLite precache aborted.", "AbortError");
  }

  const fetchFn = opts?.fetchImpl ?? fetch;
  const concurrency = Math.max(1, Math.min(12, Math.trunc(opts?.concurrency ?? 8)));
  const runKey = new URL("./jupyter/", baseHref).href;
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
    active.promise = runStagedJupyterPrecache(cs, baseHref, fetchFn, concurrency, ac, emitProgress).finally(() => {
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
      reject(new DOMException("JupyterLite precache aborted.", "AbortError"));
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

/** Clears ONLY the opt-in JupyterLite shell caches (active pointer, versioned generations, and legacy v1). */
export async function clearJupyterLiteShellCache(cacheStorage?: CacheStorage): Promise<boolean> {
  const cs = cacheStorage ?? (typeof caches !== "undefined" ? caches : undefined);
  if (!cs) return false;
  // Cancel any in-tab precache runs immediately so Clear doesn't stall waiting for a 26 MiB download.
  const runMap = activePrecacheRuns.get(cs);
  if (runMap) {
    for (const run of runMap.values()) {
      try {
        run.ac.abort();
      } catch {}
    }
  }
  return await withOptionalPrecacheLock(undefined, async () => {
    let deletedAny = false;
    try {
      const names = await cs.keys();
      for (const name of names) {
        if (
          name === JUPYTER_SHELL_ACTIVE_CACHE_NAME ||
          name === JUPYTER_SHELL_CACHE_NAME ||
          name.startsWith(JUPYTER_SHELL_GEN_PREFIX)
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

export interface OfflineCacheAudit {
  /** Cached same-origin launch HTML pathnames in `neurodesk-shell-v1`. */
  shellHtmlPaths: string[];
  /** True when the current document's launch HTML is cached in `neurodesk-shell-v1`. */
  currentShellCached: boolean;
  /** Number of required entry assets referenced by the launch HTML. */
  requiredShellAssets: number;
  /** Number of those required entry assets verified present in CacheStorage. */
  cachedRequiredShellAssets: number;
  /** True on `jupyter.html` when the embedded `/jupyter/` iframe bundle is not SW-cached. */
  jupyterIframeUncached?: boolean;
  /** Total files listed in the cached `/jupyter/precache-manifest.json` (when on `jupyter.html`). */
  jupyterShellManifestFiles?: number;
  /** Count of `/jupyter/` manifest files verified present in `neurodesk-jupyter-shell-v1`. */
  jupyterShellCachedFiles?: number;
  /** Total bytes of the verified `/jupyter/` precache manifest. */
  jupyterShellCacheBytes?: number;
  /** Build version hash of the cached `/jupyter/precache-manifest.json`. */
  jupyterShellVersion?: string;
  /** True when online and the deployed `/jupyter/precache-manifest.json` version differs from cached. */
  jupyterShellStale?: boolean;
  /** Live deployed `/jupyter/precache-manifest.json` version when online and reachable. */
  jupyterShellDeployedVersion?: string;
  /** True only when the exact configured Pyodide version bucket contains all core runtime files. */
  pyodideCoreComplete: boolean;
  /**
   * Built-in Neurodesk Local AI model IDs whose 5 exact CacheStorage files
   * (`config.json`, `tokenizer.json`, `tokenizer_config.json`, `generation_config.json`,
   * and `onnx/model_<dtype>.onnx`) are verified cached.
   */
  localAiModelsCached?: string[];
  /** Number of CacheStorage entries in Browser-Local AI buckets (`LOCAL_AI_CACHE_NAMES`, excluding lmLite). */
  localAiCacheEntries?: number;
  /** Sized bytes across Browser-Local AI CacheStorage entries. */
  localAiCacheBytes?: number;
  /** Count of Browser-Local AI CacheStorage entries without a Content-Length header. */
  localAiCacheUnknownSizeEntries?: number;
  /** Optional probe error encountered while inspecting Browser-Local AI caches. */
  localAiCacheError?: string;
}

export type OfflineCheckStatus = "ready" | "partial" | "missing";

export interface OfflineReadinessCheck {
  id: "app-shell" | "pyodide" | "tutorials" | "containers" | "local-ai";
  label: string;
  status: OfflineCheckStatus;
  detail: string;
  bytes?: number;
}

export interface OfflineReadinessReport {
  generatedAt: string;
  online: boolean;
  overall: OfflineCheckStatus;
  tutorialsInstalled: number;
  tutorialsTotal: number;
  savedContainers: number;
  savedContainerBytes: number;
  cvmfsObjects: number;
  storagePersisted?: boolean;
  localAiModelsCached?: string[];
  checks: OfflineReadinessCheck[];
}

export interface OfflineReadinessDeps {
  workspace: Workspace;
  opfs: OpfsSummaryReader;
  repository: string;
  activeCache?: DiskCache;
  /** Optional override for the configured Pyodide version bucket. */
  expectedPyodideVersion?: string;
  /** Optional seam for unit tests. */
  getSummary?: () => Promise<StorageSummary>;
  /** Optional seam for unit tests. */
  listSavedArchives?: () => Promise<OfflineSavedArchiveLike[]>;
  /** Optional seam for unit tests. */
  hasServiceWorkerController?: () => boolean;
  /** Optional seam for unit tests. */
  isOnline?: () => boolean;
  /** Optional seam for unit tests inspecting CacheStorage HTML shells & Pyodide core files. */
  inspectCaches?: () => Promise<OfflineCacheAudit>;
}

function defaultHasSwController(): boolean {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return false;
  return Boolean(navigator.serviceWorker.controller);
}

function defaultIsOnline(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") return true;
  return navigator.onLine;
}

async function defaultListSavedArchives(): Promise<OfflineSavedArchiveLike[]> {
  try {
    const { ArchiveLibrary } = await import("../archives/library.ts");
    return await new ArchiveLibrary().listSaved();
  } catch {
    return [];
  }
}

/**
 * Extracts all same-origin entry asset URLs (`<script src>` and `<link rel="modulepreload|stylesheet" href>`)
 * referenced by a cached launch HTML document.
 */
export function extractShellAssetUrls(html: string, pageUrl: string): string[] {
  const base = new URL(pageUrl);
  const found = new Set<string>();
  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(html)) !== null) {
    const raw = (m[1] || m[2] || "").trim();
    if (!raw) continue;
    try {
      const resolved = new URL(raw, base);
      if (resolved.origin === base.origin) found.add(resolved.href);
    } catch {}
  }
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const tag = m[0];
    const relMatch = /\brel\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    const rel = (relMatch?.[1] || relMatch?.[2] || "").toLowerCase();
    if (!rel.split(/\s+/).some((tok) => tok === "modulepreload" || tok === "stylesheet")) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag);
    const raw = (hrefMatch?.[1] || hrefMatch?.[2] || "").trim();
    if (!raw) continue;
    try {
      const resolved = new URL(raw, base);
      if (resolved.origin === base.origin) found.add(resolved.href);
    } catch {}
  }
  return [...found];
}

/**
 * Extracts same-origin relative `.js`/`.css` dependency URLs from a built Vite ES module:
 * - `staticDeps`: static `import`/`export ... from "./..."` and bare `import "./..."`.
 * - `dynamicDeps`: Vite `__vite__mapDeps` arrays (`["./chunk.js", ...]`) and `import("./...")`.
 */
export function extractModuleStartupDeps(
  jsSource: string,
  moduleUrl: string,
): { staticDeps: string[]; dynamicDeps: string[]; wasmDeps: string[] } {
  const base = new URL(moduleUrl);
  const staticSet = new Set<string>();
  const dynamicSet = new Set<string>();
  const wasmSet = new Set<string>();

  const resolveAsset = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("./") && !trimmed.startsWith("../")) return undefined;
    if (!/\.(?:mjs|js|css)(?:[?#].*)?$/i.test(trimmed)) return undefined;
    try {
      const resolved = new URL(trimmed, base);
      if (resolved.origin !== base.origin) return undefined;
      return `${resolved.origin}${resolved.pathname}`;
    } catch {
      return undefined;
    }
  };

  // Static ESM imports / re-exports (tight syntax match to avoid prose false positives)
  const staticImportRe =
    /\bimport(?:\s*\{[^}]*\}|\s*\*\s*as\s+[\w$]+|\s+[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+))?)\s*from\s*["'`]([^"'`]+)["'`]/g;
  let m: RegExpExecArray | null;
  while ((m = staticImportRe.exec(jsSource)) !== null) {
    const resolved = resolveAsset(m[1]);
    if (resolved) staticSet.add(resolved);
  }
  const staticExportRe =
    /\bexport(?:\s*\{[^}]*\}|\s*\*(?:\s+as\s+[\w$]+)?)\s*from\s*["'`]([^"'`]+)["'`]/g;
  while ((m = staticExportRe.exec(jsSource)) !== null) {
    const resolved = resolveAsset(m[1]);
    if (resolved) staticSet.add(resolved);
  }
  const bareImportRe = /(?:^|[;}\n])\s*import\s*["'`]([^"'`]+)["'`]/g;
  while ((m = bareImportRe.exec(jsSource)) !== null) {
    const resolved = resolveAsset(m[1]);
    if (resolved) staticSet.add(resolved);
  }

  // Emitted relative WASM/compressed-WASM asset URLs via `new URL("sql-wasm-*.wasm", import.meta.url)`
  // or `new URL("unkernel.wasm-*.gz", import.meta.url)`
  const wasmUrlRe =
    /\bnew\s+URL\s*\(\s*["'`]([^"'`]+(?:\.wasm|\.wasm-[A-Za-z0-9_-]+\.gz)(?:[?#][^"'`]*)?)["'`]\s*,\s*import\.meta\.url\s*\)/g;
  while ((m = wasmUrlRe.exec(jsSource)) !== null) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith("/") || /^[a-z]+:/i.test(raw)) continue;
    try {
      const resolved = new URL(raw, base);
      if (resolved.origin === base.origin) {
        wasmSet.add(`${resolved.origin}${resolved.pathname}`);
      }
    } catch {}
  }

  // Dynamic imports `import("./chunk.js")` / `` import(`./chunk.js`) ``
  const dynImportRe = /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  while ((m = dynImportRe.exec(jsSource)) !== null) {
    const resolved = resolveAsset(m[1]);
    if (resolved && !staticSet.has(resolved)) dynamicSet.add(resolved);
  }

  // Vite `__vite__mapDeps` preload dependency manifest array `m.f=["./foo.js", ...]`
  const mapDepsRe = /__vite__mapDeps[\s\S]{0,120}?\[([^\]]+)\]/g;
  while ((m = mapDepsRe.exec(jsSource)) !== null) {
    const listBody = m[1];
    const strRe = /["'`]([^"'`]+)["'`]/g;
    let sm: RegExpExecArray | null;
    while ((sm = strRe.exec(listBody)) !== null) {
      const resolved = resolveAsset(sm[1]);
      if (resolved && !staticSet.has(resolved)) dynamicSet.add(resolved);
    }
  }

  return { staticDeps: [...staticSet], dynamicDeps: [...dynamicSet], wasmDeps: [...wasmSet] };
}

const MAX_STARTUP_ASSET_AUDIT = 500;

export interface OfflineLaunchMode {
  view: "desktop" | "containers" | "vscode" | "jupyter" | "other";
  noboot: boolean;
  e2e: boolean;
}

/** Resolves the Neurodesk view and startup launch mode (`noboot`, loopback `e2e`) from `pageUrl`. */
export function resolveOfflineLaunchMode(
  pageUrl: string,
  opts?: { containersSkipBoot?: boolean },
): OfflineLaunchMode {
  const url = new URL(pageUrl);
  const path = url.pathname;
  const view: OfflineLaunchMode["view"] = path.endsWith("/vscode.html")
    ? "vscode"
    : path.endsWith("/containers.html")
      ? "containers"
      : path.endsWith("/jupyter.html")
        ? "jupyter"
        : path.endsWith("/index.html") || path.endsWith("/")
          ? "desktop"
          : "other";
  const noboot =
    url.searchParams.get("noboot") === "1" ||
    Boolean(view === "containers" && opts?.containersSkipBoot);
  const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  const e2eParam = url.searchParams.get("e2e") === "1";
  // Desktop only loads desktop-e2e-hooks when BOTH e2e=1 & noboot=1 are set on loopback;
  // Containers and VS Code load their e2e-hooks whenever e2e=1 is set on loopback.
  const e2e =
    view === "desktop"
      ? isLoopback && e2eParam && noboot
      : (view === "containers" || view === "vscode") && isLoopback && e2eParam;
  return { view, noboot, e2e };
}

function requiredDynamicStartupPrefixes(
  chunkBasename: string,
  isHtmlEntry: boolean,
  mode: OfflineLaunchMode,
): readonly string[] {
  if (mode.view === "desktop") {
    if (isHtmlEntry) {
      return mode.e2e ? ["desktop-boot-", "desktop-e2e-hooks-"] : ["desktop-boot-"];
    }
    if (
      !mode.e2e &&
      (chunkBasename.startsWith("desktop-boot-") || chunkBasename === "desktop-boot.js")
    ) {
      return ["sql-wasm-browser-", "sql-wasm-"];
    }
    return [];
  }
  if (mode.view === "containers") {
    if (isHtmlEntry) return ["containers-boot-"];
    if (chunkBasename.startsWith("containers-boot-") || chunkBasename === "containers-boot.js") {
      return [
        ...(!mode.noboot ? ["runtime-boot-", "form-"] : []),
        ...(mode.e2e ? ["e2e-hooks-"] : []),
      ];
    }
    return [];
  }
  if (mode.view === "vscode") {
    if (isHtmlEntry) return ["vscode-boot-", "workbench-main-"];
    if (chunkBasename.startsWith("workbench-main-") || chunkBasename === "workbench-main.js") {
      return [
        ...(!mode.noboot ? ["runtime-host-"] : []),
        ...(mode.e2e ? ["e2e-hooks-"] : []),
      ];
    }
    return [];
  }
  return [];
}

function matchesChunkPrefix(url: string, prefixes: readonly string[]): boolean {
  const base = new URL(url).pathname.split("/").pop() ?? "";
  return prefixes.some(
    (prefix) =>
      base.startsWith(prefix) ||
      (prefix.endsWith("-") && base === `${prefix.slice(0, -1)}.js`),
  );
}

/**
 * Walks the explicit launch-mode-aware startup asset graph from a cached launch HTML document:
 * - Includes all HTML `<script src>` and `<link rel="modulepreload|stylesheet" href>` assets.
 * - Follows ONLY the view's explicit startup dynamic imports for the active launch mode
 *   (e.g. `desktop-boot-*` on normal Desktop without loopback-only `desktop-e2e-hooks-*`;
 *   `vscode-boot-*`, `workbench-main-*`, and `runtime-host-*` on normal VS Code;
 *   `containers-boot-*`, `runtime-boot-*`, and `form-*` on normal Containers).
 * - Recursively verifies all static ESM imports of every visited startup chunk.
 */
export async function auditStartupAssetGraph(
  html: string,
  pageUrl: string,
  lookupAssetText: (url: string) => Promise<string | undefined>,
  launchMode?: OfflineLaunchMode,
): Promise<{ required: number; cached: number; missingUrls: string[] }> {
  const mode = launchMode ?? resolveOfflineLaunchMode(pageUrl);
  const entryAssets = extractShellAssetUrls(html, pageUrl);
  const htmlEntryJs = new Set(entryAssets.filter((u) => /\.(?:mjs|js)$/i.test(new URL(u).pathname)));
  const seen = new Set<string>();
  const queue: string[] = [];
  const enqueue = (url: string) => {
    if (seen.has(url) || seen.size >= MAX_STARTUP_ASSET_AUDIT) return;
    seen.add(url);
    queue.push(url);
  };
  for (const url of entryAssets) enqueue(url);

  let cached = 0;
  const missingUrls: string[] = [];

  for (let i = 0; i < queue.length; i++) {
    const url = queue[i];
    const text = await lookupAssetText(url);
    if (text === undefined) {
      missingUrls.push(url);
      continue;
    }
    cached += 1;
    const pathname = new URL(url).pathname;
    if (/\.(?:mjs|js)$/i.test(pathname)) {
      const deps = extractModuleStartupDeps(text, url);
      for (const dep of deps.staticDeps) enqueue(dep);
      const basename = pathname.split("/").pop() ?? "";
      // Gate emitted WASM binaries strictly on launches that boot the VM/SQLite:
      // Desktop only skips boot on loopback `?e2e=1&noboot=1` (`!mode.e2e`), while Containers
      // and VS Code skip boot on `?noboot=1` (`!mode.noboot`). Only inspect chunks whose WASM
      // is unconditionally fetched at boot (`sql-wasm-*`, `boot-*`, `desktop-boot-*`), excluding
      // optional GPU VirGL/Vulkan shader WASM declarations in `cpus-*`.
      const bootsVm = mode.view === "desktop" ? !mode.e2e : !mode.noboot;
      if (
        bootsVm &&
        (basename.startsWith("sql-wasm-") ||
          basename === "sql-wasm.js" ||
          basename.startsWith("boot-") ||
          basename === "boot.js" ||
          basename.startsWith("desktop-boot-") ||
          basename === "desktop-boot.js")
      ) {
        for (const wasmUrl of deps.wasmDeps) enqueue(wasmUrl);
      }
      const dynPrefixes = requiredDynamicStartupPrefixes(basename, htmlEntryJs.has(url), mode);
      if (dynPrefixes.length > 0) {
        for (const dep of deps.dynamicDeps) {
          if (matchesChunkPrefix(dep, dynPrefixes)) {
            enqueue(dep);
          }
        }
      }
    }
  }

  return { required: seen.size, cached, missingUrls };
}

/**
 * Verifies whether `urls` contain ALL required core Pyodide v314.0.6 ESM runtime artifacts
 * requested by `@jupyterlite/pyodide-kernel-extension`:
 * `pyodide.mjs`, `pyodide.asm.mjs`, `pyodide.asm.wasm`, `python_stdlib.zip`, and `pyodide-lock.json`.
 */
export function hasCompletePyodideCoreFiles(urls: readonly string[]): boolean {
  let hasEntry = false;
  let hasAsmModule = false;
  let hasWasm = false;
  let hasStdlib = false;
  let hasLock = false;
  for (const raw of urls) {
    const lower = raw.toLowerCase();
    const base = lower.split("?")[0].split("/").pop() ?? "";
    if (base === "pyodide.mjs") {
      hasEntry = true;
    } else if (base === "pyodide.asm.mjs") {
      hasAsmModule = true;
    } else if (base === "pyodide.asm.wasm") {
      hasWasm = true;
    } else if (base === "python_stdlib.zip") {
      hasStdlib = true;
    } else if (base === "pyodide-lock.json") {
      hasLock = true;
    }
  }
  return hasEntry && hasAsmModule && hasWasm && hasStdlib && hasLock;
}

async function defaultInspectOfflineCaches(expectedPyodideVersion: string): Promise<OfflineCacheAudit> {
  const shellHtmlPaths: string[] = [];
  let currentShellCached = false;
  let requiredShellAssets = 0;
  let cachedRequiredShellAssets = 0;
  let jupyterIframeUncached = false;
  let jupyterShellManifestFiles: number | undefined;
  let jupyterShellCachedFiles: number | undefined;
  let jupyterShellCacheBytes: number | undefined;
  let jupyterShellVersion: string | undefined;
  let jupyterShellStale = false;
  let jupyterShellDeployedVersion: string | undefined;
  let pyodideCoreComplete = false;

  if (typeof caches === "undefined") {
    return {
      shellHtmlPaths,
      currentShellCached,
      requiredShellAssets,
      cachedRequiredShellAssets,
      jupyterIframeUncached,
      pyodideCoreComplete,
    };
  }

  try {
    let cachedHtmlResp: Response | undefined;
    const currentHref = typeof location !== "undefined" ? `${location.origin}${location.pathname}` : undefined;
    if (await caches.has(SHELL_CACHE_NAME)) {
      const shellCache = await caches.open(SHELL_CACHE_NAME);
      const keys = await shellCache.keys();
      for (const req of keys) {
        try {
          const p = new URL(req.url).pathname;
          if (!/\.(?:svg|png)$/i.test(p)) shellHtmlPaths.push(p);
        } catch {}
      }
      if (currentHref) {
        cachedHtmlResp =
          (await shellCache.match(currentHref)) ||
          (currentHref.endsWith("/") ? await shellCache.match(`${currentHref}index.html`) : undefined);
        currentShellCached = Boolean(cachedHtmlResp);
      }
    }

    const fullPageUrl = typeof location !== "undefined" ? location.href : currentHref;
    let containersSkipBoot = false;
    try {
      containersSkipBoot = typeof sessionStorage !== "undefined" && sessionStorage.getItem("neurodesk.noboot") === "1";
    } catch {}
    const launchMode = fullPageUrl ? resolveOfflineLaunchMode(fullPageUrl, { containersSkipBoot }) : undefined;

    if (cachedHtmlResp && currentHref && fullPageUrl && launchMode) {
      const html = await cachedHtmlResp.clone().text();
      const assetCache = (await caches.has(VITE_ASSET_CACHE_NAME))
        ? await caches.open(VITE_ASSET_CACHE_NAME)
        : null;
      const graph = await auditStartupAssetGraph(
        html,
        fullPageUrl,
        async (assetUrl) => {
          if (!assetCache) return undefined;
          const resp = await assetCache.match(assetUrl);
          if (!resp) return undefined;
          return /\.(?:mjs|js)$/i.test(new URL(assetUrl).pathname) ? resp.clone().text() : "";
        },
        launchMode,
      );
      requiredShellAssets = graph.required;
      cachedRequiredShellAssets = graph.cached;
    }

    // On `jupyter.html`, ALWAYS audit the active JupyterLite shell generation against
    // `/jupyter/precache-manifest.json` regardless of whether `neurodesk-shell-v1` has cached
    // the outer HTML yet. When online, also perform a bounded best-effort check of the live
    // deployed manifest version so stale caches after a redeploy are surfaced honestly.
    if (launchMode?.view === "jupyter" && fullPageUrl) {
      let liveDeployedVersion: string | undefined;
      if (defaultIsOnline() && typeof fetch === "function") {
        try {
          const manifestUrl = new URL(`./${JUPYTER_PRECACHE_MANIFEST_REL}`, fullPageUrl).href;
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 2500);
          try {
            const resp = await fetch(manifestUrl, {
              cache: "no-cache",
              credentials: "same-origin",
              signal: ac.signal,
            });
            if (resp.ok) {
              const liveManifest = parseJupyterPrecacheManifest(await resp.json());
              liveDeployedVersion = liveManifest.version;
            }
          } finally {
            clearTimeout(timer);
          }
        } catch {
          // Offline or unreachable — fall back to auditing the cached generation alone.
        }
      }
      const jAudit = await auditJupyterShellCache(fullPageUrl, undefined, {
        deployedVersion: liveDeployedVersion,
      });
      jupyterShellManifestFiles = jAudit.manifestFiles;
      jupyterShellCachedFiles = jAudit.cachedFiles;
      jupyterShellCacheBytes = jAudit.totalBytes;
      jupyterShellVersion = jAudit.version;
      jupyterShellStale = Boolean(jAudit.stale);
      jupyterShellDeployedVersion = jAudit.deployedVersion;
      jupyterIframeUncached = !jAudit.complete;
    }
  } catch {
    // Ignore CacheStorage probe errors
  }

  try {
    const exactBucket = `${PYODIDE_RUNTIME_CACHE_PREFIX}${expectedPyodideVersion}`;
    if (await caches.has(exactBucket)) {
      const c = await caches.open(exactBucket);
      const reqs = await c.keys();
      pyodideCoreComplete = hasCompletePyodideCoreFiles(reqs.map((r) => r.url));
    }
  } catch {
    // Ignore CacheStorage probe errors
  }

  let localAiModelsCached: string[] = [];
  let localAiCacheEntries = 0;
  let localAiCacheBytes = 0;
  let localAiCacheUnknownSizeEntries = 0;
  let localAiCacheError: string | undefined;
  try {
    const allowed = new Set(LOCAL_AI_CACHE_NAMES);
    const names = await caches.keys();
    const mlUrls: string[] = [];
    for (const name of names) {
      if (allowed.has(name)) {
        const c = await caches.open(name);
        const reqs = await c.keys();
        for (const r of reqs) {
          mlUrls.push(r.url);
          localAiCacheEntries++;
          const resp = await c.match(r);
          const lenHeader = resp?.headers.get("content-length");
          const parsedLen = lenHeader !== null && lenHeader !== undefined ? Number(lenHeader) : Number.NaN;
          if (Number.isFinite(parsedLen) && parsedLen >= 0) {
            localAiCacheBytes += parsedLen;
          } else {
            localAiCacheUnknownSizeEntries++;
          }
        }
      }
    }
    const hasWebGpu = await detectUsableWebGpu();
    localAiModelsCached = detectCachedLocalAiModels(mlUrls, { hasWebGpu });
  } catch (err) {
    localAiCacheError = err instanceof Error ? err.message : String(err);
  }

  return {
    shellHtmlPaths,
    currentShellCached,
    requiredShellAssets,
    cachedRequiredShellAssets,
    jupyterIframeUncached,
    jupyterShellManifestFiles,
    jupyterShellCachedFiles,
    jupyterShellCacheBytes,
    jupyterShellVersion,
    jupyterShellStale,
    jupyterShellDeployedVersion,
    pyodideCoreComplete,
    localAiModelsCached,
    localAiCacheEntries,
    localAiCacheBytes,
    localAiCacheUnknownSizeEntries,
    localAiCacheError,
  };
}

export async function inspectOfflineReadiness(
  deps: OfflineReadinessDeps,
): Promise<OfflineReadinessReport> {
  const expectedPyodideVersion = deps.expectedPyodideVersion ?? EXPECTED_PYODIDE_VERSION;
  const [summary, savedArchives, cacheAudit] = await Promise.all([
    deps.getSummary ? deps.getSummary() : getStorageSummary(deps.repository, deps.opfs, deps.activeCache),
    deps.listSavedArchives ? deps.listSavedArchives() : defaultListSavedArchives(),
    deps.inspectCaches ? deps.inspectCaches() : defaultInspectOfflineCaches(expectedPyodideVersion),
  ]);

  const swControlled = (deps.hasServiceWorkerController ?? defaultHasSwController)();
  const online = (deps.isOnline ?? defaultIsOnline)();

  // 1. App shell / Service Worker + cached launch HTML + ALL required entry assets verified
  const allRequiredAssetsCached =
    cacheAudit.requiredShellAssets > 0 &&
    cacheAudit.cachedRequiredShellAssets === cacheAudit.requiredShellAssets;
  const hasVerifiedJupyterShell =
    typeof cacheAudit.jupyterShellManifestFiles === "number" &&
    cacheAudit.jupyterShellManifestFiles > 0 &&
    !cacheAudit.jupyterIframeUncached;
  const appShellStatus: OfflineCheckStatus =
    swControlled &&
    cacheAudit.currentShellCached &&
    allRequiredAssetsCached &&
    !cacheAudit.jupyterIframeUncached
      ? "ready"
      : swControlled || cacheAudit.currentShellCached || summary.assetCacheEntries > 0 || hasVerifiedJupyterShell
        ? "partial"
        : "missing";
  const jupyterShellSuffix = hasVerifiedJupyterShell
    ? ` · JupyterLite shell verified (${cacheAudit.jupyterShellCachedFiles ?? cacheAudit.jupyterShellManifestFiles}/${cacheAudit.jupyterShellManifestFiles} files${cacheAudit.jupyterShellCacheBytes ? `, ${formatSize(cacheAudit.jupyterShellCacheBytes)}` : ""})`
    : "";
  const appShellDetail =
    appShellStatus === "ready"
      ? `Service Worker active · launch HTML + ${cacheAudit.cachedRequiredShellAssets}/${cacheAudit.requiredShellAssets} entry asset(s) verified (${formatSize(summary.assetCacheBytes)})${jupyterShellSuffix}`
      : cacheAudit.jupyterShellStale && cacheAudit.jupyterShellVersion
        ? `Cached JupyterLite shell is outdated (v${cacheAudit.jupyterShellVersion} vs deployed v${cacheAudit.jupyterShellDeployedVersion ?? "new"}) — click Cache JupyterLite Shell to update`
        : cacheAudit.jupyterIframeUncached && cacheAudit.currentShellCached && allRequiredAssetsCached
          ? cacheAudit.jupyterShellManifestFiles && cacheAudit.jupyterShellManifestFiles > 0
            ? `Outer shell cached, but JupyterLite shell is incomplete (${cacheAudit.jupyterShellCachedFiles ?? 0}/${cacheAudit.jupyterShellManifestFiles} files) — click Cache JupyterLite Shell`
            : `Outer shell HTML + ${cacheAudit.cachedRequiredShellAssets}/${cacheAudit.requiredShellAssets} entry asset(s) cached; click Cache JupyterLite Shell to cache /jupyter/ for air-gapped use`
          : swControlled && cacheAudit.currentShellCached
            ? `Launch HTML cached, but only ${cacheAudit.cachedRequiredShellAssets}/${cacheAudit.requiredShellAssets} required entry asset(s) found in SW cache${jupyterShellSuffix}`
            : swControlled
              ? `Service Worker active (${summary.assetCacheEntries} asset(s)) · reload once while online to cache launch HTML${jupyterShellSuffix}`
              : hasVerifiedJupyterShell
                ? `JupyterLite shell verified (${cacheAudit.jupyterShellCachedFiles ?? cacheAudit.jupyterShellManifestFiles}/${cacheAudit.jupyterShellManifestFiles} files${cacheAudit.jupyterShellCacheBytes ? `, ${formatSize(cacheAudit.jupyterShellCacheBytes)}` : ""}) · reload with Service Worker to cache launch HTML`
                : summary.assetCacheEntries > 0 || cacheAudit.currentShellCached
                  ? `${summary.assetCacheEntries} cached asset(s) · reload once to activate Service Worker`
                  : "No Service Worker, launch HTML, or cached app shell assets yet";

  // 2. Pyodide runtime cache (exact configured version bucket + all 4 core files)
  const pyodideStatus: OfflineCheckStatus =
    cacheAudit.pyodideCoreComplete && summary.pyodideCacheEntries > 0
      ? "ready"
      : summary.pyodideCacheEntries > 0
        ? "partial"
        : "missing";
  const pyodideUnknown =
    summary.pyodideCacheUnknownSizeEntries > 0
      ? ` (+${summary.pyodideCacheUnknownSizeEntries} unsized)`
      : "";
  const pyodideDetail =
    summary.pyodideCacheError
      ? `Cache probe error: ${summary.pyodideCacheError}`
      : pyodideStatus === "ready"
        ? `Pyodide ${expectedPyodideVersion} core runtime verified (${summary.pyodideCacheEntries} file(s), ${formatSize(summary.pyodideCacheBytes)}${pyodideUnknown})`
        : summary.pyodideCacheEntries > 0
          ? `Partial or older Pyodide cache (${summary.pyodideCacheEntries} file(s)) — run a Python (Pyodide) cell while online to cache ${expectedPyodideVersion}`
          : `Not cached yet — open any Python (Pyodide) notebook once while online to cache ${expectedPyodideVersion}`;

  // 3. Built-in Tutorials 1–12 in non-mounted /data memory + confirmed persisted to OPFS across reloads
  const tutDir = resolveMemoryTutorialsDir(deps.workspace);
  let tutorialsInstalled = 0;
  for (const t of TUTORIALS) {
    if (deps.workspace.memory.stat(`/${tutDir}/${t.filename}`)) {
      tutorialsInstalled += 1;
    }
  }
  const tutorialsTotal = TUTORIALS.length;
  const opfsPending = deps.opfs.hasPendingWrites?.() ?? false;
  const opfsErr = summary.lastError || deps.opfs.lastError();
  const opfsPersisted = summary.opfsState === "writing" && !opfsPending && !opfsErr;
  const tutorialsStatus: OfflineCheckStatus =
    tutorialsInstalled === tutorialsTotal && opfsPersisted
      ? "ready"
      : tutorialsInstalled > 0
        ? "partial"
        : "missing";
  const tutorialsDetail =
    tutorialsInstalled === tutorialsTotal
      ? opfsPersisted
        ? `All ${tutorialsTotal} tutorials persisted in /data/${tutDir}/ (OPFS confirmed)`
        : summary.opfsState === "writing"
          ? `All ${tutorialsTotal} tutorials in /data/${tutDir}/ (OPFS sync ${opfsErr ? `retrying: ${opfsErr}` : "still pending"})`
          : `All ${tutorialsTotal} tutorials in /data/${tutDir}/ (in-memory only — enable Persist /data to keep across offline reloads)`
      : `${tutorialsInstalled} / ${tutorialsTotal} tutorials installed in /data/${tutDir}/`;

  // 4. Saved .simg archives + CVMFS cache
  const completeArchives = savedArchives.filter((a) => a.complete);
  const savedContainerBytes = completeArchives.reduce((sum, a) => sum + a.bytesOnDisk, 0);
  const containersStatus: OfflineCheckStatus =
    completeArchives.length > 0
      ? "ready"
      : summary.cvmfsObjects > 0
        ? "partial"
        : "missing";
  const containersDetail =
    completeArchives.length > 0
      ? `${completeArchives.length} complete OPFS .simg archive(s) (${formatSize(savedContainerBytes)}) · ${summary.cvmfsObjects} CVMFS obj (${formatSize(summary.cvmfsBytes)})`
      : summary.cvmfsObjects > 0
        ? `${summary.cvmfsObjects} cached CVMFS obj (${formatSize(summary.cvmfsBytes)}) · save full .simg archives for guaranteed air-gapped use`
        : "No saved .simg archives or cached CVMFS objects yet";

  // 5. Browser-Local AI ONNX cache (optional; measured strictly from LOCAL_AI_CACHE_NAMES, never lmLite)
  const cachedModels = cacheAudit.localAiModelsCached ?? [];
  const localAiEntries = cacheAudit.localAiCacheEntries ?? 0;
  const localAiBytes = cacheAudit.localAiCacheBytes ?? 0;
  const localAiUnknownCount = cacheAudit.localAiCacheUnknownSizeEntries ?? 0;
  const localAiErr = cacheAudit.localAiCacheError;
  const mlStatus: OfflineCheckStatus =
    cachedModels.length > 0 ? "ready" : localAiEntries > 0 ? "partial" : "missing";
  const mlUnknown = localAiUnknownCount > 0 ? ` (+${localAiUnknownCount} unsized)` : "";
  const shortModelNames = cachedModels.map((id) => id.split("/").pop() ?? id).join(", ");
  const mlDetail = localAiErr
    ? `Cache probe error: ${localAiErr}`
    : cachedModels.length > 0
      ? localAiEntries > 0
        ? `${shortModelNames} ONNX weights cached (${localAiEntries} file(s), ${formatSize(localAiBytes)}${mlUnknown}; Transformers.js/ORT runtime loads on demand while online)`
        : `${shortModelNames} ONNX weights cached (Transformers.js/ORT runtime loads on demand while online)`
      : localAiEntries > 0
        ? `${localAiEntries} partial Local AI weight file(s) (${formatSize(localAiBytes)}${mlUnknown}) — no complete Local AI weight set verified yet`
        : "Optional — click Cache Selected Model or run Neurodesk Local once while online to cache Qwen2.5 or SmolLM2 ONNX weights (weights only; runtime loads on demand)";

  const checks: OfflineReadinessCheck[] = [
    {
      id: "app-shell",
      label: "App Shell & Service Worker",
      status: appShellStatus,
      detail: appShellDetail,
      bytes: summary.assetCacheBytes,
    },
    {
      id: "pyodide",
      label: "Pyodide Offline Runtime",
      status: pyodideStatus,
      detail: pyodideDetail,
      bytes: summary.pyodideCacheBytes,
    },
    {
      id: "tutorials",
      label: "Offline Tutorials (1–12)",
      status: tutorialsStatus,
      detail: tutorialsDetail,
    },
    {
      id: "containers",
      label: "Containers (.simg & CVMFS)",
      status: containersStatus,
      detail: containersDetail,
      bytes: savedContainerBytes + summary.cvmfsBytes,
    },
    {
      id: "local-ai",
      label: "Browser-Local AI Weights (Optional)",
      status: mlStatus,
      detail: mlDetail,
      bytes: localAiBytes,
    },
  ];

  const hasComputeReady = pyodideStatus === "ready" || containersStatus === "ready";
  const overall: OfflineCheckStatus =
    appShellStatus === "ready" && tutorialsStatus === "ready" && hasComputeReady
      ? "ready"
      : checks.some((c) => c.status !== "missing")
        ? "partial"
        : "missing";

  return {
    generatedAt: new Date().toISOString(),
    online,
    overall,
    tutorialsInstalled,
    tutorialsTotal,
    savedContainers: completeArchives.length,
    savedContainerBytes,
    cvmfsObjects: summary.cvmfsObjects,
    storagePersisted: summary.storagePersisted,
    localAiModelsCached: cachedModels,
    checks,
  };
}

export interface PrepareOfflineResult {
  installedPaths: string[];
  skippedCount: number;
  storagePersisted?: boolean;
  report: OfflineReadinessReport;
}

/**
 * Non-destructively prepares `/data` for an offline/air-gapped workshop:
 * - Preloads tutorial generators BEFORE inspecting workspace state.
 * - Atomically commits missing built-in tutorials (1–12) into a guaranteed non-mounted
 *   memory directory with `{ existed: false }` preconditions so mounted host folders and
 *   concurrently created user notebooks are NEVER modified.
 * - Requests persistent browser storage (`navigator.storage.persist()`) when supported.
 */
export async function prepareOfflineWorkspace(
  deps: OfflineReadinessDeps,
): Promise<PrepareOfflineResult> {
  if (deps.opfs.isReadOnly()) {
    throw new Error("Tab is read-only — reload to take the /data OPFS write lock before preparing offline tutorials.");
  }

  // Load tutorial generator BEFORE synchronous existence check + atomic commit (zero TOCTOU gap).
  const { tutorialNotebook } = await import("../jupyter/tutorials-data.ts");

  if (deps.opfs.isReadOnly()) {
    throw new Error("Tab became read-only — reload to take the /data OPFS write lock before preparing offline tutorials.");
  }

  const encoder = new TextEncoder();
  const tutDir = resolveMemoryTutorialsDir(deps.workspace);
  const staged = new Map<string, Uint8Array>();
  const preconditions = new Map<string, { existed: false }>();
  let skippedCount = 0;

  for (const spec of TUTORIALS) {
    const dest = `${tutDir}/${spec.filename}`;
    if (deps.workspace.memory.stat(`/${dest}`)) {
      skippedCount += 1;
      continue;
    }
    const nb = tutorialNotebook(spec.id);
    staged.set(dest, encoder.encode(JSON.stringify(nb, null, 2)));
    preconditions.set(dest, { existed: false });
  }

  const installedPaths =
    staged.size > 0
      ? deps.workspace.commitStagedMemoryFiles(staged, preconditions)
      : [];

  let storagePersisted: boolean | undefined;
  if (typeof navigator !== "undefined" && navigator.storage?.persist) {
    try {
      storagePersisted = await navigator.storage.persist();
    } catch {
      storagePersisted = undefined;
    }
  }

  // Drain any queued OPFS tutorial writes so the readiness report reflects confirmed
  // on-disk persistence rather than pending/retrying asynchronous flushes.
  if (deps.opfs.state() === "writing" && typeof deps.opfs.flushNow === "function") {
    try {
      await deps.opfs.flushNow(10_000);
    } catch {
      // Leave status inspection to reflect pending/error state honestly.
    }
  }

  const report = await inspectOfflineReadiness(deps);
  return {
    installedPaths,
    skippedCount,
    storagePersisted,
    report,
  };
}

const STATUS_BADGE: Record<OfflineCheckStatus, string> = {
  ready: "[READY]",
  partial: "[PARTIAL]",
  missing: "[MISSING]",
};

export function formatOfflineReadinessLines(report: OfflineReadinessReport): string[] {
  const lines = [
    `Overall offline readiness: ${report.overall.toUpperCase()} (${report.online ? "online" : "offline"}${report.storagePersisted ? " · persistent storage granted" : ""})`,
  ];
  for (const check of report.checks) {
    lines.push(`${STATUS_BADGE[check.status]} ${check.label}: ${check.detail}`);
  }
  return lines;
}
