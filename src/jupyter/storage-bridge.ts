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
import { outputPathFor, resolveMemoryDerivativesRoot } from "../storage/mount-paths.ts";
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
  const { clearLocalAiModelCache, clearLocalAiRuntimeCache } = await import("../storage/offline-readiness.ts");
  await clearLocalAiModelCache();
  await clearLocalAiRuntimeCache();
  return getStorageSummary(repository, ctx.opfs, ctx.getActiveDiskCache());
}

export async function cacheLocalAiRuntime(
  ctx: StorageBridgeContext,
  onProgress?: (done: number, total: number, fileName?: string) => void,
) {
  const { cacheLocalAiRuntime: cacheRt } = await import("../storage/offline-readiness.ts");
  const res = await cacheRt({ onProgress });
  const report = await offlineReadiness(ctx);
  return { ...res, report };
}

export async function clearLocalAiRuntimeCacheBridge(ctx: StorageBridgeContext) {
  const { clearLocalAiRuntimeCache } = await import("../storage/offline-readiness.ts");
  const cleared = await clearLocalAiRuntimeCache();
  const report = await offlineReadiness(ctx);
  return { cleared, report };
}

export async function cacheHostShells(
  ctx: StorageBridgeContext,
  onProgress?: (done: number, total: number) => void,
) {
  const { cacheHostAppShells } = await import("../storage/offline-readiness.ts");
  const res = await cacheHostAppShells({ onProgress });
  const report = await offlineReadiness(ctx);
  return { ...res, report };
}

export async function clearHostShellsCache(ctx: StorageBridgeContext) {
  const { clearHostAppShellsCache } = await import("../storage/offline-readiness.ts");
  const cleared = await clearHostAppShellsCache();
  const report = await offlineReadiness(ctx);
  return { cleared, report };
}

export async function cacheJupyterShell(
  ctx: StorageBridgeContext,
  onProgress?: (done: number, total: number) => void,
) {
  const { cacheJupyterLiteShell } = await import("../storage/offline-readiness.ts");
  const res = await cacheJupyterLiteShell({ onProgress });
  const report = await offlineReadiness(ctx);
  return { ...res, report };
}

