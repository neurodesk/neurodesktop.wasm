import type {
  BridgeArchiveSaveProgress,
  BridgeBudgetResult,
  BridgeCacheBudgetPreset,
  BridgeContainerSourceMode,
  BridgePruneResult,
  BridgeRemoveArchiveResult,
  BridgeSavedArchive,
  BridgeStorageSummary,
  BridgeWorkspaceUsageSummary,
} from "../../jupyter/src/bridge.ts";
import { formatSize, type Workspace } from "../app/files.ts";
import type { ArchiveLibrary } from "../archives/library.ts";
import { clearArchiveRangeCache } from "../archives/ranges.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import { setCvmfsBudgetPreset, type DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import { setContainerSourceMode, type OpfsPersistence } from "../storage/opfs.ts";
import {
  clearCvmfsDiskCache,
  clearMlModelCache,
  clearPyodideRuntimeCache,
  getStorageSummary,
  pruneCvmfsDiskCache,
} from "../storage/storage-summary.ts";
import type { DirMtimeCache } from "./dir-mtimes.ts";

export interface StorageBridgeContext {
  workspace: Workspace;
  opfs: OpfsPersistence;
  dirMtimes: DirMtimeCache;
  getActiveDiskCache: () => DiskCache | undefined;
  getRunningRuntime: () => ContainerRuntime | undefined;
  getActiveBusyPaths: () => Set<string>;
  getArchiveLibrary: () => Promise<ArchiveLibrary>;
  syncPersistUi: () => void;
  errorText: (error: unknown) => string;
}

export async function runDiagnostics(ctx: StorageBridgeContext) {
  const { buildSanitizedDiagnosticsReport, formatDiagnosticsLines, probeWebGpuMainThread } = await import(
    "../diagnostics.ts"
  );
  const [storage, webgpu] = await Promise.all([
    getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache()),
    probeWebGpuMainThread(),
  ]);
  const run = ctx.getRunningRuntime();
  const cvmfs = run
    ? {
        initialized: true,
        mode: run.cvmfs.mode,
        repository,
        revision: run.cvmfs.snapshot.revision,
        rootCatalog: run.cvmfs.snapshot.rootCatalog,
        mirror: run.cvmfs.mirror,
        laggingMirrors: run.cvmfs.laggingMirrors.map((m) => ({ mirror: m.mirror, revision: m.revision })),
      }
    : {
        initialized: false,
        mode: "not-initialized" as const,
        repository,
        laggingMirrors: [],
      };
  const report = buildSanitizedDiagnosticsReport({
    view: "jupyter",
    appVersion: "1.0.0",
    webgpu,
    cvmfs,
    storage,
  });
  return {
    appVersion: report.appVersion,
    crossOriginIsolated: report.crossOriginIsolated,
    sharedArrayBuffer: report.sharedArrayBuffer,
    hardwareConcurrency: report.hardwareConcurrency ?? undefined,
    opfsState: storage.opfsState,
    persistEnabled: report.persistEnabled,
    storagePersisted: report.storagePersisted ?? undefined,
    cvmfs: {
      initialized: report.cvmfs.initialized,
      mode: report.cvmfs.mode,
      repository: report.cvmfs.repository,
      revision: report.cvmfs.revision ?? undefined,
      rootCatalog: report.cvmfs.rootCatalog ?? undefined,
      mirror: report.cvmfs.mirror ?? undefined,
      laggingMirrors: report.cvmfs.laggingMirrors,
    },
    storage,
    report: report as unknown as Record<string, unknown>,
    formattedLines: formatDiagnosticsLines(report, webgpu.detail),
  };
}

