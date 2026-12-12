import * as vscode from "vscode";
import { formatSize, type Workspace } from "../app/files.ts";
import { clearArchiveRangeCache } from "../archives/ranges.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import { setCvmfsBudgetPreset, type CacheBudgetPreset, type DiskCache } from "../cvmfs/cache.ts";
import {
  buildSanitizedDiagnosticsReport,
  cvmfsDiagnosticsFromRuntime,
  formatDiagnosticsLines,
  probeWebGpuMainThread,
} from "../diagnostics.ts";
import { repository } from "../repository.ts";
import {
  setContainerSourceMode,
  type ContainerSourceMode,
  type OpfsPersistence,
} from "../storage/opfs.ts";
import {
  clearCvmfsDiskCache,
  clearMlModelCache,
  getStorageSummary,
  pruneCvmfsDiskCache,
} from "../storage/storage-summary.ts";
import type { WorkspaceProvider } from "./files.ts";

export interface VsCodeStorageCommandDeps {
  workspace: Workspace;
  opfs: OpfsPersistence;
  files: WorkspaceProvider;
  getActiveDiskCache: () => DiskCache | undefined;
  getCurrentRuntime: () => ContainerRuntime | undefined;
  updatePersistStatus: () => void;
  errorText: (error: unknown) => string;
}

/**
 * Lazy-loaded Diagnostics and Storage/Cache management command handlers for `vscode.html`.
 */
export async function showVsCodeDiagnostics(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { opfs, getActiveDiskCache, getCurrentRuntime, errorText } = deps;
  try {
    const [storage, webgpu] = await Promise.all([
      getStorageSummary(repository, opfs, getActiveDiskCache()),
      probeWebGpuMainThread(),
    ]);
    const cvmfs = cvmfsDiagnosticsFromRuntime(getCurrentRuntime(), repository);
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
}

export async function manageVsCodeStorage(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, opfs, files, getActiveDiskCache, getCurrentRuntime, updatePersistStatus, errorText } = deps;
  try {
    const [info, savedArchives] = await Promise.all([
      getStorageSummary(repository, opfs, getActiveDiskCache()),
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
        ? [
            {
              label: "$(sync) Reload & Take /data OPFS Write Lock",
              description: "Lock available",
              detail: "The other tab closed. Reload VS Code to cleanly acquire the /data OPFS write lock.",
              action: "reload-lock",
            },
          ]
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
        label: "$(cloud-download) Export Reproducible Session Bundle (.zip)",
        description: "Notebooks, pipelines, NiiVue bookmarks & QC",
        detail: "Packs portable /data artifacts with SHA-256 manifest and container pins (excludes host mounts).",
        action: "export-session",
      },
      {
        label: "$(cloud-upload) Import Reproducible Session Bundle (.zip)…",
        description: opfs.isReadOnly() ? "Read-only tab" : "Preview conflicts before writing",
        detail: "Validates manifest & SHA-256 digests and previews overwrites before writing into /data.",
        action: "import-session",
      },
      {
        label: "$(shield) Offline / Air-Gapped Workshop Readiness…",
        description: "Inspect 5 cache layers & install tutorials",
        detail: "Check App Shell, Pyodide, Tutorials 1–12, OPFS .simg / CVMFS, and Local AI weights.",
        action: "offline-readiness",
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

    if (picked.action === "export-session") {
      await exportVsCodeSessionBundle(deps);
      return;
    }

    if (picked.action === "import-session") {
      await importVsCodeSessionBundle(deps);
      return;
    }

    if (picked.action === "offline-readiness") {
      await showVsCodeOfflineReadiness(deps);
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
        const res = await pruneCvmfsDiskCache(repository, getActiveDiskCache());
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
      getCurrentRuntime()?.setContainerSource(srcPick.value);
      void vscode.window.showInformationMessage(
        srcPick.value === "auto"
          ? "Container source set to Stream .simg → CVMFS for newly prepared builds."
          : "Container source set to signed CVMFS for newly prepared builds.",
      );
      return;
    }

    if (picked.action === "prune") {
      const res = await pruneCvmfsDiskCache(repository, getActiveDiskCache());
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
      await clearCvmfsDiskCache(repository, getActiveDiskCache());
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
}

function pickLocalSessionZipFile(): Promise<File | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.neurodesk-session.zip";
    input.style.display = "none";
    let settled = false;
    let focusTimer: number | undefined;
    const supportsCancel = "oncancel" in input;
    const finish = (file: File | undefined) => {
      if (settled) return;
      settled = true;
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      if (!supportsCancel) window.removeEventListener("focus", onWindowFocus);
      input.remove();
      resolve(file);
    };
    const onWindowFocus = () => {
      // Older Safari/WebKit without HTMLInputElement `cancel` event: wait generously so slow/cloud drives still fire `change`.
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      focusTimer = window.setTimeout(() => finish(input.files?.[0]), 1500);
    };
    input.addEventListener("change", () => finish(input.files?.[0]), { once: true });
    input.addEventListener("cancel", () => finish(undefined), { once: true });
    if (!supportsCancel) window.addEventListener("focus", onWindowFocus);
    document.body.append(input);
    input.click();
  });
}

export async function exportVsCodeSessionBundle(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, errorText } = deps;
  try {
    const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
      import("../session-bundle.ts"),
      import("../app/session-dialog.ts"),
    ]);
    const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(workspace, {
      sourceView: "vscode",
    });
    triggerZipDownload(zipBytes, filename);
    const pins = [...new Set(manifest.pinnedContainers.map((p) => p.container))];
    const skipNote = skippedCount > 0 || truncated ? ` · ${skippedCount} skipped` : "";
    void vscode.window.showInformationMessage(
      `Exported ${manifest.files.length} artifact(s) into ${filename} (${formatSize(zipBytes.byteLength)})${skipNote}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Session export failed: ${errorText(error)}`);
  }
}

