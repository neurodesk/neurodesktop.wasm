import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { LocalMounts } from "../storage/local-mounts.ts";
import { localFolderActions } from "../storage/local-folder-actions.ts";
import * as vscode from "vscode";
import { formatSize, Workspace } from "../app/files.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type { TrafficStats } from "../container/traffic.ts";
import { setCvmfsBudgetPreset, type CacheBudgetPreset, type DiskCache } from "../cvmfs/cache.ts";
import { clearArchiveRangeCache } from "../archives/ranges.ts";
import { repository } from "../repository.ts";
import {
  getContainerSourceMode,
  isOpfsSupported,
  OpfsPersistence,
  setContainerSourceMode,
  type ContainerSourceMode,
} from "../storage/opfs.ts";
import {
  clearCvmfsDiskCache,
  clearMlModelCache,
  getStorageSummary,
  pruneCvmfsDiskCache,
} from "../storage/storage-summary.ts";
import { registerContainers, type AppInfo, type Catalogue } from "./containers.ts";
import { WorkspaceProvider } from "./files.ts";
import { manifest } from "./manifest.ts";
import { registerNiivueEditor } from "./niivue.ts";
import { registerNotebooks } from "./notebook.ts";
import { registerPorts } from "./ports.ts";
import { ContainerTerminals } from "./terminal.ts";
import { startWorkbench } from "./workbench.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import {
  buildSanitizedDiagnosticsReport,
  cvmfsDiagnosticsFromRuntime,
  formatDiagnosticsLines,
  probeWebGpuMainThread,
} from "../diagnostics.ts";
import { VIEWS, viewUrl } from "../views.ts";

installPreloadRecovery();

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";
const DEFAULT_TOOL = "niimath";

const workspace = new Workspace(new LocalMemoryFs());
const localMounts = new LocalMounts({ workspace });
const files = new WorkspaceProvider(workspace);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let workbenchReady = false;
let pendingOpfsNotice: string | undefined;
let updatePersistStatus: () => void = () => {};
const opfs = new OpfsPersistence(workspace, {
  onError: (msg) => {
    if (workbenchReady) {
      void vscode.window.showWarningMessage(msg);
    } else {
      pendingOpfsNotice = msg;
    }
  },
  onStateChange: () => updatePersistStatus(),
});

// Restore persisted /data from OPFS BEFORE starting the container runtime or workbench.
await opfs.initOnStartup();
await localMounts.restore().catch(() => {});

// The container runtime boots lazily in a separate chunk alongside the workbench; everything that needs it waits on these.

let reportTraffic: (stats: TrafficStats) => void = () => {};
const log: string[] = [];
let activeDiskCache: DiskCache | undefined;
let readyRuntime: ContainerRuntime | undefined;
const noboot = new URLSearchParams(location.search).get("noboot") === "1";

const runtime: Promise<ContainerRuntime> = noboot
  ? new Promise<ContainerRuntime>(() => {})
  : import("./runtime-host.ts").then(async ({ startVsCodeRuntime }) => {
      const { runtime: started } = await startVsCodeRuntime({
        workspace: workspace.memory,
        onTraffic: (stats) => reportTraffic(stats),
        onLog: (message) => { log.push(message); },
        onDiskCache: (disk) => { activeDiskCache = disk; },
      });
      readyRuntime = started;
      await localMounts.attachRuntime(started);
      return started;
    });

async function loadApps(started: ContainerRuntime): Promise<Record<string, AppInfo>> {
  try {
    const path = "/neurocommand/neurodesk/apps.json";
    const size = (await started.cvmfs.getattr(path)).size ?? 0;
    const file = await started.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
    return JSON.parse(new TextDecoder().decode(await file.read(0, size)));
  } catch {
    return {};
  }
}

const catalogue: Promise<Catalogue> = runtime.then(async (started) => {
  const [tools, apps] = await Promise.all([started.tools(), loadApps(started)]);
  return { tools, apps };
});

/** The build the terminal panel's + button opens in: niimath's newest until another is picked. */
const defaultBuild = { id: "" };
void catalogue.then(({ tools }) => {
  defaultBuild.id ||= (tools.get(DEFAULT_TOOL) ?? tools.values().next().value!)[0].id;
}, () => {});

