import "@xterm/xterm/css/xterm.css";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import type { WorkerKernel } from "unkernel/web";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { LocalMounts } from "../storage/local-mounts.ts";
import { ContainerRuntime, type Build } from "../container/runtime.ts";
import { Explorer } from "./explorer.ts";
import { formatSize, Workspace } from "./files.ts";
import { toolForm, toolForms, type ToolForm } from "./form.ts";
import { guiApps, parseArgv, type AppInfo } from "./gui-apps.ts";
import type { DisplayView } from "./display-tab.ts";
import { bootContainerKernel } from "../container/boot.ts";
import { guestPath, guestUrl, serveGuest } from "../container/guest.ts";
import { PythonKernel } from "../container/kernel.ts";
import { ModuleSystem } from "../container/modules.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { ArchiveLibrary } from "../archives/library.ts";
import { isValidArchiveBuildId } from "../archives/storage.ts";
import { DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import {
  clearCvmfsDiskCache,
  clearMlModelCache,
  getContainerSourceMode,
  getStorageSummary,
  isOpfsSupported,
  OpfsPersistence,
  pruneCvmfsDiskCache,
  setContainerSourceMode,
  setCvmfsBudgetPreset,
  type CacheBudgetPreset,
  type ContainerSourceMode,
} from "../storage/opfs.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import type { SanitizedDiagnosticsReport } from "../diagnostics.ts";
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
const persistNote = $("#persist-note");
const persistReloadBtn = $<HTMLButtonElement>("#persist-reload");
const log = $("#log");

const workspace = new Workspace(new LocalMemoryFs());
const opfs = new OpfsPersistence(workspace, {
  onError: (msg) => toast(msg),
  onStateChange: () => syncPersistUi(),
});
addViewSwitcher($("header"), "containers", $("header h1"), {
  beforeNavigate: () => opfs.beforeNavigate(),
});
let runtime: ContainerRuntime | undefined;
let activeDiskCache: DiskCache | undefined;
const archiveLibrary = new ArchiveLibrary();

const storageMenu = $<HTMLDetailsElement>("#storage-menu");
const storageLockBannerEl = $("#storage-lock-banner");
const storageReloadLockBtn = $<HTMLButtonElement>("#storage-reload-lock");
const storageSummaryEl = $("#storage-summary");
const storageNoteEl = $("#storage-note");
const storageUsageTotalEl = $("#storage-usage-total");
const storageUsageListEl = $("#storage-usage-list");
const storageSavedListEl = $("#storage-saved-list");
const cvmfsBudgetSelect = $<HTMLSelectElement>("#cvmfs-budget");
const containerSourceSelect = $<HTMLSelectElement>("#container-source");
const storageRefreshBtn = $<HTMLButtonElement>("#storage-refresh");
const storagePruneBtn = $<HTMLButtonElement>("#storage-prune");
const storageClearCvmfsBtn = $<HTMLButtonElement>("#storage-clear-cvmfs");
const storageClearMlBtn = $<HTMLButtonElement>("#storage-clear-ml");
const storageClearOpfsBtn = $<HTMLButtonElement>("#storage-clear-opfs");
const saveArchiveBtn = $<HTMLButtonElement>("#save-archive");
const saveArchiveProgressEl = $("#save-archive-progress");
const diagnosticsMenu = $<HTMLDetailsElement>("#diagnostics-menu");
const diagnosticsOutputEl = $("#diagnostics-output");
const diagnosticsRefreshBtn = $<HTMLButtonElement>("#diagnostics-refresh");
const diagnosticsCopyBtn = $<HTMLButtonElement>("#diagnostics-copy");
let storageRefreshPromise: Promise<void> | undefined;
let diagnosticsRefreshPromise: Promise<void> | undefined;
let lastDiagnosticsReport: SanitizedDiagnosticsReport | undefined;

function setStorageNote(text: string): void {
  storageNoteEl.textContent = text;
  storageNoteEl.hidden = !text;
}

async function handleReloadTakeLock(): Promise<void> {
  const free = await opfs.probeWriterLockAvailable();
  syncPersistUi();
  if (!free) {
    toast("Another Neurodesk tab still holds the /data OPFS write lock.");
    return;
  }
  location.reload();
}

persistReloadBtn.addEventListener("click", () => {
  void handleReloadTakeLock();
});
storageReloadLockBtn.addEventListener("click", () => {
  void handleReloadTakeLock();
});

function renderWorkspaceUsageList(
  usage: import("../storage/workspace-usage.ts").WorkspaceUsageSummary,
): void {
  storageUsageTotalEl.textContent = `${usage.totalFiles} file(s) · ${formatSize(usage.totalBytes)}${usage.truncated ? " (truncated)" : ""}`;
  storageUsageListEl.replaceChildren();
  if (usage.entries.length === 0 && usage.mountedFolders.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "/data is empty.";
    storageUsageListEl.append(empty);
    return;
  }
  const jobBusy = running;
  for (const entry of usage.entries) {
    const row = document.createElement("div");
    row.className = "storage-saved-row";
    const info = document.createElement("div");
    info.className = "storage-saved-info";
    const name = document.createElement("code");
    name.textContent = entry.isDir ? `${entry.path}/` : entry.path;
    const meta = document.createElement("span");
    meta.className = "muted";
    meta.textContent = ` · ${formatSize(entry.bytes)} (${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"})`;
    info.append(name, meta);

    const actions = document.createElement("span");
    actions.className = "storage-saved-actions";
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.textContent = "Delete";
    const canDelete = entry.deletable && !jobBusy && !opfs.isReadOnly();
    delBtn.disabled = !canDelete;
    if (!canDelete) {
      delBtn.title = jobBusy
        ? "Cannot delete /data entries while a container tool is running."
        : (entry.reason ?? "Protected entry");
    }
    delBtn.addEventListener("click", () => {
      void (async () => {
        if (running) {
          setStorageNote("Cannot delete /data entries while a container tool is running.");
          return;
        }
        if (opfs.isReadOnly()) {
          setStorageNote("Tab is read-only — reload to take the /data write lock first.");
          return;
        }
        const label = entry.isDir ? `/data/${entry.path}/ (${entry.fileCount} files, ${formatSize(entry.bytes)})` : `/data/${entry.path} (${formatSize(entry.bytes)})`;
        if (!await ask(`Delete ${label}? This removes it from /data${opfs.isEnabled() ? " and persisted OPFS storage" : ""}.`, { confirm: "Delete", cancel: "Cancel", danger: true })) return;
        if (running) {
          setStorageNote("Cannot delete /data entries while a container tool is running.");
          return;
        }
        try {
          const { deleteWorkspaceEntrySafe } = await import("../storage/workspace-usage.ts");
          const res = await deleteWorkspaceEntrySafe(workspace, {
            path: entry.path,
            expectedBytes: entry.bytes,
            expectedMtimeMs: entry.mtimeMs,
            isReadonlyTab: opfs.isReadOnly(),
          });
          for (const openPath of [...tabs.keys()]) {
            if (openPath === res.path || openPath.startsWith(`${res.path}/`)) {
              closeTab(openPath);
            }
          }
          setStorageNote(`Deleted /data/${res.path} (freed ${formatSize(res.freedBytes)}).`);
          await refresh();
          await refreshStoragePopover();
        } catch (err) {
          setStorageNote(`Delete failed: ${errorText(err)}`);
          await refreshStoragePopover();
        }
      })();
    });
    actions.append(delBtn);
    row.append(info, actions);
    storageUsageListEl.append(row);
  }
  if (usage.mountedFolders.length > 0) {
    const mounted = document.createElement("div");
    mounted.className = "muted";
    mounted.textContent = `Mounted host folders (not deleted here): ${usage.mountedFolders.join(", ")}`;
    storageUsageListEl.append(mounted);
  }
}

function renderSavedArchiveList(entries: Awaited<ReturnType<ArchiveLibrary["listSaved"]>>): void {
  storageSavedListEl.replaceChildren();
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No locally saved .simg images.";
    storageSavedListEl.append(empty);
    return;
  }
  const canDelete = archiveLibrary.canDelete();
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "storage-saved-row";
    const info = document.createElement("div");
    info.className = "storage-saved-info";
    const name = document.createElement("code");
    name.textContent = entry.build;
    const meta = document.createElement("span");
    meta.className = "muted";
    const statusLabel = entry.corrupt
      ? `corrupt${entry.error ? `: ${entry.error}` : ""}`
      : entry.complete
        ? `saved · ${formatSize(entry.bytesOnDisk)}`
        : `partial · ${formatSize(entry.bytesOnDisk)}${entry.expectedBytes > 0 ? ` / ${formatSize(entry.expectedBytes)}` : ""}`;
    meta.textContent = ` (${statusLabel})`;
    info.append(name, meta);

    const actions = document.createElement("span");
    actions.className = "storage-saved-actions";
    if (!entry.complete && !entry.corrupt && isValidArchiveBuildId(entry.build)) {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.textContent = archiveLibrary.isSaving(entry.build) ? "Cancel" : "Resume";
      resumeBtn.addEventListener("click", () => {
        if (archiveLibrary.isSaving(entry.build)) {
          archiveLibrary.cancelSave(entry.build);
        } else {
          void startLocalArchiveSave(entry.build);
        }
      });
      actions.append(resumeBtn);
    }
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.textContent = "Delete";
    delBtn.disabled = !canDelete;
    if (!canDelete) delBtn.title = "Deletion requires Web Locks support.";
    delBtn.addEventListener("click", () => {
      void (async () => {
        if (!await ask(`Delete locally saved archive ${entry.build}? Your /data files are unaffected.`, { confirm: "Delete image", cancel: "Cancel", danger: true })) return;
        const res = await archiveLibrary.removeBuild(entry.build);
        setStorageNote(res.ok ? `Deleted saved image ${entry.build}.` : res.error);
        await refreshStoragePopover();
      })();
    });
    actions.append(delBtn);
    row.append(info, actions);
    storageSavedListEl.append(row);
  }
}

