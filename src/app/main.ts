import "@xterm/xterm/css/xterm.css";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import type { WorkerKernel } from "unkernel/web";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { ContainerRuntime, type Build, type LaunchOptions, type RunResult } from "../container/runtime.ts";
import { Explorer } from "./explorer.ts";
import { formatSize, Workspace, type Entry } from "./files.ts";
import { toolForm, toolForms, type ToolForm } from "./form.ts";
import { defaultGuiAppForFile, guiApps, parseArgv, type AppInfo, type GuiAppEntry } from "./gui-apps.ts";
import { mountLocalFoldersPanel } from "./local-folders-panel.ts";
import type { DisplayView } from "./display-tab.ts";
import { bootContainerKernel } from "../container/boot.ts";
import { xImageBases } from "../container/x-images.ts";
import { guestPath, guestUrl, serveGuest } from "../container/guest.ts";
import { PythonKernel } from "../container/kernel.ts";
import { ModuleSystem } from "../container/modules.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { ArchiveLibrary } from "../archives/library.ts";
import { DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import {
  getContainerSourceMode,
  isOpfsSupported,
  OpfsPersistence,
} from "../storage/opfs.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import { mountStorageAndDiagnosticsPanel } from "./storage-panel.ts";
import { ShellTerminal } from "./terminal.ts";
import { ask, toast } from "./ui.ts";
import { editable, editor, viewFor, type View } from "./viewers.ts";
import { addViewSwitcher } from "../views.ts";
import "./style.css";

installPreloadRecovery();

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const runtimeStatus = $("#runtime");
const persistCheckbox = $<HTMLInputElement>("#persist-data");
const log = $("#log");

const workspace = new Workspace(new LocalMemoryFs());
let storagePanel: ReturnType<typeof mountStorageAndDiagnosticsPanel> | undefined;
const opfs = new OpfsPersistence(workspace, {
  onError: (msg) => toast(msg),
  onStateChange: () => storagePanel?.syncPersistUi(),
});
addViewSwitcher($("header"), "containers", $("header h1"), {
  beforeNavigate: () => opfs.beforeNavigate(),
});
let runtime: ContainerRuntime | undefined;
let activeDiskCache: DiskCache | undefined;
const archiveLibrary = new ArchiveLibrary();

storagePanel = mountStorageAndDiagnosticsPanel({
  workspace,
  opfs,
  archiveLibrary,
  getRuntime: () => runtime,
  getActiveDiskCache: () => activeDiskCache,
  getSelectedBuild: () => selectedBuild,
  isJobRunning: () => running,
  closeTabsUnderPath: (path) => {
    for (const openPath of [...tabs.keys()]) {
      if (openPath === path || openPath.startsWith(`${path}/`)) {
        closeTab(openPath);
      }
    }
  },
  refreshWorkspace: () => refresh(),
  errorText,
});
const syncPersistUi = () => storagePanel!.syncPersistUi();
const updateSaveArchiveButton = () => storagePanel!.updateSaveArchiveButton();

function appendLog(message: string): void {
  log.textContent = ((log.textContent ?? "") + message).slice(-20_000);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function button(label: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.title = title;
  element.addEventListener("click", onClick);
  return element;
}

// Tabs.

interface Tab { path: string; tab: HTMLElement; panel: HTMLElement; view: View }
const tabs = new Map<string, Tab>();
let activeTab: string | undefined;
const tabBar = $("#tab-bar");
const tabPanels = $("#tab-panels");
/** Text formats that also have a rendered view. */
const PREVIEW = /\.(md|markdown|csv|tsv|html?|json)$/i;

function activate(path: string): void {
  const previous = activeTab;
  activeTab = path || undefined;
  for (const [key, entry] of tabs) {
    const active = key === path;
    entry.tab.setAttribute("aria-selected", String(active));
    entry.panel.hidden = !active;
    if (active) entry.view.shown?.();
    else if (key === previous) entry.view.hidden?.();
  }
  $("#no-tabs").hidden = tabs.size > 0;
  explorer.highlight(activeTab && !activeTab.startsWith("\0") ? activeTab : undefined);
}

function closeTab(path: string): void {
  const entry = tabs.get(path);
  if (!entry) return;
  kernels.get(path)?.shutdown();
  kernels.delete(path);
  entry.view.dispose?.();
  if (path === DISPLAY_TAB) display = undefined;
  entry.tab.remove();
  entry.panel.remove();
  tabs.delete(path);
  if (activeTab === path) activate([...tabs.keys()].pop() ?? "");
}

// Notebook kernels, one per open notebook, in the container selected when they start.
const kernels = new Map<string, PythonKernel>();
const startingKernels = new Map<string, Promise<PythonKernel>>();

async function notebookKernel(path: string, restart = false): Promise<PythonKernel> {
  const existing = kernels.get(path);
  if (existing && existing.state !== "dead" && !restart) return existing;
  if (!restart && startingKernels.has(path)) return startingKernels.get(path)!;
  existing?.shutdown();
  kernels.delete(path);
  if (!runtime || !selectedBuild) throw new Error("Wait for the container runtime to start");
  const build = selectedBuild;
  const starting = PythonKernel.start(runtime, build).then((kernel) => {
    kernels.set(path, kernel);
    return kernel;
  }, (error) => {
    throw new Error(`${errorText(error)} Pick a container with Python (fsl has numpy, nibabel and matplotlib) and press Restart.`);
  }).finally(() => startingKernels.delete(path));
  startingKernels.set(path, starting);
  return starting;
}

/** Opens a file in a tab. Text opens in the editor unless `mode` asks for the rendered view. */
async function openFile(path: string, mode?: "edit" | "view", focus = false): Promise<void> {
  const name = path.split("/").pop()!;
  let bytes: Uint8Array;
  try {
    bytes = await workspace.read(path);
  } catch (error) {
    appendLog(`Could not open ${path}: ${errorText(error)}\n`);
    return;
  }
  const isNotebook = /\.ipynb$/i.test(name);
  const canEdit = !isNotebook && editable(name, bytes);
  const editing = canEdit && mode !== "view";
  const dirty = document.createElement("span");
  dirty.className = "dirty";
  let label: HTMLButtonElement | undefined;
  const save = async (contents: Uint8Array) => {
    try {
      await workspace.write(path, contents);
      where.textContent = `/data/${path} · ${formatSize(contents.length)}`;
      dirty.textContent = "";
      label?.classList.remove("unsaved");
      refreshSoon();
    } catch (error) {
      toast(`Could not save /data/${path}: ${errorText(error)}`);
    }
  };
  const markChanged = (changed: boolean) => {
    dirty.textContent = changed ? "● unsaved · Ctrl+S saves" : "";
    label?.classList.toggle("unsaved", changed);
  };
  let view: View & { save?: () => void };
  if (isNotebook) {
    try {
      const { notebookView } = await import("./notebook.ts");
      view = notebookView(bytes, {
        kernel: (restart) => notebookKernel(path, restart),
        kernelBuild: () => kernels.get(path)?.build ?? selectedBuild,
        save,
        changed: markChanged,
      });
    } catch (error) {
      view = viewFor(name, bytes);
      appendLog(`${errorText(error)}\n`);
    }
  } else view = editing
    ? editor(name, bytes, (contents) => void save(contents), markChanged)
    : viewFor(name, bytes);
  const panel = document.createElement("div");
  panel.className = "panel";
  const bar = document.createElement("div");
  bar.className = "panel-bar";
  const where = document.createElement("code");
  where.textContent = `/data/${path} · ${formatSize(bytes.length)}`;
  const download = document.createElement("a");
  download.textContent = "Download";
  download.href = URL.createObjectURL(new Blob([bytes.slice()]));
  download.download = name;
  bar.append(where, dirty);
  if (editing || isNotebook) {
    bar.append(button("Save", "Save (Ctrl+S)", () => view.save?.()));
    if (PREVIEW.test(name)) bar.append(button("Preview", "Show the rendered file", () => void openFile(path, "view")));
  } else if (canEdit) {
    bar.append(button("Edit", "Edit as text", () => void openFile(path, "edit", true)));
  }
  bar.append(button("Reload", "Read the file again", () => void openFile(path, editing ? "edit" : "view")), download);
  panel.append(bar, view.element);

  const existing = tabs.get(path);
  if (existing) {
    existing.view.dispose?.();
    existing.panel.replaceWith(panel);
    existing.panel = panel;
    existing.view = view;
    label = existing.tab.querySelector<HTMLButtonElement>(".tab-label")!;
    label.classList.remove("unsaved");
  } else {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.role = "tab";
    label = button(name, `/data/${path}`, () => activate(path));
    label.className = "tab-label";
    const close = button("×", "Close", async () => {
      if (label!.classList.contains("unsaved") &&
        !await ask(`${name} has unsaved changes.`, { confirm: "Close without saving", cancel: "Keep open", danger: true })) return;
      closeTab(path);
    });
    close.className = "tab-close";
    tab.append(label, close);
    tab.addEventListener("auxclick", (event) => { if (event.button === 1) close.click(); });
    tabBar.append(tab);
    tabPanels.append(panel);
    tabs.set(path, { path, tab, panel, view });
  }
  activate(path);
  if (focus) view.focus?.();
}

// Web servers in the guest, shown through the service worker (public/guest-proxy.js).


function openWeb(port: number, path = "/"): void {
  const key = `port:${port}`;
  const panel = document.createElement("div");
  panel.className = "panel";
  const bar = document.createElement("div");
  bar.className = "panel-bar web-bar";
  const address = document.createElement("input");
  address.className = "web-address";
  address.spellcheck = false;
  const frame = document.createElement("iframe");
  frame.className = "view-frame web-frame";
  const go = (target: string) => {
    const relative = target.replace(/^\/+/, "");
    frame.src = guestUrl(port, relative);
    address.value = `localhost:${port}/${relative}`;
  };
  // Follow links clicked inside the page.
  frame.addEventListener("load", () => {
    try {
      const path = guestPath(port, frame.contentWindow!.location.href);
      if (path) address.value = `localhost:${port}${path}`;
    } catch {}
  });
  address.addEventListener("keydown", (event) => {
    if (event.key === "Enter") go(address.value.replace(/^(https?:\/\/)?[^/]*/, ""));
  });
  bar.append(
    button("↻", "Reload", () => frame.contentWindow?.location.reload()),
    address,
    button("↗", "Open in a new browser tab (keep this page open)", () => window.open(frame.src, "_blank")),
  );
  panel.append(bar, frame);
  go(path);

  const existing = tabs.get(key);
  if (existing) {
    existing.panel.replaceWith(panel);
    existing.panel = panel;
  } else {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.role = "tab";
    const label = button(`⇄ localhost:${port}`, `Web server on port ${port} in the container`, () => activate(key));
    label.className = "tab-label";
    const close = button("×", "Close", () => closeTab(key));
    close.className = "tab-close";
    tab.append(label, close);
    tabBar.append(tab);
    tabPanels.append(panel);
    tabs.set(key, { path: key, tab, panel, view: { element: frame } });
  }
  activate(key);
}

// Graphical apps: the X screen in a Display tab (non-colliding internal key).

const DISPLAY_TAB = "\0display";
const X_IMAGE_BASES = xImageBases();
const displayWanted = new URLSearchParams(location.search).get("gui") !== "0";
let display: DisplayView | undefined;
let openingDisplay: Promise<DisplayView | undefined> | undefined;
let knownWindows = new Set<string>();
let mockGuiAppsOverride: { apps: GuiAppEntry[]; onLaunch: (app: GuiAppEntry, args: string[]) => void } | undefined;

async function mountDisplayTabWith(
  vm: WorkerKernel,
  x: import("../container/xserver.ts").XServer,
  callbacks: { onStop?: () => Promise<void>; onRestart?: () => Promise<void> } = {},
): Promise<DisplayView> {
  if (display && tabs.has(DISPLAY_TAB)) {
    closeTab(DISPLAY_TAB);
  }
  const { displayView } = await import("./display-tab.ts");
  const view = displayView(
    vm,
    x,
    (windows) => {
      const fresh = windows.filter((window) => !knownWindows.has(window.id));
      knownWindows = new Set(windows.map((window) => window.id));
      if (fresh.length && activeTab !== DISPLAY_TAB) {
        toast(`${fresh[0].title || "A window"} opened on the display.`, "info", {
          label: "Show",
          run: () => void openDisplay(),
        });
      }
    },
    {
      onStop: callbacks.onStop,
      onRestart: callbacks.onRestart,
      onNotify: (msg, kind) => toast(msg, kind),
    },
  );
  display = view;
  const tab = document.createElement("div");
  tab.className = "tab";
  tab.role = "tab";
  const label = button(
    "▣ Display",
    "The X display of graphical apps (DISPLAY=:0 in every container)",
    () => activate(DISPLAY_TAB),
  );
  label.className = "tab-label";
  const close = button("×", "Close (apps keep running)", () => closeTab(DISPLAY_TAB));
  close.className = "tab-close";
  tab.append(label, close);
  tabBar.append(tab);
  tabPanels.append(view.element);
  tabs.set(DISPLAY_TAB, { path: DISPLAY_TAB, tab, panel: view.element, view });
  activate(DISPLAY_TAB);
  return view;
}

// Computes initial virtio-gpu dimensions without statically importing `src/display.ts`
// (which depends on `unkernel/web` input helpers and stays in the lazy display-tab chunk).
function initialDisplaySize(): { width: number; height: number } {
  const width = Math.max(1, tabPanels.clientWidth);
  const height = Math.max(1, tabPanels.clientHeight);
  const cap = Math.min(1440 / width, 900 / height);
  const scale = Math.min(1, cap);
  return {
    width: Math.max(640, Math.round(width * scale)),
    height: Math.max(480, Math.round(height * scale)),
  };
}

async function openDisplay(): Promise<DisplayView | undefined> {
  if (!runtime?.hasDisplay) return undefined;
  if (display && tabs.has(DISPLAY_TAB)) {
    activate(DISPLAY_TAB);
    return display;
  }
  if (openingDisplay) return openingDisplay;
  const currentRuntime = runtime;
  openingDisplay = (async () => {
    const x = await currentRuntime.xserver();
    if (runtime !== currentRuntime) return undefined;
    if (display && tabs.has(DISPLAY_TAB)) {
      activate(DISPLAY_TAB);
      return display;
    }
    return await mountDisplayTabWith(currentRuntime.kernel as WorkerKernel, x, {
      onStop: async () => {
        knownWindows.clear();
        await currentRuntime.stopDisplay();
      },
      onRestart: async () => {
        knownWindows.clear();
        await currentRuntime.restartDisplay();
      },
    });
  })().finally(() => {
    openingDisplay = undefined;
  });
  return openingDisplay;
}

async function startDisplay(): Promise<void> {
  if (!runtime?.hasDisplay) return;
  const currentRuntime = runtime;
  const startEpoch = currentRuntime.displayEpoch;
  let view: DisplayView | undefined;
  try {
    view = await openDisplay();
    if (!view || runtime !== currentRuntime || !currentRuntime.hasDisplay) return;
    if (currentRuntime.displayEpoch !== startEpoch) return;
    const x = await currentRuntime.xserver();
    if (currentRuntime.displayEpoch !== startEpoch) return;
    if (x.running) return;
    view.status("Starting the X server…");
    await x.start();
    if (currentRuntime.displayEpoch !== startEpoch) return;
    view.status("");
  } catch (error) {
    if (currentRuntime.displayEpoch !== startEpoch) return;
    const msg = errorText(error);
    view?.status(`The X server failed: ${msg}`);
    if (!view) toast(`The X server failed: ${msg}`);
    appendLog(`${msg}\n`);
  }
}

async function launchApp(
  build: string,
  label: string,
  exec: string,
  args: string[],
  launchOptions?: LaunchOptions,
): Promise<void> {
  if (!runtime?.hasDisplay) return;
  const currentRuntime = runtime;
  const launchEpoch = currentRuntime.displayEpoch;
  let view: DisplayView | undefined;
  let settled = false;
  try {
    view = await openDisplay();
    if (runtime !== currentRuntime || !currentRuntime.hasDisplay) return;
    if (currentRuntime.displayEpoch !== launchEpoch) return;
    const x = await currentRuntime.xserver();
    if (currentRuntime.displayEpoch !== launchEpoch) return;
    view?.status(x.running ? `Starting ${label}…` : "Starting the X server…");
    const started = currentRuntime.launch(build, exec, args, launchOptions);
    const updateStartingStatus = () => {
      if (!settled && currentRuntime.displayEpoch === launchEpoch) {
        view?.status(
          `Starting ${label}… The first start downloads it from CVMFS (see the counter at the top): large apps such as FSLeyes take 10 minutes or more.`,
        );
      }
    };
    const unsubState = x.onStateChange((state) => {
      if (state === "running") {
        unsubState();
        updateStartingStatus();
      }
    });
    if (x.running) {
      unsubState();
      updateStartingStatus();
    }
    let exited: Promise<RunResult>;
    try {
      ({ exited } = await started);
    } finally {
      unsubState();
    }
    void exited.then((result) => {
      settled = true;
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      view?.status("");
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
        toast(`${label} exited with code ${result.exitCode}.${detail ? ` ${detail}` : ""}`);
        const renderedCmd = args.length ? `${exec} ${args.join(" ")}` : exec;
        appendLog(`$ ${renderedCmd}\n${result.stdout}${result.stderr}[exit ${result.exitCode}]\n`);
      }
    }, (error) => {
      settled = true;
      if (currentRuntime.displayEpoch !== launchEpoch) return;
      toast(`${label}: ${errorText(error)}`);
    });
  } catch (error) {
    settled = true;
    if (currentRuntime.displayEpoch !== launchEpoch) return;
    const msg = errorText(error);
    view?.status(`Could not start ${label}: ${msg}`);
    toast(`Could not start ${label}: ${msg}`);
  }
}

$("#show-display").addEventListener("click", () => void startDisplay());

/** Shows a build's README, rendered as Markdown, in a tab. */
async function openReadme(build: string): Promise<void> {
  const bytes = await runtime?.readme(build);
  if (!bytes) {
    toast(`${build} has no README on CVMFS.`, "info");
    return;
  }
  const key = `readme:${build}`;
  const view = viewFor("README.md", bytes);
  const panel = document.createElement("div");
  panel.className = "panel";
  const bar = document.createElement("div");
  bar.className = "panel-bar";
  const where = document.createElement("code");
  where.textContent = `/cvmfs/neurodesk.ardc.edu.au/containers/${build}/README.md`;
  bar.append(where);
  panel.append(bar, view.element);
  const existing = tabs.get(key);
  if (existing) {
    existing.view.dispose?.();
    existing.panel.replaceWith(panel);
    existing.panel = panel;
    existing.view = view;
  } else {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.role = "tab";
    const label = button(`${build.split("_")[0]} README`, `README of ${build}`, () => activate(key));
    label.className = "tab-label";
    const close = button("×", "Close", () => closeTab(key));
    close.className = "tab-close";
    tab.append(label, close);
    tabBar.append(tab);
    tabPanels.append(panel);
    tabs.set(key, { path: key, tab, panel, view });
  }
  activate(key);
}
$("#readme").addEventListener("click", () => selectedBuild && void openReadme(selectedBuild));

async function startGuestProxy(): Promise<void> {
  if (!await serveGuest(() => runtime)) appendLog("Web tabs are unavailable: this browser has no usable service worker.\n");
}

const knownPorts = new Set<number>();
const portList = $("#ports");
async function watchPorts(): Promise<void> {
  if (!runtime || document.hidden) return;
  let ports: number[];
  try {
    ports = await runtime.listeningPorts();
  } catch {
    return;
  }
  for (const port of ports) {
    if (knownPorts.has(port)) continue;
    knownPorts.add(port);
    toast(`A server is listening on port ${port}.`, "info", { label: "Open", run: () => openWeb(port) });
  }
  for (const port of [...knownPorts]) if (!ports.includes(port)) knownPorts.delete(port);
  portList.replaceChildren(...ports.map((port) => {
    const chip = button(`⇄ ${port}`, `Open localhost:${port} in a tab`, () => openWeb(port));
    chip.className = "port";
    return chip;
  }));
}

// Explorer.

async function openFileInGuiApp(path: string, clickedEntry?: Entry): Promise<void> {
  const mockOverride = mockGuiAppsOverride?.apps.length ? mockGuiAppsOverride : undefined;
  let mockChosen: GuiAppEntry | undefined;
  let currentRuntime: ContainerRuntime | undefined;
  let build: string | undefined;
  let chosen: GuiAppEntry | undefined;

  if (mockOverride) {
    mockChosen = defaultGuiAppForFile(mockOverride.apps, path);
    if (!mockChosen) return;
  } else {
    currentRuntime = runtime;
    build = selectedBuild;
    const tool = selectedTool;
    if (!currentRuntime?.hasDisplay || !tool || !build) {
      toast("Select a container with a graphical app to open files on the Display.", "info");
      return;
    }
    const available = guiApps(apps, tool, build);
    chosen = defaultGuiAppForFile(available, path);
    if (!chosen) {
      toast(`No graphical app is registered for ${build}.`, "info");
      return;
    }
  }

  // Capture mount / in-memory file identity SYNCHRONOUSLY at click time BEFORE dynamically
  // importing `gui-file-binding.ts`, so a file replaced while the chunk loads is rejected.
  if (typeof path !== "string" || !path.trim()) {
    toast("File path is empty.");
    return;
  }
  if (path.includes("\0") || path.startsWith("/")) {
    toast(`Invalid workspace path "${path}".`);
    return;
  }
  const clean = path.replace(/\/+$/g, "");
  if (!clean) {
    toast(`Invalid workspace path "${path}".`);
    return;
  }
  const rootSeg = clean.split("/")[0] ?? "";
  const initialMount = localMounts.get(rootSeg);
  let initialMountId: number | undefined;
  let initialIno: number | bigint | undefined;
  let initialSize: number | undefined;
  let initialMtimeMs: number | undefined;

  if (initialMount) {
    initialMountId = initialMount.mountId;
    // Stat the mounted file immediately at click time BEFORE dynamically importing
    // `gui-file-binding.ts`, so:
    //  1) external OS edits that occurred before the user clicked don't get stuck behind stale Explorer rows, AND
    //  2) replacements while `gui-file-binding.ts` is importing are always caught even if Explorer row metadata was absent.
    try {
      const preStat = await workspace.stat(clean);
      const postMount = localMounts.get(rootSeg);
      if (!postMount || postMount.mountId !== initialMountId) {
        toast(`Local folder "${rootSeg}" changed or was unmounted during GUI file validation.`);
        return;
      }
      if (preStat.type === "dir") {
        toast(`Cannot open directory "/data/${clean}" in a GUI app; select a regular file.`);
        return;
      }
      if (preStat.type !== "file") {
        toast(`Refusing to open non-regular entry "/data/${clean}" (${preStat.type}) in a GUI app.`);
        return;
      }
      initialSize = preStat.size;
      initialMtimeMs = preStat.mtimeMs;
      if (clickedEntry && (clickedEntry.size !== preStat.size || clickedEntry.mtimeMs !== preStat.mtimeMs)) {
        refreshSoon(0);
      }
    } catch (err) {
      const code = err && typeof err === "object" ? (err as { code?: string; name?: string }).code : undefined;
      const name = err instanceof Error ? err.name : undefined;
      toast(
        code === "ENOENT" || name === "NotFoundError"
          ? `File "/data/${clean}" was not found in the workspace.`
          : errorText(err),
      );
      return;
    }
  } else {
    if (workspace.folders.has(rootSeg)) {
      toast(`Workspace path "/data/${clean}" is shadowed by a mounted local folder.`);
      return;
    }
    const memStat = workspace.memory.stat(`/${clean}`);
    if (!memStat) {
      toast(`File "/data/${clean}" was not found in the workspace.`);
      return;
    }
    if (memStat.type === "dir") {
      toast(`Cannot open directory "/data/${clean}" in a GUI app; select a regular file.`);
      return;
    }
    if (memStat.type !== "file") {
      toast(`Refusing to open non-regular entry "/data/${clean}" (${memStat.type}) in a GUI app.`);
      return;
    }
    initialIno = memStat.ino;
    initialSize = memStat.size;
    initialMtimeMs = memStat.mtimeMs;
  }

  try {
    const { buildGuiFileLaunchGuards, resolveGuiFileBinding } = await import("./gui-file-binding.ts");
    const fresh = await resolveGuiFileBinding(workspace, path, localMounts);
    const initialBinding = {
      wsPath: fresh.wsPath,
      guestPath: fresh.guestPath,
      ...(initialMountId !== undefined ? { mountId: initialMountId } : {}),
      ...(initialIno !== undefined ? { memoryIno: initialIno } : {}),
      ...(typeof initialSize === "number" ? { fileSize: initialSize } : {}),
      ...(typeof initialMtimeMs === "number" ? { fileMtimeMs: initialMtimeMs } : {}),
    };
    const guards = buildGuiFileLaunchGuards({
      workspace,
      localMounts,
      rawPath: path,
      fresh,
      binding: initialBinding,
    });
    await guards.revalidateFile();

    if (mockOverride && mockChosen) {
      mockOverride.onLaunch(mockChosen, [guards.guestPath]);
      return;
    }
    if (!currentRuntime || runtime !== currentRuntime || !currentRuntime.hasDisplay || !build || !chosen) {
      toast("Container runtime changed; please retry opening in GUI app.", "info");
      return;
    }
    await launchApp(build, chosen.label, chosen.exec, [guards.guestPath], guards.launchOptions);
  } catch (error) {
    toast(errorText(error));
  }
}

const explorer = new Explorer($("#tree"), workspace, {
  // Only a new file takes the focus, so the keyboard stays with the tree otherwise.
  open: (path, editing) => void openFile(path, editing ? "edit" : undefined, editing),
  canOpenInGuiApp: () => {
    if (mockGuiAppsOverride?.apps.length) return true;
    if (!runtime?.hasDisplay || !selectedTool || !selectedBuild) return false;
    return guiApps(apps, selectedTool, selectedBuild).length > 0;
  },
  openInGuiApp: (path, entry) => void openFileInGuiApp(path, entry),
  terminalHere: (dir) => typeInTerminal(`cd '/data${dir ? `/${dir}` : ""}'\r`),
  renamed: (from, to) => {
    for (const path of [...tabs.keys()]) {
      if (path === from || path.startsWith(`${from}/`)) {
        const wasActive = activeTab === path;
        closeTab(path);
        if (wasActive) void openFile(to + path.slice(from.length));
      }
    }
  },
  deleted: (path) => {
    for (const open of [...tabs.keys()]) if (open === path || open.startsWith(`${path}/`)) closeTab(open);
  },
  error: (message) => toast(message),
});

async function refresh(): Promise<void> {
  await explorer.refresh();
  form?.setFiles(await workspace.find(/./));
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function refreshSoon(delay = 300): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), delay);
}
workspace.memory.onChange(() => refreshSoon());

