/**
 * QSMxT in the browser (qsmxt.html): the qsmxt CLI and TUI, compiled to WebAssembly (WASI with
 * threads), in an xterm.js terminal, with the files at /data in an explorer and NiiVue tabs.
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ILink } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Explorer } from "../app/explorer.ts";
import { formatSize, type Entry } from "../app/files.ts";
import { ask, toast } from "../app/ui.ts";
import { editable, editor, NIIVUE, viewFor, type View } from "../app/viewers.ts";
import "../app/style.css";
import "./style.css";
import type { Dcm2niixRequest, Dcm2niixResult } from "./dcm2niix-worker.ts";
import { WasiProcess, type HostCalls } from "./process.ts";
import { Shell } from "./shell.ts";
import { resolvePath, splitPath, Vfs, VfsError } from "./vfs.ts";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const params = new URLSearchParams(location.search);
const WASM_URL = params.get("wasm") ?? new URL("qsmxt/qsmxt.wasm", document.baseURI).href;
const EXAMPLE_BASE = "https://huggingface.co/datasets/qsmxt/qsm-example-data/resolve/main";
const EXAMPLE_DIR = "/data/qsm-example";
const status = $("#runtime");

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setStatus(text: string, kind: "" | "ready" | "failed" | "busy" = ""): void {
  status.textContent = text;
  status.className = kind;
}

const progress = $<HTMLProgressElement>("#progress");
function showProgress(label: string, done: number, total: number): void {
  progress.hidden = false;
  progress.max = total || 1;
  progress.value = total ? done : 0;
  if (!total) progress.removeAttribute("value");
  progress.title = label;
  setStatus(`${label} ${formatSize(done)}${total ? ` of ${formatSize(total)}` : ""}`, "busy");
}
function hideProgress(): void {
  progress.hidden = true;
}

// Cross-origin isolation, which shared wasm memory (threads) needs: a static host cannot set the
// headers, so public/isolation.js adds them and the page reloads under it once.
async function isolate(): Promise<boolean> {
  if (crossOriginIsolated) return true;
  if (!("serviceWorker" in navigator)) return false;
  if (navigator.serviceWorker.controller && sessionStorage.getItem("qsmxt-isolation-reload")) return false;
  await navigator.serviceWorker.register(new URL("isolation.js", document.baseURI), { scope: "./" });
  await navigator.serviceWorker.ready;
  sessionStorage.setItem("qsmxt-isolation-reload", "1");
  location.reload();
  return new Promise(() => {});
}

// The file system: /data is the workspace, /tmp and the caches are QSMxT's own.
const vfs = new Vfs();
vfs.mkdirp("/data");
vfs.mkdirp("/tmp");
vfs.mkdirp("/home/qsmxt");
vfs.mkdirp("/cache/models");

/** The explorer's view of /data (paths relative to it). */
const workspace = {
  abs: (path: string) => `/data${path ? `/${path}` : ""}`,
  async list(path: string): Promise<Entry[]> {
    return vfs.list(this.abs(path))
      .map(([name, node]) => ({ name, path: path ? `${path}/${name}` : name, dir: node.kind === "dir", size: node.kind === "file" ? node.size : undefined }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  },
  async read(path: string): Promise<Uint8Array> {
    return vfs.readFile(this.abs(path)).slice();
  },
  async write(path: string, bytes: Uint8Array): Promise<void> {
    vfs.writeFile(this.abs(path), bytes);
  },
  async remove(path: string): Promise<void> {
    vfs.remove(this.abs(path));
  },
  async rename(from: string, to: string): Promise<void> {
    if (vfs.exists(this.abs(to))) throw new Error(`/data/${to} already exists`);
    vfs.rename(this.abs(from), this.abs(to));
  },
  async mkdir(path: string): Promise<void> {
    vfs.mkdirp(this.abs(path));
  },
  async exists(path: string): Promise<boolean> {
    return vfs.exists(this.abs(path));
  },
  async unique(dir: string, name: string): Promise<string> {
    const dot = name.indexOf(".");
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let i = 0; ; i++) {
      const candidate = `${dir ? `${dir}/` : ""}${stem}${i ? `-${i}` : ""}${extension}`;
      if (!vfs.exists(this.abs(candidate))) return candidate;
    }
  },
};

// Tabs.

interface Tab { path: string; tab: HTMLElement; panel: HTMLElement; view: View }
const tabs = new Map<string, Tab>();
let activeTab: string | undefined;
const tabBar = $("#tab-bar");
const tabPanels = $("#tab-panels");

function button(label: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.title = title;
  element.addEventListener("click", onClick);
  return element;
}

function dataPath(abs: string): string | undefined {
  return abs === "/data" ? "" : abs.startsWith("/data/") ? abs.slice(6) : undefined;
}

function activate(path: string): void {
  activeTab = path || undefined;
  for (const [key, entry] of tabs) {
    const active = key === path;
    entry.tab.setAttribute("aria-selected", String(active));
    entry.panel.hidden = !active;
    if (active) entry.view.shown?.();
  }
  document.body.classList.toggle("has-tabs", tabs.size > 0);
  explorer.highlight(activeTab ? dataPath(activeTab) : undefined);
  fit.fit();
}

function closeTab(path: string): void {
  const entry = tabs.get(path);
  if (!entry) return;
  entry.view.dispose?.();
  entry.tab.remove();
  entry.panel.remove();
  tabs.delete(path);
  if (activeTab === path) activate([...tabs.keys()].pop() ?? "");
  else activate(activeTab ?? "");
}

/** Opens the file at absolute `path` in a tab. Text opens in the editor when `edit` is set. */
function openFile(path: string, edit = false): void {
  const name = path.split("/").pop()!;
  let bytes: Uint8Array;
  try {
    bytes = vfs.readFile(path).slice();
  } catch (error) {
    toast(`Could not open ${path}: ${errorText(error)}`);
    return;
  }
  const editing = edit && editable(name, bytes);
  let label: HTMLButtonElement | undefined;
  const dirty = document.createElement("span");
  dirty.className = "dirty";
  const view: View & { save?: () => void } = editing
    ? editor(name, bytes, (contents) => {
      vfs.writeFile(path, contents.slice());
      dirty.textContent = "";
      label?.classList.remove("unsaved");
    }, (changed) => {
      dirty.textContent = changed ? "● unsaved · Ctrl+S saves" : "";
      label?.classList.toggle("unsaved", changed);
    })
    : viewFor(name, bytes);
  const panel = document.createElement("div");
  panel.className = "panel";
  const bar = document.createElement("div");
  bar.className = "panel-bar";
  const where = document.createElement("code");
  where.textContent = `${path} · ${formatSize(bytes.length)}`;
  const download = document.createElement("a");
  download.textContent = "Download";
  download.href = URL.createObjectURL(new Blob([bytes.slice()]));
  download.download = name;
  bar.append(where, dirty);
  if (editing) bar.append(button("Save", "Save (Ctrl+S)", () => view.save?.()));
  else if (editable(name, bytes)) bar.append(button("Edit", "Edit as text", () => openFile(path, true)));
  bar.append(button("Reload", "Read the file again", () => openFile(path, editing)), download);
  panel.append(bar, view.element);
  const disposeView = view.dispose;
  view.dispose = () => {
    disposeView?.();
    URL.revokeObjectURL(download.href);
  };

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
    label = button(name, path, () => activate(path));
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
  if (editing) view.focus?.();
}

// Explorer.

const explorer = new Explorer($("#tree"), workspace, {
  open: (path, editing) => openFile(workspace.abs(path), editing),
  terminalHere: (dir) => {
    if (shell.busy) return toast("Wait for the running command to finish (or stop it).", "info");
    shell.execute(`cd '${workspace.abs(dir)}'`);
    terminal.focus();
  },
  renamed: (from, to) => {
    for (const path of [...tabs.keys()]) {
      const rel = dataPath(path);
      if (rel !== undefined && (rel === from || rel.startsWith(`${from}/`))) {
        closeTab(path);
        openFile(workspace.abs(to + rel.slice(from.length)));
      }
    }
  },
  deleted: (path) => {
    for (const open of [...tabs.keys()]) {
      const rel = dataPath(open);
      if (rel !== undefined && (rel === path || rel.startsWith(`${path}/`))) closeTab(open);
    }
  },
  error: (message) => toast(message),
}, {
  notebooks: false,
  emptyText: "Drop files or folders here (NIfTI, BIDS or DICOM), or:",
  emptyActions: [["Upload files", "#upload"], ["Upload a folder", "#upload-folder"], ["Get example data", "#example"]],
  location: "/data",
});

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
function refreshSoon(delay = 400): void {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void explorer.refresh(), delay);
}
vfs.onChange((path) => { if (path.startsWith("/data")) refreshSoon(); });