function updateSaveArchiveButton(): void {
  const build = selectedBuild;
  if (!build || !isValidArchiveBuildId(build)) {
    saveArchiveBtn.hidden = true;
    saveArchiveProgressEl.hidden = true;
    return;
  }
  saveArchiveBtn.hidden = false;
  const active = archiveLibrary.isSaving(build);
  const prog = archiveLibrary.activeProgress(build);
  saveArchiveBtn.textContent = active ? "Cancel save" : "Save locally";
  if (active && prog) {
    const pct = prog.total > 0 ? ` (${Math.min(100, Math.round((prog.done / prog.total) * 100))}%)` : "";
    saveArchiveProgressEl.textContent =
      prog.state === "verifying"
        ? `Verifying ${build}…`
        : prog.total > 0
          ? `Saving ${build}: ${formatSize(prog.done)} / ${formatSize(prog.total)}${pct}`
          : `Starting local save of ${build}…`;
    saveArchiveProgressEl.hidden = false;
  } else if (prog?.state === "complete") {
    saveArchiveProgressEl.textContent = `Saved ${build} locally (${formatSize(prog.total)}). Applies to builds not yet prepared in this VM.`;
    saveArchiveProgressEl.hidden = false;
  } else if (prog?.state === "error" && prog.error) {
    saveArchiveProgressEl.textContent = `Save failed: ${prog.error}`;
    saveArchiveProgressEl.hidden = false;
  } else {
    saveArchiveProgressEl.hidden = true;
  }
}