const terminals = new ContainerTerminals({
  runtime,
  defaultBuild: async () => {
    await catalogue;
    return defaultBuild.id;
  },
  activity: () => touchedSoon(),
});

// Shells may write into mounted folders, which do not report changes themselves.
let touchTimer: ReturnType<typeof setTimeout> | undefined;
function touchedSoon(): void {
  clearTimeout(touchTimer);
  touchTimer = setTimeout(() => files.touched(), 800);
}

// Register the built-in Neurodesk extension BEFORE initializing the workbench so
// @codingame/monaco-vscode-api includes it in builtinExtensions and activates it cleanly.
const neurodeskExtension = registerExtension(manifest, ExtensionHostKind.LocalProcess, { system: true });
await startWorkbench(document.querySelector<HTMLElement>("#workbench")!, files, terminals);
await neurodeskExtension.setAsDefaultApi();
workbenchReady = true;

// Status bar: the other interfaces, OPFS persistence, runtime state and CVMFS traffic.

const views = vscode.window.createStatusBarItem("neurodesk.views", vscode.StatusBarAlignment.Left, 101);
views.name = "Neurodesk interfaces";
views.text = "$(window) VS Code";
views.tooltip = "Switch to Desktop, Containers, or JupyterLite";
views.command = "neurodesk.switchView";
views.show();
vscode.commands.registerCommand("neurodesk.switchView", async () => {
  const picked = await vscode.window.showQuickPick(
    VIEWS.filter((view) => view.id !== "vscode").map((view) => ({
      label: view.label,
      detail: view.id === "desktop"
        ? `${view.title} (separate desktop session; does not share /data)`
        : `${view.title} (shares /data when OPFS persistence is enabled)`,
      view,
    })),
    { title: "Switch Neurodesk interface" },
  );
  if (!picked) return;
  if (opfs.isEnabled()) {
    const res = await opfs.flushNow(5000);
    if (!res.ok) {
      const choice = await vscode.window.showWarningMessage(
        `Could not finish saving ${res.pending || "pending"} change(s) in /data to browser storage (${res.error ?? "unknown error"}). Leave anyway?`,
        { modal: true },
        "Leave anyway",
      );
      if (choice !== "Leave anyway") return;
    }
  }
  location.href = viewUrl(picked.view);
});

const persistItem = vscode.window.createStatusBarItem("neurodesk.persist", vscode.StatusBarAlignment.Left, 100.5);
persistItem.name = "Persist /data (OPFS)";
persistItem.command = "neurodesk.togglePersistData";
updatePersistStatus = () => {
  const st = opfs.state();
  const lockFree = opfs.writerLockAvailable();
  if (!isOpfsSupported()) {
    persistItem.text = "$(database) /data: session";
    persistItem.tooltip = "OPFS persistence is unavailable in this browser.";
    persistItem.command = "neurodesk.togglePersistData";
  } else if (st === "writing") {
    persistItem.text = "$(database) /data: OPFS";
    persistItem.tooltip = "Persisting /data in browser OPFS across reloads and views. Click to disable.";
    persistItem.command = "neurodesk.togglePersistData";
  } else if (st === "readonly" && lockFree) {
    persistItem.text = "$(sync) /data: Reload & Take Lock";
    persistItem.tooltip = "The other Neurodesk tab released the /data write lock. Click to reload this tab and resume saving.";
    persistItem.command = "neurodesk.reloadTakeOpfsLock";
  } else if (st === "readonly") {
    persistItem.text = "$(lock) /data: read-only";
    persistItem.tooltip = "Another Neurodesk tab is saving /data (not saving in this tab). Close the other tab and reload this page to resume saving.";
    persistItem.command = "neurodesk.togglePersistData";
  } else if (st === "error") {
    persistItem.text = "$(warning) /data: OPFS error";
    persistItem.tooltip = opfs.lastError() || "OPFS persistence encountered an error. Click to retry.";
    persistItem.command = "neurodesk.togglePersistData";
  } else {
    persistItem.text = "$(database) /data: session";
    persistItem.tooltip = "Files in /data are session-only. Click to persist across reloads and views (OPFS).";
    persistItem.command = "neurodesk.togglePersistData";
  }
};
updatePersistStatus();
persistItem.show();

