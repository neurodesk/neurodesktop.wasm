/**
 * Offline / Air-Gapped Workshop Readiness Inspector & Preparation Service.
 *
 * Inspects all five browser-local caching layers needed for offline neuroimaging
 * workshops (App Shell/Service Worker, Pyodide runtime, built-in Tutorials 1–12,
 * OPFS `.simg` containers + CVMFS objects, and Browser-Local AI/ML weights) and
 * provides non-destructive one-click workshop preparation.
 */
import { formatSize, type Workspace } from "../app/files.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { installTutorialNotebook, TUTORIALS } from "../jupyter/tutorials.ts";
import {
  getStorageSummary,
  type OpfsSummaryReader,
  type StorageSummary,
} from "./storage-summary.ts";

export interface OfflineSavedArchiveLike {
  build: string;
  complete: boolean;
  bytesOnDisk: number;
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

export async function inspectOfflineReadiness(
  deps: OfflineReadinessDeps,
): Promise<OfflineReadinessReport> {
  const [summary, savedArchives] = await Promise.all([
    deps.getSummary ? deps.getSummary() : getStorageSummary(deps.repository, deps.opfs, deps.activeCache),
    deps.listSavedArchives ? deps.listSavedArchives() : defaultListSavedArchives(),
  ]);

  const swControlled = (deps.hasServiceWorkerController ?? defaultHasSwController)();
  const online = (deps.isOnline ?? defaultIsOnline)();

  // 1. App shell / Service Worker cache
  const appShellStatus: OfflineCheckStatus =
    swControlled && summary.assetCacheEntries > 0
      ? "ready"
      : swControlled || summary.assetCacheEntries > 0
        ? "partial"
        : "missing";
  const appShellDetail =
    appShellStatus === "ready"
      ? `Service Worker active · ${summary.assetCacheEntries} cached shell asset(s) (${formatSize(summary.assetCacheBytes)})`
      : swControlled
        ? "Service Worker active · shell cache warming"
        : summary.assetCacheEntries > 0
          ? `${summary.assetCacheEntries} cached asset(s) (${formatSize(summary.assetCacheBytes)}) · reload once to activate Service Worker`
          : "No Service Worker or cached app shell assets yet";

  // 2. Pyodide runtime cache
  const pyodideStatus: OfflineCheckStatus = summary.pyodideCacheEntries > 0 ? "ready" : "missing";
  const pyodideUnknown =
    summary.pyodideCacheUnknownSizeEntries > 0
      ? ` (+${summary.pyodideCacheUnknownSizeEntries} unsized)`
      : "";
  const pyodideDetail =
    summary.pyodideCacheError
      ? `Cache probe error: ${summary.pyodideCacheError}`
      : summary.pyodideCacheEntries > 0
        ? `${summary.pyodideCacheEntries} cached file(s) (${formatSize(summary.pyodideCacheBytes)}${pyodideUnknown})`
        : "Not cached yet — open any Python (Pyodide) notebook once while online to cache locally";

  // 3. Built-in Tutorials 1–12 in /data
  const tutDir = deps.workspace.folders.has("tutorials") ? "neurodesk_tutorials" : "tutorials";
  let tutorialsInstalled = 0;
  for (const t of TUTORIALS) {
    if (await deps.workspace.exists(`${tutDir}/${t.filename}`)) {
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
 * - Installs any missing built-in tutorials (1–12) without overwriting existing files.
 * - Requests persistent browser storage (`navigator.storage.persist()`) when supported
 *   so caches are less likely to be evicted under disk pressure.
 */
export async function prepareOfflineWorkspace(
  deps: OfflineReadinessDeps,
): Promise<PrepareOfflineResult> {
  if (deps.opfs.isReadOnly()) {
    throw new Error("Tab is read-only — reload to take the /data OPFS write lock before preparing offline tutorials.");
  }

  const tutDir = deps.workspace.folders.has("tutorials") ? "neurodesk_tutorials" : "tutorials";
  const installedPaths: string[] = [];
  let skippedCount = 0;

  for (const spec of TUTORIALS) {
    const dest = `${tutDir}/${spec.filename}`;
    if (await deps.workspace.exists(dest)) {
      skippedCount += 1;
      continue;
    }
    const written = await installTutorialNotebook(deps.workspace, spec.id);
    installedPaths.push(written);
  }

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
