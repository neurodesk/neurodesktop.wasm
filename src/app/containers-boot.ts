import type { ArchiveLibrary } from "../archives/library.ts";
import { serveGuest } from "../container/guest.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { isOpfsSupported, OpfsPersistence } from "../storage/opfs.ts";
import { sanitizeRelativeWorkspacePath, type ViewSwitchState } from "../views.ts";
import { DisplayController } from "./display-controller.ts";
import { $, errorText } from "./dom.ts";
import { Explorer } from "./explorer.ts";
import { FileTabsController } from "./file-tabs.ts";
import { formatSize, Workspace } from "./files.ts";
import type { AppInfo } from "./gui-apps.ts";
import { GuiOpenController } from "./gui-open.ts";
import { mountLocalFoldersPanel } from "./local-folders-panel.ts";
import { ShellController } from "./shell-controller.ts";
import { mountStorageAndDiagnosticsPanel, type StoragePanelController } from "./storage-panel.ts";
import { TabManager } from "./tabs.ts";
import { ToolPanelController } from "./tool-panel.ts";
import { ask, toast } from "./ui.ts";

export interface ContainersRuntimeHandle {
  beforeNavigate: () => Promise<boolean>;
  getViewState: () => ViewSwitchState;
}

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";

/**
 * Deferred Containers application bootstrap loaded dynamically by `src/app/main.ts`
 * so `containers.html` paints its header, view switcher, and layout shell immediately.
 */