export async function importVsCodeSessionBundle(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  if (opfs.isReadOnly()) {
    void vscode.window.showWarningMessage(
      "This tab is read-only — reload to take the /data OPFS write lock before importing a session bundle.",
    );
    return;
  }
  try {
    const file = await pickLocalSessionZipFile();
    if (!file) return;
    const { MAX_SESSION_ZIP_BYTES, previewSessionBundleImport, importSessionBundleZip } = await import(
      "../session-bundle.ts"
    );
    if (file.size > MAX_SESSION_ZIP_BYTES) {
      throw new Error(`Session archive is ${formatSize(file.size)} (limit ${formatSize(MAX_SESSION_ZIP_BYTES)}).`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { preview } = await previewSessionBundleImport(workspace, bytes);
    if (preview.entries.length === 0) {
      void vscode.window.showInformationMessage("Session bundle contained no importable artifacts.");
      return;
    }
    const conflictText =
      preview.conflicts.length > 0
        ? ` ${preview.conflicts.length} existing file(s) conflict (${preview.conflicts.slice(0, 4).join(", ")}${preview.conflicts.length > 4 ? "…" : ""}).`
        : "";
    const blockedText =
      preview.blocked.length > 0
        ? ` ${preview.blocked.length} path(s) targeting mounted local folders or directories will be skipped.`
        : "";
    let policy: "skip" | "overwrite" = "skip";
    if (preview.conflicts.length > 0) {
      const choice = await vscode.window.showWarningMessage(
        `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${conflictText}${blockedText}`,
        { modal: true },
        "Skip Conflicts",
        "Overwrite & Import",
      );
      if (choice === "Overwrite & Import") policy = "overwrite";
      else if (choice === "Skip Conflicts") policy = "skip";
      else return;
    } else {
      const choice = await vscode.window.showInformationMessage(
        `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${blockedText}`,
        { modal: true },
        "Import Session",
      );
      if (choice !== "Import Session") return;
    }
    const res = await importSessionBundleZip(workspace, bytes, {
      conflictPolicy: policy,
      expectedPreview: preview,
      canWrite: () => !opfs.isReadOnly(),
    });
    files.touched();
    const pins = [...new Set(res.pinnedContainers.map((p) => p.container))];
    void vscode.window.showInformationMessage(
      `Imported ${res.written.length} file(s)${res.skipped.length ? `, skipped ${res.skipped.length}` : ""}${res.blocked.length ? `, blocked ${res.blocked.length}` : ""}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Session import failed: ${errorText(error)}`);
  }
}

export async function importHostedVsCodeSessionBundle(
  rawUrl: string,
  deps: VsCodeStorageCommandDeps,
): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  try {
    const { fetchHostedSessionBundle, validateHostedBundleUrl } = await import("../storage/hosted-bundle.ts");
    const info = validateHostedBundleUrl(trimmed);
    if (opfs.isReadOnly()) {
      void vscode.window.showWarningMessage(
        "This tab is read-only — reload to take the /data OPFS write lock before importing a workshop bundle.",
      );
      return;
    }
    try {
      const clean = new URL(location.href);
      clean.searchParams.delete("bundle");
      history.replaceState(null, "", clean.href);
    } catch {}
    let allowUntrustedHost = false;
    if (!info.trustedHost) {
      const proceed = await vscode.window.showWarningMessage(
        `Download workshop session bundle from external host "${info.host}" (${info.href})? It is outside Neurodesk's curated academic allowlist.`,
        { modal: true },
        "Download & Preview",
      );
      if (proceed !== "Download & Preview") return;
      allowUntrustedHost = true;
    }
    const downloaded = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Downloading workshop bundle from ${info.host}…` },
      () => fetchHostedSessionBundle(info.href, { allowUntrustedHost }),
    );
    const { previewSessionBundleImport, importSessionBundleZip } = await import("../session-bundle.ts");
    const { preview } = await previewSessionBundleImport(workspace, downloaded.bytes);
    if (preview.entries.length === 0) {
      void vscode.window.showInformationMessage("Workshop bundle contained no importable artifacts.");
      return;
    }
    const conflictText =
      preview.conflicts.length > 0
        ? ` ${preview.conflicts.length} existing file(s) conflict (${preview.conflicts.slice(0, 4).join(", ")}${preview.conflicts.length > 4 ? "…" : ""}).`
        : "";
    const blockedText =
      preview.blocked.length > 0
        ? ` ${preview.blocked.length} path(s) targeting mounted local folders or directories will be skipped.`
        : "";
    let policy: "skip" | "overwrite" = "skip";
    if (preview.conflicts.length > 0) {
      const choice = await vscode.window.showWarningMessage(
        `Import ${preview.entries.length} workshop file(s) (${formatSize(preview.totalBytes)}) from ${info.host} into /data?${conflictText}${blockedText}`,
        { modal: true },
        "Skip Conflicts",
        "Overwrite & Import",
      );
      if (choice === "Overwrite & Import") policy = "overwrite";
      else if (choice === "Skip Conflicts") policy = "skip";
      else return;
    } else {
      const choice = await vscode.window.showInformationMessage(
        `Import ${preview.entries.length} workshop file(s) (${formatSize(preview.totalBytes)}) from ${info.host} into /data?${blockedText}`,
        { modal: true },
        "Import Session",
      );
      if (choice !== "Import Session") return;
    }
    const res = await importSessionBundleZip(workspace, downloaded.bytes, {
      conflictPolicy: policy,
      expectedPreview: preview,
      canWrite: () => !opfs.isReadOnly(),
    });
    files.touched();
    const pins = [...new Set(res.pinnedContainers.map((p) => p.container))];
    void vscode.window.showInformationMessage(
      `Imported ${res.written.length} file(s) from ${info.filename}${res.skipped.length ? `, skipped ${res.skipped.length}` : ""}${res.blocked.length ? `, blocked ${res.blocked.length}` : ""}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Workshop bundle import failed: ${errorText(error)}`);
  }
}

export async function showVsCodeOfflineReadiness(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, opfs, files, getActiveDiskCache, errorText } = deps;
  try {
    const {
      cacheHostAppShells,
      cacheJupyterLiteShell,
      inspectOfflineReadiness,
      prepareOfflineWorkspace,
    } = await import("../storage/offline-readiness.ts");
    const offlineDeps = {
      workspace,
      opfs,
      repository,
      activeCache: getActiveDiskCache(),
    };
    const report = await inspectOfflineReadiness(offlineDeps);
    const items: (vscode.QuickPickItem & { action: string })[] = [
      {
        label: "$(cloud-download) Prepare Offline Workshop",
        description: opfs.isReadOnly()
          ? "Read-only tab"
          : `${report.tutorialsInstalled}/${report.tutorialsTotal} tutorials installed`,
        detail: "Non-destructively installs all 12 built-in offline tutorials into /data and requests persistent browser storage.",
        action: "prepare",
      },
      {
        label: "$(archive) Cache Core Host Shells for Offline",
        description: report.hostShellComplete ? "Desktop/Containers/NiiVue/Jupyter verified" : "Core host shells",
        detail: "Precaches Desktop, Containers, NiiVue, and JupyterLite loader HTML + startup JS/WASM/brand assets with SHA-256 verification (excludes VS Code's ~17 MiB workbench bundle).",
        action: "cache-host",
      },
      {
        label: "$(rocket) Cache JupyterLite Shell for Offline",
        description: "Air-gapped /jupyter/ runtime",
        detail: "Precaches all verified JupyterLite assets from /jupyter/precache-manifest.json into an atomic CacheStorage generation.",
        action: "cache-jupyter",
      },
      ...report.checks.map((c) => ({
        label: `${c.status === "ready" ? "$(check)" : c.status === "partial" ? "$(circle-large-outline)" : "$(warning)"} ${c.label}`,
        description: c.status.toUpperCase(),
        detail: c.detail,
        action: "info",
      })),
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `Neurodesk Offline Readiness: ${report.overall.toUpperCase()}`,
      placeHolder: report.online ? "Online — ready to cache assets before going offline" : "Offline mode detected",
    });
    if (picked?.action === "prepare") {
      if (opfs.isReadOnly()) {
        void vscode.window.showWarningMessage(
          "This tab is read-only — reload to take the /data OPFS write lock before preparing offline tutorials.",
        );
        return;
      }
      const res = await prepareOfflineWorkspace(offlineDeps);
      files.touched();
      void vscode.window.showInformationMessage(
        `Offline workshop prepared: installed ${res.installedPaths.length} tutorial(s)${res.skippedCount ? `, kept ${res.skippedCount} existing` : ""}${res.storagePersisted ? " · persistent storage granted" : ""}.`,
      );
    } else if (picked?.action === "cache-host") {
      const res = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Precaching Neurodesk host app shells…" },
        () => cacheHostAppShells(),
      );
      void vscode.window.showInformationMessage(
        `Cached ${res.cachedFiles} host app shell file(s) (${formatSize(res.totalBytes)}, v${res.version}) for offline use.`,
      );
    } else if (picked?.action === "cache-jupyter") {
      const res = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Precaching JupyterLite shell for air-gapped use…" },
        () => cacheJupyterLiteShell(),
      );
      void vscode.window.showInformationMessage(
        `Cached ${res.cachedFiles} JupyterLite shell file(s) (${formatSize(res.totalBytes)}, v${res.version}) for offline use.`,
      );
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`Offline readiness check failed: ${errorText(error)}`);
  }
}

export async function openVsCodeWorkshopLinkBuilder(deps: VsCodeStorageCommandDeps): Promise<void> {
  try {
    const { openWorkshopLinkDialog } = await import("../storage/workshop-link-dialog.ts");
    await openWorkshopLinkDialog({
      defaultView: "vscode",
      onExportSession: async () => {
        const { exportSessionBundleZip } = await import("../session-bundle.ts");
        const exported = await exportSessionBundleZip(deps.workspace, { sourceView: "vscode" });
        const blob = new Blob([exported.zipBytes as BlobPart], { type: "application/zip" });
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement("a");
          a.href = url;
          a.download = exported.filename;
          document.body.append(a);
          a.click();
          a.remove();
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }
        return `Exported ${exported.filename} (${exported.manifest.files.length} file(s), ${formatSize(exported.zipBytes.byteLength)}).`;
      },
    });
  } catch (error) {
    void vscode.window.showErrorMessage(`Share Workshop Link failed: ${deps.errorText(error)}`);
  }
}

async function listWorkspaceNiftiFiles(workspace: VsCodeStorageCommandDeps["workspace"]): Promise<string[]> {
  const found: string[] = [];
  const queue: string[] = [""];
  const visited = new Set<string>();
  while (queue.length > 0 && found.length < 150) {
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    let entries;
    try {
      entries = await workspace.list(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.dir) {
        if (e.name !== "node_modules" && e.name !== ".git") queue.push(rel);
      } else if (/\.nii(\.gz)?$/i.test(e.name)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
}

export async function runVsCodeAtlasVolumetry(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  try {
    if (opfs.isReadOnly()) {
      void vscode.window.showWarningMessage(
        "This tab is read-only — reload to acquire the /data OPFS write lock before saving volumetry TSV.",
      );
      return;
    }
    const niftis = await listWorkspaceNiftiFiles(workspace);
    if (niftis.length < 2) {
      void vscode.window.showWarningMessage(
        "Need at least 2 NIfTI (.nii / .nii.gz) files in /data (a scalar volume and a label atlas).",
      );
      return;
    }
    const volumePath = await vscode.window.showQuickPick(niftis, {
      title: "Atlas Volumetry (1/2): Select Scalar Volume",
      placeHolder: "Choose primary scalar NIfTI volume under /data",
    });
    if (!volumePath) return;
    const labelPath = await vscode.window.showQuickPick(
      niftis.filter((p) => p !== volumePath),
      {
        title: "Atlas Volumetry (2/2): Select Label Atlas / Segmentation",
        placeHolder: "Choose integer label atlas NIfTI under /data",
      },
    );
    if (!labelPath) return;

    const { memoryOutputPathFor } = await import("../storage/mount-paths.ts");
    const redirected = memoryOutputPathFor(workspace, volumePath);
    const { computeVolumetryFromNiftiBytes, formatVolumetryTsv } = await import("../niivue/volumetry.ts");
    const [volBytes, lblBytes] = await Promise.all([workspace.read(volumePath), workspace.read(labelPath)]);
    if (!volBytes || !lblBytes) {
      throw new Error("Could not read selected NIfTI files from /data.");
    }
    const result = await computeVolumetryFromNiftiBytes(volBytes, lblBytes);
    const tsvBytes = new TextEncoder().encode(formatVolumetryTsv(result));

    const base = redirected.path;
    const slash = base.lastIndexOf("/");
    const dir = slash >= 0 ? base.slice(0, slash) : "derivatives";
    const stem = (slash >= 0 ? base.slice(slash + 1) : base).replace(/\.nii(\.gz)?$/i, "") || "volume";
    const destPath = await workspace.unique(dir || "derivatives", `${stem}_volumetry.tsv`);
    if (opfs.isReadOnly()) {
      throw new Error(
        "This tab became read-only while computing volumetry — reload to acquire the /data OPFS write lock before saving.",
      );
    }
    if (workspace.mountedRootFor?.(destPath) || workspace.isReadOnly(destPath)) {
      throw new Error(`Refusing to write volumetry TSV into mounted folder: /data/${destPath}`);
    }
    workspace.commitStagedMemoryFiles(
      new Map([[destPath, tsvBytes]]),
      new Map([[destPath, { existed: false }]]),
    );
    files.touched();
    void vscode.window.showInformationMessage(
      `Atlas volumetry complete: ${result.labelCount} label(s), ${result.totalLabeledVolumeMl.toFixed(2)} mL → /data/${destPath}.`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Atlas volumetry failed: ${errorText(error)}`);
  }
}

