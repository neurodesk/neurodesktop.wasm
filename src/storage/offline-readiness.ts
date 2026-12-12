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
import {
  HOST_PRECACHE_ACTIVE_REL,
  HOST_PRECACHE_MANIFEST_REL,
  HOST_SHELL_ACTIVE_CACHE_NAME,
  HOST_SHELL_GEN_PREFIX,
  isSafeRelativeManifestPath,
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
  REQUIRED_HOST_BOOT_FILES,
  REQUIRED_JUPYTER_BOOT_FILES,
  SHELL_CACHE_NAME,
  VITE_ASSET_CACHE_NAME,
  type CacheJupyterShellResult,
  type JupyterPrecacheManifest,
  type JupyterPrecacheManifestFile,
  type JupyterShellCacheAudit,
  type LocalAiRuntimeCacheAudit,
  type PinnedRuntimeFile,
} from "./precache-manifest.ts";
import {
  auditHostShellCache,
  auditJupyterShellCache,
  auditLocalAiRuntimeCache,
  cacheHostAppShells,
  cacheJupyterLiteShell,
  cacheLocalAiRuntime,
  clearHostAppShellsCache,
  clearJupyterLiteShellCache,
  clearLocalAiRuntimeCache,
  resolveActiveHostShellCacheName,
  resolveActiveJupyterShellCacheName,
  resolveActiveLocalAiRuntimeCacheName,
} from "./precache-store.ts";