vscode.commands.registerCommand("neurodesk.reloadTakeOpfsLock", async () => {
  const free = await opfs.probeWriterLockAvailable();
  updatePersistStatus();
  if (!free) {
    void vscode.window.showInformationMessage("Another Neurodesk tab still holds the /data OPFS write lock.");
    return;
  }
  const dirtyCount = vscode.workspace.textDocuments.filter((doc) => doc.isDirty).length;
  const note = dirtyCount > 0
    ? ` You have ${dirtyCount} unsaved editor(s) — reloading will discard unsaved in-editor changes.`
    : "";
  const choice = await vscode.window.showWarningMessage(
    `Reload VS Code to take the /data OPFS write lock and resume saving?${note}`,
    { modal: true },
    "Reload & Take Lock",
  );
  if (choice !== "Reload & Take Lock") return;
  const stillFree = await opfs.probeWriterLockAvailable();
  if (!stillFree) {
    updatePersistStatus();
    void vscode.window.showWarningMessage("Another tab re-acquired the /data OPFS write lock before reload.");
    return;
  }
  location.reload();
});

if (pendingOpfsNotice) {
  void vscode.window.showWarningMessage(pendingOpfsNotice);
  pendingOpfsNotice = undefined;
}

vscode.commands.registerCommand("neurodesk.togglePersistData", async () => {
  if (!isOpfsSupported()) {
    void vscode.window.showErrorMessage("Origin Private File System (OPFS) is unavailable in this browser.");
    return;
  }
  try {
    if (opfs.isEnabled()) {
      await opfs.disable();
      updatePersistStatus();
      void vscode.window.showInformationMessage("Disabled OPFS persistence for /data.");
    } else {
      const { mergedFiles } = await opfs.enableAndSync();
      updatePersistStatus();
      if (mergedFiles > 0) files.touched();
      void vscode.window.showInformationMessage(
        mergedFiles > 0
          ? `Enabled OPFS persistence for /data (merged ${mergedFiles} existing file(s)).`
          : "Enabled OPFS persistence for /data across Containers, VS Code, and JupyterLite.",
      );
    }
  } catch (error) {
    updatePersistStatus();
    void vscode.window.showErrorMessage(`OPFS persistence failed: ${errorText(error)}`);
  }
});

const storageItem = vscode.window.createStatusBarItem("neurodesk.storage", vscode.StatusBarAlignment.Left, 100.2);
storageItem.name = "Neurodesk storage & cache";
storageItem.text = "$(archive) Storage";
storageItem.tooltip = "Inspect OPFS /data, CVMFS cache budget, container source, and saved .simg images";
storageItem.command = "neurodesk.manageStorage";
storageItem.show();

vscode.commands.registerCommand("neurodesk.showDiagnostics", async () => {
  try {
    const [storage, webgpu] = await Promise.all([
      getStorageSummary(repository, opfs, activeDiskCache),
      probeWebGpuMainThread(),
    ]);
    const cvmfs = cvmfsDiagnosticsFromRuntime(readyRuntime, repository);
    const report = buildSanitizedDiagnosticsReport({
      view: "vscode",
      appVersion: "1.0.0",
      webgpu,
      cvmfs,
      storage,
    });
    const summaryLines = formatDiagnosticsLines(report);
    const picked = await vscode.window.showQuickPick(
      [
        {
          label: "$(copy) Copy Sanitized Diagnostics JSON",
          detail: "Copies the privacy-safe diagnostics JSON report to your clipboard",
          action: "copy",
        },
        ...summaryLines.map((line) => ({
          label: line,
          action: "info",
        })),
      ],
      {
        title: "Neurodesk System Diagnostics",
        placeHolder: "Observational snapshot (no workspace paths or credentials)",
      },
    );
    if (picked?.action === "copy") {
      await vscode.env.clipboard.writeText(JSON.stringify(report, null, 2));
      void vscode.window.showInformationMessage("Copied sanitized Neurodesk diagnostics JSON.");
    }
  } catch (err) {
    void vscode.window.showErrorMessage(`Diagnostics failed: ${errorText(err)}`);
  }
});

