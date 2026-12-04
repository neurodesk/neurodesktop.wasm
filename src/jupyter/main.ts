import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import type { Pty } from "unkernel";
import { MemoryFs } from "unkernel/web";
import type {
  BridgeKernelHandle,
  BridgeTerminalHandle,
  NeurodeskBridge,
  WorkspaceEntry,
  WorkspaceStat,
} from "../../jupyter/src/bridge.ts";
import { formatSize, Workspace } from "../app/files.ts";
import { bootContainerKernel } from "../container/boot.ts";
import { FolderFs } from "../container/folder.ts";
import { serveGuest } from "../container/guest.ts";
import { PythonKernel } from "../container/kernel.ts";
import { ModuleSystem, type ModuleInfo } from "../container/modules.ts";
import { ContainerRuntime, type Build } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { ensureIsolation } from "../cpus.ts";
import { addViewSwitcher } from "../views.ts";
import "./style.css";

const DEFAULT_CONTAINER = "fsl";
const LOAD_CATALOG_VALUE = "__load_catalog__";

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const headerLeft = $(".header-left");
addViewSwitcher(headerLeft, "jupyter", $("h1"));

const containerSelect = $<HTMLSelectElement>("#container-select");
const mountButton = $<HTMLButtonElement>("#mount-folder");
const trafficEl = $("#traffic");
const runtimeEl = $("#runtime");
const stopVmButton = $<HTMLButtonElement>("#stop-vm");
const stage = $("#stage");
const loadingEl = $("#loading");

const workspace = new Workspace(new MemoryFs());
const dirMtimes = new Map<string, number>();
const mountListeners = new Set<(folderName: string) => void>();
const activeKernels = new Set<PythonKernel>();
const activeTerminals = new Set<Pty>();

const initialContainer = new URLSearchParams(location.search).get("container")?.trim() || DEFAULT_CONTAINER;
let selectedContainer = initialContainer;
let catalog: Map<string, Build[]> | undefined;
let runtimePromise: Promise<ContainerRuntime> | undefined;
let runningRuntime: ContainerRuntime | undefined;
let moduleSystem: ModuleSystem | undefined;
let appsInfo: Record<string, ModuleInfo> = {};
let appsInfoLoaded = false;
let appsInfoPromise: Promise<Record<string, ModuleInfo>> | undefined;
let runtimeEpoch = 0;
let labFrame: HTMLIFrameElement | undefined;

// Answer guest-proxy.js immediately so other tabs don't wait 1s, and so web
// servers started inside a container kernel are reachable from this page too.
serveGuest(() => runningRuntime);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, "");
}

function stableDirMtime(path: string, mtimeMs?: number): number {
  if (typeof mtimeMs === "number" && Number.isFinite(mtimeMs) && mtimeMs > 0) {
    dirMtimes.set(path, mtimeMs);
    return mtimeMs;
  }
  let cached = dirMtimes.get(path);
  if (cached === undefined) {
    cached = Date.now();
    dirMtimes.set(path, cached);
  }
  return cached;
}

function renameDirMtimes(from: string, to: string): void {
  const prefix = `${from}/`;
  for (const [key, value] of [...dirMtimes]) {
    if (key === from) {
      dirMtimes.delete(key);
      dirMtimes.set(to, value);
    } else if (key.startsWith(prefix)) {
      dirMtimes.delete(key);
      dirMtimes.set(`${to}/${key.slice(prefix.length)}`, value);
    }
  }
}

function deleteDirMtimes(path: string): void {
  const prefix = `${path}/`;
  for (const key of [...dirMtimes.keys()]) {
    if (key === path || key.startsWith(prefix)) dirMtimes.delete(key);
  }
}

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