export async function clearJupyterShellCache(ctx: StorageBridgeContext) {
  const { clearJupyterLiteShellCache } = await import("../storage/offline-readiness.ts");
  const cleared = await clearJupyterLiteShellCache();
  const report = await offlineReadiness(ctx);
  return { cleared, report };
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
  // Capture mount status BEFORE any await so unmounting mid-read cannot bypass derivatives/
  // redirection and create an in-memory directory colliding with the original mount name.
  const inputWasMounted = Boolean(ctx.workspace.mountedRootFor?.(cleanIn));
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
      const safeDir = resolveMemoryDerivativesRoot(ctx.workspace);
      throw new Error(
        `Refusing to write brain mask into mounted host folder "${mountedRoot ?? explicitOut.split("/")[0]}" — save into in-memory /data (e.g. /data/${safeDir}/${explicitOut}) instead.`,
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
      // Preserve the full `<mount>/<subpath>` dataset structure under `derivatives/` to match `outputPathFor` & BIDS layout.
      const inputMounted = inputWasMounted || Boolean(ctx.workspace.mountedRootFor?.(cleanIn));
      const baseDest = inputMounted
        ? `${resolveMemoryDerivativesRoot(ctx.workspace)}/${cleanIn}`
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

export async function runAtlasVolumetry(
  ctx: StorageBridgeContext,
  options: {
    volumePath: string;
    labelPath: string;
    lutPath?: string;
    frame?: number;
  },
) {
  const cleanVol = normalizeBrainMaskPath(options.volumePath, "volume");
  const cleanLabel = normalizeBrainMaskPath(options.labelPath, "label");
  const cleanLut = options.lutPath && options.lutPath.trim()
    ? normalizeBrainMaskPath(options.lutPath, "LUT")
    : undefined;

  const [volBytes, labelBytes] = await Promise.all([
    ctx.workspace.read(cleanVol),
    ctx.workspace.read(cleanLabel),
  ]);
  if (!volBytes) throw new Error(`Volume not found in /data: ${cleanVol}`);
  if (!labelBytes) throw new Error(`Label/atlas volume not found in /data: ${cleanLabel}`);

  let lutText: string | undefined;
  let resolvedLutPath: string | undefined;
  if (cleanLut) {
    const rawLut = await ctx.workspace.read(cleanLut);
    if (!rawLut) throw new Error(`LUT file not found in /data: ${cleanLut}`);
    lutText = new TextDecoder("utf-8").decode(rawLut);
    resolvedLutPath = cleanLut;
  } else {
    // Auto-discover BIDS sibling *_dseg.tsv / .lut / .txt beside the label volume if present.
    const stem = cleanLabel.replace(/\.nii(\.gz)?$/i, "");
    for (const cand of [`${stem}.tsv`, `${stem}.lut`, `${stem}.txt`]) {
      const rawLut = await ctx.workspace.read(cand).catch(() => undefined);
      if (rawLut && rawLut.byteLength > 0 && rawLut.byteLength <= 2 * 1024 * 1024) {
        lutText = new TextDecoder("utf-8").decode(rawLut);
        resolvedLutPath = cand;
        break;
      }
    }
  }

  const { computeVolumetryFromNiftiBytes, formatVolumetryTsv } = await import("../niivue/volumetry.ts");
  const result = await computeVolumetryFromNiftiBytes(volBytes, labelBytes, {
    labelPath: cleanLabel,
    lutText,
    frame: options.frame,
  });
  return {
    volumePath: cleanVol,
    labelPath: cleanLabel,
    lutPath: resolvedLutPath,
    result,
    tsv: formatVolumetryTsv(result),
  };
}

export async function runVolumeMath(
  ctx: StorageBridgeContext,
  options: {
    op: string;
    inputPath: string;
    secondPath?: string;
    outputPath?: string;
    radius?: number;
    minThreshold?: number;
    maxThreshold?: number;
    maskNonZero?: boolean;
    frame?: number;
    signal?: AbortSignal;
  },
) {
  const checkCancelled = () => {
    if (options.signal?.aborted) {
      throw new DOMException("Volume math operation aborted.", "AbortError");
    }
  };
  checkCancelled();
  if (ctx.opfs.isReadOnly()) {
    throw new Error("Tab is read-only — reload to acquire the /data OPFS write lock before saving volume math output.");
  }
  const { computeVolumeMathNiftiBytes, DUAL_VOLUME_MATH_OPS, isVolumeMathOp } = await import(
    "../niivue/volume-math.ts"
  );
  if (!isVolumeMathOp(options.op)) {
    throw new Error(
      `Unsupported volume math op "${String(options.op)}". Expected one of: threshold, binarize, erode, dilate, intersect, union, subtract, apply-mask, zscore, minmax.`,
    );
  }
  const cleanIn = normalizeBrainMaskPath(options.inputPath, "input");
  const cleanSecond =
    options.secondPath && options.secondPath.trim()
      ? normalizeBrainMaskPath(options.secondPath, "secondary input")
      : undefined;
  if (DUAL_VOLUME_MATH_OPS.has(options.op) && !cleanSecond) {
    throw new Error(`Volume math operation "${options.op}" requires a secondPath volume under /data.`);
  }

  // Capture mount status BEFORE any await so unmounting mid-read cannot bypass derivatives/ redirection.
  const inputWasMounted = Boolean(ctx.workspace.mountedRootFor?.(cleanIn));
  const explicitOut =
    options.outputPath && options.outputPath.trim()
      ? normalizeBrainMaskPath(options.outputPath, "destination")
      : undefined;

  const inFlight = getInFlightBrainMaskSet(ctx.workspace);
  let reservedPath: string | undefined;

  if (explicitOut) {
    if (explicitOut === cleanIn || (cleanSecond && explicitOut === cleanSecond)) {
      throw new Error(`Destination path cannot overwrite an input volume: /data/${explicitOut}`);
    }
    if (!/\.nii(\.gz)?$/i.test(explicitOut)) {
      throw new Error(`Destination path must end with .nii or .nii.gz: /data/${explicitOut}`);
    }
    const mountedRoot = ctx.workspace.mountedRootFor?.(explicitOut);
    if (mountedRoot || ctx.workspace.isReadOnly(explicitOut)) {
      const safeDir = resolveMemoryDerivativesRoot(ctx.workspace);
      throw new Error(
        `Refusing to write volume math output into mounted host folder "${mountedRoot ?? explicitOut.split("/")[0]}" — save into in-memory /data (e.g. /data/${safeDir}/${explicitOut}) instead.`,
      );
    }
    if (inFlight.has(explicitOut)) {
      throw new Error(`Destination file is already being written by another job: /data/${explicitOut}`);
    }
    inFlight.add(explicitOut);
    reservedPath = explicitOut;
  }

  try {
    if (explicitOut && (await ctx.workspace.exists(explicitOut))) {
      throw new Error(`Destination file already exists (refusing to overwrite): /data/${explicitOut}`);
    }
    const [primaryBytes, secondaryBytes] = await Promise.all([
      ctx.workspace.read(cleanIn),
      cleanSecond ? ctx.workspace.read(cleanSecond) : Promise.resolve(undefined),
    ]);
    checkCancelled();
    if (!primaryBytes) throw new Error(`Input volume not found in /data: ${cleanIn}`);
    if (cleanSecond && !secondaryBytes) {
      throw new Error(`Secondary volume not found in /data: ${cleanSecond}`);
    }

    const wantGzip = explicitOut ? !/\.nii$/i.test(explicitOut) : true;
    const computed = await computeVolumeMathNiftiBytes({
      op: options.op,
      primaryBytes,
      secondaryBytes,
      radius: options.radius,
      minThreshold: options.minThreshold,
      maxThreshold: options.maxThreshold,
      maskNonZero: options.maskNonZero,
      frame: options.frame,
      gzip: wantGzip,
      signal: options.signal,
    });
    checkCancelled();
    const ext = computed.gzipped ? ".nii.gz" : ".nii";

    let outPath: string;
    if (explicitOut) {
      if (!computed.gzipped && /\.nii\.gz$/i.test(explicitOut)) {
        throw new Error(
          "Cannot write gzipped .nii.gz output because browser CompressionStream is unavailable; use a .nii path instead.",
        );
      }
      outPath = explicitOut;
    } else {
      const inputMounted = inputWasMounted || Boolean(ctx.workspace.mountedRootFor?.(cleanIn));
      const baseDest = inputMounted
        ? `${resolveMemoryDerivativesRoot(ctx.workspace)}/${cleanIn}`
        : outputPathFor(ctx.workspace, cleanIn).path;
      const slash = baseDest.lastIndexOf("/");
      let dir = slash >= 0 ? baseDest.slice(0, slash) : resolveMemoryDerivativesRoot(ctx.workspace);
      if (ctx.workspace.mountedRootFor?.(dir)) {
        dir = resolveMemoryDerivativesRoot(ctx.workspace);
      }
      const baseName = slash >= 0 ? baseDest.slice(slash + 1) : baseDest;
      const stem = baseName.replace(/\.nii(\.gz)?$/i, "") || "volume";
      const opTag = options.op.replace(/[^a-z0-9]+/gi, "");
      let candidate = "";
      for (let attempt = 0; attempt < 64; attempt++) {
        const suffix = attempt === 0 ? "" : `_${attempt + 1}`;
        const rawDest = await ctx.workspace.unique(dir, `${stem}_${opTag}${suffix}${ext}`);
        if (!ctx.workspace.mountedRootFor?.(rawDest) && !inFlight.has(rawDest)) {
          inFlight.add(rawDest);
          reservedPath = rawDest;
          candidate = rawDest;
          break;
        }
      }
      if (!candidate) {
        throw new Error("Could not allocate a unique in-memory output path for volume math.");
      }
      outPath = candidate;
    }

    if (ctx.opfs.isReadOnly()) {
      throw new Error("Tab is read-only — reload to acquire the /data OPFS write lock before saving volume math output.");
    }
    const liveMountedRoot = ctx.workspace.mountedRootFor?.(outPath);
    if (liveMountedRoot || ctx.workspace.isReadOnly(outPath)) {
      throw new Error(
        `Refusing to write volume math output into mounted host folder "${liveMountedRoot ?? outPath.split("/")[0]}".`,
      );
    }
    // Re-check cancellation immediately before atomic commit so a cancelled tool call never writes to /data.
    checkCancelled();

    try {
      ctx.workspace.commitStagedMemoryFiles(
        new Map([[outPath, computed.bytes]]),
        new Map([[outPath, { existed: false }]]),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/file created|created concurrently|already exists/i.test(msg)) {
        throw new Error(`Destination file already exists (refusing to overwrite): /data/${outPath}`);
      }
      throw err;
    }

    const now = Date.now();
    ctx.dirMtimes.delete(outPath);
    const parentSlash = outPath.lastIndexOf("/");
    ctx.dirMtimes.stable(parentSlash > 0 ? outPath.slice(0, parentSlash) : "", now);
    ctx.dirMtimes.stable("", now);

    return {
      outputPath: outPath,
      op: computed.op,
      dims: computed.dims,
      voxelVolumeMm3: computed.voxelVolumeMm3,
      nonzeroVoxels: computed.nonzeroVoxels,
      nonzeroVolumeMl: computed.nonzeroVolumeMl,
      min: computed.min,
      max: computed.max,
      mean: computed.mean,
      std: computed.std,
      datatype: computed.datatype,
      bytes: computed.bytes.byteLength,
      geometryPreservedFromRawHeader: computed.geometryPreservedFromRawHeader,
    };
  } finally {
    if (reservedPath) inFlight.delete(reservedPath);
  }
}
