import type { ArchiveLibrary } from "../archives/library.ts";
import { isValidArchiveBuildId } from "../build-id.ts";
import type { CacheBudgetPreset, DiskCache } from "../cvmfs/cache.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import type { SanitizedDiagnosticsReport } from "../diagnostics.ts";
import {
  isOpfsSupported,
  setContainerSourceMode,
  type ContainerSourceMode,
  type OpfsPersistence,
} from "../storage/opfs.ts";
import { formatSize, type Workspace } from "./files.ts";
import { ask, toast } from "./ui.ts";

export interface StoragePanelHost {
  workspace: Workspace;
  opfs: OpfsPersistence;
  getArchiveLibrary: () => Promise<ArchiveLibrary>;
  peekArchiveLibrary: () => ArchiveLibrary | undefined;
  getRuntime: () => ContainerRuntime | undefined;
  getActiveDiskCache: () => DiskCache | undefined;
  getSelectedBuild: () => string | undefined;
  isJobRunning: () => boolean;
  closeTabsUnderPath: (path: string) => void;
  refreshWorkspace: () => Promise<void>;
  errorText: (error: unknown) => string;
  /** Optional seam for unit tests to inject storage summary / prune helpers without IDB/Caches. */
  loadStorageSummaryModule?: () => Promise<typeof import("../storage/storage-summary.ts")>;
  /** Optional seam for unit tests to inject CVMFS budget persistence without browser localStorage. */
  loadCacheModule?: () => Promise<Pick<typeof import("../cvmfs/cache.ts"), "setCvmfsBudgetPreset">>;
  /** Optional seam for unit tests to inject workspace usage helpers. */
  loadWorkspaceUsageModule?: () => Promise<typeof import("../storage/workspace-usage.ts")>;
}

