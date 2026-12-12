import type {
  BridgeCrosshairSyncMessage,
  BridgeGuiApp,
  BridgeGuiFileBinding,
  BridgeKernelHandle,
  BridgeOpenGuiAppResult,
  BridgePendingPipeline,
  BridgeTerminalHandle,
  ExportWorkspaceResult,
  NeurodeskBridge,
} from "../../jupyter/src/bridge.ts";
import { createDisplayBridge } from "../app/display-bridge.ts";
import { Workspace } from "../app/files.ts";
import type { ArchiveLibrary } from "../archives/library.ts";
import { guestUrl, serveGuest } from "../container/guest.ts";
import { ensureIsolation } from "../isolation.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { isOpfsSupported, OpfsPersistence } from "../storage/opfs.ts";
import type { ViewSwitchState } from "../views.ts";
import { createJupyterConnectorsSlice } from "./bridge-connectors.ts";
import type { JupyterGuiBridgeContext } from "./bridge-gui.ts";
import { createJupyterStorageSlice } from "./bridge-storage.ts";
import { createJupyterToolsSlice } from "./bridge-tools.ts";
import { DirMtimeCache } from "./dir-mtimes.ts";
import type { JupyterMockGuiState } from "./e2e-hooks.ts";
import { mountJupyterHeader, type JupyterHeaderController } from "./header-ui.ts";
import { DEFAULT_CONTAINER, JupyterRuntimeSession } from "./runtime-session.ts";
import type { SessionsBridgeDeps } from "./sessions-bridge.ts";
import { sweepStaleWorkspaceDirs } from "./startup-sweep.ts";
import { createWorkspaceBridge, normalizeBridgePath } from "./workspace-bridge.ts";

declare global {
  interface Window {
    __neurodesk?: NeurodeskBridge;
  }
}

export interface JupyterHostHandle {
  start(): Promise<void>;
  beforeNavigate(): Promise<boolean>;
  getViewState(): ViewSwitchState;
}

