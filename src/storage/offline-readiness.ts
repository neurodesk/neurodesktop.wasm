/**
 * Offline / Air-Gapped Workshop Readiness Inspector & Preparation Service.
 *
 * Inspects all five browser-local caching layers needed for offline neuroimaging
 * workshops:
 *   1. App Shell & Service Worker (requires controlling SW + cached launch HTML
 *      in `neurodesk-shell-v1` + cached static shell assets)
 *   2. Pyodide Offline Runtime (requires core `pyodide.(m)js`, `pyodide.asm.wasm`,
 *      and `python_stdlib.zip` / `pyodide-lock.json` in `neurodesk-pyodide-runtime-*`)
 *   3. Built-in Offline Tutorials 1–12 in non-mounted `/data` memory
 *   4. Complete OPFS `.simg` Container Archives + CVMFS IndexedDB objects
 *   5. Optional Browser-Local AI/ML ONNX weights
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

export interface OfflineSavedArchiveLike {
  build: string;
  complete: boolean;
  bytesOnDisk: number;
}

export interface OfflineCacheAudit {
  /** Cached same-origin launch HTML pathnames in `neurodesk-shell-v1`. */
  shellHtmlPaths: string[];
  /** True when the current document's launch HTML (or at least one shell HTML outside browsers) is cached. */
  currentShellCached: boolean;
  /** True only when all core Pyodide runtime assets (bootstrap JS + asm.wasm + stdlib/lock) are cached. */
  pyodideCoreComplete: boolean;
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
  checks: OfflineReadinessCheck[];
}

