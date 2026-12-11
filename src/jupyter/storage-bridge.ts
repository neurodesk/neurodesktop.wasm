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
import { outputPathFor } from "../storage/mount-paths.ts";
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

export async function clearLocalAiCache(ctx: StorageBridgeContext): Promise<BridgeStorageSummary> {
  const { clearLocalAiModelCache } = await import("../storage/offline-readiness.ts");
  await clearLocalAiModelCache();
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

const inFlightBrainMaskOutputs = new WeakMap<Workspace, Set<string>>();

function getInFlightBrainMaskSet(workspace: Workspace): Set<string> {
  let set = inFlightBrainMaskOutputs.get(workspace);
  if (!set) {
    set = new Set<string>();
    inFlightBrainMaskOutputs.set(workspace, set);
  }
  return set;
}

function resolveMemoryDerivativesRoot(workspace: Workspace): string {
  if (!workspace.mountedRootFor?.("derivatives")) return "derivatives";
  for (let i = 1; i < 64; i++) {
    const candidate = `neurodesk-derivatives-${i}`;
    if (!workspace.mountedRootFor?.(candidate)) return candidate;
  }
  return "neurodesk-derivatives";
}

function normalizeBrainMaskPath(raw: string, label: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  const parts: string[] = [];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === ".." || seg.includes("\0")) {
      throw new Error(`Invalid ${label} path: ${raw}`);
    }
    parts.push(seg);
  }
  const normalized = parts.join("/");
  if (!normalized) {
    throw new Error(`Invalid ${label} path: ${raw}`);
  }
  return normalized;
}

