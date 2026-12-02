import "@xterm/xterm/css/xterm.css";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { MemoryFs, type WorkerKernel } from "unkernel/web";
import { FolderFs } from "../container/folder.ts";
import { ContainerRuntime, type Build } from "../container/runtime.ts";
import { Explorer } from "./explorer.ts";
import { formatSize, Workspace } from "./files.ts";
import { toolForm, toolForms, type ToolForm } from "./form.ts";
import { bootContainerKernel } from "../container/boot.ts";
import { guestPath, guestUrl, serveGuest } from "../container/guest.ts";
import { PythonKernel } from "../container/kernel.ts";
import { ModuleSystem } from "../container/modules.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { notebookView } from "./notebook.ts";
import { displayView, type DisplayView } from "./display.ts";
import { ShellTerminal } from "./terminal.ts";
import { ask, toast } from "./ui.ts";
import { editable, editor, viewFor, type View } from "./viewers.ts";
import { addViewSwitcher } from "../views.ts";
import "./style.css";

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
addViewSwitcher($("header"), "containers", $("header h1"));
const runtimeStatus = $("#runtime");
const log = $("#log");

const workspace = new Workspace(new MemoryFs());
let runtime: ContainerRuntime | undefined;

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
  activeTab = path || undefined;
  for (const [key, entry] of tabs) {
    const active = key === path;
    entry.tab.setAttribute("aria-selected", String(active));
    entry.panel.hidden = !active;
    if (active) entry.view.shown?.();
  }
  $("#no-tabs").hidden = tabs.size > 0;
  explorer.highlight(activeTab);
}

function closeTab(path: string): void {
  const entry = tabs.get(path);
  if (!entry) return;
  kernels.get(path)?.shutdown();
  kernels.delete(path);
  entry.view.dispose?.();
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

// Graphical apps: the X screen in a Display tab.

const DISPLAY_TAB = "display";
/** Where to read the X server (the desktop's guest image): this deployment's copy, else the published one. */
const X_IMAGES = [
  new URL(`${import.meta.env.BASE_URL}images/neurodesktop.erofs`, document.baseURI).href,
  "https://neurodesk.github.io/neurodesktop.wasm/images/neurodesktop.erofs",
];
const displayWanted = new URLSearchParams(location.search).get("gui") !== "0";
let display: DisplayView | undefined;
let knownWindows = new Set<string>();

function openDisplay(): DisplayView | undefined {
  const x = runtime?.display;
  if (!runtime || !x) return undefined;
  if (!display || !tabs.has(DISPLAY_TAB)) {
    const view = displayView(runtime.kernel as WorkerKernel, x, (windows) => {
      const fresh = windows.filter((window) => !knownWindows.has(window.id));
      knownWindows = new Set(windows.map((window) => window.id));
      if (fresh.length && activeTab !== DISPLAY_TAB) {
        toast(`${fresh[0].title || "A window"} opened on the display.`, "info", { label: "Show", run: () => openDisplay() });
      }
    });
    display = view;
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.role = "tab";
    const label = button("▣ Display", "The X display of graphical apps (DISPLAY=:0 in every container)", () => activate(DISPLAY_TAB));
    label.className = "tab-label";
    const close = button("×", "Close (apps keep running)", () => closeTab(DISPLAY_TAB));
    close.className = "tab-close";
    tab.append(label, close);
    tabBar.append(tab);
    tabPanels.append(view.element);
    tabs.set(DISPLAY_TAB, { path: DISPLAY_TAB, tab, panel: view.element, view });
  }
  activate(DISPLAY_TAB);
  return display;
}

async function startDisplay(): Promise<void> {
  const view = openDisplay();
  if (!view || !runtime?.display) return;
  if (runtime.display.running) return;
  view.status("Starting the X server…");
  try {
    await runtime.display.start();
    view.status("");
  } catch (error) {
    view.status(`The X server failed: ${errorText(error)}`);
    appendLog(`${errorText(error)}\n`);
  }
}

async function launchApp(build: string, label: string, command: string): Promise<void> {
  if (!runtime) return;
  const view = openDisplay();
  view?.status(runtime.display?.running ? `Starting ${label}…` : "Starting the X server…");
  try {
    const started = runtime.launch(build, command);
    void runtime.display?.start().then(() => view?.status(`Starting ${label}… The first start downloads it from CVMFS (see the counter at the top): large apps such as FSLeyes take 10 minutes or more.`), () => {});
    const { exited } = await started;
    void exited.then((result) => {
      view?.status("");
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
        toast(`${label} exited with code ${result.exitCode}.${detail ? ` ${detail}` : ""}`);
        appendLog(`$ ${command}\n${result.stdout}${result.stderr}[exit ${result.exitCode}]\n`);
      }
    }, (error) => toast(`${label}: ${errorText(error)}`));
  } catch (error) {
    view?.status(`Could not start ${label}: ${errorText(error)}`);
    toast(`Could not start ${label}: ${errorText(error)}`);
  }
}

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