async function addFiles(files: Iterable<File>): Promise<void> {
  const dir = explorer.currentDir();
  try {
    for (const file of files) {
      await workspace.write(await workspace.unique(dir, file.name), new Uint8Array(await file.arrayBuffer()));
    }
  } catch (error) {
    toast(`Upload failed: ${errorText(error)}`);
  }
  if (dir) explorer.expand(dir);
  await refresh();
}

const uploadInput = $<HTMLInputElement>("#upload-input");
uploadInput.addEventListener("change", () => {
  if (uploadInput.files) void addFiles(uploadInput.files);
  uploadInput.value = "";
});
$("#upload").addEventListener("click", () => uploadInput.click());
$("#refresh").addEventListener("click", () => void refresh());
$("#new-file").addEventListener("click", () => void explorer.create("file"));
$("#new-notebook").addEventListener("click", () => void explorer.create("notebook"));
$("#new-folder").addEventListener("click", () => void explorer.create("folder"));
$("#example").addEventListener("click", async (event) => {
  const trigger = event.currentTarget as HTMLButtonElement;
  trigger.disabled = true;
  try {
    const response = await fetch(EXAMPLE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    workspace.memory.writeFile("/mni152.nii.gz", new Uint8Array(await response.arrayBuffer()));
    await refresh();
    await openFile("mni152.nii.gz");
  } catch (error) {
    appendLog(`Example failed: ${errorText(error)}\n`);
  } finally {
    trigger.disabled = false;
  }
});

const mountButton = $<HTMLButtonElement>("#mount");
mountButton.disabled = true;
const localMounts = new LazyLocalMounts({ workspace });
mountLocalFoldersPanel({
  host: $("#local-folders"),
  workspace,
  localMounts,
  refreshExplorer: refresh,
  expandFolder: (name) => explorer.expand(name),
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
    explorer.expand(mounted.name);
    await refresh();
    toast(
      `Mounted /data/${mounted.name} (${mounted.kind === "file-list" ? "read-only snapshot" : mounted.access === "readwrite" ? "read-write" : "read-only"})`,
    );
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) toast(`Mount failed: ${errorText(error)}`);
  }
});