async function startLocalArchiveSave(build: string): Promise<void> {
  try {
    await archiveLibrary.saveBuild(build, () => {
      updateSaveArchiveButton();
    });
    void runtime?.warmOfflineBuild(build).catch(() => {});
    setStorageNote(`Saved ${build} locally. Used automatically when this build is next prepared.`);
    await refreshStoragePopover();
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      setStorageNote(`Cancelled saving ${build}. Partial download can be resumed.`);
    } else {
      setStorageNote(`Save ${build} failed: ${errorText(err)}`);
    }
    await refreshStoragePopover();
  } finally {
    updateSaveArchiveButton();
  }
}

saveArchiveBtn.addEventListener("click", () => {
  if (!selectedBuild) return;
  if (archiveLibrary.isSaving(selectedBuild)) {
    archiveLibrary.cancelSave(selectedBuild);
    return;
  }
  void startLocalArchiveSave(selectedBuild);
});

async function refreshStoragePopover(): Promise<void> {
  if (storageRefreshPromise) return storageRefreshPromise;
  const run = (async () => {
    try {
      const [info, saved, usageMod] = await Promise.all([
        getStorageSummary(repository, opfs, activeDiskCache),
        archiveLibrary.listSaved().catch(() => []),
        import("../storage/workspace-usage.ts"),
      ]);
      const usage = usageMod.inspectWorkspaceUsage(workspace, {
        maxResults: 20,
        isReadonlyTab: opfs.isReadOnly(),
      });
      storageLockBannerEl.hidden = !info.writerLockAvailable;
      cvmfsBudgetSelect.value = info.cvmfsBudgetPreset;
      containerSourceSelect.value = info.containerSource;
      const budgetText = info.cvmfsBudgetBytes !== undefined ? formatSize(info.cvmfsBudgetBytes) : "unlimited";
      const savedBytes = saved.reduce((sum, item) => sum + item.bytesOnDisk, 0);
      const lines = [
        `OPFS /data: ${info.opfsFiles} file(s) · ${formatSize(info.opfsBytes)} (${info.opfsState})`,
        `CVMFS cache: ${info.cvmfsObjects} object(s) · ${formatSize(info.cvmfsBytes)} (budget: ${budgetText})`,
        `Saved .simg images: ${saved.filter((s) => s.complete).length} complete (${formatSize(savedBytes)} on disk)`,
      ];
      if (info.archiveRangeEntries > 0) {
        lines.push(`Archive range cache: ${info.archiveRangeEntries} cached range(s)`);
      }
      const mlUnknown = info.mlCacheUnknownSizeEntries > 0 ? ` (+${info.mlCacheUnknownSizeEntries} unsized)` : "";
      lines.push(
        info.mlCacheError
          ? `ML model cache: error (${info.mlCacheError})`
          : `ML model cache: ${info.mlCacheEntries} entry(ies) · ${formatSize(info.mlCacheBytes)}${mlUnknown}`,
      );
      if (info.pyodideCacheEntries > 0 || info.pyodideCacheError) {
        const pyUnknown = info.pyodideCacheUnknownSizeEntries > 0 ? ` (+${info.pyodideCacheUnknownSizeEntries} unsized)` : "";
        lines.push(
          info.pyodideCacheError
            ? `Pyodide runtime cache: error (${info.pyodideCacheError})`
            : `Pyodide runtime cache: ${info.pyodideCacheEntries} entry(ies) · ${formatSize(info.pyodideCacheBytes)}${pyUnknown}`,
        );
      }
      if (info.usageBytes !== undefined && info.quotaBytes !== undefined) {
        lines.push(`Origin quota: ${formatSize(info.usageBytes)} / ${formatSize(info.quotaBytes)}`);
      }
      if (info.lastError) lines.push(`Warning: ${info.lastError}`);
      storageSummaryEl.textContent = lines.join("\n");
      renderWorkspaceUsageList(usage);
      renderSavedArchiveList(saved);
    } catch (error) {
      storageSummaryEl.textContent = `Could not inspect storage: ${errorText(error)}`;
    }
  })();
  storageRefreshPromise = run;
  run.finally(() => {
    if (storageRefreshPromise === run) storageRefreshPromise = undefined;
  });
  return run;
}