export interface StoragePanelController {
  syncPersistUi: () => void;
  updateSaveArchiveButton: () => void;
  refreshStoragePopover: (force?: boolean) => Promise<void>;
  setStorageNote: (text: string) => void;
  attachArchiveLibrary: (lib: ArchiveLibrary) => void;
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/**
 * Wires `containers.html`'s header Persist /data toggle, Storage popover (OPFS,
 * CVMFS budget/prune/clear, ML cache, /data space breakdown, locally saved `.simg`
 * images), Save Locally button, and System Diagnostics popover.
 */
export function mountStorageAndDiagnosticsPanel(host: StoragePanelHost): StoragePanelController {
  const { workspace, opfs, errorText } = host;

  const persistCheckbox = $<HTMLInputElement>("#persist-data");
  const persistNote = $("#persist-note");
  const persistReloadBtn = $<HTMLButtonElement>("#persist-reload");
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
  let storageRefreshGen = 0;
  let budgetMutationGen = 0;
  let diagnosticsRefreshPromise: Promise<void> | undefined;
  let lastDiagnosticsReport: SanitizedDiagnosticsReport | undefined;
  let lastSavedBudgetPreset: CacheBudgetPreset = (cvmfsBudgetSelect.value as CacheBudgetPreset) || "auto";
  const pendingSaveAborts = new Map<string, AbortController>();
  const savedRowButtons = new Map<string, { actionBtn?: HTMLButtonElement; deleteBtn: HTMLButtonElement; idleLabel: string }>();
  const rowRefreshRequested = new Set<string>();
  let attachedArchiveLibrary: ArchiveLibrary | undefined;
  let unsubscribeArchiveLibrary: (() => void) | undefined;

  function attachArchiveLibrary(lib: ArchiveLibrary): void {
    if (attachedArchiveLibrary === lib) return;
    unsubscribeArchiveLibrary?.();
    attachedArchiveLibrary = lib;
    unsubscribeArchiveLibrary = lib.subscribe((ev) => {
      updateSaveArchiveButton();
      const isTerminal = ev.state === "complete" || ev.state === "cancelled" || ev.state === "error";
      if (isTerminal) {
        rowRefreshRequested.delete(ev.build);
      }
      const panelOwns = !ev.remote && pendingSaveAborts.has(ev.build);
      if (panelOwns || !storageMenu.open) return;
      if (isTerminal) {
        void refreshStoragePopover(true);
      } else if (savedRowButtons.has(ev.build)) {
        rowRefreshRequested.delete(ev.build);
      } else if (!rowRefreshRequested.has(ev.build)) {
        rowRefreshRequested.add(ev.build);
        void refreshStoragePopover(true);
      }
    });
  }

  const initialArchiveLib = host.peekArchiveLibrary();
  if (initialArchiveLib) attachArchiveLibrary(initialArchiveLib);

  function setStorageNote(text: string): void {
    storageNoteEl.textContent = text;
    storageNoteEl.hidden = !text;
  }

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
    const jobBusy = host.isJobRunning();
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
          if (host.isJobRunning()) {
            setStorageNote("Cannot delete /data entries while a container tool is running.");
            return;
          }
          if (opfs.isReadOnly()) {
            setStorageNote("Tab is read-only — reload to take the /data write lock first.");
            return;
          }
          const label = entry.isDir
            ? `/data/${entry.path}/ (${entry.fileCount} files, ${formatSize(entry.bytes)})`
            : `/data/${entry.path} (${formatSize(entry.bytes)})`;
          if (
            !(await ask(
              `Delete ${label}? This removes it from /data${opfs.isEnabled() ? " and persisted OPFS storage" : ""}.`,
              { confirm: "Delete", cancel: "Cancel", danger: true },
            ))
          ) {
            return;
          }
          if (host.isJobRunning()) {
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
            host.closeTabsUnderPath(res.path);
            setStorageNote(`Deleted /data/${res.path} (freed ${formatSize(res.freedBytes)}).`);
            await host.refreshWorkspace();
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

  function isBuildVerifying(build: string, lib = host.peekArchiveLibrary()): boolean {
    const active = pendingSaveAborts.has(build) || (lib?.isSaving(build) ?? false);
    return active && lib?.activeProgress(build)?.state === "verifying";
  }

  function syncSavedRowButtons(): void {
    const lib = host.peekArchiveLibrary();
    const canDelete = lib?.canDelete() ?? false;
    for (const [build, row] of savedRowButtons) {
      const localActive = pendingSaveAborts.has(build) || (lib?.isSaving(build) ?? false);
      const remoteActive = lib?.isSavingRemotely(build) ?? false;
      const verifying = isBuildVerifying(build, lib);
      if (row.actionBtn) {
        row.actionBtn.disabled = verifying || remoteActive;
        row.actionBtn.textContent = remoteActive
          ? "Saving in other tab…"
          : verifying
            ? "Verifying…"
            : localActive
              ? "Cancel"
              : row.idleLabel;
      }
      row.deleteBtn.disabled = !canDelete || localActive || remoteActive;
    }
  }

  function renderSavedArchiveList(
    entries: Awaited<ReturnType<ArchiveLibrary["listSaved"]>>,
    archiveLibrary: ArchiveLibrary,
  ): void {
    storageSavedListEl.replaceChildren();
    savedRowButtons.clear();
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
      const remoteProg = archiveLibrary.remoteProgress(entry.build);
      const remoteActive = archiveLibrary.isSavingRemotely(entry.build);
      const remotePct =
        remoteProg && remoteProg.total > 0
          ? ` (${Math.min(100, Math.round((remoteProg.done / remoteProg.total) * 100))}%)`
          : "";
      const statusLabel = remoteActive
        ? `saving in another tab…${remotePct}`
        : entry.corrupt
          ? `corrupt${entry.error ? `: ${entry.error}` : ""}`
          : entry.complete
            ? `saved · ${formatSize(entry.bytesOnDisk)}`
            : entry.phase === "unverified"
              ? `downloaded · verification pending (${formatSize(entry.bytesOnDisk)})`
              : `partial · ${formatSize(entry.bytesOnDisk)}${entry.expectedBytes > 0 ? ` / ${formatSize(entry.expectedBytes)}` : ""}`;
      meta.textContent = ` (${statusLabel})`;
      info.append(name, meta);

      const actions = document.createElement("span");
      actions.className = "storage-saved-actions";
      const idleLabel = entry.phase === "unverified" ? "Verify" : "Resume";
      let actionBtn: HTMLButtonElement | undefined;
      if (!entry.complete && !entry.corrupt && isValidArchiveBuildId(entry.build)) {
        const resumeBtn = document.createElement("button");
        resumeBtn.type = "button";
        const active = pendingSaveAborts.has(entry.build) || archiveLibrary.isSaving(entry.build);
        const verifying = isBuildVerifying(entry.build, archiveLibrary);
        resumeBtn.disabled = verifying || remoteActive;
        resumeBtn.textContent = remoteActive
          ? "Saving in other tab…"
          : verifying
            ? "Verifying…"
            : active
              ? "Cancel"
              : idleLabel;
        resumeBtn.addEventListener("click", () => {
          if (resumeBtn.disabled || isBuildVerifying(entry.build, archiveLibrary) || archiveLibrary.isSavingRemotely(entry.build)) {
            return;
          }
          const pendingAc = pendingSaveAborts.get(entry.build);
          if (pendingAc) {
            pendingAc.abort(new DOMException("Aborted", "AbortError"));
            archiveLibrary.cancelSave(entry.build);
            updateSaveArchiveButton();
            return;
          }
          if (archiveLibrary.isSaving(entry.build)) {
            archiveLibrary.cancelSave(entry.build);
            updateSaveArchiveButton();
          } else {
            void startLocalArchiveSave(entry.build);
          }
        });
        actionBtn = resumeBtn;
        actions.append(resumeBtn);
      }
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "Delete";
      const localActive = pendingSaveAborts.has(entry.build) || archiveLibrary.isSaving(entry.build);
      delBtn.disabled = !canDelete || localActive || remoteActive;
      if (!canDelete) delBtn.title = "Deletion requires Web Locks support.";
      delBtn.addEventListener("click", () => {
        void (async () => {
          if (
            !(await ask(`Delete locally saved archive ${entry.build}? Your /data files are unaffected.`, {
              confirm: "Delete image",
              cancel: "Cancel",
              danger: true,
            }))
          ) {
            return;
          }
          const res = await archiveLibrary.removeBuild(entry.build);
          setStorageNote(res.ok ? `Deleted saved image ${entry.build}.` : res.error);
          await refreshStoragePopover(true);
        })();
      });
      savedRowButtons.set(entry.build, { actionBtn, deleteBtn: delBtn, idleLabel });
      actions.append(delBtn);
      row.append(info, actions);
      storageSavedListEl.append(row);
    }
  }

  function updateSaveArchiveButton(): void {
    syncSavedRowButtons();
    const build = host.getSelectedBuild();
    if (!build || !isValidArchiveBuildId(build)) {
      saveArchiveBtn.hidden = true;
      saveArchiveProgressEl.hidden = true;
      return;
    }
    saveArchiveBtn.hidden = false;
    const lib = host.peekArchiveLibrary();
    const active = pendingSaveAborts.has(build) || (lib?.isSaving(build) ?? false);
    const remoteActive = !active && (lib?.isSavingRemotely(build) ?? false);
    const prog = active ? lib?.activeProgress(build) : remoteActive ? lib?.remoteProgress(build) : lib?.activeProgress(build);
    const verifying = isBuildVerifying(build, lib);
    saveArchiveBtn.disabled = verifying || remoteActive;
    saveArchiveBtn.textContent = remoteActive
      ? "Saving in other tab…"
      : verifying
        ? "Verifying…"
        : active
          ? "Cancel save"
          : "Save locally";
    if (remoteActive && prog) {
      const pct = prog.total > 0 ? ` (${Math.min(100, Math.round((prog.done / prog.total) * 100))}%)` : "";
      saveArchiveProgressEl.textContent = `Saving ${build} in another tab…${pct}`;
      saveArchiveProgressEl.hidden = false;
    } else if (active && prog) {
      const pct = prog.total > 0 ? ` (${Math.min(100, Math.round((prog.done / prog.total) * 100))}%)` : "";
      saveArchiveProgressEl.textContent =
        prog.state === "verifying"
          ? `Verifying ${build}…`
          : prog.total > 0
            ? `Saving ${build}: ${formatSize(prog.done)} / ${formatSize(prog.total)}${pct}`
            : `Starting local save of ${build}…`;
      saveArchiveProgressEl.hidden = false;
    } else if (active) {
      saveArchiveProgressEl.textContent = `Starting local save of ${build}…`;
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
    if (pendingSaveAborts.has(build)) return;
    const ac = new AbortController();
    pendingSaveAborts.set(build, ac);
    updateSaveArchiveButton();
    try {
      const archiveLibrary = await host.getArchiveLibrary();
      attachArchiveLibrary(archiveLibrary);
      if (ac.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      await archiveLibrary.saveBuild(build, undefined, { signal: ac.signal });
      void host.getRuntime()?.warmOfflineBuild(build).catch(() => {});
      setStorageNote(`Saved ${build} locally. Used automatically when this build is next prepared.`);
      await refreshStoragePopover(true);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        const saved = (await host.peekArchiveLibrary()?.listSaved().catch(() => [])) ?? [];
        const entry = saved.find((s) => s.build === build);
        if (entry?.phase === "unverified") {
          setStorageNote(`Cancelled verifying ${build}. Download is complete — verification resumes without re-downloading.`);
        } else if (entry?.phase === "partial-resumable") {
          setStorageNote(`Cancelled saving ${build}. Partial download can be resumed.`);
        } else {
          setStorageNote(`Cancelled saving ${build}.`);
        }
      } else {
        setStorageNote(`Save ${build} failed: ${errorText(err)}`);
      }
      await refreshStoragePopover(true);
    } finally {
      if (pendingSaveAborts.get(build) === ac) {
        pendingSaveAborts.delete(build);
      }
      updateSaveArchiveButton();
    }
  }

  saveArchiveBtn.addEventListener("click", () => {
    if (saveArchiveBtn.disabled) return;
    const selectedBuild = host.getSelectedBuild();
    if (!selectedBuild || isBuildVerifying(selectedBuild)) return;
    const pendingAc = pendingSaveAborts.get(selectedBuild);
    if (pendingAc) {
      pendingAc.abort(new DOMException("Aborted", "AbortError"));
      host.peekArchiveLibrary()?.cancelSave(selectedBuild);
      updateSaveArchiveButton();
      return;
    }
    const lib = host.peekArchiveLibrary();
    if (lib?.isSaving(selectedBuild)) {
      lib.cancelSave(selectedBuild);
      return;
    }
    void startLocalArchiveSave(selectedBuild);
  });

  const loadSummary = () => host.loadStorageSummaryModule?.() ?? import("../storage/storage-summary.ts");
  const loadCache = () => host.loadCacheModule?.() ?? import("../cvmfs/cache.ts");
  const loadUsage = () => host.loadWorkspaceUsageModule?.() ?? import("../storage/workspace-usage.ts");

  async function refreshStoragePopover(force = false): Promise<void> {
    if (storageRefreshPromise && !force) return storageRefreshPromise;
    const refreshGen = ++storageRefreshGen;
    const startedBudgetGen = budgetMutationGen;
    const run = (async () => {
      try {
        const [{ getStorageSummary }, { repository }, usageMod, archiveLibrary] = await Promise.all([
          loadSummary(),
          import("../repository.ts"),
          loadUsage(),
          host.getArchiveLibrary(),
        ]);
        attachArchiveLibrary(archiveLibrary);
        await archiveLibrary.reconcileRemote().catch(() => {});
        const [info, saved] = await Promise.all([
          getStorageSummary(repository, opfs, host.getActiveDiskCache()),
          archiveLibrary.listSaved().catch(() => []),
        ]);
        if (refreshGen !== storageRefreshGen) return;
        const usage = usageMod.inspectWorkspaceUsage(workspace, {
          maxResults: 20,
          isReadonlyTab: opfs.isReadOnly(),
        });
        storageLockBannerEl.hidden = !info.writerLockAvailable;
        if (startedBudgetGen === budgetMutationGen) {
          lastSavedBudgetPreset = info.cvmfsBudgetPreset;
          cvmfsBudgetSelect.value = info.cvmfsBudgetPreset;
        }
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
          const pyUnknown =
            info.pyodideCacheUnknownSizeEntries > 0 ? ` (+${info.pyodideCacheUnknownSizeEntries} unsized)` : "";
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
        renderSavedArchiveList(saved, archiveLibrary);
        const offlineStatusEl = document.querySelector<HTMLElement>("#storage-offline-status");
        const offlineListEl = document.querySelector<HTMLElement>("#storage-offline-list");
        if (offlineStatusEl && offlineListEl) {
          try {
            const { inspectOfflineReadiness } = await import("../storage/offline-readiness.ts");
            const offlineReport = await inspectOfflineReadiness({
              workspace,
              opfs,
              repository,
              activeCache: host.getActiveDiskCache(),
              getSummary: async () => info,
              listSavedArchives: async () => saved,
            });
            if (refreshGen !== storageRefreshGen) return;
            offlineStatusEl.textContent = `${offlineReport.overall.toUpperCase()} · ${offlineReport.tutorialsInstalled}/${offlineReport.tutorialsTotal} tutorials`;
            offlineListEl.replaceChildren();
            for (const check of offlineReport.checks) {
              const row = document.createElement("div");
              row.className = "storage-saved-row";
              row.dataset.testid = `storage-offline-${check.id}`;
              const badge = check.status === "ready" ? "✓" : check.status === "partial" ? "◐" : "○";
              const infoSpan = document.createElement("div");
              infoSpan.className = "storage-saved-info";
              const strong = document.createElement("strong");
              strong.textContent = `${badge} ${check.label}`;
              const detail = document.createElement("span");
              detail.className = "muted";
              detail.textContent = ` · ${check.detail}`;
              infoSpan.append(strong, detail);
              row.append(infoSpan);
              offlineListEl.append(row);
            }
          } catch (offlineErr) {
            if (refreshGen !== storageRefreshGen) return;
            offlineStatusEl.textContent = `Error: ${errorText(offlineErr)}`;
          }
        }
      } catch (error) {
        if (refreshGen !== storageRefreshGen) return;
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
        const [
          {
            buildSanitizedDiagnosticsReport,
            cvmfsDiagnosticsFromRuntime,
            formatDiagnosticsLines,
            probeWebGpuMainThread,
          },
          { getStorageSummary },
          { repository },
        ] = await Promise.all([
          import("../diagnostics.ts"),
          import("../storage/storage-summary.ts"),
          import("../repository.ts"),
        ]);
        const [storage, webgpu] = await Promise.all([
          getStorageSummary(repository, opfs, host.getActiveDiskCache()),
          probeWebGpuMainThread(),
        ]);
        const cvmfs = cvmfsDiagnosticsFromRuntime(host.getRuntime(), repository);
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
    // Supersede any in-flight storage refresh synchronously before the first await
    // so an older summary can never overwrite the pending dropdown or budget text.
    budgetMutationGen++;
    storageRefreshGen++;
    cvmfsBudgetSelect.disabled = true;
    void (async () => {
      try {
        const [{ setCvmfsBudgetPreset }, { pruneCvmfsDiskCache }, { repository }] = await Promise.all([
          loadCache(),
          loadSummary(),
          import("../repository.ts"),
        ]);
        setCvmfsBudgetPreset(preset);
        lastSavedBudgetPreset = preset;
        if (preset === "unlimited") {
          setStorageNote("Budget saved: unlimited.");
        } else {
          try {
            const res = await pruneCvmfsDiskCache(repository, host.getActiveDiskCache());
            setStorageNote(
              res.evictedCount > 0
                ? `Budget saved. Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
                : "Budget saved. Cache is within budget.",
            );
          } catch (err) {
            setStorageNote(`Budget saved, but prune failed: ${errorText(err)}`);
          }
        }
      } catch (err) {
        cvmfsBudgetSelect.value = lastSavedBudgetPreset;
        setStorageNote(`Could not save budget: ${errorText(err)}`);
      } finally {
        await refreshStoragePopover(true).catch(() => {});
        cvmfsBudgetSelect.disabled = false;
      }
    })();
  });
  containerSourceSelect.addEventListener("change", () => {
    const mode = containerSourceSelect.value as ContainerSourceMode;
    setContainerSourceMode(mode);
    host.getRuntime()?.setContainerSource(mode);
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
      const [{ pruneCvmfsDiskCache }, { repository }] = await Promise.all([
        import("../storage/storage-summary.ts"),
        import("../repository.ts"),
      ]);
      const res = await pruneCvmfsDiskCache(repository, host.getActiveDiskCache());
      setStorageNote(
        res.evictedCount > 0
          ? `Pruned ${res.evictedCount} object(s) (${formatSize(res.evictedBytes)}).`
          : "CVMFS cache is already within budget.",
      );
      await refreshStoragePopover();
    })()
      .catch((err) => setStorageNote(`Prune failed: ${errorText(err)}`))
      .finally(() => {
        storagePruneBtn.disabled = false;
      });
  });
  storageClearCvmfsBtn.addEventListener("click", async () => {
    if (
      !(await ask("Clear cached CVMFS objects in IndexedDB? Your /data files are unaffected.", {
        confirm: "Clear CVMFS cache",
        cancel: "Cancel",
        danger: true,
      }))
    ) {
      return;
    }
    storageClearCvmfsBtn.disabled = true;
    try {
      const [{ clearCvmfsDiskCache }, { repository }] = await Promise.all([
        import("../storage/storage-summary.ts"),
        import("../repository.ts"),
      ]);
      await clearCvmfsDiskCache(repository, host.getActiveDiskCache());
      setStorageNote("Cleared CVMFS cache.");
      await refreshStoragePopover();
    } catch (err) {
      setStorageNote(`Clear CVMFS failed: ${errorText(err)}`);
    } finally {
      storageClearCvmfsBtn.disabled = false;
    }
  });
  storageClearMlBtn.addEventListener("click", async () => {
    if (
      !(await ask(
        "Clear cached browser ML / ONNX models (lmlite-onnx-models & transformers-cache)? Your /data files and CVMFS cache are unaffected.",
        { confirm: "Clear ML cache", cancel: "Cancel", danger: true },
      ))
    ) {
      return;
    }
    storageClearMlBtn.disabled = true;
    try {
      const { clearMlModelCache } = await import("../storage/storage-summary.ts");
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
    if (
      !(await ask(
        "Delete all persisted /data files from browser OPFS storage? Open in-memory files stay until reload.",
        { confirm: "Clear OPFS data", cancel: "Cancel", danger: true },
      ))
    ) {
      return;
    }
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

  const exportSessionBtn = document.querySelector<HTMLButtonElement>("#storage-export-session");
  const importSessionBtn = document.querySelector<HTMLButtonElement>("#storage-import-session");
  const shareWorkshopBtn = document.querySelector<HTMLButtonElement>("#storage-share-workshop");
  const importSessionInput = document.querySelector<HTMLInputElement>("#storage-import-session-input");
  const prepareOfflineBtn = document.querySelector<HTMLButtonElement>("#storage-prepare-offline");
  const cacheHostShellsBtn = document.querySelector<HTMLButtonElement>("#storage-offline-cache-shells");
  const clearHostShellsBtn = document.querySelector<HTMLButtonElement>("#storage-offline-clear-shells");

  cacheHostShellsBtn?.addEventListener("click", () => {
    cacheHostShellsBtn.disabled = true;
    if (clearHostShellsBtn) clearHostShellsBtn.disabled = true;
    setStorageNote("Precaching host app shells for air-gapped offline boot…");
    void (async () => {
      const { cacheHostAppShells } = await import("../storage/offline-readiness.ts");
      const res = await cacheHostAppShells({
        onProgress: (done, total) => {
          setStorageNote(`Precaching host app shells (${done}/${total} files)…`);
        },
      });
      setStorageNote(
        `Cached ${res.cachedFiles} host app shell file(s) (${formatSize(res.totalBytes)}, v${res.version}) for offline boot.`,
      );
      await refreshStoragePopover();
    })()
      .catch((err) => {
        setStorageNote(`Cache App Shells failed: ${errorText(err)}`);
      })
      .finally(() => {
        cacheHostShellsBtn.disabled = false;
        if (clearHostShellsBtn) clearHostShellsBtn.disabled = false;
      });
  });

  clearHostShellsBtn?.addEventListener("click", () => {
    clearHostShellsBtn.disabled = true;
    if (cacheHostShellsBtn) cacheHostShellsBtn.disabled = true;
    void (async () => {
      const { clearHostAppShellsCache } = await import("../storage/offline-readiness.ts");
      await clearHostAppShellsCache();
      setStorageNote("Cleared opt-in Host App Shell offline cache.");
      await refreshStoragePopover();
    })()
      .catch((err) => {
        setStorageNote(`Clear Shell Cache failed: ${errorText(err)}`);
      })
      .finally(() => {
        clearHostShellsBtn.disabled = false;
        if (cacheHostShellsBtn) cacheHostShellsBtn.disabled = false;
      });
  });

  prepareOfflineBtn?.addEventListener("click", () => {
    if (opfs.isReadOnly()) {
      setStorageNote("Tab is read-only — reload to take the /data write lock before preparing offline tutorials.");
      return;
    }
    prepareOfflineBtn.disabled = true;
    void (async () => {
      const [{ prepareOfflineWorkspace }, { repository }, archiveLibrary] = await Promise.all([
        import("../storage/offline-readiness.ts"),
        import("../repository.ts"),
        host.getArchiveLibrary(),
      ]);
      const res = await prepareOfflineWorkspace({
        workspace,
        opfs,
        repository,
        activeCache: host.getActiveDiskCache(),
        listSavedArchives: () => archiveLibrary.listSaved().catch(() => []),
      });
      await host.refreshWorkspace();
      await refreshStoragePopover(true);
      setStorageNote(
        `Offline workshop ready: installed ${res.installedPaths.length} tutorial(s)${res.skippedCount ? `, kept ${res.skippedCount} existing` : ""}${res.storagePersisted ? " · persistent storage granted" : ""}.`,
      );
    })()
      .catch((err) => setStorageNote(`Offline prep failed: ${errorText(err)}`))
      .finally(() => {
        prepareOfflineBtn.disabled = false;
      });
  });

  exportSessionBtn?.addEventListener("click", () => {
    exportSessionBtn.disabled = true;
    void (async () => {
      const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
        import("../session-bundle.ts"),
        import("./session-dialog.ts"),
      ]);
      const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(workspace, {
        sourceView: "containers",
      });
      triggerZipDownload(zipBytes, filename);
      const pins = [...new Set(manifest.pinnedContainers.map((p) => p.container))];
      const skipNote = skippedCount > 0 || truncated ? ` · ${skippedCount} skipped` : "";
      setStorageNote(
        `Exported ${manifest.files.length} artifact(s) into ${filename} (${formatSize(zipBytes.byteLength)})${skipNote}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
      );
    })()
      .catch((err) => setStorageNote(`Session export failed: ${errorText(err)}`))
      .finally(() => {
        exportSessionBtn.disabled = false;
      });
  });

  importSessionBtn?.addEventListener("click", () => {
    if (opfs.isReadOnly()) {
      setStorageNote("Tab is read-only — reload to take the /data write lock before importing a session.");
      return;
    }
    importSessionInput?.click();
  });

  shareWorkshopBtn?.addEventListener("click", () => {
    void import("../storage/workshop-link-dialog.ts")
      .then(({ openWorkshopLinkDialog }) =>
        openWorkshopLinkDialog({
          defaultView: "containers",
          onExportSession: async () => {
            const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
              import("../session-bundle.ts"),
              import("./session-dialog.ts"),
            ]);
            const { zipBytes, manifest, filename } = await exportSessionBundleZip(workspace, {
              sourceView: "containers",
            });
            triggerZipDownload(zipBytes, filename);
            return `Exported ${manifest.files.length} file(s) → ${filename} (${formatSize(zipBytes.byteLength)})`;
          },
        }),
      )
      .catch((err) => setStorageNote(`Workshop link builder failed: ${errorText(err)}`));
  });

  importSessionInput?.addEventListener("change", () => {
    const file = importSessionInput.files?.[0];
    importSessionInput.value = "";
    if (!file) return;
    if (importSessionBtn) importSessionBtn.disabled = true;
    void (async () => {
      const [{ MAX_SESSION_ZIP_BYTES, previewSessionBundleImport, importSessionBundleZip }, { askSessionConflictAction }] =
        await Promise.all([import("../session-bundle.ts"), import("./session-dialog.ts")]);
      if (file.size > MAX_SESSION_ZIP_BYTES) {
        throw new Error(
          `Session archive is ${formatSize(file.size)} (limit ${formatSize(MAX_SESSION_ZIP_BYTES)}).`,
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { preview } = await previewSessionBundleImport(workspace, bytes);
      if (preview.entries.length === 0) {
        setStorageNote("Session bundle contained no importable artifacts.");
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
        const choice = await askSessionConflictAction(
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)})?${conflictText}${blockedText}`,
        );
        if (choice === "cancel") {
          setStorageNote("Session import cancelled.");
          return;
        }
        policy = choice;
      } else {
        const ok = await ask(
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${blockedText}`,
          { confirm: "Import Session", cancel: "Cancel" },
        );
        if (!ok) {
          setStorageNote("Session import cancelled.");
          return;
        }
      }
      const res = await importSessionBundleZip(workspace, bytes, {
        conflictPolicy: policy,
        expectedPreview: preview,
        canWrite: () => !opfs.isReadOnly(),
      });
      await host.refreshWorkspace();
      await refreshStoragePopover();
      const pins = [...new Set(res.pinnedContainers.map((p) => p.container))];
      setStorageNote(
        `Imported ${res.written.length} file(s) (${res.skipped.length} skipped, ${res.blocked.length} blocked)${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`,
      );
    })()
      .catch((err) => setStorageNote(`Session import failed: ${errorText(err)}`))
      .finally(() => {
        if (importSessionBtn) importSessionBtn.disabled = false;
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
      void (async () => {
        if (want) {
          await opfs.enableAndSync();
          await host.refreshWorkspace();
        } else {
          await opfs.disable();
        }
        syncPersistUi();
      })()
        .catch((error) => {
          toast(`Persistence toggle failed: ${errorText(error)}`);
          syncPersistUi();
        })
        .finally(() => {
          persistCheckbox.disabled = false;
        });
    });
  }

  return {
    syncPersistUi,
    updateSaveArchiveButton,
    refreshStoragePopover,
    setStorageNote,
    attachArchiveLibrary,
  };
}