export function initJupyterHost(): JupyterHostHandle {
const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const persistCheckbox = $<HTMLInputElement>("#persist-data");
const runtimeEl = $("#runtime");
const stopVmButton = $<HTMLButtonElement>("#stop-vm");
const stage = $("#stage");
const loadingEl = $("#loading");

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const workspace = new Workspace(new LocalMemoryFs());
let headerUi: JupyterHeaderController | undefined;
const opfs = new OpfsPersistence(workspace, {
  onError: (msg) => headerUi?.setRuntimeStatus(msg, "failed"),
  onStateChange: () => headerUi?.syncPersistUi(),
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
const initialContainer = new URLSearchParams(location.search).get("container")?.trim() || DEFAULT_CONTAINER;
const displayWanted = new URLSearchParams(location.search).get("gui") !== "0";

let labFrame: HTMLIFrameElement | undefined;
let activeFile: string | undefined;
let pendingPipelineDraft: BridgePendingPipeline | undefined;
let archiveLibraryPromise: Promise<ArchiveLibrary> | undefined;
let archiveLibraryInstance: ArchiveLibrary | undefined;
let mockGuiState: JupyterMockGuiState | undefined;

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
    archiveLibraryPromise = import("../archives/library.ts")
      .then(({ ArchiveLibrary }) => {
        archiveLibraryInstance = new ArchiveLibrary();
        return archiveLibraryInstance;
      })
      .catch((err) => {
        archiveLibraryPromise = undefined;
        throw err;
      });
  }
  return archiveLibraryPromise;
}

const session = new JupyterRuntimeSession({
  workspace,
  localMounts,
  displayWanted,
  initialContainer,
  initialDisplaySize,
  onTraffic: (stats) => headerUi?.reportTraffic(stats),
  onStatus: (text, state) => headerUi?.setRuntimeStatus(text, state),
  onStopVmVisible: (visible) => {
    stopVmButton.hidden = !visible;
  },
  onCatalogLoaded: (tools, previous) => headerUi?.populateCatalogSelect(tools, previous) ?? previous,
  onDisposeDisplayHost: () => displayBridge.disposeHost(),
  errorText,
});

const displayBridge = createDisplayBridge({
  displayWanted,
  getCurrentRuntime: () => session.currentRuntime,
  ensureRuntime: () => session.ensureRuntime(),
  resolveBuild: (requested) => session.resolveBuild(requested),
  loadHost: async (onDisplayStop) => {
    const { createDisplayOverlayHost } = await import("../app/display-overlay.ts");
    return createDisplayOverlayHost({
      testId: "jupyter-display-overlay",
      onStatus: (text, state) => headerUi?.setRuntimeStatus(text, state),
      onDisplayStop,
    });
  },
});

// Answer guest-proxy.js immediately so other tabs don't wait 1s, and so web
// servers started inside a container kernel are reachable from this page too.
const guestProxyReady = serveGuest(() => session.currentRuntime);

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

function focusFrame(): void {
  if (displayBridge.isOverlayOpen()) return;
  labFrame?.contentWindow?.focus();
}

const sessionsDeps: SessionsBridgeDeps = {
  ensureRuntime: (expectedStopCount?: number) => session.ensureRuntime(expectedStopCount),
  getCurrentRuntime: () => session.currentRuntime,
  getModuleSystem: (run) => session.getModuleSystem(run),
  normalizePath: normalizeBridgePath,
  activeKernels: session.activeKernels,
  activeTerminals: session.activeTerminals,
};

let sessionsBridgePromise: Promise<ReturnType<typeof import("./sessions-bridge.ts")["createSessionsBridge"]>> | undefined;
function getSessionsBridge() {
  if (!sessionsBridgePromise) {
    sessionsBridgePromise = import("./sessions-bridge.ts")
      .then(({ createSessionsBridge }) => createSessionsBridge(sessionsDeps))
      .catch((err) => {
        sessionsBridgePromise = undefined;
        throw err;
      });
  }
  return sessionsBridgePromise;
}

const loadGuiBridge = () => import("./bridge-gui.ts");
const guiBridgeCtx: JupyterGuiBridgeContext = {
  workspace,
  localMounts,
  displayWanted,
  displayBridge,
  session,
  getMockGuiState: () => mockGuiState,
};

const loadGitCli = () => import("../git/cli.ts");

const storageSlice = createJupyterStorageSlice({
  ctx: {
    workspace,
    opfs,
    dirMtimes,
    getActiveDiskCache: () => session.diskCache,
    getRunningRuntime: () => session.currentRuntime,
    getActiveBusyPaths: () => new Set(activeBusyPaths.keys()),
    getArchiveLibrary,
    syncPersistUi: () => headerUi?.syncPersistUi(),
    errorText,
  },
  peekArchiveLibrary: () => archiveLibraryInstance,
  trackBusyPath,
});

const connectorsSlice = createJupyterConnectorsSlice({
  workspace,
  trackBusyPath,
});

const toolsSlice = createJupyterToolsSlice({
  workspace,
  normalizePath: normalizeBridgePath,
  ensureParentDirs,
  stableDirMtime: (path, mtimeMs) => dirMtimes.stable(path, mtimeMs),
  trackBusyPath,
  statPath: (p) => bridge.stat(p),
  resolveBuild: (requested) => session.resolveBuild(requested),
  ensureRuntime: () => session.ensureRuntime(),
});

const bridge: NeurodeskBridge = {
  ...workspaceBridge,
  ...storageSlice,
  ...connectorsSlice,
  ...toolsSlice,

  selectedContainer(): string {
    return session.selectedContainer;
  },

  selectContainer(id: string): void {
    const clean = id.trim();
    if (!clean) return;
    session.selectedContainer = clean;
    if (headerUi?.selectOptionIfPresent(clean)) return;
    if (!session.catalog) headerUi?.renderInitialSelect(clean);
  },

  knownBuild: (requested?: string) => session.resolveKnownBuild(requested),

  resolveBuild: (requested?: string) => session.resolveBuild(requested),

  catalog: () => session.listCatalog(),

  runtimeStatus(): string {
    return runtimeEl.textContent ?? "";
  },

  async git(
    argv: string[],
    cwd = "",
    onOutput?: (text: string) => void,
    env?: Record<string, string>,
  ): Promise<number> {
    const { runGit } = await loadGitCli();
    const cleanCwd = normalizeBridgePath(cwd);
    const guestCwd = cleanCwd ? `/data/${cleanCwd}` : "/data";
    const emit = (text: string) => {
      try {
        onOutput?.(text);
      } catch {}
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
    const { diffNotebookInGit } = await loadGitCli();
    const cleanCwd = normalizeBridgePath(cwd);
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

  listeningPorts: () => session.listeningPorts(),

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

  async startKernel(build: string, cwd: string): Promise<BridgeKernelHandle> {
    const startStopCount = session.stopCount;
    const sb = await getSessionsBridge();
    if (session.stopCount !== startStopCount) {
      throw new Error("Container runtime was stopped during kernel startup.");
    }
    return sb.startKernel(build, cwd, startStopCount);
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
    const startStopCount = session.stopCount;
    const sb = await getSessionsBridge();
    if (isCancelled?.()) throw new Error("Terminal closed before startup.");
    if (session.stopCount !== startStopCount) {
      throw new Error("Container runtime was stopped during terminal startup.");
    }
    return sb.startTerminal(cols, rows, cwd, onData, onExit, isCancelled, startStopCount);
  },

  displayAvailable(): boolean {
    return displayBridge.displayAvailable();
  },

  setActiveFile(path: string | undefined): void {
    activeFile = path || undefined;
  },

  openDisplay(): Promise<{ state: string; imageMiB: number }> {
    return displayBridge.openDisplay();
  },

  async listGuiApps(build?: string): Promise<BridgeGuiApp[]> {
    return (await loadGuiBridge()).listGuiApps(guiBridgeCtx, build);
  },

  async prepareGuiFile(wsPath: string): Promise<BridgeGuiFileBinding> {
    return (await loadGuiBridge()).prepareGuiFile(guiBridgeCtx, wsPath);
  },

  async openInGuiApp(
    wsPath: string,
    app?: Pick<BridgeGuiApp, "build" | "exec" | "label" | "tool">,
    binding?: BridgeGuiFileBinding,
  ): Promise<BridgeOpenGuiAppResult> {
    return (await loadGuiBridge()).openInGuiApp(guiBridgeCtx, wsPath, app, binding);
  },

  async launchGuiApp(build: string, exec: string, args: string[] = []): Promise<{ started: boolean }> {
    return (await loadGuiBridge()).launchGuiApp(guiBridgeCtx, build, exec, args);
  },

  stopDisplay(): Promise<void> {
    return displayBridge.stopDisplay();
  },

  restartDisplay(): Promise<void> {
    return displayBridge.restartDisplay();
  },
};

window.__neurodesk = bridge;

headerUi = mountJupyterHeader({
  elements: {
    containerSelect: $<HTMLSelectElement>("#container-select"),
    mountButton: $<HTMLButtonElement>("#mount-folder"),
    exportButton: $<HTMLButtonElement>("#export-workspace"),
    persistCheckbox,
    workspaceNoteEl: $("#workspace-note"),
    trafficEl: $("#traffic"),
    runtimeEl,
    stopVmButton,
  },
  workspace,
  opfs,
  localMounts,
  getSelectedContainer: () => session.selectedContainer,
  setSelectedContainer: (id) => {
    session.selectedContainer = id;
  },
  hasCatalog: () => Boolean(session.catalog),
  ensureRuntime: () => session.ensureRuntime(),
  stopRuntime: () => session.stopRuntime(),
  mountLocalFolder: () => bridge.mountLocalFolder("read"),
  setPersistData: (want) => bridge.setPersistData(want),
  focusFrame,
  errorText,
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
  sweepStaleWorkspaceDirs(workspace);
  if (isOpfsSupported()) persistCheckbox.disabled = false;
  headerUi?.syncPersistUi();
  // Restore remembered local folder handles AFTER OPFS restore so preferred aliases
  // never collide with persisted /data directories. Uses queryPermission() only (no prompts).
  await localMounts.restore().catch(() => {});

  let openPath: string | undefined;
  let pendingBundleUrl: string | undefined;
  if (location.search || location.hash) {
    try {
      const { bootstrapFromUrl } = await import("./bootstrap.ts");
      const outcome = await bootstrapFromUrl(
        location.search,
        workspace,
        (msg) => {
          loadingEl.textContent = msg;
        },
        location.hash,
      );
      if (outcome.container) {
        session.selectedContainer = outcome.container;
        headerUi?.renderInitialSelect(outcome.container);
      }
      openPath = outcome.openPath;
      if (outcome.pendingPipeline) {
        pendingPipelineDraft = outcome.pendingPipeline;
      }
      if (outcome.pendingBundleUrl) {
        pendingBundleUrl = outcome.pendingBundleUrl;
      }
      if (outcome.warnings.length) {
        console.warn("[neurodesk bootstrap]", outcome.warnings.join("; "));
        headerUi?.setRuntimeStatus(`Bootstrap warning: ${outcome.warnings[0]}`, "failed");
      }
    } catch (err) {
      const msg = errorText(err);
      console.warn("[neurodesk bootstrap]", err);
      headerUi?.setRuntimeStatus(`Bootstrap failed: ${msg}`, "failed");
    }
  }

  const labUrl = new URL("./jupyter/lab/index.html", location.href);
  if (openPath) {
    activeFile = openPath;
    labUrl.searchParams.set("path", openPath);
  }
  const frame = document.createElement("iframe");
  frame.src = labUrl.href;
  frame.title = "Neurodesk JupyterLite";
  frame.allow = "clipboard-read; clipboard-write";
  labFrame = frame;
  stage.replaceChildren(frame);

  if (pendingBundleUrl) {
    let bundleToast: HTMLDivElement | undefined;
    let bundleToastTimer: ReturnType<typeof setTimeout> | undefined;
    const showBundleToast = (msg: string, kind: "info" | "done" | "error") => {
      if (bundleToastTimer !== undefined) {
        clearTimeout(bundleToastTimer);
        bundleToastTimer = undefined;
      }
      const nextRole = kind === "error" ? "alert" : "status";
      // Recreate the live region when switching role (e.g. status -> alert) so screen readers announce the update reliably.
      if (bundleToast && bundleToast.getAttribute("role") !== nextRole) {
        bundleToast.remove();
        bundleToast = undefined;
      }
      if (!bundleToast) {
        bundleToast = document.createElement("div");
        bundleToast.dataset.testid = "jupyter-bundle-toast";
        bundleToast.setAttribute("role", nextRole);
        bundleToast.style.cssText =
          "position:fixed;right:14px;bottom:14px;z-index:2000;max-width:440px;display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:8px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.45);border:1px solid #30363d;background:#161b22;color:#e6edf3;";
        document.body.append(bundleToast);
      }
      bundleToast.style.borderColor = kind === "error" ? "#f85149" : kind === "done" ? "#3fb950" : "#58a6ff";
      const text = document.createElement("span");
      text.textContent = msg;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.textContent = "×";
      closeBtn.setAttribute("aria-label", "Dismiss bundle notification");
      closeBtn.style.cssText =
        "border:0;background:transparent;color:#8b949e;cursor:pointer;font-size:15px;line-height:1;padding:0 2px;";
      closeBtn.addEventListener("click", () => {
        if (bundleToastTimer !== undefined) clearTimeout(bundleToastTimer);
        bundleToast?.remove();
        bundleToast = undefined;
      });
      bundleToast.replaceChildren(text, closeBtn);
      if (kind === "done") {
        bundleToastTimer = setTimeout(() => {
          bundleToast?.remove();
          bundleToast = undefined;
        }, 6000);
      }
    };

    void import("../storage/hosted-bundle-ui.ts")
      .then(({ handleHostedBundleParam }) =>
        handleHostedBundleParam(pendingBundleUrl!, {
          workspace,
          opfs,
          onStatus: (msg, kind) => {
            const toastKind: "info" | "done" | "error" =
              kind === "error"
                ? "error"
                : /^Imported\b|cancelled|no importable/i.test(msg)
                  ? "done"
                  : "info";
            showBundleToast(msg, toastKind);
          },
          onImported: (res) => {
            const now = Date.now();
            dirMtimes.stable("", now);
            for (const p of res.written) {
              const parts = p.split("/").slice(0, -1);
              let cur = "";
              for (const seg of parts) {
                cur = cur ? `${cur}/${seg}` : seg;
                dirMtimes.stable(cur, now);
              }
            }
          },
        }),
      )
      .catch((err) => {
        showBundleToast(`Workshop bundle failed: ${errorText(err)}`, "error");
      });
  }

  const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  if (isLoopback && new URLSearchParams(location.search).get("e2e") === "1") {
    const { installJupyterE2EHooks } = await import("./e2e-hooks.ts");
    installJupyterE2EHooks({
      localMounts,
      displayBridge,
      isDisplayHostLoaded: () => displayBridge.isHostLoaded(),
      setMockGuiState: (next) => {
        mockGuiState = next;
      },
    });
  }
}

  return {
    start,
    beforeNavigate: () => opfs.beforeNavigate(),
    getViewState: () => ({
      container: session.selectedContainer || initialContainer,
      file: activeFile,
    }),
  };
}