storageMenu.addEventListener("toggle", () => {
  if (storageMenu.open) {
    setStorageNote("");
    void refreshStoragePopover();
  }
});

async function refreshDiagnosticsPopover(): Promise<void> {
  if (diagnosticsRefreshPromise) return diagnosticsRefreshPromise;
  const run = (async () => {
    diagnosticsOutputEl.textContent = "Collecting diagnostics…";
    try {
      const {
        buildSanitizedDiagnosticsReport,
        cvmfsDiagnosticsFromRuntime,
        formatDiagnosticsLines,
        probeWebGpuMainThread,
      } = await import("../diagnostics.ts");
      const [storage, webgpu] = await Promise.all([
        getStorageSummary(repository, opfs, activeDiskCache),
        probeWebGpuMainThread(),
      ]);
      const cvmfs = cvmfsDiagnosticsFromRuntime(runtime, repository);
      const report = buildSanitizedDiagnosticsReport({
        view: "containers",
        appVersion: "1.0.0",
        webgpu,
        cvmfs,
        storage,
      });
      lastDiagnosticsReport = report;
      diagnosticsOutputEl.textContent = formatDiagnosticsLines(report).join("\n");
    } catch (error) {
      diagnosticsOutputEl.textContent = `Could not collect diagnostics: ${errorText(error)}`;
    }
  })();
  diagnosticsRefreshPromise = run;
  run.finally(() => {
    if (diagnosticsRefreshPromise === run) diagnosticsRefreshPromise = undefined;
  });
  return run;
}