vscode.commands.registerCommand("neurodesk.manageStorage", async () => {
  try {
    const [info, savedArchives] = await Promise.all([
      getStorageSummary(repository, opfs, activeDiskCache),
      import("../archives/library.ts")
        .then(({ ArchiveLibrary }) => new ArchiveLibrary().listSaved())
        .catch(() => []),
    ]);
    const budgetText = info.cvmfsBudgetBytes !== undefined ? formatSize(info.cvmfsBudgetBytes) : "unlimited";
    const savedBytes = savedArchives.reduce((sum, entry) => sum + entry.bytesOnDisk, 0);
    const completeCount = savedArchives.filter((entry) => entry.complete).length;
    const quotaText =
      info.usageBytes !== undefined && info.quotaBytes !== undefined
        ? `${formatSize(info.usageBytes)} / ${formatSize(info.quotaBytes)}`
        : "unavailable";

    const mlUnknown = info.mlCacheUnknownSizeEntries > 0 ? ` (+${info.mlCacheUnknownSizeEntries} unsized)` : "";
    const mlSummary = info.mlCacheError
      ? `error (${info.mlCacheError})`
      : `${info.mlCacheEntries} (${formatSize(info.mlCacheBytes)}${mlUnknown})`;

    const items: (vscode.QuickPickItem & { action: string })[] = [
      ...(info.writerLockAvailable
        ? [{
            label: "$(sync) Reload & Take /data OPFS Write Lock",
            description: "Lock available",
            detail: "The other tab closed. Reload VS Code to cleanly acquire the /data OPFS write lock.",
            action: "reload-lock",
          }]
        : []),
      {
        label: "$(info) Storage Summary",
        description: `Quota: ${quotaText}`,
        detail: `OPFS /data: ${info.opfsFiles} file(s) (${formatSize(info.opfsBytes)}, ${info.opfsState}) · CVMFS: ${info.cvmfsObjects} obj (${formatSize(info.cvmfsBytes)}, budget ${budgetText}) · Saved .simg: ${completeCount} (${formatSize(savedBytes)}) · Range cache: ${info.archiveRangeEntries} · ML cache: ${mlSummary}`,
        action: "summary",
      },
      {
        label: "$(folder-library) /data Space Breakdown & Targeted Cleanup…",
        description: `${info.opfsFiles} file(s) · ${formatSize(info.opfsBytes)}`,
        detail: "Inspect largest top-level files/folders in /data and safely delete individual entries.",
        action: "usage",
      },
      {
        label: "$(gear) Set CVMFS LRU Cache Budget…",
        description: `Current: ${info.cvmfsBudgetPreset} (${budgetText})`,
        detail: "Choose auto (50% quota), 1 GiB, 4 GiB, or unlimited CVMFS cache size.",
        action: "budget",
      },
      {
        label: "$(cloud-download) Set Container Image Source…",
        description: `Current: ${info.containerSource === "auto" ? "Stream .simg → CVMFS" : "CVMFS (default)"}`,
        detail: "Applies to builds not yet prepared in this VM session. Locally saved .simg images are always preferred.",
        action: "source",
      },
      {
        label: "$(trash) Prune CVMFS Cache to Budget",
        description: `${info.cvmfsObjects} objects · ${formatSize(info.cvmfsBytes)}`,
        detail: "Evicts least-recently-used CVMFS objects to stay within the configured budget.",
        action: "prune",
      },
      {
        label: "$(clear-all) Clear Disposable CVMFS Disk Cache…",
        description: formatSize(info.cvmfsBytes),
        detail: "Clears cached CVMFS objects in IndexedDB. Does NOT affect your /data workspace files.",
        action: "clear-cvmfs",
      },
      {
        label: "$(clear-all) Clear Disposable Archive Range Cache…",
        description: `${info.archiveRangeEntries} cached range(s)`,
        detail: "Clears cached HTTP range windows for streamed .simg images. Does NOT affect /data.",
        action: "clear-ranges",
      },
      {
        label: "$(clear-all) Clear Browser ML Model Cache…",
        description: mlSummary,
        detail: "Clears cached lmLite/Transformers.js ONNX models (lmlite-onnx-models & transformers-cache). Does NOT affect /data.",
        action: "clear-ml",
      },
      {
        label: "$(warning) Clear Persisted /data Workspace (OPFS)…",
        description: `${info.opfsFiles} file(s) · ${formatSize(info.opfsBytes)}`,
        detail: "Deletes persisted /data files stored in browser OPFS across views (open in-memory files stay until reload).",
        action: "clear-opfs",
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: "Neurodesk Storage & Cache",
      placeHolder: "Inspect usage, configure CVMFS budget/source, or clear caches",
    });
    if (!picked) return;

    if (picked.action === "reload-lock") {
      await vscode.commands.executeCommand("neurodesk.reloadTakeOpfsLock");
      return;
    }

    if (picked.action === "usage") {
      const { inspectWorkspaceUsage, deleteWorkspaceEntrySafe } = await import("../storage/workspace-usage.ts");
      const dirtyBusyPaths = new Set<string>();
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.isDirty && doc.uri.scheme === "file" && doc.uri.path.startsWith("/data/")) {
          const rel = doc.uri.path.slice("/data/".length).replace(/^\/+|\/+$/g, "");
          if (rel) dirtyBusyPaths.add(rel);
        }
      }
      const usage = inspectWorkspaceUsage(workspace, {
        maxResults: 25,
        isReadonlyTab: opfs.isReadOnly(),
        busyPaths: dirtyBusyPaths,
      });
      if (usage.entries.length === 0) {
        void vscode.window.showInformationMessage(
          usage.mountedFolders.length > 0
            ? `/data has no in-memory entries (mounted host folders: ${usage.mountedFolders.join(", ")}).`
            : "/data is currently empty.",
        );
        return;
      }
      const usageItems = usage.entries.map((entry) => ({
        label: `${entry.isDir ? "$(folder)" : "$(file)"} ${entry.path}${entry.isDir ? "/" : ""}`,
        description: `${formatSize(entry.bytes)} · ${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"}`,
        detail: entry.deletable
          ? "Select to delete this entry from /data"
          : `Protected: ${entry.reason ?? "Cannot delete"}`,
        entry,
      }));
      const target = await vscode.window.showQuickPick(usageItems, {
        title: `/data Space Breakdown (${formatSize(usage.totalBytes)}, ${usage.totalFiles} files${usage.truncated ? ", truncated" : ""})`,
        placeHolder: "Pick a deletable entry to remove from /data (mounted folders & dirty editors are protected)",
      });
      if (!target) return;
      if (!target.entry.deletable) {
        void vscode.window.showWarningMessage(
          `Cannot delete /data/${target.entry.path}: ${target.entry.reason ?? "protected entry"}.`,
        );
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Delete /data/${target.entry.path}${target.entry.isDir ? "/" : ""} (${formatSize(target.entry.bytes)}, ${target.entry.fileCount} file(s))? This removes it from /data${opfs.isEnabled() ? " and persisted OPFS storage" : ""}.`,
        { modal: true },
        "Delete Entry",
      );
      if (confirm !== "Delete Entry") return;
      const freshDirty = new Set<string>();
      for (const doc of vscode.workspace.textDocuments) {
        if (doc.isDirty && doc.uri.scheme === "file" && doc.uri.path.startsWith("/data/")) {
          const rel = doc.uri.path.slice("/data/".length).replace(/^\/+|\/+$/g, "");
          if (rel) freshDirty.add(rel);
        }
      }
      const res = await deleteWorkspaceEntrySafe(workspace, {
        path: target.entry.path,
        expectedBytes: target.entry.bytes,
        expectedMtimeMs: target.entry.mtimeMs,
        isReadonlyTab: opfs.isReadOnly(),
        busyPaths: freshDirty,
      });
      files.touched();
      void vscode.window.showInformationMessage(
        `Deleted /data/${res.path} (freed ${formatSize(res.freedBytes)}).`,
      );
      return;
    }

    if (picked.action === "summary") {
      void vscode.window.showInformationMessage(
        `OPFS /data: ${info.opfsFiles} file(s) (${formatSize(info.opfsBytes)}, ${info.opfsState}) | CVMFS cache: ${info.cvmfsObjects} objects (${formatSize(info.cvmfsBytes)}, budget ${budgetText}) | Saved .simg: ${completeCount} (${formatSize(savedBytes)}) | ML cache: ${mlSummary} | Origin quota: ${quotaText}`,
      );
      return;
    }

    if (picked.action === "budget") {
      const budgetPick = await vscode.window.showQuickPick(
        [
          { label: "Auto (50% quota, ≥1 GiB)", value: "auto" as CacheBudgetPreset },
          { label: "1 GiB", value: "1g" as CacheBudgetPreset },
          { label: "4 GiB", value: "4g" as CacheBudgetPreset },
          { label: "Unlimited", value: "unlimited" as CacheBudgetPreset },
        ],
        { title: "CVMFS LRU Cache Budget" },
      );
      if (!budgetPick) return;
      setCvmfsBudgetPreset(budgetPick.value);
      if (budgetPick.value === "unlimited") {
        void vscode.window.showInformationMessage("CVMFS cache budget set to unlimited.");
      } else {
        const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
        void vscode.window.showInformationMessage(
          res.evictedCount > 0
            ? `CVMFS budget updated. Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
            : `CVMFS budget set to ${budgetPick.label}. Cache is within budget.`,
        );
      }
      return;
    }

    if (picked.action === "source") {
      const srcPick = await vscode.window.showQuickPick(
        [
          {
            label: "CVMFS (signed, default)",
            detail: "Use signed CVMFS for unsaved containers. Locally saved .simg images are still preferred.",
            value: "cvmfs" as ContainerSourceMode,
          },
          {
            label: "Stream .simg → CVMFS (auto)",
            detail: "Stream SquashFS .simg ranges over HTTP for newly prepared builds, falling back to CVMFS on error.",
            value: "auto" as ContainerSourceMode,
          },
        ],
        { title: "Container Image Source (newly prepared builds)" },
      );
      if (!srcPick) return;
      setContainerSourceMode(srcPick.value);
      readyRuntime?.setContainerSource(srcPick.value);
      void vscode.window.showInformationMessage(
        srcPick.value === "auto"
          ? "Container source set to Stream .simg → CVMFS for newly prepared builds."
          : "Container source set to signed CVMFS for newly prepared builds.",
      );
      return;
    }

    if (picked.action === "prune") {
      const res = await pruneCvmfsDiskCache(repository, activeDiskCache);
      void vscode.window.showInformationMessage(
        res.evictedCount > 0
          ? `Pruned ${res.evictedCount} CVMFS object(s) (${formatSize(res.evictedBytes)}).`
          : "CVMFS cache is already within budget.",
      );
      return;
    }

    if (picked.action === "clear-cvmfs") {
      const confirm = await vscode.window.showWarningMessage(
        "Clear the disposable CVMFS disk cache in IndexedDB? Your /data workspace files will NOT be modified.",
        { modal: true },
        "Clear CVMFS Cache",
      );
      if (confirm !== "Clear CVMFS Cache") return;
      await clearCvmfsDiskCache(repository, activeDiskCache);
      void vscode.window.showInformationMessage("Cleared CVMFS disk cache.");
      return;
    }

    if (picked.action === "clear-ranges") {
      const confirm = await vscode.window.showWarningMessage(
        "Clear the disposable streamed .simg HTTP range cache? Your /data workspace files and locally saved .simg images will NOT be modified.",
        { modal: true },
        "Clear Range Cache",
      );
      if (confirm !== "Clear Range Cache") return;
      await clearArchiveRangeCache();
      void vscode.window.showInformationMessage("Cleared archive range cache.");
      return;
    }

    if (picked.action === "clear-ml") {
      const confirm = await vscode.window.showWarningMessage(
        "Clear cached browser ML / ONNX models (lmlite-onnx-models & transformers-cache)? Your /data workspace files and CVMFS cache will NOT be modified.",
        { modal: true },
        "Clear ML Cache",
      );
      if (confirm !== "Clear ML Cache") return;
      await clearMlModelCache();
      void vscode.window.showInformationMessage("Cleared browser ML model cache.");
      return;
    }

    if (picked.action === "clear-opfs") {
      const confirm = await vscode.window.showWarningMessage(
        "Delete all persisted /data workspace files stored in browser OPFS? Open in-memory files stay until reload. Disposable caches are unaffected.",
        { modal: true },
        "Clear Persisted /data",
      );
      if (confirm !== "Clear Persisted /data") return;
      await opfs.clearStored();
      updatePersistStatus();
      void vscode.window.showInformationMessage("Cleared persisted /data workspace from browser OPFS.");
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`Storage action failed: ${errorText(error)}`);
  }
});