export function initContainersApp(): ContainersRuntimeHandle {
  const searchParams = new URLSearchParams(location.search);
  const displayWanted = searchParams.get("gui") !== "0";
  const appGpu = searchParams.get("appgpu") === "1";
  const skipBoot =
    searchParams.get("noboot") === "1" ||
    (() => {
      try {
        return sessionStorage.getItem("neurodesk.noboot") === "1";
      } catch {
        return false;
      }
    })();

  // When automatic boot is enabled, start downloading the deferred runtime + form chunks
  // immediately in parallel with OPFS restoration so normal startup stays fast.
  const prewarmRuntime = skipBoot
    ? undefined
    : Promise.all([import("./runtime-boot.ts"), import("./form.ts")]);
  prewarmRuntime?.catch(() => {});

  const runtimeStatus = $("#runtime");
  const persistCheckbox = $<HTMLInputElement>("#persist-data");
  const log = $("#log");
  const traffic = $("#traffic");

  function appendLog(message: string): void {
    log.textContent = ((log.textContent ?? "") + message).slice(-20_000);
  }

  const workspace = new Workspace(new LocalMemoryFs());
  let storagePanel: StoragePanelController | undefined;
  const opfs = new OpfsPersistence(workspace, {
    onError: (msg) => toast(msg),
    onStateChange: () => storagePanel?.syncPersistUi(),
  });

  let runtime: ContainerRuntime | undefined;
  let activeDiskCache: DiskCache | undefined;

  let archiveLibraryInstance: ArchiveLibrary | undefined;
  let archiveLibraryLoading: Promise<ArchiveLibrary> | undefined;
  function getArchiveLibrary(): Promise<ArchiveLibrary> {
    if (archiveLibraryInstance) return Promise.resolve(archiveLibraryInstance);
    if (!archiveLibraryLoading) {
      archiveLibraryLoading = import("../archives/library.ts")
        .then(({ ArchiveLibrary }) => {
          archiveLibraryInstance = new ArchiveLibrary();
          storagePanel?.attachArchiveLibrary(archiveLibraryInstance);
          return archiveLibraryInstance;
        })
        .catch((err) => {
          archiveLibraryLoading = undefined;
          throw err;
        });
    }
    return archiveLibraryLoading;
  }

  const localMounts = new LazyLocalMounts({ workspace });

  let explorer: Explorer | undefined;
  let fileTabs: FileTabsController | undefined;
  let displayController: DisplayController | undefined;

  const tabs = new TabManager({
    onHighlightFile: (path) => explorer?.highlight(path),
    onTabClosed: (path) => {
      fileTabs?.shutdownKernel(path);
      displayController?.onTabClosed(path);
    },
    getRuntime: () => runtime,
  });

  displayController = new DisplayController({
    tabs,
    getRuntime: () => runtime,
    appendLog,
  });

  let toolPanel: ToolPanelController | undefined;

  async function refresh(): Promise<void> {
    if (explorer) await explorer.refresh();
    toolPanel?.setWorkspaceFiles(await workspace.find(/./));
  }

  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshSoon(delay = 300): void {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refresh(), delay);
  }
  workspace.memory.onChange(() => refreshSoon());

  fileTabs = new FileTabsController({
    workspace,
    tabs,
    getRuntime: () => runtime,
    getSelectedBuild: () => toolPanel?.selectedBuild,
    refreshSoon,
    appendLog,
  });

  const shellController = new ShellController({
    workspace,
    getRuntime: () => runtime,
    getCatalogue: () => toolPanel?.catalogue ?? new Map(),
    getApps: () => toolPanel?.apps ?? {},
    getSelectedTool: () => toolPanel?.selectedTool,
    getSelectedBuild: () => toolPanel?.selectedBuild,
    refreshSoon,
  });

  toolPanel = new ToolPanelController({
    workspace,
    getRuntime: () => runtime,
    refresh,
    openFile: (path) => fileTabs!.openFile(path),
    updateSaveArchiveButton: () => storagePanel?.updateSaveArchiveButton(),
    launchApp: (build, label, exec, args) => displayController!.launchApp(build, label, exec, args),
    startShellForBuild: (build) => {
      if (shellController.mode === "container" && shellController.currentBuild !== build) {
        void shellController.startShell(build);
      }
    },
    typeInTerminal: (text) => shellController.typeInTerminal(text),
  });

  storagePanel = mountStorageAndDiagnosticsPanel({
    workspace,
    opfs,
    getArchiveLibrary,
    peekArchiveLibrary: () => archiveLibraryInstance,
    getRuntime: () => runtime,
    getActiveDiskCache: () => activeDiskCache,
    getSelectedBuild: () => toolPanel.selectedBuild,
    isJobRunning: () => toolPanel.running,
    closeTabsUnderPath: (path) => tabs.closeTabsUnderPath(path),
    refreshWorkspace: refresh,
    errorText,
  });

  const guiOpen = new GuiOpenController({
    workspace,
    localMounts,
    getRuntime: () => runtime,
    getCatalogue: () => toolPanel.catalogue,
    getApps: () => toolPanel.apps,
    getSelectedTool: () => toolPanel.selectedTool,
    getSelectedBuild: () => toolPanel.selectedBuild,
    refreshSoon,
    launchApp: (build, label, exec, args, launchOptions, expectedEpoch) =>
      displayController!.launchApp(build, label, exec, args, launchOptions, expectedEpoch),
  });

  $("#show-display").addEventListener("click", () => void displayController!.startDisplay());
  $("#readme").addEventListener("click", () => toolPanel.selectedBuild && void tabs.openReadme(toolPanel.selectedBuild));

  explorer = new Explorer($("#tree"), workspace, {
    // Only a new file takes the focus, so the keyboard stays with the tree otherwise.
    open: (path, editing) => void fileTabs!.openFile(path, editing ? "edit" : undefined, editing),
    canOpenInGuiApp: () => guiOpen.canOpenInGuiApp(),
    openInGuiApp: (path, entry) => void guiOpen.openFileInGuiApp(path, entry),
    terminalHere: (dir) => shellController.typeInTerminal(`cd '/data${dir ? `/${dir}` : ""}'\r`),
    renamed: (from, to) => {
      for (const path of [...tabs.tabs.keys()]) {
        if (path === from || path.startsWith(`${from}/`)) {
          const wasActive = tabs.activeTab === path;
          tabs.closeTab(path);
          if (wasActive) void fileTabs!.openFile(to + path.slice(from.length));
        }
      }
    },
    deleted: (path) => tabs.closeTabsUnderPath(path),
    error: (message) => toast(message),
  });

  async function addFiles(files: Iterable<File>): Promise<void> {
    const dir = explorer!.currentDir();
    try {
      for (const file of files) {
        await workspace.write(await workspace.unique(dir, file.name), new Uint8Array(await file.arrayBuffer()));
      }
    } catch (error) {
      toast(`Upload failed: ${errorText(error)}`);
    }
    if (dir) explorer!.expand(dir);
    await refresh();
  }

  const uploadInput = $<HTMLInputElement>("#upload-input");
  uploadInput.addEventListener("change", () => {
    if (uploadInput.files) void addFiles(uploadInput.files);
    uploadInput.value = "";
  });
  $("#upload").addEventListener("click", () => uploadInput.click());
  $("#refresh").addEventListener("click", () => void refresh());
  $("#new-file").addEventListener("click", () => void explorer!.create("file"));
  $("#new-notebook").addEventListener("click", () => void explorer!.create("notebook"));
  $("#new-folder").addEventListener("click", () => void explorer!.create("folder"));
  $("#example").addEventListener("click", async (event) => {
    const trigger = event.currentTarget as HTMLButtonElement;
    trigger.disabled = true;
    try {
      const response = await fetch(EXAMPLE);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      workspace.memory.writeFile("/mni152.nii.gz", new Uint8Array(await response.arrayBuffer()));
      await refresh();
      await fileTabs!.openFile("mni152.nii.gz");
    } catch (error) {
      appendLog(`Example failed: ${errorText(error)}\n`);
    } finally {
      trigger.disabled = false;
    }
  });

  const mountButton = $<HTMLButtonElement>("#mount");
  mountButton.disabled = true;
  mountLocalFoldersPanel({
    host: $("#local-folders"),
    workspace,
    localMounts,
    refreshExplorer: refresh,
    expandFolder: (name) => explorer!.expand(name),
    notify: (msg, kind) => toast(msg, kind),
    confirm: ask,
  });
  if (localMounts.capability === "none") {
    mountButton.title = "This browser cannot share local folders.";
  } else if (localMounts.capability === "file-list") {
    mountButton.title = "Mount a local folder (read-only snapshot; nothing is uploaded).";
  } else {
    mountButton.title = "Mount a local folder into /data (read-only by default; Shift+click for read-write).";
  }
  mountButton.addEventListener("click", async (event) => {
    try {
      const mode = event.shiftKey && localMounts.capability === "fsa" ? "readwrite" : "read";
      const mounted = await localMounts.mount(mode);
      if (!mounted) return;
      explorer!.expand(mounted.name);
      await refresh();
      toast(
        `Mounted /data/${mounted.name} (${mounted.kind === "file-list" ? "read-only snapshot" : mounted.access === "readwrite" ? "read-write" : "read-only"})`,
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) toast(`Mount failed: ${errorText(error)}`);
    }
  });

  const explorerPanel = $("#explorer");
  explorerPanel.addEventListener("dragover", (event) => {
    event.preventDefault();
    explorerPanel.classList.add("over");
  });
  explorerPanel.addEventListener("dragleave", () => explorerPanel.classList.remove("over"));
  explorerPanel.addEventListener("drop", (event) => {
    event.preventDefault();
    explorerPanel.classList.remove("over");
    if (event.dataTransfer?.files.length) void addFiles(event.dataTransfer.files);
  });

  let trafficFrame = 0;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  function showTraffic(stats: TrafficStats): void {
    cancelAnimationFrame(trafficFrame);
    trafficFrame = requestAnimationFrame(() => {
      traffic.hidden = false;
      traffic.textContent = `CVMFS ⇣ ${stats.requests.toLocaleString()} objects · ${formatSize(stats.bytes)}`;
      traffic.title =
        "Data fetched from the Neurodesk CVMFS mirror this session. The first use of a program downloads its files.";
    });
    if (stats.active > 0) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
      traffic.classList.add("active");
    } else if (!quietTimer) {
      quietTimer = setTimeout(() => {
        quietTimer = undefined;
        traffic.classList.remove("active");
      }, 1500);
    }
  }

  async function loadApps(run: ContainerRuntime): Promise<Record<string, AppInfo>> {
    try {
      const path = "/neurocommand/neurodesk/apps.json";
      const size = (await run.cvmfs.getattr(path)).size ?? 0;
      const file = await run.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
      return JSON.parse(new TextDecoder().decode(await file.read(0, size))) as Record<string, AppInfo>;
    } catch (error) {
      appendLog(`Could not read the Neurodesk app list: ${errorText(error)}\n`);
      return {};
    }
  }

  async function start(): Promise<void> {
    const started = performance.now();
    runtimeStatus.textContent = "Booting Linux and mounting CVMFS…";
    let bootedRuntime: ContainerRuntime | undefined;
    let bootedDisk: DiskCache | undefined;
    try {
      const [{ bootContainersRuntime }, formMod] = await (prewarmRuntime ??
        Promise.all([import("./runtime-boot.ts"), import("./form.ts")]));
      const booted = await bootContainersRuntime({
        workspace,
        displayWanted,
        appGpu,
        displaySize: displayWanted ? displayController!.initialDisplaySize() : undefined,
        onTraffic: showTraffic,
        onLog: appendLog,
      });
      bootedRuntime = booted.runtime;
      bootedDisk = booted.disk;
      runtime = bootedRuntime;
      activeDiskCache = bootedDisk;
      toolPanel!.setFormModule(formMod);
      $<HTMLButtonElement>("#show-display").hidden = !runtime.hasDisplay;
      await localMounts.attachRuntime(runtime);
      const [catalogue, loadedApps] = await Promise.all([runtime.tools(), loadApps(runtime)]);
      toolPanel!.catalogue = catalogue;
      toolPanel!.apps = loadedApps;
      $("#tool-count").textContent = `· ${catalogue.size} tools`;
      $<HTMLInputElement>("#search").disabled = false;
      $<HTMLButtonElement>("#restart").disabled = false;
      toolPanel!.renderToolList();
      const elapsed = ((performance.now() - started) / 1000).toFixed(1);
      const laggingRev = runtime.cvmfs.laggingMirrors[0]?.revision;
      runtimeStatus.textContent =
        runtime.cvmfs.mode === "offline"
          ? `Offline (cached CVMFS r${runtime.cvmfs.snapshot.revision}) · ${elapsed} s`
          : runtime.cvmfs.mode === "cached-lagging"
            ? `Cached CVMFS r${runtime.cvmfs.snapshot.revision} (mirrors at r${laggingRev ?? "?"}) · ${elapsed} s`
            : `Ready · CVMFS revision ${runtime.cvmfs.snapshot.revision} · ${elapsed} s`;
      runtimeStatus.classList.add("ready");
      // Ports open at start-up belong to the base system, not to a container.
      tabs.seedKnownPorts(await runtime.listeningPorts().catch(() => []));
      setInterval(() => void tabs.watchPorts(), 3000);
      // Boot phase succeeded; keep the healthy VM running even if initial tool selection hits a transient CVMFS read error.
      bootedRuntime = undefined;
      bootedDisk = undefined;
      const wanted = (searchParams.get("container") ?? "niimath").trim();
      let firstTool: string | undefined;
      let firstBuild: string | undefined;
      if (catalogue.has(wanted)) {
        firstTool = wanted;
      } else if (wanted) {
        for (const [toolName, builds] of catalogue) {
          const matched = builds.find((b) => b.id === wanted);
          if (matched) {
            firstTool = toolName;
            firstBuild = matched.id;
            break;
          }
        }
        if (!firstTool) {
          const prefix = wanted.split("_")[0];
          if (prefix && catalogue.has(prefix)) firstTool = prefix;
        }
      }
      firstTool ??= catalogue.keys().next().value;
      if (firstTool) {
        try {
          await toolPanel!.selectTool(firstTool, firstBuild);
        } catch (selectErr) {
          appendLog(`\nCould not load initial tool ${firstTool}: ${errorText(selectErr)}\n`);
          toast(`Could not load initial tool ${firstTool}: ${errorText(selectErr)}`);
        }
      }
    } catch (error) {
      if (bootedRuntime) {
        await localMounts.attachRuntime(undefined).catch(() => {});
        if (runtime === bootedRuntime) runtime = undefined;
        await bootedRuntime.stop().catch(() => {});
      }
      if (activeDiskCache === bootedDisk) activeDiskCache = undefined;
      bootedDisk?.close();
      $<HTMLButtonElement>("#show-display").hidden = true;
      $<HTMLInputElement>("#search").disabled = true;
      $<HTMLButtonElement>("#restart").disabled = true;
      runtimeStatus.textContent = `Failed: ${errorText(error)}`;
      runtimeStatus.classList.add("failed");
      appendLog(`\n${errorText(error)}\n`);
    }
  }

  tabs.activate("");
  void (async () => {
    if (!(await serveGuest(() => runtime))) {
      appendLog("Web tabs are unavailable: this browser has no usable service worker.\n");
    }
  })();

  void (async () => {
    localMounts.prewarm();
    await opfs.initOnStartup({
      onProgress: (msg) => {
        runtimeStatus.textContent = msg;
      },
    });
    if (isOpfsSupported()) persistCheckbox.disabled = false;
    storagePanel!.syncPersistUi();
    await localMounts.restore().catch(() => {});
    if (localMounts.capability !== "none") mountButton.disabled = false;
    await refresh();
    const initialOpen = sanitizeRelativeWorkspacePath(searchParams.get("open") ?? undefined);
    if (initialOpen) {
      try {
        const stat = await workspace.stat(initialOpen);
        if (stat?.type === "file") {
          void fileTabs!.openFile(initialOpen);
        }
      } catch {
        // Ignore missing ?open= file.
      }
    }
    const bundleUrl = searchParams.get("bundle")?.trim();
    if (bundleUrl) {
      void import("../storage/hosted-bundle-ui.ts")
        .then(({ handleHostedBundleParam }) =>
          handleHostedBundleParam(bundleUrl, {
            workspace,
            opfs,
            onStatus: (msg, kind) => toast(msg, kind === "error" ? "error" : undefined),
            onImported: () => refresh(),
          }),
        )
        .catch((err) => toast(`Workshop bundle failed: ${errorText(err)}`, "error"));
    }
    const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
    if (isLoopback && searchParams.get("e2e") === "1") {
      const { installContainersE2EHooks } = await import("./e2e-hooks.ts");
      installContainersE2EHooks({
        workspace,
        localMounts,
        refreshExplorer: refresh,
        openDisplayWith: (vm, x) => displayController!.mountDisplayTabWith(vm, x),
        setMockGuiApps: (list, onLaunch) => {
          guiOpen.setMockOverride(list && onLaunch ? { apps: list, onLaunch } : undefined);
        },
      });
    }
    if (skipBoot) {
      runtimeStatus.textContent = "Workspace restored (VM boot deferred)";
      return;
    }
    await start();
  })();

  return {
    beforeNavigate: () => opfs.beforeNavigate(),
    getViewState: () => {
      const active = tabs.activeTab;
      const activeFile =
        active && !active.startsWith("\0") && !active.startsWith("port:") && !active.startsWith("readme:")
          ? active
          : undefined;
      return {
        container:
          toolPanel?.selectedBuild ||
          toolPanel?.selectedTool ||
          new URLSearchParams(location.search).get("container")?.trim() ||
          undefined,
        file: activeFile,
      };
    },
  };
}