diagnosticsMenu.addEventListener("toggle", () => {
  if (diagnosticsMenu.open) {
    void refreshDiagnosticsPopover();
  }
});
diagnosticsRefreshBtn.addEventListener("click", () => {
  void refreshDiagnosticsPopover();
});
diagnosticsCopyBtn.addEventListener("click", () => {
  void (async () => {
    if (!lastDiagnosticsReport) await refreshDiagnosticsPopover();
    if (!lastDiagnosticsReport) return;
    const payload = JSON.stringify(lastDiagnosticsReport, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      toast("Copied sanitized diagnostics JSON.");
    } catch {
      toast("Clipboard copy unavailable — select text in the Diagnostics panel.");
    }
  })();
});
document.addEventListener("pointerdown", (event) => {
  if (storageMenu.open && !storageMenu.contains(event.target as Node)) storageMenu.open = false;
  if (diagnosticsMenu.open && !diagnosticsMenu.contains(event.target as Node)) diagnosticsMenu.open = false;
});
storageRefreshBtn.addEventListener("click", () => {
  setStorageNote("");
  void refreshStoragePopover();
});
cvmfsBudgetSelect.addEventListener("change", () => {
  const preset = cvmfsBudgetSelect.value as CacheBudgetPreset;
  cvmfsBudgetSelect.disabled = true;
  void (async () => {
    setCvmfsBudgetPreset(preset);
    if (preset === "unlimited") {
      setStorageNote("Budget saved: unlimited.");
    } else {
      try {
        const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
        setStorageNote(
          res.evictedCount > 0
            ? `Budget saved. Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
            : "Budget saved. Cache is within budget.",
        );
      } catch (err) {
        setStorageNote(`Budget saved, but prune failed: ${errorText(err)}`);
      }
    }
    await refreshStoragePopover();
  })().finally(() => {
    cvmfsBudgetSelect.disabled = false;
  });
});
containerSourceSelect.addEventListener("change", () => {
  const mode = containerSourceSelect.value as ContainerSourceMode;
  setContainerSourceMode(mode);
  runtime?.setContainerSource(mode);
  setStorageNote(
    mode === "auto"
      ? "Newly prepared containers will stream .simg archives (falling back to CVMFS)."
      : "Newly prepared containers will use signed CVMFS.",
  );
  void refreshStoragePopover();
});
storagePruneBtn.addEventListener("click", () => {
  storagePruneBtn.disabled = true;
  void (async () => {
    const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
    setStorageNote(
      res.evictedCount > 0
        ? `Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
        : "CVMFS cache is already within budget.",
    );
    await refreshStoragePopover();
  })().catch((err) => setStorageNote(`Prune failed: ${errorText(err)}`))
    .finally(() => { storagePruneBtn.disabled = false; });
});
storageClearCvmfsBtn.addEventListener("click", async () => {
  if (!await ask("Clear cached CVMFS objects in IndexedDB? Your /data files are unaffected.", { confirm: "Clear CVMFS cache", cancel: "Cancel", danger: true })) return;
  storageClearCvmfsBtn.disabled = true;
  try {
    await clearCvmfsDiskCache(repository, activeDiskCache);
    setStorageNote("Cleared CVMFS cache.");
    await refreshStoragePopover();
  } catch (err) {
    setStorageNote(`Clear CVMFS failed: ${errorText(err)}`);
  } finally {
    storageClearCvmfsBtn.disabled = false;
  }
});
storageClearMlBtn.addEventListener("click", async () => {
  if (!await ask("Clear cached browser ML / ONNX models (lmlite-onnx-models & transformers-cache)? Your /data files and CVMFS cache are unaffected.", { confirm: "Clear ML cache", cancel: "Cancel", danger: true })) return;
  storageClearMlBtn.disabled = true;
  try {
    await clearMlModelCache();
    setStorageNote("Cleared ML model cache.");
    await refreshStoragePopover();
  } catch (err) {
    setStorageNote(`Clear ML cache failed: ${errorText(err)}`);
  } finally {
    storageClearMlBtn.disabled = false;
  }
});
storageClearOpfsBtn.addEventListener("click", async () => {
  if (!await ask("Delete all persisted /data files from browser OPFS storage? Open in-memory files stay until reload.", { confirm: "Clear OPFS data", cancel: "Cancel", danger: true })) return;
  storageClearOpfsBtn.disabled = true;
  try {
    await opfs.clearStored();
    syncPersistUi();
    setStorageNote("Cleared persisted OPFS /data.");
    await refreshStoragePopover();
  } catch (err) {
    setStorageNote(`Clear OPFS failed: ${errorText(err)}`);
  } finally {
    storageClearOpfsBtn.disabled = false;
  }
});

function syncPersistUi(): void {
  const st = opfs.state();
  const lockFree = opfs.writerLockAvailable();
  persistCheckbox.checked = st === "writing";
  persistReloadBtn.hidden = !lockFree;
  storageLockBannerEl.hidden = !lockFree;
  if (st === "readonly") {
    persistNote.hidden = false;
    persistNote.textContent = lockFree
      ? "read-only · write lock available"
      : "read-only (not saving in this tab)";
  } else if (st === "error") {
    persistNote.hidden = false;
    persistNote.textContent = "OPFS error (not saving)";
  } else {
    persistNote.hidden = true;
    persistNote.textContent = "";
  }
}

// Keep the header toggle disabled until initOnStartup() finishes restoring/locking.
persistCheckbox.disabled = true;
if (!isOpfsSupported()) {
  persistCheckbox.title = "Origin Private File System (OPFS) is unavailable in this browser";
} else {
  persistCheckbox.addEventListener("change", () => {
    const want = persistCheckbox.checked;
    persistCheckbox.disabled = true;
    void (async () => {
      if (want) {
        await opfs.enableAndSync();
        await refresh();
      } else {
        await opfs.disable();
      }
      syncPersistUi();
    })().catch((error) => {
      toast(`Persistence toggle failed: ${errorText(error)}`);
      syncPersistUi();
    }).finally(() => {
      persistCheckbox.disabled = false;
    });
  });
}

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
/** Where to read the X server (the desktop's guest image): this deployment's images dir, else the published one. */
const X_IMAGE_BASES = [
  new URL(`${import.meta.env.BASE_URL}images/`, document.baseURI).href,
  "https://neurodesk.github.io/neurodesktop.wasm/images/",
];
const displayWanted = new URLSearchParams(location.search).get("gui") !== "0";
let display: DisplayView | undefined;
let openingDisplay: Promise<DisplayView | undefined> | undefined;
let knownWindows = new Set<string>();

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
    const [{ displayView }, x] = await Promise.all([
      import("./display-tab.ts"),
      currentRuntime.xserver(),
    ]);
    if (runtime !== currentRuntime) return undefined;
    if (display && tabs.has(DISPLAY_TAB)) {
      activate(DISPLAY_TAB);
      return display;
    }
    const view = displayView(currentRuntime.kernel as WorkerKernel, x, (windows) => {
      const fresh = windows.filter((window) => !knownWindows.has(window.id));
      knownWindows = new Set(windows.map((window) => window.id));
      if (fresh.length && activeTab !== DISPLAY_TAB) {
        toast(`${fresh[0].title || "A window"} opened on the display.`, "info", {
          label: "Show",
          run: () => void openDisplay(),
        });
      }
    });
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
  })().finally(() => {
    openingDisplay = undefined;
  });
  return openingDisplay;
}