const status = vscode.window.createStatusBarItem("neurodesk.runtime", vscode.StatusBarAlignment.Left, 100);
status.name = "Neurodesk runtime";
status.text = noboot ? "$(debug-pause) Runtime paused (?noboot=1)" : "$(loading~spin) Booting Linux and mounting CVMFS…";
status.command = "neurodesk.showLog";
status.show();
const traffic = vscode.window.createStatusBarItem("neurodesk.traffic", vscode.StatusBarAlignment.Left, 99);
traffic.name = "CVMFS traffic";
traffic.tooltip = "Data fetched from the Neurodesk CVMFS mirror this session. The first use of a program downloads its files.";
let quietTimer: ReturnType<typeof setTimeout> | undefined;
reportTraffic = (stats) => {
  const text = `${stats.requests.toLocaleString()} objects · ${formatSize(stats.bytes)}`;
  // Stay "loading" across the short gaps between requests, so the icon does not flicker.
  if (stats.active > 0) {
    clearTimeout(quietTimer);
    quietTimer = undefined;
    traffic.text = `$(cloud-download~spin) ${text}`;
  } else {
    traffic.text = traffic.text.includes("~spin") ? `$(cloud-download~spin) ${text}` : `$(cloud-download) ${text}`;
    quietTimer ??= setTimeout(() => {
      quietTimer = undefined;
      traffic.text = traffic.text.replace("~spin", "");
    }, 1500);
  }
  traffic.show();
};