export {
  auditHostShellCache,
  auditJupyterShellCache,
  auditLocalAiRuntimeCache,
  cacheHostAppShells,
  cacheJupyterLiteShell,
  cacheLocalAiRuntime,
  clearHostAppShellsCache,
  clearJupyterLiteShellCache,
  clearLocalAiRuntimeCache,
  HOST_PRECACHE_ACTIVE_REL,
  HOST_PRECACHE_MANIFEST_REL,
  HOST_SHELL_ACTIVE_CACHE_NAME,
  HOST_SHELL_GEN_PREFIX,
  isSafeRelativeManifestPath,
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
  REQUIRED_HOST_BOOT_FILES,
  REQUIRED_JUPYTER_BOOT_FILES,
  resolveActiveHostShellCacheName,
  resolveActiveJupyterShellCacheName,
  resolveActiveLocalAiRuntimeCacheName,
  SHELL_CACHE_NAME,
  VITE_ASSET_CACHE_NAME,
  type CacheJupyterShellResult,
  type JupyterPrecacheManifest,
  type JupyterPrecacheManifestFile,
  type JupyterShellCacheAudit,
  type LocalAiRuntimeCacheAudit,
  type PinnedRuntimeFile,
};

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
  /** True only when all 6 pinned Local AI runtime files (`transformers.min.js` + ORT Web) are verified cached. */
  localAiRuntimeCached?: boolean;
  /** Total bytes of verified cached Local AI runtime assets. */
  localAiRuntimeBytes?: number;
  /** True when `/app-precache-manifest.json` host app shells (`index.html`, `containers.html`, `niivue.html`, `jupyter.html`) are verified cached. */
  hostShellComplete?: boolean;
  /** Count of cached files in the active Host App Shell generation. */
  hostShellCachedFiles?: number;
  /** Total files listed in the cached `/app-precache-manifest.json`. */
  hostShellManifestFiles?: number;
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
  localAiRuntimeCached?: boolean;
  hostShellComplete?: boolean;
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
  if (mode.view === "jupyter") {
    if (isHtmlEntry) return ["host-main-"];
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

  let hostShellComplete = false;
  let hostShellCachedFiles = 0;
  let hostShellManifestFiles = 0;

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
    const fullPageUrl = typeof location !== "undefined" ? location.href : currentHref;
    const shellPathSet = new Set<string>();

    // Prefer an active verified Host App Shell generation (`neurodesk-host-shell-gen-*`),
    // matching `public/isolation.js` lookup precedence. Pages outside the host precache
    // manifest (such as `vscode.html` / `niimath.html`) are NOT present in `activeHostCache`
    // and therefore fall back honestly to `neurodesk-shell-v1` + `neurodesk-vite-assets-v1`.
    let activeHostCache: Cache | null = null;
    if (fullPageUrl) {
      const hostAudit = await auditHostShellCache(fullPageUrl);
      hostShellComplete = hostAudit.complete;
      hostShellCachedFiles = hostAudit.cachedFiles;
      hostShellManifestFiles = hostAudit.manifestFiles;
      if (hostAudit.complete && hostAudit.activeCacheName && (await caches.has(hostAudit.activeCacheName))) {
        activeHostCache = await caches.open(hostAudit.activeCacheName);
        const hostKeys = await activeHostCache.keys();
        for (const req of hostKeys) {
          try {
            const p = new URL(req.url).pathname;
            if (p.endsWith(".html")) shellPathSet.add(p);
          } catch {}
        }
        if (currentHref) {
          cachedHtmlResp =
            (await activeHostCache.match(currentHref)) ||
            (currentHref.endsWith("/") ? await activeHostCache.match(`${currentHref}index.html`) : undefined);
          currentShellCached = Boolean(cachedHtmlResp);
        }
      }
    }

    if (await caches.has(SHELL_CACHE_NAME)) {
      const shellCache = await caches.open(SHELL_CACHE_NAME);
      const keys = await shellCache.keys();
      for (const req of keys) {
        try {
          const p = new URL(req.url).pathname;
          if (!/\.(?:svg|png)$/i.test(p)) shellPathSet.add(p);
        } catch {}
      }
      if (!cachedHtmlResp && currentHref) {
        cachedHtmlResp =
          (await shellCache.match(currentHref)) ||
          (currentHref.endsWith("/") ? await shellCache.match(`${currentHref}index.html`) : undefined);
        currentShellCached = Boolean(cachedHtmlResp);
      }
    }
    shellHtmlPaths.push(...shellPathSet);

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
          const resp =
            (activeHostCache ? await activeHostCache.match(assetUrl) : undefined) ||
            (assetCache ? await assetCache.match(assetUrl) : undefined);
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
  let localAiRuntimeCached = false;
  let localAiRuntimeBytes = 0;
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
    const fullPageHref = typeof location !== "undefined" ? location.href : undefined;
    if (fullPageHref) {
      const rtAudit = await auditLocalAiRuntimeCache(fullPageHref);
      localAiRuntimeCached = rtAudit.complete;
      localAiRuntimeBytes = rtAudit.totalBytes;
    }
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
    localAiRuntimeCached,
    localAiRuntimeBytes,
    hostShellComplete,
    hostShellCachedFiles,
    hostShellManifestFiles,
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

  // 5. Browser-Local AI ONNX weights + Transformers.js/ORT runtime (optional)
  const cachedModels = cacheAudit.localAiModelsCached ?? [];
  const localAiEntries = cacheAudit.localAiCacheEntries ?? 0;
  const localAiBytes = (cacheAudit.localAiCacheBytes ?? 0) + (cacheAudit.localAiRuntimeBytes ?? 0);
  const localAiUnknownCount = cacheAudit.localAiCacheUnknownSizeEntries ?? 0;
  const localAiErr = cacheAudit.localAiCacheError;
  const runtimeAudited = typeof cacheAudit.localAiRuntimeCached === "boolean";
  const runtimeCached = cacheAudit.localAiRuntimeCached === true;
  const mlStatus: OfflineCheckStatus = runtimeAudited
    ? cachedModels.length > 0 && runtimeCached
      ? "ready"
      : cachedModels.length > 0 || runtimeCached || localAiEntries > 0
        ? "partial"
        : "missing"
    : cachedModels.length > 0
      ? "ready"
      : localAiEntries > 0
        ? "partial"
        : "missing";
  const mlUnknown = localAiUnknownCount > 0 ? ` (+${localAiUnknownCount} unsized)` : "";
  const shortModelNames = cachedModels.map((id) => id.split("/").pop() ?? id).join(", ");
  const mlDetail = localAiErr
    ? `Cache probe error: ${localAiErr}`
    : cachedModels.length > 0 && runtimeCached
      ? `${shortModelNames} offline ready (weights + Transformers.js/ORT runtime verified, ${formatSize(localAiBytes)}${mlUnknown})`
      : cachedModels.length > 0
        ? localAiEntries > 0
          ? `${shortModelNames} ONNX weights cached (${localAiEntries} file(s), ${formatSize(localAiBytes)}${mlUnknown}) — click Cache AI Runtime for air-gapped offline inference`
          : `${shortModelNames} ONNX weights cached — click Cache AI Runtime for air-gapped offline inference`
        : runtimeCached
          ? `Local AI runtime verified (${formatSize(cacheAudit.localAiRuntimeBytes ?? 0)}) — click Cache Selected Model to download ONNX weights`
          : localAiEntries > 0
            ? `${localAiEntries} partial Local AI weight file(s) (${formatSize(localAiBytes)}${mlUnknown}) — no complete Local AI weight set verified yet`
            : "Optional — click Cache AI Runtime + Cache Selected Model for 100% air-gapped Qwen2.5 or SmolLM2 inference";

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
      label: "Browser-Local AI (Optional)",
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
    localAiRuntimeCached: runtimeCached,
    hostShellComplete: Boolean(cacheAudit.hostShellComplete),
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