const explorerPanel = $("#explorer");
explorerPanel.addEventListener("dragover", (event) => { event.preventDefault(); explorerPanel.classList.add("over"); });
explorerPanel.addEventListener("dragleave", () => explorerPanel.classList.remove("over"));
explorerPanel.addEventListener("drop", (event) => {
  event.preventDefault();
  explorerPanel.classList.remove("over");
  if (event.dataTransfer?.files.length) void addFiles(event.dataTransfer.files);
});

// Terminal inside the selected container.

const shellTerminal = new ShellTerminal($("#terminal"), {
  // Pick up files the shell writes into mounted folders.
  onOutput: () => refreshSoon(800),
});
shellTerminal.terminal.writeln("\x1b[2mThe terminal opens once the container runtime has started.\x1b[0m");

let shellBuild: string | undefined;
/** The per-container shell (the default) or the Modules shell, outside the containers, with `module load`. */
let shellMode: "container" | "modules" = "container";
let modules: ModuleSystem | undefined;

function typeInTerminal(text: string): void {
  shellTerminal.type(text);
}

async function startShell(build: string): Promise<void> {
  if (!runtime) return;
  const current = runtime;
  shellBuild = build;
  $("#terminal-build").textContent = build;
  await shellTerminal.start(build, (cols, rows) => current.shell(build, cols, rows));
}