const started = performance.now();
runtime.then((ready) => {
  const laggingRev = ready.cvmfs.laggingMirrors[0]?.revision;
  status.text = ready.cvmfs.mode === "offline"
    ? `$(cloud-offline) Offline (cached CVMFS r${ready.cvmfs.snapshot.revision})`
    : ready.cvmfs.mode === "cached-lagging"
      ? `$(cloud) Cached CVMFS r${ready.cvmfs.snapshot.revision} (mirrors r${laggingRev ?? "?"})`
      : `$(vm-active) CVMFS revision ${ready.cvmfs.snapshot.revision}`;
  status.tooltip = ready.cvmfs.mode === "offline"
    ? `CVMFS mirrors unreachable — running from cryptographically verified cached snapshot r${ready.cvmfs.snapshot.revision}. Click for the kernel log.`
    : ready.cvmfs.mode === "cached-lagging"
      ? `Running from verified cached CVMFS snapshot r${ready.cvmfs.snapshot.revision} with online lagging mirror(s) at r${laggingRev ?? "?"} as SHA-1-verified object sources. Click for the kernel log.`
      : `Container runtime ready in ${((performance.now() - started) / 1000).toFixed(1)} s. Click for the kernel log.`;
}, (error) => {
  status.text = "$(error) Container runtime failed";
  status.tooltip = errorText(error);
  void vscode.window.showErrorMessage(`The container runtime did not start: ${errorText(error)}`);
});