export interface OfflineReadinessDeps {
  workspace: Workspace;
  opfs: OpfsSummaryReader;
  repository: string;
  activeCache?: DiskCache;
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

/** Verifies whether `urls` contain the required core Pyodide runtime artifacts. */
export function hasCompletePyodideCoreFiles(urls: readonly string[]): boolean {
  let hasBootstrapJs = false;
  let hasWasm = false;
  let hasStdlibOrLock = false;
  for (const raw of urls) {
    const lower = raw.toLowerCase();
    const base = lower.split("?")[0].split("/").pop() ?? "";
    if (base === "pyodide.js" || base === "pyodide.mjs" || base === "pyodide.asm.js") {
      hasBootstrapJs = true;
    } else if (base === "pyodide.asm.wasm") {
      hasWasm = true;
    } else if (base === "python_stdlib.zip" || base === "pyodide-lock.json") {
      hasStdlibOrLock = true;
    }
  }
  return hasBootstrapJs && hasWasm && hasStdlibOrLock;
}

async function defaultInspectOfflineCaches(): Promise<OfflineCacheAudit> {
  const shellHtmlPaths: string[] = [];
  let currentShellCached = false;
  let pyodideCoreComplete = false;

  if (typeof caches === "undefined") {
    return { shellHtmlPaths, currentShellCached, pyodideCoreComplete };
  }

  try {
    if (await caches.has(SHELL_CACHE_NAME)) {
      const shellCache = await caches.open(SHELL_CACHE_NAME);
      const keys = await shellCache.keys();
      for (const req of keys) {
        try {
          shellHtmlPaths.push(new URL(req.url).pathname);
        } catch {
          // Ignore malformed cache key
        }
      }
    }
    const currentPath = typeof location !== "undefined" ? location.pathname : undefined;
    if (currentPath) {
      currentShellCached =
        shellHtmlPaths.includes(currentPath) ||
        (currentPath.endsWith("/") && shellHtmlPaths.includes(`${currentPath}index.html`));
    } else {
      currentShellCached = shellHtmlPaths.length > 0;
    }
  } catch {
    // Ignore CacheStorage probe errors
  }

  try {
    const names = await caches.keys();
    const pyBuckets = names.filter((n) => n.startsWith(PYODIDE_RUNTIME_CACHE_PREFIX));
    for (const bucket of pyBuckets) {
      const c = await caches.open(bucket);
      const reqs = await c.keys();
      if (hasCompletePyodideCoreFiles(reqs.map((r) => r.url))) {
        pyodideCoreComplete = true;
        break;
      }
    }
  } catch {
    // Ignore CacheStorage probe errors
  }

  return { shellHtmlPaths, currentShellCached, pyodideCoreComplete };
}

export async function inspectOfflineReadiness(
  deps: OfflineReadinessDeps,
): Promise<OfflineReadinessReport> {
  const [summary, savedArchives, cacheAudit] = await Promise.all([
    deps.getSummary ? deps.getSummary() : getStorageSummary(deps.repository, deps.opfs, deps.activeCache),
    deps.listSavedArchives ? deps.listSavedArchives() : defaultListSavedArchives(),
    deps.inspectCaches ? deps.inspectCaches() : defaultInspectOfflineCaches(),
  ]);

  const swControlled = (deps.hasServiceWorkerController ?? defaultHasSwController)();
  const online = (deps.isOnline ?? defaultIsOnline)();

  // 1. App shell / Service Worker + cached launch HTML + hashed assets
  const hasShellHtml = cacheAudit.currentShellCached;
  const hasAssets = summary.assetCacheEntries > 0;
  const appShellStatus: OfflineCheckStatus =
    swControlled && hasShellHtml && hasAssets
      ? "ready"
      : swControlled || hasShellHtml || hasAssets
        ? "partial"
        : "missing";
  const appShellDetail =
    appShellStatus === "ready"
      ? `Service Worker active · ${cacheAudit.shellHtmlPaths.length} launch HTML + ${summary.assetCacheEntries} shell asset(s) (${formatSize(summary.assetCacheBytes)})`
      : swControlled
        ? hasShellHtml
          ? "Service Worker + launch HTML cached · shell JS/WASM assets still warming"
          : `Service Worker active (${summary.assetCacheEntries} asset(s)) · reload once while online to cache launch HTML for offline reopen`
        : hasAssets || hasShellHtml
          ? `${summary.assetCacheEntries} cached asset(s) · reload once to activate Service Worker`
          : "No Service Worker, launch HTML, or cached app shell assets yet";

  // 2. Pyodide runtime cache (requires bootstrap JS + pyodide.asm.wasm + stdlib/lock)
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
        ? `Core runtime verified (${summary.pyodideCacheEntries} file(s), ${formatSize(summary.pyodideCacheBytes)}${pyodideUnknown})`
        : summary.pyodideCacheEntries > 0
          ? `${summary.pyodideCacheEntries} partial file(s) cached — run a Python (Pyodide) cell once while online to complete core runtime`
          : "Not cached yet — open any Python (Pyodide) notebook once while online to cache locally";

  // 3. Built-in Tutorials 1–12 in non-mounted /data memory
  const tutDir = resolveMemoryTutorialsDir(deps.workspace);
  let tutorialsInstalled = 0;
  for (const t of TUTORIALS) {
    if (deps.workspace.memory.stat(`/${tutDir}/${t.filename}`)) {
      tutorialsInstalled += 1;
    }
  }
  const tutorialsTotal = TUTORIALS.length;
  const tutorialsStatus: OfflineCheckStatus =
    tutorialsInstalled === tutorialsTotal
      ? "ready"
      : tutorialsInstalled > 0
        ? "partial"
        : "missing";
  const tutorialsDetail =
    tutorialsInstalled === tutorialsTotal
      ? `All ${tutorialsTotal} tutorials installed in /data/${tutDir}/`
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

  // 5. Browser-Local AI / ML ONNX cache (optional)
  const mlStatus: OfflineCheckStatus = summary.mlCacheEntries > 0 ? "ready" : "missing";
  const mlUnknown =
    summary.mlCacheUnknownSizeEntries > 0 ? ` (+${summary.mlCacheUnknownSizeEntries} unsized)` : "";
  const mlDetail =
    summary.mlCacheError
      ? `Cache probe error: ${summary.mlCacheError}`
      : summary.mlCacheEntries > 0
        ? `${summary.mlCacheEntries} cached model file(s) (${formatSize(summary.mlCacheBytes)}${mlUnknown})`
        : "Optional — weights cache locally on first Neurodesk Local AI or lmLite run";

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
      bytes: summary.mlCacheBytes,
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