function startModulesShell(): Promise<void> {
  if (!runtime) return Promise.resolve();
  modules ??= new ModuleSystem(runtime, { files: workspace, info: (tool) => apps[`${tool}_arm64`] });
  const system = modules;
  shellBuild = undefined;
  $("#terminal-build").textContent = "modules";
  return shellTerminal.start("the base system, outside the containers", (cols, rows) => system.shell(cols, rows));
}

function setShellMode(mode: "container" | "modules"): void {
  for (const toggle of document.querySelectorAll<HTMLButtonElement>("#shell-mode button")) {
    toggle.setAttribute("aria-pressed", String(toggle.dataset.mode === mode));
  }
  if (mode === shellMode && shellTerminal.running) return;
  shellMode = mode;
  if (mode === "modules") void startModulesShell();
  else if (selectedBuild) void startShell(selectedBuild);
}
for (const toggle of document.querySelectorAll<HTMLButtonElement>("#shell-mode button")) {
  toggle.addEventListener("click", () => setShellMode(toggle.dataset.mode === "modules" ? "modules" : "container"));
}
$("#restart").addEventListener("click", () => {
  if (shellMode === "modules") void startModulesShell();
  else if (selectedBuild) void startShell(selectedBuild);
});

// Types `module load tool/version` for the selected build in the Modules shell.
$("#load-module").addEventListener("click", () => {
  const build = catalogue.get(selectedTool ?? "")?.find((entry) => entry.id === selectedBuild);
  if (!runtime || !build) return;
  if (shellMode !== "modules" || !shellTerminal.running) setShellMode("modules");
  typeInTerminal(`module load ${build.tool}/${build.version}\r`);
});