export async function storageInfo(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function workspaceUsage(ctx: StorageBridgeContext): Promise<BridgeWorkspaceUsageSummary> {
  const { inspectWorkspaceUsage } = await import("../storage/workspace-usage.ts");
  return inspectWorkspaceUsage(ctx.workspace, {
    isReadonlyTab: ctx.opfs.isReadOnly(),
    busyPaths: ctx.getActiveBusyPaths(),
  });
}

export async function deleteWorkspaceEntry(
  ctx: StorageBridgeContext,
  path: string,
  expectedBytes: number,
  expectedMtimeMs: number,
): Promise<{ deleted: boolean; path: string; freedBytes: number }> {
  const { deleteWorkspaceEntrySafe } = await import("../storage/workspace-usage.ts");
  const res = await deleteWorkspaceEntrySafe(ctx.workspace, {
    path,
    expectedBytes,
    expectedMtimeMs,
    isReadonlyTab: ctx.opfs.isReadOnly(),
    busyPaths: ctx.getActiveBusyPaths(),
  });
  ctx.dirMtimes.delete(res.path);
  return res;
}

export async function setPersistData(ctx: StorageBridgeContext, enabled: boolean): Promise<BridgeStorageSummary> {
  if (enabled) {
    await ctx.opfs.enableAndSync();
  } else {
    await ctx.opfs.disable();
  }
  ctx.syncPersistUi();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function clearOpfsData(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  await ctx.opfs.clearStored();
  ctx.syncPersistUi();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function clearCvmfsCache(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  await clearCvmfsDiskCache(repository, ctx.getActiveDiskCache());
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function clearArchiveRanges(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  await clearArchiveRangeCache();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function clearMlCache(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  await clearMlModelCache();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function clearPyodideCache(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  await clearPyodideRuntimeCache();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function setCvmfsBudget(
  ctx: StorageBridgeContext,
  preset: BridgeCacheBudgetPreset,
): Promise<BridgeBudgetResult> {
  if (preset !== "auto" && preset !== "1g" && preset !== "4g" && preset !== "unlimited") {
    throw new Error(`Invalid CVMFS budget preset: ${String(preset)}`);
  }
  setCvmfsBudgetPreset(preset);
  let pruneNote = "Budget saved.";
  if (preset === "unlimited") {
    pruneNote = "Budget saved: unlimited.";
  } else {
    try {
      const res = await pruneCvmfsDiskCache(repository, ctx.getActiveDiskCache());
      pruneNote = res.evictedCount > 0
        ? `Budget saved. Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
        : "Budget saved. Cache is within budget.";
    } catch (err) {
      pruneNote = `Budget saved, but immediate prune failed: ${ctx.errorText(err)}`;
    }
  }
  const summary = await getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
  return { summary, pruneNote };
}

export async function setContainerSource(
  ctx: StorageBridgeContext,
  mode: BridgeContainerSourceMode,
): Promise<BridgeStorageSummary> {
  if (mode !== "cvmfs" && mode !== "auto") {
    throw new Error(`Invalid container source mode: ${String(mode)}`);
  }
  setContainerSourceMode(mode);
  ctx.getRunningRuntime()?.setContainerSource(mode);
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function pruneCvmfsCache(ctx: StorageBridgeContext): Promise<BridgePruneResult> {
  const res = await pruneCvmfsDiskCache(repository, ctx.getActiveDiskCache());
  const summary = await getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
  return {
    evictedCount: res.evictedCount,
    evictedBytes: res.evictedBytes,
    summary,
  };
}

export async function listSavedArchives(ctx: StorageBridgeContext): Promise<BridgeSavedArchive[]> {
  const lib = await ctx.getArchiveLibrary();
  return lib.listSaved();
}

export async function saveArchive(
  ctx: StorageBridgeContext,
  build: string,
  onProgress?: (event: BridgeArchiveSaveProgress) => void,
): Promise<{ build: string; size: number }> {
  const lib = await ctx.getArchiveLibrary();
  const res = await lib.saveBuild(build, onProgress);
  void ctx.getRunningRuntime()?.warmOfflineBuild(build).catch(() => {});
  return res;
}

export async function removeArchive(
  ctx: StorageBridgeContext,
  build: string,
): Promise<BridgeRemoveArchiveResult> {
  const lib = await ctx.getArchiveLibrary();
  return lib.removeBuild(build);
}

export async function offlineReadiness(ctx: StorageBridgeContext) {
  const { inspectOfflineReadiness } = await import("../storage/offline-readiness.ts");
  return inspectOfflineReadiness({
    workspace: ctx.workspace,
    opfs: ctx.opfs,
    repository,
    activeCache: ctx.getActiveDiskCache(),
    listSavedArchives: () => ctx.getArchiveLibrary().then((lib) => lib.listSaved()).catch(() => []),
  });
}

export async function prepareOfflineWorkspace(ctx: StorageBridgeContext) {
  const { prepareOfflineWorkspace: prepare } = await import("../storage/offline-readiness.ts");
  const res = await prepare({
    workspace: ctx.workspace,
    opfs: ctx.opfs,
    repository,
    activeCache: ctx.getActiveDiskCache(),
    listSavedArchives: () => ctx.getArchiveLibrary().then((lib) => lib.listSaved()).catch(() => []),
  });
  const touchedDirs = new Set<string>([""]);
  const now = Date.now();
  for (const p of res.installedPaths) {
    ctx.dirMtimes.delete(p);
    const slash = p.lastIndexOf("/");
    if (slash > 0) touchedDirs.add(p.slice(0, slash));
  }
  for (const dir of touchedDirs) {
    ctx.dirMtimes.stable(dir, now);
  }
  return res;
}
