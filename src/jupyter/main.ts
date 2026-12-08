import type { Pty } from "unkernel";
import type {
  BridgeArchiveSaveProgress,
  BridgeBidsInspection,
  BridgeBidsListingItem,
  BridgeBidsSubsetDownloadRequest,
  BridgeBidsSubsetDownloadResult,
  BridgeBidsSubsetFilter,
  BridgeBidsSubsetPlan,
  BridgeBidsSubsetProgress,
  BridgeBudgetResult,
  BridgeCacheBudgetPreset,
  BridgeConnectorProgress,
  BridgeContainerSourceMode,
  BridgeCrosshairSyncMessage,
  BridgeDicomBidsCommitResult,
  BridgeDicomBidsImportConfig,
  BridgeDicomBidsPlan,
  BridgeDicomBidsScanResult,
  BridgeDicomResult,
  BridgeScannedDicomSeries,
  BridgeExecuteOptions,
  BridgeKernelHandle,
  BridgeNiimathQuickOpId,
  BridgeNiimathQuickOpResult,
  BridgeOpenNeuroDataset,
  BridgeOpenNeuroListing,
  BridgePendingPipeline,
  BridgePruneResult,
  BridgePublicS3Listing,
  BridgePublicS3Preset,
  BridgeRemoveArchiveResult,
  BridgeResolvedOutput,
  BridgeSavedArchive,
  BridgeStorageSummary,
  BridgeTerminalHandle,
  BridgeToolDescriptor,
  BridgeToolRunResult,
  BridgeTutorial,
  BridgeWorkspaceUsageSummary,
  BridgeZenodoListing,
  BridgeZenodoRecord,
  CatalogTool,
  ExportWorkspaceResult,
  NeurodeskBridge,
  WorkspaceEntry,
  WorkspaceStat,
} from "../../jupyter/src/bridge.ts";
import { formatSize, Workspace } from "../app/files.ts";
import type { ArchiveLibrary } from "../archives/library.ts";
import type { Values } from "../container/descriptor.ts";
import { guestUrl, serveGuest } from "../container/guest.ts";
import type { PythonKernel } from "../container/kernel.ts";
import type { ModuleInfo, ModuleSystem } from "../container/modules.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { ensureIsolation } from "../isolation.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { DirMtimeCache } from "./dir-mtimes.ts";
import { createWorkspaceBridge, normalizeBridgePath } from "./workspace-bridge.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import { repository } from "../repository.ts";
import { addViewSwitcher } from "../views.ts";
import { pickLocalDicomFiles } from "./dicom-picker.ts";
import { CURATED_S3_PRESETS } from "./s3-presets.ts";
import {
  isOpfsSupported,
  OpfsPersistence,
} from "../storage/opfs.ts";
import type { LoadedToolRuntime } from "./tool-runner.ts";
import type { JupyterDisplayHost } from "./display-host.ts";
import { installTutorialNotebook, TUTORIALS } from "./tutorials.ts";
import "./style.css";

installPreloadRecovery();

const DEFAULT_CONTAINER = "fsl";
const LOAD_CATALOG_VALUE = "__load_catalog__";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const headerLeft = $(".header-left");

const containerSelect = $<HTMLSelectElement>("#container-select");
const mountButton = $<HTMLButtonElement>("#mount-folder");
const exportButton = $<HTMLButtonElement>("#export-workspace");
const persistCheckbox = $<HTMLInputElement>("#persist-data");
const workspaceNoteEl = $("#workspace-note");
const trafficEl = $("#traffic");
const runtimeEl = $("#runtime");
const stopVmButton = $<HTMLButtonElement>("#stop-vm");
const stage = $("#stage");
const loadingEl = $("#loading");

const workspace = new Workspace(new LocalMemoryFs());
const opfs = new OpfsPersistence(workspace, {
  onError: (msg) => setRuntimeStatus(msg, "failed"),
  onStateChange: () => syncPersistUi(),
});
addViewSwitcher(headerLeft, "jupyter", $("h1"), {
  beforeNavigate: () => opfs.beforeNavigate(),
});
const dirMtimes = new DirMtimeCache();
const localMounts = new LazyLocalMounts({ workspace });
const workspaceBridge = createWorkspaceBridge({ workspace, dirMtimes, localMounts });
const activeBusyPaths = new Map<string, number>();