// Container picker and tool panel.

let catalogue = new Map<string, Build[]>();
let apps: Record<string, AppInfo> = {};
let selectedTool: string | undefined;
let selectedBuild: string | undefined;
let form: ToolForm | undefined;
let running = false;
const toolList = $("#tool-list");
const search = $<HTMLInputElement>("#search");
const buildSelect = $<HTMLSelectElement>("#build");
const runButton = $<HTMLButtonElement>("#run");
const output = $("#console");

function renderToolList(): void {
  const query = search.value.trim().toLowerCase();
  const items: HTMLElement[] = [];
  for (const [tool, builds] of catalogue) {
    const info = apps[`${tool}_arm64`];
    const haystack = `${tool} ${info?.categories?.join(" ") ?? ""} ${info?.description ?? ""}`.toLowerCase();
    if (query && !haystack.includes(query)) continue;
    const item = document.createElement("li");
    const pick = button("", info?.description?.slice(0, 200) ?? tool, () => void selectTool(tool));
    pick.className = tool === selectedTool ? "current" : "";
    const name = document.createElement("span");
    name.textContent = tool;
    const meta = document.createElement("span");
    meta.className = "muted";
    meta.textContent = `${toolForms.has(tool) ? "form · " : ""}${builds[0].version}`;
    pick.append(name, meta);
    item.append(pick);
    items.push(item);
  }
  toolList.replaceChildren(...items);
}
search.addEventListener("input", renderToolList);