const output = vscode.window.createOutputChannel("Neurodesk kernel");
vscode.commands.registerCommand("neurodesk.showLog", () => {
  output.replace(log.join("\n"));
  output.show();
});

vscode.commands.registerCommand("neurodesk.browseWebapps", () => {
  void vscode.env.openExternal(vscode.Uri.parse("https://webapps.neurodesk.org/"));
});

// Workspace commands.

vscode.commands.registerCommand("neurodesk.mountFolder", async () => {
  if (localMounts.capability === "none") {
    void vscode.window.showErrorMessage("This browser cannot share local folders.");
    return;
  }
  try {
    const modePick = localMounts.capability === "fsa"
      ? await vscode.window.showQuickPick(
          [
            { label: "$(lock) Mount Read-Only (Recommended)", detail: "Browse multi-GB datasets safely with zero copies into browser storage", access: "read" as const },
            { label: "$(edit) Mount Read-Write", detail: "Allow tools and editors to modify files in the selected host folder", access: "readwrite" as const },
          ],
          { title: "Mount Local Folder into /data" },
        )
      : { access: "read" as const };
    if (!modePick) return;
    const mounted = await localMounts.mount(modePick.access);
    if (!mounted) return;
    files.changed(mounted.name);
    void vscode.window.showInformationMessage(
      `Mounted at /data/${mounted.name} (${mounted.access === "read" ? "read-only" : "read-write"}).`,
    );
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) void vscode.window.showErrorMessage(`Mount failed: ${errorText(error)}`);
  }
});