async function addFiles(files: Iterable<[string, File]>): Promise<void> {
  const dir = explorer.currentDir();
  let count = 0;
  let bytes = 0;
  try {
    for (const [relative, file] of files) {
      const target = dir ? `${dir}/${relative}` : relative;
      const path = relative.includes("/") ? target : await workspace.unique(dir, relative);
      vfs.writeFile(workspace.abs(path), new Uint8Array(await file.arrayBuffer()));
      count++;
      bytes += file.size;
      if (count % 50 === 0) setStatus(`Adding files… ${count}`, "busy");
    }
  } catch (error) {
    toast(`Upload failed: ${errorText(error)}`);
  }
  setStatus("Ready", "ready");
  if (count) toast(`Added ${count} file${count === 1 ? "" : "s"} (${formatSize(bytes)}) to /data${dir ? `/${dir}` : ""}`, "info");
  if (dir) explorer.expand(dir);
  await explorer.refresh();
}

/** Every file in a dropped folder, with its path inside the drop. */
async function droppedFiles(items: DataTransferItemList): Promise<[string, File][]> {
  const out: [string, File][] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      out.push([`${prefix}${entry.name}`, file]);
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
      }
    }
  };
  const entries = [...items].map((item) => item.webkitGetAsEntry()).filter((e): e is FileSystemEntry => !!e);
  for (const entry of entries) await walk(entry, "");
  return out;
}

