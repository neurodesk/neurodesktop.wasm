import type {
  BridgeArchiveSaveProgress,
  BridgeBudgetResult,
  BridgeCacheBudgetPreset,
  BridgeContainerSourceMode,
  BridgeNiimathQuickOpId,
  BridgeNiimathQuickOpResult,
  BridgePruneResult,
  BridgeRemoveArchiveResult,
  BridgeSavedArchive,
  BridgeStorageSummary,
  BridgeWorkspaceUsageSummary,
} from "../../jupyter/src/bridge.ts";
import type { ArchiveLibrary } from "../archives/library.ts";
import type { StorageBridgeContext } from "./storage-bridge.ts";

const loadStorageBridge = () => import("./storage-bridge.ts");

export interface JupyterStorageSliceDeps {
  ctx: StorageBridgeContext;
  peekArchiveLibrary: () => ArchiveLibrary | undefined;
  trackBusyPath: (path: string) => () => void;
}

/**
 * Storage, OPFS, cache, archive, diagnostics, and niimath quick-op slice of `NeurodeskBridge`.
 * Hoists a single dynamic loader for `./storage-bridge.ts` to keep `jupyter.html`'s static
 * entry chunk lean while preserving synchronous archive cancellation and lock checks.
 */
export function createJupyterStorageSlice(deps: JupyterStorageSliceDeps) {
  const { ctx, peekArchiveLibrary, trackBusyPath } = deps;
  return {
    async diagnostics() {
      return (await loadStorageBridge()).runDiagnostics(ctx);
    },

    async offlineReadiness() {
      return (await loadStorageBridge()).offlineReadiness(ctx);
    },

    async prepareOfflineWorkspace() {
      return (await loadStorageBridge()).prepareOfflineWorkspace(ctx);
    },

    async cacheJupyterShell(onProgress?: (done: number, total: number) => void) {
      return (await loadStorageBridge()).cacheJupyterShell(ctx, onProgress);
    },

    async clearJupyterShellCache() {
      return (await loadStorageBridge()).clearJupyterShellCache(ctx);
    },

    async cacheHostAppShells(onProgress?: (done: number, total: number) => void) {
      return (await loadStorageBridge()).cacheHostShells(ctx, onProgress);
    },

    async clearHostAppShellsCache() {
      return (await loadStorageBridge()).clearHostShellsCache(ctx);
    },

    async cacheLocalAiRuntime(onProgress?: (done: number, total: number, fileName?: string) => void) {
      return (await loadStorageBridge()).cacheLocalAiRuntime(ctx, onProgress);
    },

    async clearLocalAiRuntimeCache() {
      return (await loadStorageBridge()).clearLocalAiRuntimeCacheBridge(ctx);
    },

    async runBrainMask(inputPath: string, outputPath?: string) {
      const releaseBusy = trackBusyPath(inputPath);
      try {
        return await (await loadStorageBridge()).runBrainMask(ctx, inputPath, outputPath);
      } finally {
        releaseBusy();
      }
    },

    async runAtlasVolumetry(options: { volumePath: string; labelPath: string; lutPath?: string; frame?: number }) {
      const relVol = trackBusyPath(options.volumePath);
      const relLab = trackBusyPath(options.labelPath);
      try {
        return await (await loadStorageBridge()).runAtlasVolumetry(ctx, options);
      } finally {
        relVol();
        relLab();
      }
    },

    async runVolumeMath(options: {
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
    }) {
      const relIn = trackBusyPath(options.inputPath);
      const relSecond = options.secondPath ? trackBusyPath(options.secondPath) : () => {};
      try {
        return await (await loadStorageBridge()).runVolumeMath(ctx, options);
      } finally {
        relIn();
        relSecond();
      }
    },

    async storageInfo(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).storageInfo(ctx);
    },

    async probeOpfsLockStatus(): Promise<{ opfsState: BridgeStorageSummary["opfsState"]; writerLockAvailable: boolean }> {
      const writerLockAvailable = ctx.opfs.state() === "readonly"
        ? await ctx.opfs.probeWriterLockAvailable()
        : false;
      return { opfsState: ctx.opfs.state(), writerLockAvailable };
    },

    async workspaceUsage(): Promise<BridgeWorkspaceUsageSummary> {
      return (await loadStorageBridge()).workspaceUsage(ctx);
    },

    async deleteWorkspaceEntry(
      path: string,
      expectedBytes: number,
      expectedMtimeMs: number,
    ): Promise<{ deleted: boolean; path: string; freedBytes: number }> {
      return (await loadStorageBridge()).deleteWorkspaceEntry(ctx, path, expectedBytes, expectedMtimeMs);
    },

    async runNiimathQuickOp(
      srcPath: string,
      op: BridgeNiimathQuickOpId,
    ): Promise<BridgeNiimathQuickOpResult> {
      const { runNiimathQuickOp } = await import("./niimath-ops.ts");
      const releaseBusy = trackBusyPath(srcPath);
      try {
        return await runNiimathQuickOp(ctx.workspace, srcPath, op, {
          isReadonlyTab: ctx.opfs.isReadOnly(),
        });
      } finally {
        releaseBusy();
      }
    },

    async setPersistData(enabled: boolean): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).setPersistData(ctx, enabled);
    },

    async flushPersistData(): Promise<void> {
      const res = await ctx.opfs.flushNow();
      if (!res.ok) {
        throw new Error(res.error || "Failed to flush /data changes to OPFS.");
      }
    },

    async clearOpfsData(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearOpfsData(ctx);
    },

    async clearCvmfsCache(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearCvmfsCache(ctx);
    },

    async clearArchiveRanges(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearArchiveRanges(ctx);
    },

    async clearMlCache(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearMlCache(ctx);
    },

    async clearLocalAiCache(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearLocalAiCache(ctx);
    },

    async clearPyodideCache(): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).clearPyodideCache(ctx);
    },

    async setCvmfsBudget(preset: BridgeCacheBudgetPreset): Promise<BridgeBudgetResult> {
      return (await loadStorageBridge()).setCvmfsBudget(ctx, preset);
    },

    async setContainerSource(mode: BridgeContainerSourceMode): Promise<BridgeStorageSummary> {
      return (await loadStorageBridge()).setContainerSource(ctx, mode);
    },

    async pruneCvmfsCache(): Promise<BridgePruneResult> {
      return (await loadStorageBridge()).pruneCvmfsCache(ctx);
    },

    async listSavedArchives(): Promise<BridgeSavedArchive[]> {
      return (await loadStorageBridge()).listSavedArchives(ctx);
    },

    async saveArchive(
      build: string,
      onProgress?: (event: BridgeArchiveSaveProgress) => void,
    ): Promise<{ build: string; size: number }> {
      return (await loadStorageBridge()).saveArchive(ctx, build, onProgress);
    },

    cancelArchiveSave(build: string): boolean {
      return peekArchiveLibrary()?.cancelSave(build) ?? false;
    },

    async removeArchive(build: string): Promise<BridgeRemoveArchiveResult> {
      return (await loadStorageBridge()).removeArchive(ctx, build);
    },

    canDeleteArchives(): boolean {
      return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
    },
  };
}