let toolSelectGen = 0;

async function selectTool(tool: string, build?: string): Promise<void> {
  const builds = catalogue.get(tool);
  if (!builds) return;
  const gen = ++toolSelectGen;
  selectedTool = tool;
  history.replaceState(null, "", `?container=${encodeURIComponent(tool)}`);
  renderToolList();
  $("#tool").hidden = false;
  $("#tool-name").textContent = tool;
  const info = apps[`${tool}_arm64`];
  $("#tool-description").textContent = info?.description?.replace(/\s+/g, " ").slice(0, 600) ?? "";
  buildSelect.replaceChildren(...builds.map((entry) => new Option(`${entry.version} · ${entry.date}`, entry.id)));
  const chosenBuild = build && builds.some((entry) => entry.id === build) ? build : builds[0].id;
  buildSelect.value = chosenBuild;
  // Start build selection immediately BEFORE awaiting file discovery so an older tool selection
  // can never finish later and overwrite selectedBuild or a manual version change.
  const buildPromise = selectBuild(chosenBuild);

  const descriptors = toolForms.get(tool) ?? [];
  const formHost = $("#tool-form");
  formHost.replaceChildren();
  let currentFiles: string[] = [];

  const mountDescriptor = (idx: number) => {
    const descriptor = descriptors[idx];
    form = descriptor ? toolForm(descriptor, updateRun) : undefined;
    const nodes: Node[] = [];
    if (descriptors.length > 1) {
      const pickerEl = document.createElement("select");
      pickerEl.setAttribute("aria-label", "Tool form");
      pickerEl.style.marginBottom = "8px";
      descriptors.forEach((d, i) => pickerEl.add(new Option(d.name, String(i))));
      pickerEl.value = String(idx);
      pickerEl.addEventListener("change", () => mountDescriptor(Number(pickerEl.value)));
      nodes.push(pickerEl);
    }
    if (form) {
      form.setFiles(currentFiles);
      nodes.push(form.element);
    }
    formHost.replaceChildren(...nodes);
    runButton.hidden = !form;
    updateRun();
  };

  output.hidden = true;
  mountDescriptor(0);
  if (descriptors.length > 0) {
    const found = await workspace.find(/./);
    if (gen !== toolSelectGen) return;
    currentFiles = found;
    if (form) form.setFiles(currentFiles);
  }
  await buildPromise;
}