export async function runBrainMask(
  ctx: StorageBridgeContext,
  inputPath: string,
  outputPath?: string,
): Promise<{
  maskPath: string;
  threshold: number;
  brainVoxels: number;
  holesFilled: number;
  brainVolumeMl: number;
  bytes: number;
  geometryPreservedFromRawHeader: boolean;
}> {
  if (ctx.opfs.isReadOnly()) {
    throw new Error("Tab is read-only — reload to acquire the /data OPFS write lock before saving a brain mask.");
  }
  const cleanIn = normalizeBrainMaskPath(inputPath, "input");
  const explicitOut =
    outputPath && outputPath.trim() ? normalizeBrainMaskPath(outputPath, "destination") : undefined;

  const inFlight = getInFlightBrainMaskSet(ctx.workspace);
  let reservedPath: string | undefined;

  if (explicitOut) {
    if (explicitOut === cleanIn) {
      throw new Error(`Destination path cannot overwrite the input volume: /data/${explicitOut}`);
    }
    if (!/\.nii(\.gz)?$/i.test(explicitOut)) {
      throw new Error(`Destination path must end with .nii or .nii.gz: /data/${explicitOut}`);
    }
    const mountedRoot = ctx.workspace.mountedRootFor?.(explicitOut);
    if (mountedRoot || ctx.workspace.isReadOnly(explicitOut)) {
      const baseName = explicitOut.split("/").pop() ?? "brainmask.nii.gz";
      const safeDir = resolveMemoryDerivativesRoot(ctx.workspace);
      throw new Error(
        `Refusing to write brain mask into mounted host folder "${mountedRoot ?? explicitOut.split("/")[0]}" — save into in-memory /data (e.g. /data/${safeDir}/${baseName}) instead.`,
      );
    }
    if (inFlight.has(explicitOut)) {
      throw new Error(`Destination file is already being written by another brain mask job: /data/${explicitOut}`);
    }
    inFlight.add(explicitOut);
    reservedPath = explicitOut;
  }

  try {
    if (explicitOut && (await ctx.workspace.exists(explicitOut))) {
      throw new Error(`Destination file already exists (refusing to overwrite): /data/${explicitOut}`);
    }
    const raw = await ctx.workspace.read(cleanIn);
    if (!raw) throw new Error(`Volume not found in /data: ${cleanIn}`);

    const wantGzip = explicitOut ? !/\.nii$/i.test(explicitOut) : true;
    const { computeBrainMaskNiftiBytes } = await import("../niivue/brain-mask.ts");
    const { bytes, gzipped, result, geometryPreservedFromRawHeader } = await computeBrainMaskNiftiBytes(raw, {
      gzip: wantGzip,
    });
    const ext = gzipped ? ".nii.gz" : ".nii";

    let maskPath: string;
    if (explicitOut) {
      if (!gzipped && /\.nii\.gz$/i.test(explicitOut)) {
        throw new Error(
          `Cannot write gzipped .nii.gz output because browser CompressionStream is unavailable; use a .nii path instead.`,
        );
      }
      maskPath = explicitOut;
    } else {
      // Generated brain masks ALWAYS save into non-mounted in-memory `/data` so commits are
      // synchronously atomic (`commitStagedMemoryFiles(..., { existed: false })`) and never mutate mounted host folders.
      const inputMounted = Boolean(ctx.workspace.mountedRootFor?.(cleanIn));
      const baseDest = inputMounted
        ? `${resolveMemoryDerivativesRoot(ctx.workspace)}/${cleanIn.split("/").pop() ?? "volume.nii.gz"}`
        : outputPathFor(ctx.workspace, cleanIn).path;
      const slash = baseDest.lastIndexOf("/");
      let dir = slash >= 0 ? baseDest.slice(0, slash) : resolveMemoryDerivativesRoot(ctx.workspace);
      if (ctx.workspace.mountedRootFor?.(dir)) {
        dir = resolveMemoryDerivativesRoot(ctx.workspace);
      }
      const baseName = slash >= 0 ? baseDest.slice(slash + 1) : baseDest;
      const stem = baseName.replace(/\.nii(\.gz)?$/i, "") || "volume";
      let candidate = "";
      for (let attempt = 0; attempt < 64; attempt++) {
        const suffix = attempt === 0 ? "" : `_${attempt + 1}`;
        const rawDest = await ctx.workspace.unique(dir, `${stem}_brainmask${suffix}${ext}`);
        if (!ctx.workspace.mountedRootFor?.(rawDest) && !inFlight.has(rawDest)) {
          inFlight.add(rawDest);
          reservedPath = rawDest;
          candidate = rawDest;
          break;
        }
      }
      if (!candidate) {
        throw new Error("Could not allocate a unique in-memory output path for brain mask.");
      }
      maskPath = candidate;
    }

    if (ctx.opfs.isReadOnly()) {
      throw new Error("Tab is read-only — reload to acquire the /data OPFS write lock before saving a brain mask.");
    }
    const liveMountedRoot = ctx.workspace.mountedRootFor?.(maskPath);
    if (liveMountedRoot || ctx.workspace.isReadOnly(maskPath)) {
      throw new Error(
        `Refusing to write brain mask into mounted host folder "${liveMountedRoot ?? maskPath.split("/")[0]}".`,
      );
    }

    try {
      ctx.workspace.commitStagedMemoryFiles(
        new Map([[maskPath, bytes]]),
        new Map([[maskPath, { existed: false }]]),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/file created|created concurrently|already exists/i.test(msg)) {
        throw new Error(`Destination file already exists (refusing to overwrite): /data/${maskPath}`);
      }
      throw err;
    }

    const now = Date.now();
    ctx.dirMtimes.delete(maskPath);
    const parentSlash = maskPath.lastIndexOf("/");
    ctx.dirMtimes.stable(parentSlash > 0 ? maskPath.slice(0, parentSlash) : "", now);
    ctx.dirMtimes.stable("", now);

    return {
      maskPath,
      threshold: result.threshold,
      brainVoxels: result.brainVoxels,
      holesFilled: result.holesFilled,
      brainVolumeMl: result.brainVolumeMl,
      bytes: bytes.byteLength,
      geometryPreservedFromRawHeader,
    };
  } finally {
    if (reservedPath) inFlight.delete(reservedPath);
  }
}
