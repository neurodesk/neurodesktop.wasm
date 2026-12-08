import type { HostCommandContext, Pty } from "unkernel";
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
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { ensureIsolation } from "../isolation.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import { repository } from "../repository.ts";
import { addViewSwitcher } from "../views.ts";
import { pickLocalDicomFiles } from "./dicom-picker.ts";
import { CURATED_S3_PRESETS } from "./s3-presets.ts";
import {
  clearArchiveRangeCache,
  clearCvmfsDiskCache,
  clearMlModelCache,
  getContainerSourceMode,
  getStorageSummary,
  isOpfsSupported,
  OpfsPersistence,
  pruneCvmfsDiskCache,
  setContainerSourceMode,
  setCvmfsBudgetPreset,
} from "../storage/opfs.ts";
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
const dirMtimes = new Map<string, number>();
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
const mountListeners = new Set<(folderName: string) => void>();
const crosshairListeners = new Set<(msg: BridgeCrosshairSyncMessage) => void>();
const activeKernels = new Set<PythonKernel>();
const activeTerminals = new Set<Pty>();

const initialContainer = new URLSearchParams(location.search).get("container")?.trim() || DEFAULT_CONTAINER;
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
  const parts = normalizePath(wsPath).split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) {
      await workspace.mkdir(cur);
      stableDirMtime(cur, Date.now());
    }
  }
}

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

async function installHostCommands(run: ContainerRuntime): Promise<void> {
  const { dataladWorkspaceCommand, fetchCommand, planDownload } = await import("../container/fetchers.ts");
  await run.addCommand("nd", async (ctx: HostCommandContext) => {
    const sub = ctx.args[0];
    if (sub === "plan") {
      const program = ctx.args[1] ?? "";
      return planDownload(program, ctx.args.slice(2));
    }
    if (sub === "fetch") {
      return fetchCommand(ctx);
    }
    if (sub === "datalad") {
      return dataladWorkspaceCommand(ctx, workspace);
    }
    if (sub === "git") {
      const { runGit } = await import("../git/cli.ts");
      const outWriter = ctx.stdout.getWriter();
      const errWriter = ctx.stderr.getWriter();
      try {
        return await runGit(ctx.args.slice(1), {
          workspace,
          cwd: ctx.cwd,
          env: ctx.env,
          stdout: (text) => outWriter.write(text),
          stderr: (text) => errWriter.write(text),
          signal: ctx.signal,
        });
      } finally {
        outWriter.releaseLock();
        errWriter.releaseLock();
      }
    }
    const errWriter = ctx.stderr.getWriter();
    try {
      await errWriter.write(`nd: unknown subcommand '${sub ?? ""}'\n`);
    } finally {
      errWriter.releaseLock();
    }
    return 1;
  });

  // Expose git, curl, wget, and datalad wrappers in /run/nd/bin for the Modules shell.
  const setup = await run.system(`
    mkdir -p /run/nd/bin
    cat <<'EOF' > /run/nd/bin/git
#!/bin/sh
exec /run/kw/bin/nd git "$@"
EOF
    cat <<'EOF' > /run/nd/bin/curl
#!/bin/sh
plan=$(/run/kw/bin/nd plan curl "$@") || exit $?
out=$(printf '%s\n' "$plan" | sed -n 1p)
url=$(printf '%s\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec /run/kw/bin/nd fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec /run/kw/bin/nd fetch "$url" > "$out"
fi
/run/kw/bin/nd fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
EOF
    cat <<'EOF' > /run/nd/bin/wget
#!/bin/sh
plan=$(/run/kw/bin/nd plan wget "$@") || exit $?
out=$(printf '%s\n' "$plan" | sed -n 1p)
url=$(printf '%s\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec /run/kw/bin/nd fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec /run/kw/bin/nd fetch "$url" > "$out"
fi
/run/kw/bin/nd fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
EOF
    cat <<'EOF' > /run/nd/bin/datalad
#!/bin/sh
exec /run/kw/bin/nd datalad "$@"
EOF
    chmod 755 /run/nd/bin/git /run/nd/bin/curl /run/nd/bin/wget /run/nd/bin/datalad
  `);
  if (setup.exitCode !== 0) {
    throw new Error(setup.stderr.trim() || "Could not install host tool wrappers");
  }
}