async function ensureRuntime(): Promise<ContainerRuntime> {
  if (runtimePromise) return runtimePromise;
  const epoch = ++runtimeEpoch;
  setRuntimeStatus("Booting Linux & CVMFS…");
  stopVmButton.hidden = false;
  const started = performance.now();
  const promise = (async () => {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    const run = await ContainerRuntime.start({
      sqlite,
      workspace: workspace.memory,
      fetch: countingFetch(reportTraffic),
      boot: (mounts) => bootContainerKernel({ mounts, log: () => {} }),
    });
    try {
      const tools = await run.tools();
      // Replay any folders mounted while Pyodide was active or while the VM booted.
      const mounted = new Set<string>();
      while (true) {
        const pending = [...workspace.folders].filter(([name]) => !mounted.has(name));
        if (!pending.length) break;
        for (const [name, fs] of pending) {
          mounted.add(name);
          await run.mountFolder(name, fs);
        }
      }
      if (epoch !== runtimeEpoch) {
        throw new Error("Container runtime was stopped during startup.");
      }
      runningRuntime = run;
      populateCatalog(tools);
      setRuntimeStatus(
        `Linux ready · CVMFS r${run.cvmfs.snapshot.revision} (${((performance.now() - started) / 1000).toFixed(1)}s)`,
        "ready",
      );
      return run;
    } catch (error) {
      await run.stop().catch(() => {});
      throw error;
    }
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
  const pending = runtimePromise;
  runtimePromise = undefined;
  runningRuntime = undefined;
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
    if (stopEpoch === runtimeEpoch) setRuntimeStatus("Container runtime idle");
  }
}

async function loadAppsInfo(run: ContainerRuntime): Promise<Record<string, ModuleInfo>> {
  const path = "/neurocommand/neurodesk/apps.json";
  const size = (await run.cvmfs.getattr(path)).size ?? 0;
  const file = await run.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
  return JSON.parse(new TextDecoder().decode(await file.read(0, size))) as Record<string, ModuleInfo>;
}

async function getModuleSystem(run: ContainerRuntime): Promise<ModuleSystem> {
  if (!appsInfoLoaded) {
    if (!appsInfoPromise) {
      const pending = loadAppsInfo(run);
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
  moduleSystem ??= new ModuleSystem(run, {
    files: workspace,
    info: (tool) => appsInfo[`${tool}_arm64`],
  });
  return moduleSystem;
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

const bridge: NeurodeskBridge = {
  async list(path: string): Promise<WorkspaceEntry[]> {
    const clean = normalizePath(path);
    const entries = await workspace.list(clean);
    return entries.map((entry) => ({
      name: entry.name,
      path: entry.path,
      dir: entry.dir,
      symlink: entry.symlink,
      size: entry.size ?? 0,
      mtimeMs: entry.dir ? stableDirMtime(entry.path, entry.mtimeMs) : (entry.mtimeMs ?? Date.now()),
      mounted: entry.mounted,
    }));
  },

  async stat(path: string): Promise<WorkspaceStat> {
    const clean = normalizePath(path);
    if (!clean) {
      return { dir: true, size: 0, mtimeMs: stableDirMtime("") };
    }
    const attr = await workspace.stat(clean);
    const dir = attr.type === "dir" || workspace.folders.has(clean);
    const symlink = !dir && attr.type === "symlink";
    return {
      dir,
      symlink: symlink || undefined,
      size: attr.size ?? 0,
      mtimeMs: dir ? stableDirMtime(clean, attr.mtimeMs) : (attr.mtimeMs ?? Date.now()),
    };
  },

  async read(path: string): Promise<Uint8Array> {
    return workspace.read(normalizePath(path));
  },

  async write(path: string, bytes: Uint8Array): Promise<void> {
    // Copy across iframe realm so unkernel/FolderFs sees a parent-realm Uint8Array.
    await workspace.write(normalizePath(path), new Uint8Array(bytes));
  },

  async mkdir(path: string): Promise<void> {
    const clean = normalizePath(path);
    await workspace.mkdir(clean);
    stableDirMtime(clean, Date.now());
  },

  async remove(path: string): Promise<void> {
    const clean = normalizePath(path);
    await workspace.remove(clean);
    deleteDirMtimes(clean);
  },

  async rename(from: string, to: string): Promise<void> {
    const cleanFrom = normalizePath(from);
    const cleanTo = normalizePath(to);
    await workspace.rename(cleanFrom, cleanTo);
    renameDirMtimes(cleanFrom, cleanTo);
  },

  async unique(dir: string, name: string): Promise<string> {
    return workspace.unique(normalizePath(dir), name);
  },

  selectedContainer(): string {
    return selectedContainer;
  },

  resolveBuild,

  async startKernel(build: string, cwd: string): Promise<BridgeKernelHandle> {
    const run = await ensureRuntime();
    const kernel = await PythonKernel.start(run, build, { cwd: normalizePath(cwd) });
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
      execute(code, onMessage) {
        return kernel.execute(code, (msg) => {
          if (msg.type === "done") return;
          onMessage(msg);
        });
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

  onMountChange(listener: (folderName: string) => void): () => void {
    mountListeners.add(listener);
    return () => mountListeners.delete(listener);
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

const picker = (window as unknown as {
  showDirectoryPicker?: (options: object) => Promise<FileSystemDirectoryHandle>;
}).showDirectoryPicker;

if (!picker) {
  mountButton.disabled = true;
  mountButton.title = "Mounting local folders requires Chrome or Edge";
}

mountButton.addEventListener("click", async () => {
  if (!picker) return;
  try {
    const handle = await picker.call(window, { mode: "readwrite" });
    let name = handle.name.replace(/[^\w.+-]/g, "_") || "folder";
    while (workspace.folders.has(name) || workspace.memory.exists(`/${name}`)) name += "_";
    const fs = new FolderFs(handle);
    workspace.memory.mkdirp(`/${name}`);
    workspace.folders.set(name, fs);
    stableDirMtime(name, Date.now());
    if (runningRuntime) {
      await runningRuntime.mountFolder(name, fs);
    }
    for (const listener of mountListeners) {
      try { listener(name); } catch {}
    }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) {
      setRuntimeStatus(`Mount failed: ${errorText(error)}`, "failed");
    }
  } finally {
    focusFrame();
  }
});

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
  const frame = document.createElement("iframe");
  frame.src = new URL("./jupyter/lab/index.html", location.href).href;
  frame.title = "Neurodesk JupyterLite";
  frame.allow = "clipboard-read; clipboard-write";
  labFrame = frame;
  stage.replaceChildren(frame);
}

void start();