function renderGuiApps(build: string): void {
  const list = selectedTool ? guiApps(apps, selectedTool, build) : [];
  $("#tool-apps").hidden = !list.length || !runtime?.hasDisplay;
  $("#apps").replaceChildren(...list.map(({ label, exec }) => {
    const chip = button(`▶ ${label}`, `Run ${exec} in /data on the Display tab`, () => {
      const rawArgs = $<HTMLInputElement>("#app-args").value.trim();
      let parsedArgs: string[] = [];
      if (rawArgs) {
        try {
          parsedArgs = parseArgv(rawArgs);
        } catch (error) {
          toast(errorText(error));
          return;
        }
      }
      void launchApp(build, label, exec, parsedArgs);
    });
    chip.className = "launch";
    return chip;
  }));
}

async function selectBuild(build: string): Promise<void> {
  selectedBuild = build;
  updateSaveArchiveButton();
  renderGuiApps(build);
  const commands = $("#commands");
  commands.replaceChildren();
  if (shellMode === "container" && shellBuild !== build) void startShell(build);
  const names = await runtime!.commands(build);
  if (selectedBuild !== build) return;
  $("#tool-commands").hidden = !names.length;
  commands.replaceChildren(...names.slice(0, 400).map((name) => {
    const chip = button(name, `Type ${name} in the terminal`, () => typeInTerminal(`${name} `));
    return chip;
  }));
}
  buildSelect.addEventListener("change", () => {
    void selectBuild(buildSelect.value);
    updateSaveArchiveButton();
  });

function updateRun(): void {
  let valid = false;
  try {
    form?.argv();
    valid = true;
  } catch {}
  runButton.disabled = !runtime || running || !valid;
}