interface LoadedToolRuntime {
  TOOL_DESCRIPTORS: typeof import("../tools/registry.ts").TOOL_DESCRIPTORS;
  findToolDescriptor: typeof import("../tools/registry.ts").findToolDescriptor;
  buildArgv: typeof import("../container/descriptor.ts").buildArgv;
  resolveOutputs: typeof import("../container/descriptor.ts").resolveOutputs;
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

async function buildKernelPrelude(build: string): Promise<string> {
  const [{ default: preludeTemplate }, { default: ipyniivueSource }] = await Promise.all([
    import("./prelude.py?raw"),
    import("./ipyniivue_shim.py?raw"),
  ]);
  return preludeTemplate
    .replaceAll("__NEURODESK_IPYNIIVUE_SOURCE__", () => JSON.stringify(ipyniivueSource))
    .replaceAll("__NEURODESK_CALLER_BUILD__", () => JSON.stringify(build));
}

async function ensureRuntime(): Promise<ContainerRuntime> {
  if (runtimePromise) return runtimePromise;
  const epoch = ++runtimeEpoch;
  setRuntimeStatus("Booting Linux & CVMFS…");
  stopVmButton.hidden = false;
  const started = performance.now();
  const promise = (async () => {
    const [
      { default: initSqlJs },
      { default: sqliteWasm },
      { DiskCache },
      { ContainerRuntime },
      { bootContainerKernel },
    ] = await Promise.all([
      import("sql.js"),
      import("sql.js/dist/sql-wasm.wasm?url"),
      import("../cvmfs/cache.ts"),
      import("../container/runtime.ts"),
      import("../container/boot.ts"),
    ]);
    if (epoch !== runtimeEpoch) {
      throw new Error("Container runtime was stopped during startup.");
    }
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    const disk = await DiskCache.open(repository).catch(() => undefined);
    let run: ContainerRuntime;
    try {
      run = await ContainerRuntime.start({
        sqlite,
        workspace: workspace.memory,
        fetch: countingFetch(reportTraffic),
        disk,
        containerSource: getContainerSourceMode(),
        boot: (mounts) => bootContainerKernel({ mounts, log: () => {} }),
      });
    } catch (error) {
      disk?.close();
      throw error;
    }
    try {
      // Register host commands BEFORE preparing any container chroot so /run/kw
      // binds include `nd` in every container and shell.
      await installHostCommands(run);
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
    } catch (error) {
      await run.stop().catch(() => {});
      disk?.close();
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
  const disk = activeDiskCache;
  const pending = runtimePromise;
  runtimePromise = undefined;
  runningRuntime = undefined;
  activeDiskCache = undefined;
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

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    return workspace.readRange(normalizePath(path), offset, length);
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

  async writeMemoryBundleDir(
    parentDir: string,
    folderSlug: string,
    files: Record<string, string>,
  ): Promise<{ dirPath: string; fileCount: number }> {
    const enc = new TextEncoder();
    const map = new Map<string, Uint8Array>();
    for (const [name, content] of Object.entries(files)) {
      map.set(name, enc.encode(content));
    }
    const res = workspace.commitUniqueMemoryBundleDir(parentDir, folderSlug, map);
    stableDirMtime(parentDir.replace(/^\/+|\/+$/g, ""), Date.now());
    stableDirMtime(res.dirPath, Date.now());
    return res;
  },

  async writeNiivueSidecar(relPath: string, bytes: Uint8Array): Promise<void> {
    const clean = normalizePath(relPath);
    if (!clean.startsWith(".neurodesk-niivue/")) {
      throw new Error(`Invalid NiiVue sidecar path "${relPath}".`);
    }
    workspace.writeMemoryOnlyFile(clean, new Uint8Array(bytes));
    stableDirMtime(".neurodesk-niivue", Date.now());
  },

  async removeNiivueSidecar(relPath: string): Promise<void> {
    const clean = normalizePath(relPath);
    if (!clean.startsWith(".neurodesk-niivue/")) {
      throw new Error(`Invalid NiiVue sidecar path "${relPath}".`);
    }
    workspace.removeMemoryOnlyFile(clean);
  },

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
    const { buildSanitizedDiagnosticsReport, formatDiagnosticsLines, probeWebGpuMainThread } = await import("../diagnostics.ts");
    const [storage, webgpu] = await Promise.all([
      getStorageSummary(repository, opfs, activeDiskCache),
      probeWebGpuMainThread(),
    ]);
    const run = runningRuntime;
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
      opfsState: report.opfsState,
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
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async probeOpfsLockStatus(): Promise<{ opfsState: BridgeStorageSummary["opfsState"]; writerLockAvailable: boolean }> {
    const writerLockAvailable = opfs.state() === "readonly"
      ? await opfs.probeWriterLockAvailable()
      : false;
    return { opfsState: opfs.state(), writerLockAvailable };
  },

  async workspaceUsage(): Promise<BridgeWorkspaceUsageSummary> {
    const { inspectWorkspaceUsage } = await import("../storage/workspace-usage.ts");
    return inspectWorkspaceUsage(workspace, {
      isReadonlyTab: opfs.isReadOnly(),
      busyPaths: new Set(activeBusyPaths.keys()),
    });
  },

  async deleteWorkspaceEntry(
    path: string,
    expectedBytes: number,
    expectedMtimeMs: number,
  ): Promise<{ deleted: boolean; path: string; freedBytes: number }> {
    const { deleteWorkspaceEntrySafe } = await import("../storage/workspace-usage.ts");
    const res = await deleteWorkspaceEntrySafe(workspace, {
      path,
      expectedBytes,
      expectedMtimeMs,
      isReadonlyTab: opfs.isReadOnly(),
      busyPaths: new Set(activeBusyPaths.keys()),
    });
    deleteDirMtimes(res.path);
    return res;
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
    if (enabled) {
      await opfs.enableAndSync();
    } else {
      await opfs.disable();
    }
    syncPersistUi();
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async flushPersistData(): Promise<void> {
    const res = await opfs.flushNow();
    if (!res.ok) {
      throw new Error(res.error || "Failed to flush /data changes to OPFS.");
    }
  },

  async clearOpfsData(): Promise<BridgeStorageSummary> {
    await opfs.clearStored();
    syncPersistUi();
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async clearCvmfsCache(): Promise<BridgeStorageSummary> {
    await clearCvmfsDiskCache(repository, activeDiskCache);
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async clearArchiveRanges(): Promise<BridgeStorageSummary> {
    await clearArchiveRangeCache();
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async clearMlCache(): Promise<BridgeStorageSummary> {
    await clearMlModelCache();
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async setCvmfsBudget(preset: BridgeCacheBudgetPreset): Promise<BridgeBudgetResult> {
    if (preset !== "auto" && preset !== "1g" && preset !== "4g" && preset !== "unlimited") {
      throw new Error(`Invalid CVMFS budget preset: ${String(preset)}`);
    }
    setCvmfsBudgetPreset(preset);
    let pruneNote = "Budget saved.";
    if (preset === "unlimited") {
      pruneNote = "Budget saved: unlimited.";
    } else {
      try {
        const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
        pruneNote = res.evictedCount > 0
          ? `Budget saved. Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
          : "Budget saved. Cache is within budget.";
      } catch (err) {
        pruneNote = `Budget saved, but immediate prune failed: ${errorText(err)}`;
      }
    }
    const summary = await getStorageSummary(repository, opfs, activeDiskCache);
    return { summary, pruneNote };
  },

  async setContainerSource(mode: BridgeContainerSourceMode): Promise<BridgeStorageSummary> {
    if (mode !== "cvmfs" && mode !== "auto") {
      throw new Error(`Invalid container source mode: ${String(mode)}`);
    }
    setContainerSourceMode(mode);
    runningRuntime?.setContainerSource(mode);
    return getStorageSummary(repository, opfs, activeDiskCache);
  },

  async pruneCvmfsCache(): Promise<BridgePruneResult> {
    const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
    const summary = await getStorageSummary(repository, opfs, activeDiskCache);
    return {
      evictedCount: res.evictedCount,
      evictedBytes: res.evictedBytes,
      summary,
    };
  },

  async listSavedArchives(): Promise<BridgeSavedArchive[]> {
    const lib = await getArchiveLibrary();
    return lib.listSaved();
  },

  async saveArchive(
    build: string,
    onProgress?: (event: BridgeArchiveSaveProgress) => void,
  ): Promise<{ build: string; size: number }> {
    const lib = await getArchiveLibrary();
    const res = await lib.saveBuild(build, onProgress);
    void runningRuntime?.warmOfflineBuild(build).catch(() => {});
    return res;
  },

  cancelArchiveSave(build: string): boolean {
    return archiveLibraryInstance?.cancelSave(build) ?? false;
  },

  async removeArchive(build: string): Promise<BridgeRemoveArchiveResult> {
    const lib = await getArchiveLibrary();
    return lib.removeBuild(build);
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
    const { convertDicomInWorkspace } = await import("./dicom.ts");
    const releaseIn = trackBusyPath(path);
    const releaseOut = outputDir ? trackBusyPath(outputDir) : () => {};
    try {
      return await convertDicomInWorkspace(workspace, path, outputDir);
    } finally {
      releaseOut();
      releaseIn();
    }
  },

  async pickAndConvertDicoms(folderMode = true): Promise<BridgeDicomResult | undefined> {
    // Open file picker synchronously inside user activation before lazy-importing dcm2niix converter.
    const files = await pickLocalDicomFiles(folderMode);
    if (!files.length) return undefined;
    const { convertPickedLocalDicoms } = await import("./dicom.ts");
    return convertPickedLocalDicoms(workspace, files);
  },

  async scanDicomBidsSource(sourceDir: string): Promise<BridgeDicomBidsScanResult> {
    const { scanDicomBidsSource } = await import("./dicom-bids.ts");
    return scanDicomBidsSource(workspace, sourceDir);
  },

  async planDicomBidsImport(
    scanned: BridgeScannedDicomSeries[],
    config: BridgeDicomBidsImportConfig,
    options: { truncated?: boolean } = {},
  ): Promise<BridgeDicomBidsPlan> {
    const { planDicomBidsImport } = await import("./dicom-bids.ts");
    const existing = new Set<string>();
    const cleanDataset = config.datasetDir.replace(/^\/+|\/+$/g, "");
    if (cleanDataset) {
      const st = workspace.memory.stat(`/${cleanDataset}`);
      if (st?.type === "dir") {
        const walk = (memDir: string, relPrefix: string) => {
          for (const entry of workspace.memory.readdir(memDir)) {
            if (entry.name === "." || entry.name === "..") continue;
            const childMem = `${memDir}/${entry.name}`;
            const childRel = `${relPrefix}/${entry.name}`;
            if (entry.type === "dir") walk(childMem, childRel);
            else if (entry.type === "file") existing.add(childRel);
          }
        };
        walk(`/${cleanDataset}`, cleanDataset);
      }
    }
    return planDicomBidsImport(scanned, config, existing, new Set(workspace.folders.keys()), {
      truncated: options.truncated,
    });
  },

  async commitDicomBidsImport(config: BridgeDicomBidsImportConfig): Promise<BridgeDicomBidsCommitResult> {
    const { commitDicomBidsImport } = await import("./dicom-bids.ts");
    const releaseDest = trackBusyPath(config.datasetDir);
    try {
      return await commitDicomBidsImport(workspace, config);
    } finally {
      releaseDest();
    }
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
    const { searchOpenNeuro } = await import("./openneuro.ts");
    return searchOpenNeuro(query);
  },

  async listOpenNeuroDataset(id: string, prefix?: string): Promise<BridgeOpenNeuroListing> {
    const { listOpenNeuroDataset } = await import("./openneuro.ts");
    return listOpenNeuroDataset(id, undefined, prefix);
  },

  async downloadOpenNeuroFile(
    id: string,
    relPath: string,
    s3Key?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const { downloadOpenNeuroFile } = await import("./openneuro.ts");
    const controller = new AbortController();
    registerCancel?.(() => controller.abort());
    const releaseBusy = trackBusyPath(`${id}/${relPath}`);
    try {
      return await downloadOpenNeuroFile(workspace, id, relPath, s3Key, {
        signal: controller.signal,
        onProgress,
      });
    } finally {
      releaseBusy();
    }
  },

  publicS3Presets(): BridgePublicS3Preset[] {
    return CURATED_S3_PRESETS.map((p) => ({ ...p }));
  },

  async listPublicS3(bucketUrl: string, prefix = ""): Promise<BridgePublicS3Listing> {
    const { listPublicS3Bucket } = await import("./connectors.ts");
    return listPublicS3Bucket(bucketUrl, prefix);
  },

  async downloadPublicS3File(
    bucketUrl: string,
    key: string,
    destPath?: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const { downloadPublicS3File, resolvePublicS3DestPath } = await import("./connectors.ts");
    const controller = new AbortController();
    registerCancel?.(() => controller.abort());
    const busyTarget = resolvePublicS3DestPath(bucketUrl, key, destPath);
    const releaseBusy = trackBusyPath(busyTarget);
    try {
      return await downloadPublicS3File(workspace, bucketUrl, key, destPath, {
        signal: controller.signal,
        onProgress,
      });
    } finally {
      releaseBusy();
    }
  },

  async planBidsSubset(
    items: BridgeBidsListingItem[],
    truncated: boolean,
    filter: BridgeBidsSubsetFilter = {},
  ): Promise<BridgeBidsSubsetPlan> {
    const { planBidsSubset } = await import("./bids-subset.ts");
    return planBidsSubset(items, truncated, filter);
  },

  async downloadBidsSubset(
    request: BridgeBidsSubsetDownloadRequest,
    onProgress?: (progress: BridgeBidsSubsetProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<BridgeBidsSubsetDownloadResult> {
    const { downloadBidsSubset } = await import("./bids-subset.ts");
    const controller = new AbortController();
    registerCancel?.(() => controller.abort());
    const releaseBusy = trackBusyPath(request.destRoot);
    try {
      return await downloadBidsSubset(workspace, request, {
        signal: controller.signal,
        onProgress,
      });
    } finally {
      releaseBusy();
    }
  },

  async searchZenodo(query: string): Promise<BridgeZenodoRecord[]> {
    const { searchZenodoRecords } = await import("./connectors.ts");
    return searchZenodoRecords(query);
  },

  async listZenodoRecord(recordId: string): Promise<BridgeZenodoListing> {
    const { listZenodoRecordFiles } = await import("./connectors.ts");
    return listZenodoRecordFiles(recordId);
  },

  async downloadZenodoFile(
    recordId: string,
    filename: string,
    downloadUrl: string,
    onProgress?: (progress: BridgeConnectorProgress) => void,
    registerCancel?: (cancel: () => void) => void,
  ): Promise<string> {
    const { downloadZenodoFile } = await import("./connectors.ts");
    const controller = new AbortController();
    registerCancel?.(() => controller.abort());
    const releaseBusy = trackBusyPath(`zenodo-${recordId}/${filename}`);
    try {
      return await downloadZenodoFile(workspace, recordId, filename, downloadUrl, {
        signal: controller.signal,
        onProgress,
      });
    } finally {
      releaseBusy();
    }
  },

  async inspectLocalBids(dirPath: string): Promise<BridgeBidsInspection> {
    const { inspectLocalBids } = await import("./bids-check.ts");
    return inspectLocalBids(workspace, dirPath);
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
    const rt = await loadToolRuntime();
    const descriptor = rt.findToolDescriptor(idOrName);
    if (!descriptor) throw new Error(`Unknown tool descriptor "${idOrName}".`);
    const argv = rt.buildArgv(descriptor, values);
    const declared = rt.resolveOutputs(descriptor, values);
    const nonStdoutDeclared = declared.filter((o) => o.kind !== "stdout" && Boolean(o.path));
    const hasStdoutOutput = descriptor["output-files"].some((o) => o.kind === "stdout");
    const hasUnconditionalFileOutput = descriptor["output-files"].some((o) => o.kind !== "stdout" && !o.when);
    if (
      options?.stageOutputs &&
      nonStdoutDeclared.length === 0 &&
      (hasUnconditionalFileOutput || !hasStdoutOutput)
    ) {
      throw new Error(`Refusing to run unstaged batch step "${descriptor.name}" without a declared output path.`);
    }
    const wantStaging = Boolean(options?.stageOutputs) && nonStdoutDeclared.length > 0;
    const emit = (text: string) => {
      try { onOutput?.(text); } catch {}
    };
    const controller = new AbortController();
    try { registerCancel?.(() => controller.abort()); } catch {}

    // When `stageOutputs` is enabled (BIDS batch runs), execute the tool (both WASM and
    // Linux container paths) writing strictly into a private per-run UUID directory under
    // `workspace.memory`, and commit atomically via `workspace.commitStagedMemoryFiles()`
    // ONLY on full success (exitCode === 0, not aborted, all declared outputs present).
    // Final destination paths are NEVER touched on failure, cancellation, or error, and
    // concurrent guest/host writers on other paths can never be misattributed or deleted.
    let stagePrefix: string | undefined;
    let stageOutPrefix: string | undefined;
    let runArgv = argv;
    let runDeclared = declared;
    if (wantStaging) {
      for (const out of nonStdoutDeclared) {
        const clean = normalizePath(out.path);
        const top = clean.split("/")[0];
        if (!top || workspace.folders.has(top)) {
          throw new Error(`Refusing to write batch output into mounted host folder "/data/${top}".`);
        }
      }
      const nonce = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      stagePrefix = `.neurodesk-stage-${nonce}`;
      stageOutPrefix = `${stagePrefix}/out`;
      const stagedValues: Values = { ...values };
      for (const inp of descriptor.inputs) {
        if (!inp.output) continue;
        const raw = values[inp.id];
        if (typeof raw === "string" && raw.trim()) {
          stagedValues[inp.id] = `${stageOutPrefix}/${normalizePath(raw)}`;
        }
      }
      runArgv = rt.buildArgv(descriptor, stagedValues);
      runDeclared = rt.resolveOutputs(descriptor, stagedValues);
      const stageSlash = `${stageOutPrefix}/`;
      for (const out of runDeclared) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanStaged = normalizePath(out.path);
        if (!cleanStaged.startsWith(stageSlash)) {
          throw new Error(`Staged output "${cleanStaged}" escaped per-run staging directory.`);
        }
      }
    }

    const touchCommittedParents = (committed: string[]) => {
      const nowMs = Date.now();
      for (const outPath of committed) {
        const segs = outPath.split("/").slice(0, -1);
        let cur = "";
        for (const seg of segs) {
          cur = cur ? `${cur}/${seg}` : seg;
          stableDirMtime(cur, nowMs);
        }
      }
    };

    const collectStagedDirFiles = (stagedDir: string, finalDir: string, into: Map<string, Uint8Array>): number => {
      let count = 0;
      const walk = (memDir: string, relPrefix: string) => {
        for (const entry of workspace.memory.readdir(memDir)) {
          if (entry.name === "." || entry.name === "..") continue;
          const childMem = `${memDir}/${entry.name}`;
          const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.type === "dir") {
            walk(childMem, childRel);
          } else if (entry.type === "file") {
            into.set(`${finalDir}/${childRel}`, workspace.memory.readFile(childMem));
            count++;
          }
        }
      };
      walk(`/${stagedDir}`, "");
      return count;
    };

    const busyReleases: (() => void)[] = [];
    for (const inp of descriptor.inputs) {
      if (inp.type !== "File") continue;
      const raw = values[inp.id];
      if (typeof raw === "string" && raw.trim()) {
        busyReleases.push(trackBusyPath(normalizePath(raw.trim())));
      } else if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === "string" && item.trim()) {
            busyReleases.push(trackBusyPath(normalizePath(item.trim())));
          }
        }
      }
    }
    for (const out of nonStdoutDeclared) {
      if (out.path) busyReleases.push(trackBusyPath(normalizePath(out.path.trim())));
    }

    try {
      if (stagePrefix && stageOutPrefix) {
        workspace.memory.mkdirp(`/${stageOutPrefix}`);
        workspace.memory.writeFile(
          `/${stagePrefix}/.neurodesk-stage-owner.json`,
          JSON.stringify({
            neurodeskBatchStage: 1,
            nonce: stagePrefix.slice(".neurodesk-stage-".length),
          }),
        );
        for (const out of runDeclared) {
          if (out.kind === "stdout" || !out.path) continue;
          const cleanStaged = normalizePath(out.path);
          if (out.kind === "dir") {
            workspace.memory.mkdirp(`/${cleanStaged}`);
          } else {
            const slash = cleanStaged.lastIndexOf("/");
            if (slash > 0) workspace.memory.mkdirp(`/${cleanStaged.slice(0, slash)}`);
          }
        }
      }

    const raceAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (controller.signal.aborted) {
        // Attach a no-op rejection handler so an already-started promise cannot surface as unhandled.
        void promise.catch(() => {});
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (v) => { controller.signal.removeEventListener("abort", onAbort); resolve(v); },
          (e) => { controller.signal.removeEventListener("abort", onAbort); reject(e); },
        );
      });
    };

    const abortedResult = (viaWasm: boolean, source: "wasm" | "cvmfs" | "stream" | "saved" | "local", build?: string): BridgeToolRunResult => ({
      exitCode: 130,
      argv,
      outputs: [],
      resolvedOutputs: declared,
      viaWasm,
      build,
      source,
      aborted: true,
    });

    type PreSnap = { exists: boolean; dir: boolean; symlink: boolean; size: number; mtimeMs: number; children?: Map<string, string> };
    const snapDirFiles = async (dirPath: string): Promise<Map<string, string>> => {
      const files = new Map<string, string>();
      const walk = async (cur: string, depth: number) => {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        let entries;
        try {
          entries = await raceAbort(workspace.list(cur));
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            throw err;
          }
          return;
        }
        for (const e of entries) {
          if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
          if (e.dir) {
            if (depth < 4) await walk(e.path, depth + 1);
          } else if (!e.symlink) {
            files.set(e.path, `${e.size ?? 0}:${e.mtimeMs ?? 0}`);
          }
        }
      };
      await walk(dirPath, 0);
      return files;
    };

    const captureOutputSnaps = async (): Promise<Map<string, PreSnap>> => {
      const snaps = new Map<string, PreSnap>();
      for (const out of declared) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (out.kind === "stdout" || !out.path) continue;
        const clean = normalizePath(out.path);
        try {
          const st = await raceAbort(bridge.stat(clean));
          snaps.set(clean, {
            exists: true,
            dir: st.dir,
            symlink: Boolean(st.symlink),
            size: st.size,
            mtimeMs: st.mtimeMs,
            children: st.dir ? await snapDirFiles(clean) : undefined,
          });
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            throw err;
          }
          snaps.set(clean, { exists: false, dir: false, symlink: false, size: 0, mtimeMs: 0 });
        }
      }
      return snaps;
    };

    if (controller.signal.aborted) {
      return abortedResult(false, "cvmfs");
    }

    // Prefer in-browser WebAssembly fast path (niimath, dcm2niix) with zero Linux VM boot.
    const { wasmTools } = await import("../container/wasm.ts");
    const wasmTool = wasmTools.find((t) => t.commands.includes(runArgv[0]));
    if (wasmTool) {
      // Ensure validated workspace output directory exists for dcm2niix before running WASM.
      if (!stagePrefix && runArgv[0] === "dcm2niix") {
        const oIdx = runArgv.indexOf("-o");
        const outDir = oIdx >= 0 ? runArgv[oIdx + 1] : undefined;
        if (outDir) {
          const clean = normalizePath(outDir);
          if (!clean || outDir.startsWith("/") || clean.split("/").some((p) => p === "." || p === "..")) {
            throw new Error("dcm2niix output directory must be a relative path inside /data.");
          }
          if (!(await workspace.exists(clean))) {
            await ensureParentDirs(`${clean}/_`);
            await workspace.mkdir(clean);
            stableDirMtime(clean, Date.now());
          }
        }
      }
      if (controller.signal.aborted) {
        return abortedResult(true, "wasm");
      }
      let wasmResult;
      try {
        wasmResult = await raceAbort(wasmTool.run({
          args: runArgv.slice(1),
          cwd: "/data",
          files: workspace,
          stdout: async (text) => emit(text),
          stderr: async (text) => emit(text),
          signal: controller.signal,
        }));
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return abortedResult(true, "wasm");
        }
        throw err;
      }
      if (controller.signal.aborted) {
        return abortedResult(true, "wasm");
      }
      if (wasmResult) {
        if (stageOutPrefix) {
          if (wasmResult.exitCode !== 0 || controller.signal.aborted) {
            return {
              exitCode: wasmResult.exitCode,
              argv,
              outputs: [],
              resolvedOutputs: declared,
              viaWasm: true,
              source: "wasm",
              aborted: controller.signal.aborted,
            };
          }
          const stageSlash = `${stageOutPrefix}/`;
          const finalFiles = new Map<string, Uint8Array>();
          for (const [outPath, bytes] of wasmResult.outputs) {
            const cleanStaged = normalizePath(outPath);
            if (!cleanStaged.startsWith(stageSlash)) continue;
            finalFiles.set(cleanStaged.slice(stageSlash.length), bytes);
          }
          const missingDeclared = declared.some((out) => {
            if (out.kind === "stdout" || !out.path) return false;
            const clean = normalizePath(out.path);
            if (out.kind === "dir") {
              const prefix = `${clean}/`;
              return ![...finalFiles.keys()].some((k) => k.startsWith(prefix));
            }
            return !finalFiles.has(clean);
          });
          if (missingDeclared) {
            return {
              exitCode: wasmResult.exitCode,
              argv,
              outputs: [],
              resolvedOutputs: declared,
              viaWasm: true,
              source: "wasm",
              aborted: false,
            };
          }
          const outputs = workspace.commitStagedMemoryFiles(finalFiles);
          touchCommittedParents(outputs);
          const writtenSet = new Set<string>(outputs);
          for (const out of declared) {
            if (out.kind === "dir" && out.path) {
              const clean = normalizePath(out.path);
              const prefix = `${clean}/`;
              if ([...writtenSet].some((p) => p.startsWith(prefix)) && !outputs.includes(clean)) {
                outputs.push(clean);
              }
            }
          }
          return {
            exitCode: wasmResult.exitCode,
            argv,
            outputs,
            resolvedOutputs: declared,
            viaWasm: true,
            source: "wasm",
            aborted: false,
          };
        }
        const writtenSet = new Set<string>();
        const outputs: string[] = [];
        for (const [outPath, bytes] of wasmResult.outputs) {
          const clean = normalizePath(outPath);
          await ensureParentDirs(clean);
          await workspace.write(clean, bytes);
          writtenSet.add(clean);
          outputs.push(clean);
        }
        // Include declared output directories that actually received newly written files.
        for (const out of declared) {
          if (out.kind === "dir" && out.path) {
            const clean = normalizePath(out.path);
            const prefix = `${clean}/`;
            if ([...writtenSet].some((p) => p.startsWith(prefix)) && !outputs.includes(clean)) {
              outputs.push(clean);
            }
          }
        }
        return {
          exitCode: wasmResult.exitCode,
          argv,
          outputs,
          resolvedOutputs: declared,
          viaWasm: true,
          source: "wasm",
          aborted: controller.signal.aborted,
        };
      }
    }

    let build: string;
    let run: ContainerRuntime;
    try {
      build = await raceAbort(resolveBuild(descriptor["container-image"].image));
      run = await raceAbort(ensureRuntime());
      // Prepare the container root before snapshotting so concurrent writes during VM/CVMFS
      // boot cannot be mistakenly credited to the command's own execution.
      await raceAbort(run.prepare(build));
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return abortedResult(false, "cvmfs");
      }
      throw err;
    }

    // Ensure validated workspace output directory exists for dcm2niix container fallback.
    if (!stagePrefix && runArgv[0] === "dcm2niix") {
      const oIdx = runArgv.indexOf("-o");
      const outDir = oIdx >= 0 ? runArgv[oIdx + 1] : undefined;
      if (outDir) {
        const clean = normalizePath(outDir);
        if (!clean || outDir.startsWith("/") || clean.split("/").some((p) => p === "." || p === "..")) {
          throw new Error("dcm2niix output directory must be a relative path inside /data.");
        }
        if (!(await workspace.exists(clean))) {
          await ensureParentDirs(`${clean}/_`);
          await workspace.mkdir(clean);
          stableDirMtime(clean, Date.now());
        }
      }
    }

    if (controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }

    let preSnaps: Map<string, PreSnap> = new Map();
    if (!stagePrefix) {
      try {
        preSnaps = await raceAbort(captureOutputSnaps());
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return abortedResult(false, run.source(build) ?? "cvmfs", build);
        }
        throw err;
      }
      if (controller.signal.aborted) {
        return abortedResult(false, run.source(build) ?? "cvmfs", build);
      }
    }

    emit(`Running in container ${build}: ${argv.join(" ")}\n`);
    const result = await run.runStreaming(build, runArgv, {
      signal: controller.signal,
      onStdout: emit,
      onStderr: emit,
    });

    if (result.aborted || controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }

    if (stageOutPrefix) {
      if (result.exitCode !== 0) {
        return {
          exitCode: result.exitCode ?? 1,
          argv,
          outputs: [],
          resolvedOutputs: declared,
          viaWasm: false,
          build,
          source: run.source(build) ?? "cvmfs",
          aborted: false,
        };
      }
      const stageSlash = `${stageOutPrefix}/`;
      const finalFiles = new Map<string, Uint8Array>();
      let allPresent = true;
      for (const out of runDeclared) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanStaged = normalizePath(out.path);
        const finalClean = cleanStaged.slice(stageSlash.length);
        const st = workspace.memory.stat(`/${cleanStaged}`);
        if (out.kind === "dir") {
          if (!st || st.type !== "dir") {
            allPresent = false;
            break;
          }
          const dirCount = collectStagedDirFiles(cleanStaged, finalClean, finalFiles);
          if (dirCount === 0) {
            allPresent = false;
            break;
          }
        } else {
          if (!st || st.type !== "file") {
            allPresent = false;
            break;
          }
          finalFiles.set(finalClean, workspace.memory.readFile(`/${cleanStaged}`));
        }
      }
      if (!allPresent || controller.signal.aborted) {
        return {
          exitCode: result.exitCode ?? 0,
          argv,
          outputs: [],
          resolvedOutputs: declared,
          viaWasm: false,
          build,
          source: run.source(build) ?? "cvmfs",
          aborted: controller.signal.aborted,
        };
      }
      const committed = workspace.commitStagedMemoryFiles(finalFiles);
      touchCommittedParents(committed);
      const writtenSet = new Set<string>(committed);
      for (const out of declared) {
        if (out.kind === "dir" && out.path) {
          const clean = normalizePath(out.path);
          const prefix = `${clean}/`;
          if ([...writtenSet].some((p) => p.startsWith(prefix)) && !committed.includes(clean)) {
            committed.push(clean);
          }
        }
      }
      return {
        exitCode: 0,
        argv,
        outputs: committed,
        resolvedOutputs: declared,
        viaWasm: false,
        build,
        source: run.source(build) ?? "cvmfs",
        aborted: false,
      };
    }

    // Verify declared outputs were actually produced or updated during THIS run (rejecting
    // stale pre-existing files, symlinks, wrong entry kinds, and empty pre-created directories).
    const verifiedOutputs: string[] = [];
    if (result.exitCode === 0) {
      for (const out of declared) {
        if (controller.signal.aborted) {
          return abortedResult(false, run.source(build) ?? "cvmfs", build);
        }
        if (out.kind === "stdout" || !out.path) continue;
        const clean = normalizePath(out.path);
        const pre = preSnaps.get(clean);
        try {
          const st = await raceAbort(bridge.stat(clean));
          if (out.kind === "dir") {
            if (!st.dir || st.symlink) continue;
            const postChildren = await raceAbort(snapDirFiles(clean));
            const prevChildren = pre?.children ?? new Map<string, string>();
            let producedAny = false;
            for (const [childPath, sig] of postChildren) {
              if (prevChildren.get(childPath) !== sig) {
                producedAny = true;
                break;
              }
            }
            if (producedAny) verifiedOutputs.push(clean);
          } else {
            if (st.dir || st.symlink) continue;
            const changed = !pre?.exists || pre.dir || pre.symlink || st.size !== pre.size || st.mtimeMs !== pre.mtimeMs;
            if (changed) verifiedOutputs.push(clean);
          }
        } catch (err) {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            return abortedResult(false, run.source(build) ?? "cvmfs", build);
          }
        }
      }
    }
    if (controller.signal.aborted) {
      return abortedResult(false, run.source(build) ?? "cvmfs", build);
    }
    return {
      exitCode: result.exitCode ?? 1,
      argv,
      outputs: verifiedOutputs,
      resolvedOutputs: declared,
      viaWasm: false,
      build,
      source: run.source(build) ?? "cvmfs",
      aborted: false,
    };
    } finally {
      for (const rel of busyReleases) rel();
      if (stagePrefix) {
        try {
          workspace.memory.rm(`/${stagePrefix}`, { recursive: true, force: true });
        } catch {}
      }
    }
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
      buildKernelPrelude(build),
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
    while (
      workspace.folders.has(name)
      || workspace.memory.exists(`/${name}`)
      || name === ".neurodesk-niivue"
      || name.startsWith(".neurodesk-stage-")
    ) name += "_";
    const { FolderFs } = await import("../container/folder.ts");
    const fs = new FolderFs(handle);
    // Register in workspace.folders BEFORE creating the mountpoint dir in memory
    // so OPFS persistence immediately recognizes it as a mounted local folder.
    workspace.folders.set(name, fs);
    workspace.memory.mkdirp(`/${name}`);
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
}

void start();