const uploadInput = $<HTMLInputElement>("#upload-input");
uploadInput.addEventListener("change", () => {
  if (uploadInput.files) void addFiles([...uploadInput.files].map((f) => [f.name, f]));
  uploadInput.value = "";
});
const folderInput = $<HTMLInputElement>("#upload-folder-input");
folderInput.addEventListener("change", () => {
  if (folderInput.files) void addFiles([...folderInput.files].map((f) => [f.webkitRelativePath || f.name, f]));
  folderInput.value = "";
});
$("#upload").addEventListener("click", () => uploadInput.click());
$("#upload-folder").addEventListener("click", () => folderInput.click());
$("#refresh").addEventListener("click", () => void explorer.refresh());
$("#new-folder").addEventListener("click", () => void explorer.create("folder"));
$("#new-file").addEventListener("click", () => void explorer.create("file"));

const explorerPanel = $("#explorer");
explorerPanel.addEventListener("dragover", (event) => { event.preventDefault(); explorerPanel.classList.add("over"); });
explorerPanel.addEventListener("dragleave", () => explorerPanel.classList.remove("over"));
explorerPanel.addEventListener("drop", (event) => {
  event.preventDefault();
  explorerPanel.classList.remove("over");
  const items = event.dataTransfer?.items;
  if (items?.length) void droppedFiles(items).then(addFiles, (error) => toast(`Drop failed: ${errorText(error)}`));
});