runButton.addEventListener("click", async () => {
  if (!runtime || !form || !selectedBuild || running) return;
  running = true;
  updateRun();
  runButton.textContent = "Running…";
  output.hidden = false;
  try {
    const argv = form.argv();
    output.textContent = `$ ${argv.join(" ")}\n`;
    const result = await runtime.run(selectedBuild, argv);
    output.textContent += result.stdout + result.stderr;
    output.textContent += `[exit ${result.exitCode} · ${(result.milliseconds / 1000).toFixed(1)} s]\n`;
    await refresh();
    for (const path of result.changed) await openFile(path);
  } catch (error) {
    output.textContent += `${errorText(error)}\n`;
  } finally {
    running = false;
    runButton.textContent = "Run";
    updateRun();
  }
});

// Start-up.

async function loadApps(): Promise<void> {
  try {
    const path = "/neurocommand/neurodesk/apps.json";
    const size = (await runtime!.cvmfs.getattr(path)).size ?? 0;
    const file = await runtime!.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
    apps = JSON.parse(new TextDecoder().decode(await file.read(0, size)));
  } catch (error) {
    appendLog(`Could not read the Neurodesk app list: ${errorText(error)}\n`);
  }
}

const traffic = $("#traffic");
let trafficFrame = 0;
let quietTimer: ReturnType<typeof setTimeout> | undefined;
function showTraffic(stats: TrafficStats): void {
  cancelAnimationFrame(trafficFrame);
  trafficFrame = requestAnimationFrame(() => {
    traffic.hidden = false;
    traffic.textContent = `CVMFS ⇣ ${stats.requests.toLocaleString()} objects · ${formatSize(stats.bytes)}`;
    traffic.title = "Data fetched from the Neurodesk CVMFS mirror this session. The first use of a program downloads its files.";
  });
  // Stay "loading" across the short gaps between requests, so the state does not flicker.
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

async function start(): Promise<void> {
  const started = performance.now();
  runtimeStatus.textContent = "Booting Linux and mounting CVMFS…";
  let disk: DiskCache | undefined;
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    disk = await DiskCache.open(repository).catch(() => undefined);
    activeDiskCache = disk;
    const trackedFetch = countingFetch(showTraffic);
    const appGpu = new URLSearchParams(location.search).get("appgpu") === "1";
    runtime = await ContainerRuntime.start({
      sqlite,
      fetch: trackedFetch,
      workspace: workspace.memory,
      disk,
      containerSource: getContainerSourceMode(),
      boot: (mounts) => bootContainerKernel({
        mounts,
        log: (message) => appendLog(`${message}\n`),
        display: displayWanted ? initialDisplaySize() : undefined,
      }),
      display: displayWanted
        ? { images: X_IMAGE_BASES, fetch: trackedFetch, log: appendLog, appGpu }
        : undefined,
    });
    $<HTMLButtonElement>("#show-display").hidden = !runtime.hasDisplay;
    await localMounts.attachRuntime(runtime);
    [catalogue] = await Promise.all([runtime.tools(), loadApps()]);
    $("#tool-count").textContent = `· ${catalogue.size} tools`;
    search.disabled = false;
    $<HTMLButtonElement>("#restart").disabled = false;
    renderToolList();
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    const laggingRev = runtime.cvmfs.laggingMirrors[0]?.revision;
    runtimeStatus.textContent = runtime.cvmfs.mode === "offline"
      ? `Offline (cached CVMFS r${runtime.cvmfs.snapshot.revision}) · ${elapsed} s`
      : runtime.cvmfs.mode === "cached-lagging"
        ? `Cached CVMFS r${runtime.cvmfs.snapshot.revision} (mirrors at r${laggingRev ?? "?"}) · ${elapsed} s`
        : `Ready · CVMFS revision ${runtime.cvmfs.snapshot.revision} · ${elapsed} s`;
    runtimeStatus.classList.add("ready");
    // Ports open at start-up belong to the base system, not to a container.
    for (const port of await runtime.listeningPorts().catch(() => [])) knownPorts.add(port);
    setInterval(() => void watchPorts(), 3000);
    const wanted = new URLSearchParams(location.search).get("container") ?? "niimath";
    await selectTool(catalogue.has(wanted) ? wanted : catalogue.keys().next().value!);
  } catch (error) {
    if (activeDiskCache === disk) activeDiskCache = undefined;
    disk?.close();
    runtimeStatus.textContent = `Failed: ${errorText(error)}`;
    runtimeStatus.classList.add("failed");
    appendLog(`\n${errorText(error)}\n`);
  }
}

activate("");
void startGuestProxy();
void (async () => {
  localMounts.prewarm();
  await opfs.initOnStartup({
    onProgress: (msg) => { runtimeStatus.textContent = msg; },
  });
  if (isOpfsSupported()) persistCheckbox.disabled = false;
  syncPersistUi();
  await localMounts.restore().catch(() => {});
  if (localMounts.capability !== "none") mountButton.disabled = false;
  await refresh();
  const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  if (isLoopback && new URLSearchParams(location.search).get("e2e") === "1") {
    const { installContainersE2EHooks } = await import("./e2e-hooks.ts");
    installContainersE2EHooks({
      workspace,
      localMounts,
      refreshExplorer: refresh,
      openDisplayWith: (vm, x) => mountDisplayTabWith(vm, x),
      setMockGuiApps: (list, onLaunch) => {
        mockGuiAppsOverride = list && onLaunch ? { apps: list, onLaunch } : undefined;
      },
    });
  }
  const skipBoot =
    new URLSearchParams(location.search).get("noboot") === "1" ||
    (() => {
      try {
        return sessionStorage.getItem("neurodesk.noboot") === "1";
      } catch {
        return false;
      }
    })();
  if (skipBoot) {
    runtimeStatus.textContent = "Workspace restored (VM boot deferred)";
    return;
  }
  await start();
})();