function trackBusyPath(rawPath: string): () => void {
  const clean = rawPath.replace(/^\/+|\/+$/g, "");
  if (!clean) return () => {};
  activeBusyPaths.set(clean, (activeBusyPaths.get(clean) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const prev = activeBusyPaths.get(clean) ?? 0;
    if (prev <= 1) activeBusyPaths.delete(clean);
    else activeBusyPaths.set(clean, prev - 1);
  };
}
const crosshairListeners = new Set<(msg: BridgeCrosshairSyncMessage) => void>();
const activeKernels = new Set<PythonKernel>();
const activeTerminals = new Set<Pty>();

const initialContainer = new URLSearchParams(location.search).get("container")?.trim() || DEFAULT_CONTAINER;
const displayWanted = new URLSearchParams(location.search).get("gui") !== "0";
let selectedContainer = initialContainer;
let catalog: Map<string, Build[]> | undefined;
let runtimePromise: Promise<ContainerRuntime> | undefined;
let runningRuntime: ContainerRuntime | undefined;
let activeDiskCache: DiskCache | undefined;
let moduleSystem: ModuleSystem | undefined;
let appsInfo: Record<string, ModuleInfo> = {};
let appsInfoLoaded = false;
let appsInfoPromise: Promise<Record<string, ModuleInfo>> | undefined;
let runtimeEpoch = 0;
let labFrame: HTMLIFrameElement | undefined;
let pendingPipelineDraft: BridgePendingPipeline | undefined;
let archiveLibraryPromise: Promise<ArchiveLibrary> | undefined;
let archiveLibraryInstance: ArchiveLibrary | undefined;
let displayHost: JupyterDisplayHost | undefined;
let displayHostPromise: Promise<JupyterDisplayHost> | undefined;
let displayStopGen = 0;

function getDisplayHost(): Promise<JupyterDisplayHost> {
  if (displayHost) return Promise.resolve(displayHost);
  if (!displayHostPromise) {
    displayHostPromise = import("./display-host.ts")
      .then(({ createJupyterDisplayHost }) => {
        displayHost = createJupyterDisplayHost({
          onStatus: (text, state) => setRuntimeStatus(text, state),
          onDisplayStop: () => {
            displayStopGen++;
          },
        });
        return displayHost;
      })
      .catch((err) => {
        displayHostPromise = undefined;
        throw err;
      });
  }
  return displayHostPromise;
}

function initialDisplaySize(): { width: number; height: number } {
  const width = Math.max(1, stage.clientWidth || window.innerWidth - 24);
  const height = Math.max(1, stage.clientHeight || window.innerHeight - 54);
  const cap = Math.min(1440 / width, 900 / height);
  const scale = Math.min(1, cap);
  return {
    width: Math.max(640, Math.round(width * scale)),
    height: Math.max(480, Math.round(height * scale)),
  };
}

function getArchiveLibrary(): Promise<ArchiveLibrary> {
  if (!archiveLibraryPromise) {
    archiveLibraryPromise = import("../archives/library.ts").then(({ ArchiveLibrary }) => {
      archiveLibraryInstance = new ArchiveLibrary();
      return archiveLibraryInstance;
    });
  }
  return archiveLibraryPromise;
}

// Answer guest-proxy.js immediately so other tabs don't wait 1s, and so web
// servers started inside a container kernel are reachable from this page too.
const guestProxyReady = serveGuest(() => runningRuntime);

function syncPersistUi(): void {
  const st = opfs.state();
  persistCheckbox.checked = st === "writing";
  if (st === "writing") {
    workspaceNoteEl.textContent = "/data · persisting to browser OPFS";
  } else if (st === "readonly") {
    workspaceNoteEl.textContent = "/data · read-only (not saving in this tab)";
  } else if (st === "error") {
    workspaceNoteEl.textContent = "/data · OPFS error (not saving)";
  } else {
    workspaceNoteEl.textContent = "/data · session-only unless persisted";
  }
}

async function ensureParentDirs(wsPath: string): Promise<void> {
  const parts = normalizeBridgePath(wsPath).split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) {
      await workspace.mkdir(cur);
      dirMtimes.stable(cur, Date.now());
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const normalizePath = normalizeBridgePath;
const stableDirMtime = (path: string, mtimeMs?: number) => dirMtimes.stable(path, mtimeMs);

function setRuntimeStatus(text: string, state: "" | "ready" | "failed" = ""): void {
  runtimeEl.textContent = text;
  runtimeEl.className = state;
}

function reportTraffic(stats: TrafficStats): void {
  if (!stats.requests && !stats.bytes) return;
  trafficEl.hidden = false;
  trafficEl.textContent = `CVMFS: ${stats.requests.toLocaleString()} obj · ${formatSize(stats.bytes)}`;
}

function focusFrame(): void {
  if (displayHost?.isOpen()) return;
  labFrame?.contentWindow?.focus();
}

function renderInitialSelect(): void {
  containerSelect.replaceChildren();
  const def = document.createElement("option");
  def.value = selectedContainer;
  def.textContent = `${selectedContainer} (default)`;
  const load = document.createElement("option");
  load.value = LOAD_CATALOG_VALUE;
  load.textContent = "Load all CVMFS containers…";
  containerSelect.append(def, load);
  containerSelect.value = selectedContainer;
}

function populateCatalog(tools: Map<string, Build[]>): void {
  catalog = tools;
  const previous = selectedContainer;
  containerSelect.replaceChildren();
  let matched = false;
  for (const [tool, builds] of tools) {
    const newest = builds[0];
    if (!newest) continue;
    const option = document.createElement("option");
    option.value = newest.id;
    option.textContent = `${tool} (${newest.version})`;
    if (previous === tool || previous === newest.id) {
      option.selected = true;
      selectedContainer = newest.id;
      matched = true;
    }
    containerSelect.append(option);
  }
  if (!matched && containerSelect.options.length > 0) {
    const fallback = tools.get(DEFAULT_CONTAINER)?.[0]?.id ?? containerSelect.options[0].value;
    containerSelect.value = fallback;
    selectedContainer = fallback;
  }
}

let loadedToolRuntime: LoadedToolRuntime | undefined;
let toolRuntimePromise: Promise<LoadedToolRuntime> | undefined;

async function loadToolRuntime(): Promise<LoadedToolRuntime> {
  if (loadedToolRuntime) return loadedToolRuntime;
  if (!toolRuntimePromise) {
    toolRuntimePromise = Promise.all([
      import("../tools/registry.ts"),
      import("../container/descriptor.ts"),
    ])
      .then(([reg, desc]) => {
        loadedToolRuntime = {
          TOOL_DESCRIPTORS: reg.TOOL_DESCRIPTORS,
          findToolDescriptor: reg.findToolDescriptor,
          buildArgv: desc.buildArgv,
          resolveOutputs: desc.resolveOutputs,
        };
        return loadedToolRuntime;
      })
      .catch((err) => {
        toolRuntimePromise = undefined;
        throw err;
      });
  }
  return toolRuntimePromise;
}

function requireLoadedToolRuntime(): LoadedToolRuntime {
  if (!loadedToolRuntime) {
    throw new Error("Tool descriptor registry is not loaded yet; await bridge.loadToolDescriptors() first.");
  }
  return loadedToolRuntime;
}

async function ensureRuntime(): Promise<ContainerRuntime> {
  if (runtimePromise) return runtimePromise;
  const epoch = ++runtimeEpoch;
  setRuntimeStatus("Booting Linux & CVMFS…");
  stopVmButton.hidden = false;
  const started = performance.now();
  const promise = (async () => {
    const { bootJupyterRuntime } = await import("./runtime-host.ts");
    const { runtime: run, disk, tools } = await bootJupyterRuntime({
      workspace,
      localMounts,
      onTraffic: reportTraffic,
      isCancelled: () => epoch !== runtimeEpoch,
      display: displayWanted,
      displaySize: displayWanted ? initialDisplaySize() : undefined,
    });
    runningRuntime = run;
    activeDiskCache = disk;
    populateCatalog(tools);
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    const laggingRev = run.cvmfs.laggingMirrors[0]?.revision;
    setRuntimeStatus(
      run.cvmfs.mode === "offline"
        ? `Offline (cached CVMFS r${run.cvmfs.snapshot.revision}) · ${elapsed}s`
        : run.cvmfs.mode === "cached-lagging"
          ? `Cached CVMFS r${run.cvmfs.snapshot.revision} (mirrors at r${laggingRev ?? "?"}) · ${elapsed}s`
          : `Linux ready · CVMFS r${run.cvmfs.snapshot.revision} (${elapsed}s)`,
      "ready",
    );
    return run;
  })();
  runtimePromise = promise;
  promise.catch((error) => {
    if (epoch === runtimeEpoch) {
      runtimePromise = undefined;
      runningRuntime = undefined;
      stopVmButton.hidden = true;
      setRuntimeStatus(`VM failed: ${errorText(error)}`, "failed");
    }
  });
  return promise;
}

async function stopRuntime(): Promise<void> {
  const stopEpoch = ++runtimeEpoch;
  const run = runningRuntime;
  const disk = activeDiskCache;
  const pending = runtimePromise;
  runtimePromise = undefined;
  runningRuntime = undefined;
  activeDiskCache = undefined;
  displayHost?.dispose();
  displayHost = undefined;
  displayHostPromise = undefined;
  await localMounts.attachRuntime(undefined);
  moduleSystem = undefined;
  appsInfo = {};
  appsInfoLoaded = false;
  appsInfoPromise = undefined;
  stopVmButton.hidden = true;
  for (const kernel of activeKernels) {
    try { kernel.shutdown(); } catch {}
  }
  activeKernels.clear();
  for (const pty of activeTerminals) {
    try { pty.kill("HUP"); } catch {}
  }
  activeTerminals.clear();
  setRuntimeStatus("Stopping Linux VM…");
  try {
    if (run) await run.stop();
    else if (pending) await pending.then((r) => r.stop(), () => {});
  } finally {
    disk?.close();
    if (stopEpoch === runtimeEpoch) setRuntimeStatus("Container runtime idle");
  }
}

async function getModuleSystem(run: ContainerRuntime): Promise<ModuleSystem> {
  if (!appsInfoLoaded) {
    if (!appsInfoPromise) {
      const pending = import("./runtime-host.ts").then(({ loadAppsInfo }) => loadAppsInfo(run));
      appsInfoPromise = pending;
      pending.then(
        (loaded) => {
          if (runningRuntime === run && appsInfoPromise === pending) {
            appsInfo = loaded;
            appsInfoLoaded = true;
          }
        },
        () => {
          if (appsInfoPromise === pending) appsInfoPromise = undefined;
        },
      );
    }
    try {
      const loaded = await appsInfoPromise;
      if (runningRuntime === run) {
        appsInfo = loaded;
        appsInfoLoaded = true;
      }
    } catch {
      // Transient CVMFS/network error; leave appsInfoLoaded false so later calls retry.
    }
  }
  if (runningRuntime !== run) {
    throw new Error("Container runtime was stopped during terminal startup.");
  }
  if (!moduleSystem) {
    const { ModuleSystem } = await import("../container/modules.ts");
    if (runningRuntime !== run) {
      throw new Error("Container runtime was stopped during terminal startup.");
    }
    moduleSystem = new ModuleSystem(run, {
      files: workspace,
      info: (tool) => appsInfo[`${tool}_arm64`],
    });
  }
  return moduleSystem;
}

function resolveKnownBuild(requested?: string): string | undefined {
  if (!catalog) return undefined;
  const target = requested?.trim() || selectedContainer || DEFAULT_CONTAINER;
  if (catalog.has(target)) {
    const builds = catalog.get(target)!;
    if (builds.length > 0) return builds[0].id;
  }
  for (const builds of catalog.values()) {
    const exact = builds.find((b) => b.id === target);
    if (exact) return exact.id;
  }
  return undefined;
}

async function resolveBuild(requested?: string): Promise<string> {
  const run = await ensureRuntime();
  const tools = catalog ?? await run.tools();
  if (!catalog) populateCatalog(tools);
  const target = requested?.trim() || selectedContainer || DEFAULT_CONTAINER;
  if (tools.has(target)) {
    const builds = tools.get(target)!;
    if (builds.length > 0) return builds[0].id;
  }
  for (const builds of tools.values()) {
    const exact = builds.find((b) => b.id === target);
    if (exact) return exact.id;
  }
  throw new Error(`Container "${target}" has no arm64 build on CVMFS.`);
}

const storageBridgeCtx = {
  workspace,
  opfs,
  dirMtimes,
  getActiveDiskCache: () => activeDiskCache,
  getRunningRuntime: () => runningRuntime,
  getActiveBusyPaths: () => new Set(activeBusyPaths.keys()),
  getArchiveLibrary,
  syncPersistUi,
  errorText,
};

const connectorsBridgeCtx = {
  workspace,
  trackBusyPath,
};

const bridge: NeurodeskBridge = {
  ...workspaceBridge,

  selectedContainer(): string {
    return selectedContainer;
  },

  selectContainer(id: string): void {
    const clean = id.trim();
    if (!clean) return;
    selectedContainer = clean;
    for (const opt of containerSelect.options) {
      if (opt.value === clean) {
        containerSelect.value = clean;
        return;
      }
    }
    if (!catalog) renderInitialSelect();
  },

  knownBuild: resolveKnownBuild,

  resolveBuild,

  async catalog(): Promise<CatalogTool[]> {
    const run = await ensureRuntime();
    await getModuleSystem(run);
    const tools = catalog ?? await run.tools();
    if (!catalog) populateCatalog(tools);
    const list: CatalogTool[] = [];
    for (const [tool, builds] of tools) {
      if (!builds.length) continue;
      const meta = appsInfo[`${tool}_arm64`];
      list.push({
        tool,
        latestBuild: builds[0].id,
        latestVersion: builds[0].version,
        builds: builds.map((b) => ({ id: b.id, version: b.version, date: b.date })),
        description: meta?.description?.replace(/\s+/g, " ").trim(),
        categories: meta?.categories?.filter(Boolean) ?? [],
      });
    }
    return list;
  },

  runtimeStatus(): string {
    return runtimeEl.textContent ?? "";
  },

  async diagnostics() {
    const mod = await import("./storage-bridge.ts");
    return mod.runDiagnostics(storageBridgeCtx);
  },

  async git(
    argv: string[],
    cwd = "",
    onOutput?: (text: string) => void,
    env?: Record<string, string>,
  ): Promise<number> {
    const { runGit } = await import("../git/cli.ts");
    const cleanCwd = normalizePath(cwd);
    const guestCwd = cleanCwd ? `/data/${cleanCwd}` : "/data";
    const emit = (text: string) => {
      try { onOutput?.(text); } catch {}
    };
    return runGit(argv, {
      workspace,
      cwd: guestCwd,
      env: env ? { ...env } : undefined,
      stdout: emit,
      stderr: emit,
    });
  },

  async gitNotebookDiff(
    filepath: string,
    mode: "staged" | "working" | "untracked",
    cwd = "",
  ) {
    const { diffNotebookInGit } = await import("../git/cli.ts");
    const cleanCwd = normalizePath(cwd);
    const guestCwd = cleanCwd ? `/data/${cleanCwd}` : "/data";
    return diffNotebookInGit(workspace, guestCwd, filepath, mode);
  },

  async loadSampleVolume(): Promise<string> {
    const { loadSampleMni152 } = await import("./bootstrap.ts");
    return loadSampleMni152(workspace);
  },

  async exportWorkspace(): Promise<ExportWorkspaceResult> {
    const { exportWorkspaceArchive } = await import("./export.ts");
    return exportWorkspaceArchive(workspace);
  },

  async storageInfo(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.storageInfo(storageBridgeCtx);
  },

  async probeOpfsLockStatus(): Promise<{ opfsState: BridgeStorageSummary["opfsState"]; writerLockAvailable: boolean }> {
    const writerLockAvailable = opfs.state() === "readonly"
      ? await opfs.probeWriterLockAvailable()
      : false;
    return { opfsState: opfs.state(), writerLockAvailable };
  },

  async workspaceUsage(): Promise<BridgeWorkspaceUsageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.workspaceUsage(storageBridgeCtx);
  },

  async deleteWorkspaceEntry(
    path: string,
    expectedBytes: number,
    expectedMtimeMs: number,
  ): Promise<{ deleted: boolean; path: string; freedBytes: number }> {
    const mod = await import("./storage-bridge.ts");
    return mod.deleteWorkspaceEntry(storageBridgeCtx, path, expectedBytes, expectedMtimeMs);
  },

  async runNiimathQuickOp(
    srcPath: string,
    op: BridgeNiimathQuickOpId,
  ): Promise<BridgeNiimathQuickOpResult> {
    const { runNiimathQuickOp } = await import("./niimath-ops.ts");
    const releaseBusy = trackBusyPath(srcPath);
    try {
      return await runNiimathQuickOp(workspace, srcPath, op, {
        isReadonlyTab: opfs.isReadOnly(),
      });
    } finally {
      releaseBusy();
    }
  },

  async setPersistData(enabled: boolean): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.setPersistData(storageBridgeCtx, enabled);
  },

  async flushPersistData(): Promise<void> {
    const res = await opfs.flushNow();
    if (!res.ok) {
      throw new Error(res.error || "Failed to flush /data changes to OPFS.");
    }
  },

  async clearOpfsData(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.clearOpfsData(storageBridgeCtx);
  },

  async clearCvmfsCache(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.clearCvmfsCache(storageBridgeCtx);
  },

  async clearArchiveRanges(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.clearArchiveRanges(storageBridgeCtx);
  },

  async clearMlCache(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.clearMlCache(storageBridgeCtx);
  },

  async clearPyodideCache(): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.clearPyodideCache(storageBridgeCtx);
  },

  async setCvmfsBudget(preset: BridgeCacheBudgetPreset): Promise<BridgeBudgetResult> {
    const mod = await import("./storage-bridge.ts");
    return mod.setCvmfsBudget(storageBridgeCtx, preset);
  },

  async setContainerSource(mode: BridgeContainerSourceMode): Promise<BridgeStorageSummary> {
    const mod = await import("./storage-bridge.ts");
    return mod.setContainerSource(storageBridgeCtx, mode);
  },

  async pruneCvmfsCache(): Promise<BridgePruneResult> {
    const mod = await import("./storage-bridge.ts");
    return mod.pruneCvmfsCache(storageBridgeCtx);
  },

  async listSavedArchives(): Promise<BridgeSavedArchive[]> {
    const mod = await import("./storage-bridge.ts");
    return mod.listSavedArchives(storageBridgeCtx);
  },

  async saveArchive(
    build: string,
    onProgress?: (event: BridgeArchiveSaveProgress) => void,
  ): Promise<{ build: string; size: number }> {
    const mod = await import("./storage-bridge.ts");
    return mod.saveArchive(storageBridgeCtx, build, onProgress);
  },

  cancelArchiveSave(build: string): boolean {
    return archiveLibraryInstance?.cancelSave(build) ?? false;
  },

  async removeArchive(build: string): Promise<BridgeRemoveArchiveResult> {
    const mod = await import("./storage-bridge.ts");
    return mod.removeArchive(storageBridgeCtx, build);
  },

  canDeleteArchives(): boolean {
    return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
  },

  peekPendingPipeline(): BridgePendingPipeline | undefined {
    return pendingPipelineDraft;
  },
  consumePendingPipeline(): BridgePendingPipeline | undefined {
    const draft = pendingPipelineDraft;
    pendingPipelineDraft = undefined;
    if (draft) {
      // Strip one-shot pipeline parameters from the address bar only after the builder has opened.
      try {
        const cleanUrl = new URL(location.href);
        cleanUrl.searchParams.delete("pipeline");
        if (cleanUrl.hash.startsWith("#pipeline=")) cleanUrl.hash = "";
        history.replaceState(null, "", cleanUrl.href);
      } catch {}
    }
    return draft;
  },

  async convertDicomInWorkspace(path: string, outputDir?: string): Promise<BridgeDicomResult> {
    const mod = await import("./connectors-bridge.ts");
    return mod.convertDicomInWorkspace(connectorsBridgeCtx, path, outputDir);
  },

  async pickAndConvertDicoms(folderMode = true): Promise<BridgeDicomResult | undefined> {
    // Open file picker synchronously inside user activation before lazy-importing dcm2niix converter.
    const files = await pickLocalDicomFiles(folderMode);
    if (!files.length) return undefined;
    const mod = await import("./connectors-bridge.ts");
    return mod.convertPickedLocalDicoms(connectorsBridgeCtx, files);
  },

  async scanDicomBidsSource(sourceDir: string): Promise<BridgeDicomBidsScanResult> {
    const mod = await import("./connectors-bridge.ts");
    return mod.scanDicomBidsSource(connectorsBridgeCtx, sourceDir);
  },

  async planDicomBidsImport(
    scanned: BridgeScannedDicomSeries[],
    config: BridgeDicomBidsImportConfig,
    options: { truncated?: boolean } = {},
  ): Promise<BridgeDicomBidsPlan> {
    const mod = await import("./connectors-bridge.ts");
    return mod.planDicomBidsImport(connectorsBridgeCtx, scanned, config, options);
  },

  async commitDicomBidsImport(config: BridgeDicomBidsImportConfig): Promise<BridgeDicomBidsCommitResult> {
    const mod = await import("./connectors-bridge.ts");
    return mod.commitDicomBidsImport(connectorsBridgeCtx, config);
  },

  async listeningPorts(): Promise<number[]> {
    if (!runningRuntime) return [];
    try {
      return await runningRuntime.listeningPorts();
    } catch {
      return [];
    }
  },

  async guestPortUrl(port: number, path = "/"): Promise<string> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid port number: ${port}`);
    }
    const ok = await guestProxyReady;
    if (!ok) {
      throw new Error("Guest port proxy requires a Service Worker (serve over HTTPS or localhost).");
    }
    return guestUrl(port, path);
  },

  async searchOpenNeuro(query: string): Promise<BridgeOpenNeuroDataset[]> {
    const mod = await import("./connectors-bridge.ts");
    return mod.searchOpenNeuro(query);
  },

  async listOpenNeuroDataset(id: string, prefix?: string): Promise<BridgeOpenNeuroListing> {
    const mod = await import("./connectors-bridge.ts");
    return mod.listOpenNeuroDataset(id, prefix);
  },

  async downloadOpenNeuroFile(
    id: string,
    relPath: string,
    s3Key?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const mod = await import("./connectors-bridge.ts");
    return mod.downloadOpenNeuroFile(connectorsBridgeCtx, id, relPath, s3Key, onProgress, registerCancel);
  },

  publicS3Presets(): BridgePublicS3Preset[] {
    return CURATED_S3_PRESETS.map((p) => ({ ...p }));
  },

  async listPublicS3(bucketUrl: string, prefix = ""): Promise<BridgePublicS3Listing> {
    const mod = await import("./connectors-bridge.ts");
    return mod.listPublicS3(bucketUrl, prefix);
  },

  async downloadPublicS3File(
    bucketUrl: string,
    key: string,
    destPath?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const mod = await import("./connectors-bridge.ts");
    return mod.downloadPublicS3File(connectorsBridgeCtx, bucketUrl, key, destPath, onProgress, registerCancel);
  },

  async planBidsSubset(
    items: BridgeBidsListingItem[],
    truncated: boolean,
    filter: BridgeBidsSubsetFilter = {},
  ): Promise<BridgeBidsSubsetPlan> {
    const mod = await import("./connectors-bridge.ts");
    return mod.planBidsSubset(items, truncated, filter);
  },

  async downloadBidsSubset(
    request: BridgeBidsSubsetDownloadRequest,
    onProgress?: (progress: BridgeBidsSubsetProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<BridgeBidsSubsetDownloadResult> {
    const mod = await import("./connectors-bridge.ts");
    return mod.downloadBidsSubset(connectorsBridgeCtx, request, onProgress, registerCancel);
  },

  async searchZenodo(query: string): Promise<BridgeZenodoRecord[]> {
    const mod = await import("./connectors-bridge.ts");
    return mod.searchZenodo(query);
  },

  async listZenodoRecord(recordId: string): Promise<BridgeZenodoListing> {
    const mod = await import("./connectors-bridge.ts");
    return mod.listZenodoRecord(recordId);
  },

  async downloadZenodoFile(
    recordId: string,
    filename: string,
    downloadUrl: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const mod = await import("./connectors-bridge.ts");
    return mod.downloadZenodoFile(connectorsBridgeCtx, recordId, filename, downloadUrl, onProgress, registerCancel);
  },

  async inspectLocalBids(dirPath: string): Promise<BridgeBidsInspection> {
    const mod = await import("./connectors-bridge.ts");
    return mod.inspectLocalBids(connectorsBridgeCtx, dirPath);
  },

  subscribeCrosshair(listener: (msg: BridgeCrosshairSyncMessage) => void): () => void {
    crosshairListeners.add(listener);
    return () => crosshairListeners.delete(listener);
  },

  broadcastCrosshair(msg: BridgeCrosshairSyncMessage): void {
    if (!msg || typeof msg.sourceId !== "string" || !Array.isArray(msg.mm) || msg.mm.length < 3) return;
    const payload: BridgeCrosshairSyncMessage = {
      sourceId: msg.sourceId,
      seq: Number(msg.seq) || 0,
      mm: [Number(msg.mm[0]), Number(msg.mm[1]), Number(msg.mm[2])],
    };
    if (payload.mm.some((v) => !Number.isFinite(v))) return;
    for (const listener of [...crosshairListeners]) {
      try {
        listener(payload);
      } catch {}
    }
  },

  async loadToolDescriptors(): Promise<BridgeToolDescriptor[]> {
    const rt = await loadToolRuntime();
    return rt.TOOL_DESCRIPTORS.map((d) => structuredClone(d) as BridgeToolDescriptor);
  },

  toolDescriptors(): BridgeToolDescriptor[] {
    const rt = requireLoadedToolRuntime();
    return rt.TOOL_DESCRIPTORS.map((d) => structuredClone(d) as BridgeToolDescriptor);
  },

  buildToolArgv(idOrName: string, values: Values): string[] {
    const rt = requireLoadedToolRuntime();
    const descriptor = rt.findToolDescriptor(idOrName);
    if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
    return rt.buildArgv(descriptor, values);
  },

  resolveToolOutputs(idOrName: string, values: Values): BridgeResolvedOutput[] {
    const rt = requireLoadedToolRuntime();
    const descriptor = rt.findToolDescriptor(idOrName);
    if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
    return rt.resolveOutputs(descriptor, values);
  },

  async runToolDescriptor(
    idOrName: string,
    values: Values,
    onOutput?: (text: string) => void,
    registerCancel?: (cancel: () => void) => void,
    options?: { stageOutputs?: boolean },
  ): Promise<BridgeToolRunResult> {
    const { executeToolDescriptor } = await import("./tool-runner.ts");
    return executeToolDescriptor(
      {
        workspace,
        loadToolRuntime,
        normalizePath,
        ensureParentDirs,
        stableDirMtime,
        trackBusyPath,
        statPath: (p) => bridge.stat(p),
        resolveBuild,
        ensureRuntime,
      },
      idOrName,
      values,
      onOutput,
      registerCancel,
      options,
    );
  },

  tutorials(): BridgeTutorial[] {
    return TUTORIALS.map((t) => ({ ...t }));
  },

  installTutorial(id: string): Promise<string> {
    return installTutorialNotebook(workspace, id);
  },

  shareUrl(params: {
    container?: string;
    notebook?: string;
    data?: string;
    repo?: string;
    pipeline?: string;
    pipelineFragment?: string;
  }): string {
    const url = new URL("./jupyter.html", location.href);
    url.search = "";
    url.hash = "";
    if (params.container?.trim()) url.searchParams.set("container", params.container.trim());
    if (params.notebook?.trim()) url.searchParams.set("notebook", params.notebook.trim());
    if (params.data?.trim()) url.searchParams.set("data", params.data.trim());
    if (params.repo?.trim()) url.searchParams.set("repo", params.repo.trim());
    if (params.pipeline?.trim()) url.searchParams.set("pipeline", params.pipeline.trim());
    if (params.pipelineFragment?.trim()) url.hash = `pipeline=${params.pipelineFragment.trim()}`;
    return url.href;
  },

  async startKernel(build: string, cwd: string): Promise<BridgeKernelHandle> {
    const run = await ensureRuntime();
    try {
      const modules = await getModuleSystem(run);
      await modules.bindForCaller(build);
    } catch (error) {
      console.warn(`[neurodesk] Could not pre-bind /run/modules into ${build}:`, error);
    }
    const [{ PythonKernel }, prelude] = await Promise.all([
      import("../container/kernel.ts"),
      import("./runtime-host.ts").then(({ buildKernelPrelude }) => buildKernelPrelude(build)),
    ]);
    const kernel = await PythonKernel.start(run, build, {
      cwd: normalizePath(cwd),
      prelude,
    });
    activeKernels.add(kernel);
    kernel.onState((state) => {
      if (state === "dead") activeKernels.delete(kernel);
    });
    return {
      build: kernel.build,
      python: kernel.python,
      ipython: kernel.ipython,
      isDead() {
        return kernel.state === "dead";
      },
      execute(code: string, onMessage, options?: BridgeExecuteOptions) {
        return kernel.execute(
          code,
          (msg) => {
            if (msg.type === "done") return;
            onMessage(msg);
          },
          options
            ? {
                allowStdin: options.allowStdin,
                onInputRequest: options.onInputRequest
                  ? (req) => options.onInputRequest!({
                      requestId: req.requestId,
                      prompt: req.prompt,
                      password: req.password,
                    })
                  : undefined,
              }
            : undefined,
        );
      },
      sendInputReply(requestId: string, value: string, options?: { cancelled?: boolean; eof?: boolean }) {
        return kernel.sendInputReply(requestId, value, options);
      },
      async complete(code, cursorPos) {
        const reply = await kernel.complete(code, cursorPos);
        return {
          matches: reply.matches,
          cursorStart: reply.cursor_start,
          cursorEnd: reply.cursor_end,
        };
      },
      inspect(code, cursorPos, detailLevel = 0) {
        return kernel.inspect(code, cursorPos, detailLevel);
      },
      interrupt() {
        kernel.interrupt();
      },
      shutdown() {
        activeKernels.delete(kernel);
        kernel.shutdown();
      },
    };
  },

  async startTerminal(
    cols: number,
    rows: number,
    cwd: string,
    onData: (text: string) => void,
    onExit: (code: number | null) => void,
    isCancelled?: () => boolean,
  ): Promise<BridgeTerminalHandle> {
    if (isCancelled?.()) throw new Error("Terminal closed before startup.");
    const run = await ensureRuntime();
    if (isCancelled?.()) throw new Error("Terminal closed during VM startup.");
    const modules = await getModuleSystem(run);
    if (isCancelled?.()) throw new Error("Terminal closed before shell launch.");
    const pty = await modules.shell(cols, rows, cwd);
    if (runningRuntime !== run || isCancelled?.()) {
      try { pty.kill("HUP"); } catch {}
      throw new Error(isCancelled?.() ? "Terminal closed during shell launch." : "Container runtime was stopped during terminal startup.");
    }
    activeTerminals.add(pty);
    let exited = false;
    const finish = (code: number | null) => {
      if (exited) return;
      exited = true;
      activeTerminals.delete(pty);
      try { onExit(code); } catch {}
    };
    const decoder = new TextDecoder("utf-8");
    void pty.output.pipeTo(new WritableStream({
      write: (bytes) => {
        const text = decoder.decode(bytes, { stream: true });
        if (text) {
          try { onData(text); } catch {}
        }
      },
      close: () => {
        const tail = decoder.decode();
        if (tail) {
          try { onData(tail); } catch {}
        }
      },
    })).catch(() => {}).finally(() => {
      void pty.ended.then(() => finish(pty.exitCode ?? 0), () => finish(pty.exitCode ?? 1));
    });
    return {
      write(data: string) {
        if (!exited) void pty.write(data).catch(() => {});
      },
      resize(newCols: number, newRows: number) {
        if (!exited) {
          try { pty.resize(newCols, newRows); } catch {}
        }
      },
      kill() {
        activeTerminals.delete(pty);
        try { pty.kill("HUP"); } catch {}
      },
    };
  },

  displayAvailable(): boolean {
    return displayWanted;
  },

  async openDisplay(): Promise<{ state: string; imageMiB: number }> {
    if (!displayWanted) {
      throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
    }
    const stopGen = displayStopGen;
    const initialRuntime = runningRuntime;
    const initialEpoch = initialRuntime?.displayEpoch;
    const [run, host] = await Promise.all([ensureRuntime(), getDisplayHost()]);
    if (displayStopGen !== stopGen) {
      throw new DOMException("Display was stopped during startup.", "AbortError");
    }
    const expectedEpoch = initialRuntime === run ? initialEpoch : undefined;
    return await host.openForRuntime(run, expectedEpoch);
  },

  async launchGuiApp(build: string, exec: string, args: string[] = []): Promise<{ started: boolean }> {
    if (!displayWanted) {
      throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
    }
    const stopGen = displayStopGen;
    const initialRuntime = runningRuntime;
    const initialEpoch = initialRuntime?.displayEpoch;
    const [resolvedBuild, run, host] = await Promise.all([resolveBuild(build), ensureRuntime(), getDisplayHost()]);
    if (displayStopGen !== stopGen) {
      throw new DOMException("Display was stopped during app launch.", "AbortError");
    }
    const expectedEpoch = initialRuntime === run ? initialEpoch : undefined;
    return await host.launchApp(run, resolvedBuild, exec, args, expectedEpoch);
  },

  async stopDisplay(): Promise<void> {
    displayStopGen++;
    if (displayHost) {
      await displayHost.stopDisplay(runningRuntime);
    } else if (runningRuntime) {
      await runningRuntime.stopDisplay();
    }
  },

  async restartDisplay(): Promise<void> {
    if (!displayWanted) {
      throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
    }
    const stopGen = displayStopGen;
    const initialRuntime = runningRuntime;
    const initialStopEpoch = initialRuntime?.stopEpoch;
    const [run, host] = await Promise.all([ensureRuntime(), getDisplayHost()]);
    if (displayStopGen !== stopGen || (initialRuntime === run && run.stopEpoch !== initialStopEpoch)) {
      throw new DOMException("Display restart cancelled by stop", "AbortError");
    }
    await host.restartDisplay(run);
  },
};

declare global {
  interface Window {
    __neurodesk?: NeurodeskBridge;
  }
}

window.__neurodesk = bridge;

renderInitialSelect();

containerSelect.addEventListener("change", () => {
  if (containerSelect.value === LOAD_CATALOG_VALUE) {
    containerSelect.disabled = true;
    void ensureRuntime().catch(() => {}).finally(() => {
      containerSelect.disabled = false;
      if (!catalog) renderInitialSelect();
      focusFrame();
    });
    return;
  }
  selectedContainer = containerSelect.value;
  focusFrame();
});

if (localMounts.capability === "none") {
  mountButton.disabled = true;
  mountButton.title = "Mounting local folders is unavailable in this browser";
} else if (localMounts.capability === "file-list") {
  mountButton.title = "Mount a local BIDS folder (read-only snapshot; nothing is uploaded)";
} else {
  mountButton.title = "Mount a local BIDS folder into /data (read-only by default; zero-copy browse)";
}

mountButton.addEventListener("click", async () => {
  try {
    const mounted = await bridge.mountLocalFolder("read");
    if (mounted) {
      const modeLabel = mounted.kind === "file-list" ? "read-only snapshot" : "read-only";
      const annexNote = mounted.hasGitAnnex ? " (git-annex detected: symlinked payloads unavailable via browser API)" : "";
      setRuntimeStatus(`Mounted /data/${mounted.name} (${modeLabel})${annexNote}`, "ready");
    }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) {
      setRuntimeStatus(`Mount failed: ${errorText(error)}`, "failed");
    }
  } finally {
    focusFrame();
  }
});

exportButton.addEventListener("click", () => {
  exportButton.disabled = true;
  void import("./export.ts")
    .then(({ exportWorkspaceArchive }) => exportWorkspaceArchive(workspace))
    .catch((error) => setRuntimeStatus(`Export failed: ${errorText(error)}`, "failed"))
    .finally(() => {
      exportButton.disabled = false;
      focusFrame();
    });
});

// Keep the header toggle disabled until initOnStartup() finishes restoring/locking.
persistCheckbox.disabled = true;
if (!isOpfsSupported()) {
  persistCheckbox.title = "Origin Private File System (OPFS) is unavailable in this browser";
} else {
  persistCheckbox.addEventListener("change", () => {
    const want = persistCheckbox.checked;
    persistCheckbox.disabled = true;
    void bridge.setPersistData(want)
      .catch((error) => {
        setRuntimeStatus(`Persistence toggle failed: ${errorText(error)}`, "failed");
        syncPersistUi();
      })
      .finally(() => {
        persistCheckbox.disabled = false;
        focusFrame();
      });
  });
}

stopVmButton.addEventListener("click", () => {
  void stopRuntime().finally(focusFrame);
});

async function start(): Promise<void> {
  // Always establish COOP/COEP isolation before creating the iframe so Pyodide's
  // coincident worker has SharedArrayBuffer for DriveFS without a second SW.
  const notes: string[] = [];
  const isolation = await ensureIsolation((message) => {
    const trimmed = message.trim();
    if (trimmed) notes.push(trimmed);
  });
  if (isolation === "reloading") return;
  if (isolation !== "isolated") {
    loadingEl.className = "failed";
    const detail = notes.length ? ` (${notes.join(" ")})` : "";
    loadingEl.textContent = `Cross-origin isolation could not be enabled${detail}. Serve over HTTPS or localhost with isolation.js.`;
    return;
  }

  // Probe IndexedDB early in parallel with OPFS restore; on cold profiles with zero
  // remembered folders this skips loading `local-mounts.ts` completely.
  localMounts.prewarm();

  await opfs.initOnStartup({
    onProgress: (msg) => {
      loadingEl.textContent = msg;
    },
  });
  // Sweep any leftover `.neurodesk-stage-*` temp directories from an earlier crashed tab,
  // strictly verifying directory kind AND our ownership sentinel file matching the nonce
  // so no user file or directory with a similar name can ever be removed.
  try {
    for (const name of workspace.memory.list("/")) {
      if (!name.startsWith(".neurodesk-stage-") || workspace.folders.has(name)) continue;
      const dirSt = workspace.memory.stat(`/${name}`);
      if (!dirSt || dirSt.type !== "dir") continue;
      const markerPath = `/${name}/.neurodesk-stage-owner.json`;
      const markerSt = workspace.memory.stat(markerPath);
      if (!markerSt || markerSt.type !== "file") continue;
      let owned = false;
      try {
        const parsed = JSON.parse(workspace.memory.readText(markerPath)) as {
          neurodeskBatchStage?: unknown;
          nonce?: unknown;
        };
        const expectedNonce = name.slice(".neurodesk-stage-".length);
        owned =
          parsed?.neurodeskBatchStage === 1 &&
          typeof parsed.nonce === "string" &&
          parsed.nonce.length > 0 &&
          parsed.nonce === expectedNonce;
      } catch (err) {
        console.warn(`[neurodesk staging cleanup] ignoring unreadable marker ${markerPath}:`, err);
        owned = false;
      }
      if (owned) {
        workspace.memory.rm(`/${name}`, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[neurodesk staging cleanup]", err);
  }
  // Sweep stale inline ipyniivue sidecar snapshots from prior sessions.
  try {
    if (!workspace.folders.has(".neurodesk-niivue")) {
      const nvDirSt = workspace.memory.stat("/.neurodesk-niivue");
      if (nvDirSt?.type === "dir") {
        workspace.memory.rm("/.neurodesk-niivue", { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[neurodesk niivue sidecar cleanup]", err);
  }
  if (isOpfsSupported()) persistCheckbox.disabled = false;
  syncPersistUi();
  // Restore remembered local folder handles AFTER OPFS restore so preferred aliases
  // never collide with persisted /data directories. Uses queryPermission() only (no prompts).
  await localMounts.restore().catch(() => {});

  let openPath: string | undefined;
  if (location.search || location.hash) {
    try {
      const { bootstrapFromUrl } = await import("./bootstrap.ts");
      const outcome = await bootstrapFromUrl(location.search, workspace, (msg) => {
        loadingEl.textContent = msg;
      }, location.hash);
      if (outcome.container) {
        selectedContainer = outcome.container;
        renderInitialSelect();
      }
      openPath = outcome.openPath;
      if (outcome.pendingPipeline) {
        pendingPipelineDraft = outcome.pendingPipeline;
      }
      if (outcome.warnings.length) {
        console.warn("[neurodesk bootstrap]", outcome.warnings.join("; "));
        setRuntimeStatus(`Bootstrap warning: ${outcome.warnings[0]}`, "failed");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[neurodesk bootstrap]", err);
      setRuntimeStatus(`Bootstrap failed: ${msg}`, "failed");
    }
  }

  const labUrl = new URL("./jupyter/lab/index.html", location.href);
  if (openPath) {
    labUrl.searchParams.set("path", openPath);
  }
  const frame = document.createElement("iframe");
  frame.src = labUrl.href;
  frame.title = "Neurodesk JupyterLite";
  frame.allow = "clipboard-read; clipboard-write";
  labFrame = frame;
  stage.replaceChildren(frame);

  const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  if (isLoopback && new URLSearchParams(location.search).get("e2e") === "1") {
    (window as unknown as { __neurodeskJupyterE2E?: unknown }).__neurodeskJupyterE2E = {
      localMountsLoaded: () => localMounts.loaded,
      displayHostLoaded: () => Boolean(displayHost),
      isDisplayOpen: () => Boolean(displayHost?.isOpen()),
      async openMockDisplay() {
        const host = await getDisplayHost();
        const state = { running: true, state: "running" as const, stopCount: 0, restartCount: 0, pasted: [] as string[] };
        let currentMode = { width: 800, height: 600 };
        const fakeVm = {
          display: { get mode() { return currentMode; } },
          frameSeq: 1,
          frame: (buf: Uint8ClampedArray) => { buf.fill(32); return true; },
          requestFrame: () => {},
          updateDisplaySize: (sz: { width: number; height: number }) => { currentMode = { ...sz }; },
          evdev: { moveTo: () => {}, tabletButton: () => {}, tabletWheel: () => {}, key: () => {} },
        } as unknown as import("unkernel/web").WorkerKernel;
        const fakeX = {
          get running() { return state.running; },
          get state() { return state.state; },
          imageMiB: () => (state.running ? 24 : 0),
          resized: async () => {},
          windows: async () => (state.running ? [{ id: "0x2", title: "MockApp" }] : []),
          stop: async () => { state.stopCount++; state.running = false; (state as { state: string }).state = "idle"; },
          restart: async () => { state.restartCount++; state.running = true; (state as { state: string }).state = "running"; },
          pasteText: async (text: string) => { state.pasted.push(text); },
        } as unknown as import("../container/xserver.ts").XServer;
        host.openWithMock(fakeVm, fakeX);
        return state;
      },
    };
  }
}

void start();