const explorer = new Explorer($("#tree"), workspace, {
  // Only a new file takes the focus, so the keyboard stays with the tree otherwise.
  open: (path, editing) => void openFile(path, editing ? "edit" : undefined, editing),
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
const picker = (window as unknown as { showDirectoryPicker?: (options: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
if (!picker) {
  mountButton.disabled = true;
  mountButton.title = "This browser cannot share folders (try Chrome or Edge).";
}
async function mountHandle(handle: FileSystemDirectoryHandle): Promise<string> {
  if (!runtime) throw new Error("Wait for the container runtime to start");
  let name = handle.name.replace(/[^\w.+-]/g, "_") || "folder";
  while (workspace.folders.has(name) || workspace.memory.exists(`/${name}`)) name += "_";
  const fs = new FolderFs(handle);
  await runtime.mountFolder(name, fs);
  workspace.folders.set(name, fs);
  explorer.expand(name);
  await refresh();
  return name;
}
mountButton.addEventListener("click", async () => {
  try {
    await mountHandle(await picker!.call(window, { mode: "readwrite" }));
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
$("#show-display").addEventListener("click", () => void startDisplay());

/** The display's size at boot: the tab area, as the Display tab will show it. */
function displaySize(): { width: number; height: number } {
  const area = tabPanels.getBoundingClientRect();
  const scale = Math.min(1, 1440 / Math.max(1, area.width), 900 / Math.max(1, area.height));
  return { width: Math.max(640, Math.round(area.width * scale)), height: Math.max(480, Math.round(area.height * scale)) };
}

// Container picker and tool panel.

interface AppEntry { version: string; exec: string; apptainer_args?: string[] }
interface AppInfo { description?: string; categories?: string[]; citation?: string; apps?: Record<string, AppEntry> }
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

async function selectTool(tool: string, build?: string): Promise<void> {
  const builds = catalogue.get(tool);
  if (!builds) return;
  selectedTool = tool;
  history.replaceState(null, "", `?container=${encodeURIComponent(tool)}`);
  renderToolList();
  $("#tool").hidden = false;
  $("#tool-name").textContent = tool;
  const info = apps[`${tool}_arm64`];
  $("#tool-description").textContent = info?.description?.replace(/\s+/g, " ").slice(0, 600) ?? "";
  buildSelect.replaceChildren(...builds.map((entry) => new Option(`${entry.version} · ${entry.date}`, entry.id)));
  buildSelect.value = build && builds.some((entry) => entry.id === build) ? build : builds[0].id;
  const descriptor = toolForms.get(tool);
  form = descriptor ? toolForm(descriptor, updateRun) : undefined;
  $("#tool-form").replaceChildren(...(form ? [form.element] : []));
  runButton.hidden = !form;
  output.hidden = true;
  if (form) form.setFiles(await workspace.find(/./));
  await selectBuild(buildSelect.value);
}

/** The graphical apps apps.json lists for `build`, as [label, exec]. */
function guiApps(tool: string, build: string): [string, string][] {
  const found: [string, string][] = [];
  for (const [name, entry] of Object.entries(apps[`${tool}_arm64`]?.apps ?? {})) {
    if (!entry.exec) continue;
    // "fsleyesGUI-fsl_arm64 6.0.7.24" with the build date in `version`.
    const match = /^(.*)-[^ ]*_arm64 (\S+)$/.exec(name);
    if (!match) continue;
    const [, label, version] = match;
    if (build !== `${tool}_arm64_${version}_${entry.version}` && build !== `${tool}_${version}_arm64_${entry.version}`) continue;
    found.push([label.replace(/\s*GUI$/, "") || entry.exec, entry.exec]);
  }
  return found;
}

function renderGuiApps(build: string): void {
  const list = selectedTool ? guiApps(selectedTool, build) : [];
  $("#tool-apps").hidden = !list.length || !runtime?.display;
  $("#apps").replaceChildren(...list.map(([label, exec]) => {
    const chip = button(`▶ ${label}`, `Run ${exec} in /data on the Display tab`, () => {
      const args = $<HTMLInputElement>("#app-args").value.trim();
      void launchApp(build, label, args ? `${exec} ${args}` : exec);
    });
    chip.className = "launch";
    return chip;
  }));
}

async function selectBuild(build: string): Promise<void> {
  selectedBuild = build;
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
buildSelect.addEventListener("change", () => void selectBuild(buildSelect.value));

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
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    runtime = await ContainerRuntime.start({
      sqlite,
      fetch: countingFetch(showTraffic),
      workspace: workspace.memory,
      boot: (mounts) => bootContainerKernel({
        mounts,
        log: (message) => appendLog(`${message}\n`),
        display: displayWanted ? displaySize() : undefined,
      }),
      display: displayWanted ? { images: X_IMAGES, log: appendLog, appGpu: new URLSearchParams(location.search).get("appgpu") === "1" } : undefined,
    });
    $<HTMLButtonElement>("#show-display").hidden = !runtime.display;
    [catalogue] = await Promise.all([runtime.tools(), loadApps()]);
    $("#tool-count").textContent = `· ${catalogue.size} tools`;
    search.disabled = false;
    $<HTMLButtonElement>("#restart").disabled = false;
    renderToolList();
    runtimeStatus.textContent = `Ready · CVMFS revision ${runtime.cvmfs.snapshot.revision} · ${((performance.now() - started) / 1000).toFixed(1)} s`;
    runtimeStatus.classList.add("ready");
    // Ports open at start-up belong to the base system, not to a container.
    for (const port of await runtime.listeningPorts().catch(() => [])) knownPorts.add(port);
    setInterval(() => void watchPorts(), 3000);
    const wanted = new URLSearchParams(location.search).get("container") ?? "niimath";
    await selectTool(catalogue.has(wanted) ? wanted : catalogue.keys().next().value!);
  } catch (error) {
    runtimeStatus.textContent = `Failed: ${errorText(error)}`;
    runtimeStatus.classList.add("failed");
    appendLog(`\n${errorText(error)}\n`);
  }
}

activate("");
void startGuestProxy();
void refresh();
void start();