export async function runVsCodeVolumeMath(deps: VsCodeStorageCommandDeps): Promise<void> {
  const { workspace, opfs, files, errorText } = deps;
  try {
    if (opfs.isReadOnly()) {
      void vscode.window.showWarningMessage(
        "This tab is read-only — reload to acquire the /data OPFS write lock before saving volume math output.",
      );
      return;
    }
    const niftis = await listWorkspaceNiftiFiles(workspace);
    if (niftis.length === 0) {
      void vscode.window.showWarningMessage("No NIfTI (.nii / .nii.gz) files found in /data.");
      return;
    }
    const { computeVolumeMathNiftiBytes, DUAL_VOLUME_MATH_OPS, VOLUME_MATH_OPS } = await import(
      "../niivue/volume-math.ts"
    );
    const op = (await vscode.window.showQuickPick([...VOLUME_MATH_OPS], {
      title: "Zero-VM 3D Volume / Mask Math: Select Operation",
      placeHolder: "Choose volume math operation",
    })) as (typeof VOLUME_MATH_OPS)[number] | undefined;
    if (!op) return;

    const inputPath = await vscode.window.showQuickPick(niftis, {
      title: `Volume Math (${op}): Select Primary Input Volume`,
      placeHolder: "Choose primary .nii / .nii.gz under /data",
    });
    if (!inputPath) return;

    let secondPath: string | undefined;
    if (DUAL_VOLUME_MATH_OPS.has(op)) {
      secondPath = await vscode.window.showQuickPick(
        niftis.filter((p) => p !== inputPath),
        {
          title: `Volume Math (${op}): Select Secondary Mask/Volume`,
          placeHolder: "Choose secondary .nii / .nii.gz under /data",
        },
      );
      if (!secondPath) return;
    }

    let minThreshold: number | undefined;
    let maxThreshold: number | undefined;
    let radius: number | undefined;
    if (op === "threshold" || op === "binarize") {
      const rawMin = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Minimum Threshold`,
        prompt: "Enter lower intensity bound (leave blank for unbounded lower)",
        value: "50",
      });
      if (rawMin === undefined) return;
      if (rawMin.trim()) minThreshold = Number(rawMin.trim());
      const rawMax = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Maximum Threshold (Optional)`,
        prompt: "Enter upper intensity bound (leave blank for unbounded upper)",
        value: "",
      });
      if (rawMax === undefined) return;
      if (rawMax.trim()) maxThreshold = Number(rawMax.trim());
    } else if (op === "erode" || op === "dilate") {
      const rawR = await vscode.window.showInputBox({
        title: `Volume Math (${op}): Spherical Radius (1–5 voxels)`,
        value: "1",
      });
      if (rawR === undefined) return;
      radius = Math.max(1, Math.min(5, Math.trunc(Number(rawR.trim()) || 1)));
    }

    const { memoryOutputPathFor } = await import("../storage/mount-paths.ts");
    const redirected = memoryOutputPathFor(workspace, inputPath);
    const [primaryBytes, secondaryBytes] = await Promise.all([
      workspace.read(inputPath),
      secondPath ? workspace.read(secondPath) : Promise.resolve(undefined),
    ]);
    if (!primaryBytes || (secondPath && !secondaryBytes)) {
      throw new Error("Could not read input NIfTI file(s) from /data.");
    }
    const computed = await computeVolumeMathNiftiBytes({
      op,
      primaryBytes,
      secondaryBytes,
      minThreshold,
      maxThreshold,
      radius,
      gzip: true,
    });
    const base = redirected.path;
    const slash = base.lastIndexOf("/");
    const dir = slash >= 0 ? base.slice(0, slash) : "derivatives";
    const stem = (slash >= 0 ? base.slice(slash + 1) : base).replace(/\.nii(\.gz)?$/i, "") || "volume";
    const ext = computed.gzipped ? ".nii.gz" : ".nii";
    const destPath = await workspace.unique(dir || "derivatives", `${stem}_${op}${ext}`);
    if (opfs.isReadOnly()) {
      throw new Error(
        "This tab became read-only while computing volume math — reload to acquire the /data OPFS write lock before saving.",
      );
    }
    if (workspace.mountedRootFor?.(destPath) || workspace.isReadOnly(destPath)) {
      throw new Error(`Refusing to write volume math output into mounted folder: /data/${destPath}`);
    }
    workspace.commitStagedMemoryFiles(
      new Map([[destPath, computed.bytes]]),
      new Map([[destPath, { existed: false }]]),
    );
    files.touched();
    void vscode.window.showInformationMessage(
      `Volume math (${op}) saved to /data/${destPath} (${computed.nonzeroVoxels.toLocaleString()} vox · ${computed.datatype}).`,
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Volume math failed: ${errorText(error)}`);
  }
}