async function startDisplay(): Promise<void> {
  if (!runtime?.hasDisplay) return;
  let view: DisplayView | undefined;
  try {
    view = await openDisplay();
    if (!view || !runtime?.hasDisplay) return;
    const x = await runtime.xserver();
    if (x.running) return;
    view.status("Starting the X server…");
    await x.start();
    view.status("");
  } catch (error) {
    const msg = errorText(error);
    view?.status(`The X server failed: ${msg}`);
    if (!view) toast(`The X server failed: ${msg}`);
    appendLog(`${msg}\n`);
  }
}

async function launchApp(build: string, label: string, exec: string, args: string[]): Promise<void> {
  if (!runtime?.hasDisplay) return;
  let view: DisplayView | undefined;
  let settled = false;
  try {
    view = await openDisplay();
    if (!runtime?.hasDisplay) return;
    const x = await runtime.xserver();
    view?.status(x.running ? `Starting ${label}…` : "Starting the X server…");
    const started = runtime.launch(build, exec, args);
    void x.start().then(() => {
      if (!settled) {
        view?.status(
          `Starting ${label}… The first start downloads it from CVMFS (see the counter at the top): large apps such as FSLeyes take 10 minutes or more.`,
        );
      }
    }, () => {});
    const { exited } = await started;
    void exited.then((result) => {
      settled = true;
      view?.status("");
      if (result.exitCode !== 0) {
        const detail = (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
        toast(`${label} exited with code ${result.exitCode}.${detail ? ` ${detail}` : ""}`);
        const renderedCmd = args.length ? `${exec} ${args.join(" ")}` : exec;
        appendLog(`$ ${renderedCmd}\n${result.stdout}${result.stderr}[exit ${result.exitCode}]\n`);
      }
    }, (error) => {
      settled = true;
      toast(`${label}: ${errorText(error)}`);
    });
  } catch (error) {
    settled = true;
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
const localMounts = new LocalMounts({ workspace });
if (localMounts.capability === "none") {
  mountButton.disabled = true;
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
  await opfs.initOnStartup({
    onProgress: (msg) => { runtimeStatus.textContent = msg; },
  });
  if (isOpfsSupported()) persistCheckbox.disabled = false;
  syncPersistUi();
  await refresh();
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