// Example data: one subject, 5-echo 3D GRE (the dataset qsmbly uses), as a BIDS dataset.
async function fetchExample(): Promise<void> {
  const files: string[] = [];
  for (let echo = 1; echo <= 5; echo++) {
    for (const part of ["mag", "phase"]) for (const ext of ["nii.gz", "json"]) files.push(`sub-1_echo-${echo}_part-${part}_MEGRE.${ext}`);
  }
  let done = 0;
  for (const name of files) {
    const target = `${EXAMPLE_DIR}/sub-1/anat/${name}`;
    if (vfs.exists(target)) continue;
    const response = await fetch(`${EXAMPLE_BASE}/${name}`);
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${name}`);
    vfs.writeFile(target, new Uint8Array(await response.arrayBuffer()));
    showProgress(`Example data (${++done} of ${files.length} files)`, done, files.length);
  }
  vfs.writeFile(`${EXAMPLE_DIR}/dataset_description.json`, new TextEncoder().encode(JSON.stringify({
    Name: "QSMxT example (5-echo 3D GRE, Siemens Prisma Fit)", BIDSVersion: "1.10.0", DatasetType: "raw",
    SourceDatasets: [{ URL: "https://huggingface.co/datasets/qsmxt/qsm-example-data" }],
  }, null, 2)));
  hideProgress();
  setStatus("Ready", "ready");
  explorer.expand("qsm-example/sub-1/anat");
  await explorer.refresh();
}

$("#example").addEventListener("click", async (event) => {
  const trigger = event.currentTarget as HTMLButtonElement;
  trigger.disabled = true;
  try {
    await fetchExample();
    toast("Example dataset in /data/qsm-example. Run it from the TUI, or: qsmxt run /data/qsm-example /data/qsm-example-out", "info");
  } catch (error) {
    hideProgress();
    toast(`Example data failed: ${errorText(error)}`);
  } finally {
    trigger.disabled = false;
  }
});

// The terminal.

const terminal = new Terminal({
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 13,
  cursorBlink: true,
  convertEol: true,
  allowProposedApi: true,
  scrollback: 5000,
  theme: { background: "#0d0f13" },
});
const fit = new FitAddon();
terminal.loadAddon(fit);
terminal.open($("#terminal"));
fit.fit();
new ResizeObserver(() => fit.fit()).observe($("#terminal"));

// File paths printed in the terminal open on click.
const PATH = /(?:\/[\w.+@=-]+)+|[\w.+@=-]+(?:\/[\w.+@=-]+)*\.(?:nii(?:\.gz)?|json|svg|png|tsv|csv|txt|html|log|toml|md)\b/g;
terminal.registerLinkProvider({
  provideLinks(y, callback) {
    const line = terminal.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
    const links: ILink[] = [];
    for (const match of line.matchAll(PATH)) {
      const text = match[0].replace(/[.,:;)]+$/, "");
      const abs = resolvePath(shell.cwd, text);
      const node = vfs.lookup(abs);
      if (node?.kind !== "file") continue;
      const start = match.index! + 1;
      links.push({
        range: { start: { x: start, y }, end: { x: start + text.length - 1, y } },
        text,
        decorations: { pointerCursor: true, underline: true },
        activate: () => openFile(abs),
      });
    }
    callback(links.length ? links : undefined);
  },
});

let module: WebAssembly.Module | undefined;
const encoder = new TextEncoder();

function environment(): Record<string, string> {
  return {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    COLUMNS: String(terminal.cols),
    LINES: String(terminal.rows),
    HOME: "/home/qsmxt",
    TMPDIR: "/tmp",
    USER: "qsmxt",
    QSM_MODEL_CACHE: "/cache/models",
    RAYON_NUM_THREADS: String(Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4))),
    RUST_BACKTRACE: "0",
  };
}

const host: HostCalls = {
  async httpGet(url, path) {
    try {
      const response = await fetch(url);
      if (!response.ok) return response.status;
      const total = Number(response.headers.get("content-length") ?? 0);
      const name = url.split("/").pop()?.split("?")[0] ?? url;
      const chunks: Uint8Array[] = [];
      let done = 0;
      const reader = response.body!.getReader();
      let last = 0;
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        chunks.push(value);
        done += value.length;
        if (performance.now() - last > 200) {
          showProgress(`Downloading ${name}`, done, total);
          last = performance.now();
        }
      }
      const bytes = new Uint8Array(done);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      const parts = splitPath(path);
      vfs.mkdirp(`/${parts.slice(0, -1).join("/")}`);
      vfs.writeFile(path, bytes);
      hideProgress();
      setStatus("Running", "busy");
      return response.status;
    } catch (error) {
      hideProgress();
      return { error: `${errorText(error)} (the site may not allow downloads from web pages)` };
    }
  },
  async dcm2niix(args, log) {
    // dcm2niix sees the input folder as /in and writes to /out.
    const input = args[args.length - 1];
    const outIndex = args.indexOf("-o");
    const output = args[outIndex + 1];
    const files: Dcm2niixRequest["files"] = [];
    for (const [path, node] of vfs.walk(input)) files.push({ path: path.slice(input.length + 1), data: node.data.slice(0, node.size) });
    const request: Dcm2niixRequest = { args: args.map((a, i) => (i === args.length - 1 ? "/in" : i === outIndex + 1 ? "/out" : a)), files };
    const worker = new Worker(new URL("./dcm2niix-worker.ts", import.meta.url), { type: "module", name: "dcm2niix" });
    try {
      const result = await new Promise<Dcm2niixResult>((resolve, reject) => {
        worker.onmessage = (event: MessageEvent<Dcm2niixResult>) => resolve(event.data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage(request, files.map((f) => f.data.buffer as ArrayBuffer));
      });
      vfs.mkdirp(output);
      for (const file of result.files) vfs.writeFile(`${output}/${file.name}`, file.data);
      vfs.writeFile(log, encoder.encode(result.log));
      return result.code;
    } catch (error) {
      vfs.writeFile(log, encoder.encode(errorText(error)));
      return -1;
    } finally {
      worker.terminate();
    }
  },
  openFile(path) {
    openFile(path);
  },
};

function newNifti(since: number): string[] {
  const found: string[] = [];
  for (const [path, node] of vfs.walk("/data")) if (node.mtime >= since && /\.nii(\.gz)?$/i.test(path)) found.push(path);
  return found;
}

const shell = new Shell(terminal, vfs, {
  run(args, cwd) {
    if (!module) throw new Error("QSMxT is still loading");
    const process = new WasiProcess({
      module,
      args: ["qsmxt", ...args],
      env: { ...environment(), PWD: cwd },
      cwd,
      vfs,
      host,
      output: (_fd, data) => terminal.write(data),
      size: () => [terminal.cols, terminal.rows],
    });
    void process.exited.then(() => {
      void explorer.refresh();
      const outputs = newNifti(process.started);
      if (!outputs.length) return;
      for (const path of outputs) {
        const rel = dataPath(path);
        if (rel?.includes("/")) explorer.expand(rel.split("/").slice(0, -1).join("/"));
      }
      void explorer.refresh();
      const show = outputs.filter((p) => !/_mask|mask\.nii/.test(p)).slice(-1)[0] ?? outputs[outputs.length - 1];
      toast(`${outputs.length} NIfTI file${outputs.length === 1 ? "" : "s"} written`, "info", { label: `Open ${show.split("/").pop()}`, run: () => openFile(show) });
    });
    return process;
  },
  open: (path) => openFile(path),
  example: fetchExample,
  busy(running, args) {
    stopButton.disabled = !running;
    tuiButton.disabled = running;
    setStatus(running ? `Running qsmxt ${args?.join(" ") ?? ""}` : "Ready", running ? "busy" : "ready");
    if (!running) terminal.focus();
  },
});

const stopButton = $<HTMLButtonElement>("#stop");
const tuiButton = $<HTMLButtonElement>("#tui");
stopButton.addEventListener("click", () => shell.stop());
tuiButton.addEventListener("click", () => {
  shell.execute("qsmxt tui");
  terminal.focus();
});
$("#help").addEventListener("click", () => {
  if (!shell.busy) shell.execute("help");
  terminal.focus();
});

/** Fetches and compiles qsmxt.wasm, showing how much has arrived. */
async function loadModule(): Promise<WebAssembly.Module> {
  const response = await fetch(WASM_URL);
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} fetching ${WASM_URL}`);
  const total = Number(response.headers.get("content-length") ?? 0);
  let loaded = 0;
  let last = 0;
  const counted = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.length;
      if (performance.now() - last > 100) {
        showProgress("Loading QSMxT", loaded, total);
        last = performance.now();
      }
      controller.enqueue(chunk);
    },
  }));
  const started = performance.now();
  const compiled = await WebAssembly.compileStreaming(new Response(counted, { headers: { "Content-Type": "application/wasm" } }));
  hideProgress();
  console.info(`qsmxt.wasm: ${formatSize(loaded)} loaded and compiled in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  return compiled;
}

async function start(): Promise<void> {
  terminal.writeln("\x1b[1;38;5;141mQSMxT\x1b[0m in your browser \x1b[2m(qsmxt compiled to WebAssembly)\x1b[0m");
  if (!await isolate()) {
    setStatus("This browser cannot run QSMxT here", "failed");
    terminal.writeln("\r\nQSMxT needs shared memory for its threads (a cross-origin isolated page), which this browser did not allow. Try a current Chrome, Edge or Firefox.");
    return;
  }
  const t0 = performance.now();
  try {
    module = await loadModule();
  } catch (error) {
    setStatus("QSMxT failed to load", "failed");
    terminal.writeln(`\r\nCould not load ${WASM_URL}: ${errorText(error)}`);
    return;
  }
  const seconds = ((performance.now() - t0) / 1000).toFixed(1);
  (window as unknown as Record<string, unknown>).qsmxtLoadSeconds = Number(seconds);
  setStatus("Ready", "ready");
  terminal.writeln(`\x1b[2mLoaded in ${seconds} s. Type \x1b[0;1mhelp\x1b[0;2m for commands; the TUI starts now (press q to leave it).\x1b[0m\r\n`);
  await explorer.refresh();
  terminal.focus();
  if (params.get("start") === "shell") shell.showPrompt();
  else shell.execute("qsmxt tui");
}

// For automated tests: the file system and the shell.
Object.assign(window as unknown as Record<string, unknown>, { qsmxt: { vfs, shell, terminal, openFile, tabs, VfsError } });

void start();