vscode.commands.registerCommand("neurodesk.manageLocalFolders", async () => {
  const entries = localMounts.entries();
  type FolderPick = vscode.QuickPickItem & {
    action: "mount" | "reconnect" | "upgrade" | "unmount" | "forget";
    name?: string;
    savedId?: string;
    labelText?: string;
  };
  const items: FolderPick[] = [];
  for (const entry of entries) {
    const avail = localFolderActions(entry);
    const title = entry.state === "mounted" ? `/data/${entry.name}` : entry.label;
    if (avail.canReconnect && entry.savedId) {
      items.push({
        label: `$(plug) Reconnect ${title} (Read-Only)`,
        description: avail.badgeText,
        detail: entry.reason ?? "Re-authorize read-only access without copying files",
        action: "reconnect",
        savedId: entry.savedId,
        labelText: entry.label,
      });
    }
    if (avail.canAllowWrites) {
      items.push({
        label: `$(edit) Allow Writes on ${title}`,
        description: avail.badgeText,
        detail: "Upgrade this read-only mount to read-write",
        action: "upgrade",
        name: entry.name,
        labelText: entry.label,
      });
    }
    if (avail.canUnmount) {
      items.push({
        label: `$(debug-disconnect) Unmount ${title}`,
        description: avail.badgeText,
        detail: "Detach from /data for this session (host files untouched)",
        action: "unmount",
        name: entry.name,
        labelText: entry.label,
      });
    }
    if (avail.canForget && entry.savedId) {
      items.push({
        label: `$(trash) Forget ${title}`,
        description: avail.badgeText,
        detail: "Remove remembered handle from browser storage (never touches host files)",
        action: "forget",
        savedId: entry.savedId,
        name: entry.name,
        labelText: entry.label,
      });
    }
  }
  items.push({
    label: "$(folder-library) Mount a new local folder…",
    detail: "Select a folder from your computer to mount at /data/<folder>",
    action: "mount",
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: "Neurodesk Local Folders",
    placeHolder: entries.length ? "Choose an action for a local folder" : "No mounted or remembered local folders yet",
  });
  if (!picked) return;
  try {
    if (picked.action === "mount") {
      await vscode.commands.executeCommand("neurodesk.mountFolder");
    } else if (picked.action === "reconnect" && picked.savedId) {
      const mounted = await localMounts.reconnect(picked.savedId);
      files.changed(mounted.name);
      void vscode.window.showInformationMessage(`Reconnected /data/${mounted.name} (read-only).`);
    } else if (picked.action === "upgrade" && picked.name) {
      await localMounts.allowWrites(picked.name);
      files.changed(picked.name);
      void vscode.window.showInformationMessage(`Enabled write access for /data/${picked.name}.`);
    } else if (picked.action === "unmount" && picked.name) {
      await localMounts.unmount(picked.name);
      files.changed(picked.name);
      void vscode.window.showInformationMessage(`Unmounted /data/${picked.name}.`);
    } else if (picked.action === "forget" && picked.savedId) {
      await localMounts.forget(picked.savedId);
      if (picked.name) files.changed(picked.name);
      void vscode.window.showInformationMessage(`Forgot "${picked.labelText ?? picked.savedId}" (host files untouched).`);
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`Local folder action failed: ${errorText(error)}`);
  }
});

vscode.commands.registerCommand("neurodesk.addExample", async () => {
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Downloading the MNI152 template…" }, async () => {
    const response = await fetch(EXAMPLE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const path = await workspace.unique("", "mni152.nii.gz");
    await vscode.workspace.fs.writeFile(vscode.Uri.file(`/data/${path}`), new Uint8Array(await response.arrayBuffer()));
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${path}`));
  }).then(undefined, (error) => vscode.window.showErrorMessage(`Example failed: ${errorText(error)}`));
});

registerContainers(runtime, catalogue, defaultBuild);
registerNiivueEditor();
registerNotebooks(runtime, catalogue);
registerPorts(runtime);
