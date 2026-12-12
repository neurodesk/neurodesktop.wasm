import type { Fs } from "unkernel";
import { formatSize, type Workspace } from "./app/files.ts";
import { mountLocalFoldersPanel } from "./app/local-folders-panel.ts";
import { ask } from "./app/ui.ts";
import type { DiskCache } from "./cvmfs/cache.ts";
import { errorText } from "./desktop-shell.ts";
import type { LocalMountsLike, MountableRuntime } from "./storage/local-mount-types.ts";
import { isOpfsSupported, type OpfsPersistence } from "./storage/opfs.ts";

export interface DesktopVmMountLike {
  mount(
    path: string,
    fs: Fs,
    options?: { readOnly?: boolean; timeout?: number },
  ): Promise<{ unmount(): Promise<void> }>;
}

/**
 * Adapts Full Desktop's `WorkerKernel` into the `MountableRuntime` contract used by
 * `LocalMounts` / `LazyLocalMounts`, mounting each remembered local folder at `/data/<name>`.
 */
export function createDesktopMountableRuntime(
  vm: DesktopVmMountLike,
  workspace: Pick<Workspace, "memory">,
  signal?: AbortSignal,
): MountableRuntime {
  const folderMounts = new Map<string, { unmount(): Promise<void> }>();

  return {
    async mountFolder(name, fs, options) {
      if (signal?.aborted) throw new Error("Desktop VM session has stopped.");
      if (!/^[^/\0]+$/.test(name) || name === "." || name === "..") {
        throw new Error(`Invalid folder name: ${name}`);
      }
      const existing = folderMounts.get(name);
      if (existing) {
        // Propagate unmount failure (e.g. EBUSY) and keep the handle tracked so a later retry still unmounts it.
        await existing.unmount();
      }
      if (signal?.aborted) throw new Error("Desktop VM session has stopped.");
      workspace.memory.mkdirp(`/${name}`);
      const handle = await vm.mount(`/data/${name}`, fs, {
        readOnly: options?.readOnly,
        timeout: 60_000,
      });
      if (signal?.aborted) {
        await handle.unmount().catch(() => {});
        throw new Error("Desktop VM session has stopped.");
      }
      const wrapped = {
        async unmount() {
          if (!signal?.aborted) {
            await handle.unmount();
          }
          if (folderMounts.get(name) === wrapped) {
            folderMounts.delete(name);
          }
        },
      };
      folderMounts.set(name, wrapped);
      return wrapped;
    },

    async unmountFolder(name) {
      const mount = folderMounts.get(name);
      if (!mount) return;
      if (signal?.aborted) {
        folderMounts.delete(name);
        return;
      }
      // Retain handle until guest unmount succeeds so an EBUSY error is never masked on retry.
      await mount.unmount();
    },
  };
}

export interface DesktopDataPanelOptions {
  workspace: Workspace;
  opfs: OpfsPersistence;
  localMounts: LocalMountsLike;
  isDataMountFailed: () => boolean;
  getActiveDiskCache?: () => Promise<DiskCache | undefined>;
  appendLog: (message: string) => void;
  reload?: () => void;
}

export interface DesktopDataPanelController {
  syncPersistUi: () => void;
  refreshUsage: () => Promise<void>;
  enableMountButton: () => void;
  dispose: () => void;
}

/**
 * Wires Full Desktop's Session panel `/data` parity controls:
 * - OPFS Persist toggle + live "Reload & Take Lock" handoff when a sibling writer tab closes
 * - `/data` Space Breakdown with safe targeted delete (`deleteWorkspaceEntrySafe`)
 * - Remembered FSAA `/data/<mount>` Local Folders (`mountLocalFoldersPanel`)
 */
export function mountDesktopDataPanel(options: DesktopDataPanelOptions): DesktopDataPanelController {
  const { workspace, opfs, localMounts, isDataMountFailed, appendLog } = options;
  const reload = options.reload ?? (() => location.reload());

  const persistCheckbox = document.querySelector<HTMLInputElement>("#persist-data");
  const persistStatus = document.querySelector<HTMLElement>("#persist-status");
  const persistReloadBtn = document.querySelector<HTMLButtonElement>("#persist-reload");
  const usageDetails = document.querySelector<HTMLDetailsElement>("#desktop-data-storage");
  const usageTotalEl = document.querySelector<HTMLElement>("#desktop-usage-total");
  const usageRefreshBtn = document.querySelector<HTMLButtonElement>("#desktop-usage-refresh");
  const usageNoteEl = document.querySelector<HTMLElement>("#desktop-usage-note");
  const usageListEl = document.querySelector<HTMLElement>("#desktop-usage-list");
  const mountFolderBtn = document.querySelector<HTMLButtonElement>("#desktop-mount-folder");
  const localFoldersHost = document.querySelector<HTMLElement>("#desktop-local-folders");
  const exportSessionBtn = document.querySelector<HTMLButtonElement>("#desktop-export-session");
  const importSessionBtn = document.querySelector<HTMLButtonElement>("#desktop-import-session");
  const shareWorkshopBtn = document.querySelector<HTMLButtonElement>("#desktop-share-workshop");
  const importSessionInput = document.querySelector<HTMLInputElement>("#desktop-import-session-input");
  const offlineReadinessBtn = document.querySelector<HTMLButtonElement>("#desktop-offline-readiness");
  const offlinePanelEl = document.querySelector<HTMLElement>("#desktop-offline-panel");
  const offlineListEl = document.querySelector<HTMLElement>("#desktop-offline-list");
  const prepareOfflineBtn = document.querySelector<HTMLButtonElement>("#desktop-prepare-offline");
  const cacheShellsBtn = document.querySelector<HTMLButtonElement>("#desktop-offline-cache-shells");
  const clearShellsBtn = document.querySelector<HTMLButtonElement>("#desktop-offline-clear-shells");
  const cacheJupyterBtn = document.querySelector<HTMLButtonElement>("#desktop-offline-cache-jupyter");

  let disposed = false;
  let usageRefreshGen = 0;
  let offlineRefreshGen = 0;
  let shellPrecacheAbort: AbortController | null = null;
  let jupyterPrecacheAbort: AbortController | null = null;

  function setUsageNote(text: string): void {
    if (!usageNoteEl) return;
    usageNoteEl.textContent = text;
    usageNoteEl.hidden = !text;
  }

  function syncPersistUi(): void {
    if (!persistCheckbox || !persistStatus) return;
    if (isDataMountFailed()) {
      persistCheckbox.checked = false;
      persistCheckbox.disabled = true;
      if (persistReloadBtn) persistReloadBtn.hidden = true;
      persistStatus.textContent = "Unavailable (guest /data mount failed)";
      return;
    }
    if (!isOpfsSupported()) {
      persistCheckbox.checked = false;
      persistCheckbox.disabled = true;
      if (persistReloadBtn) persistReloadBtn.hidden = true;
      persistStatus.textContent = "OPFS unavailable in this browser";
      return;
    }
    const st = opfs.state();
    const lockFree = st === "readonly" && opfs.writerLockAvailable();
    if (persistReloadBtn) persistReloadBtn.hidden = !lockFree;
    if (st === "readonly") {
      persistCheckbox.checked = false;
      persistCheckbox.disabled = true;
      persistStatus.textContent = lockFree
        ? "Other tab closed — reload to save /data"
        : "Read-only (another tab is saving /data)";
      return;
    }
    persistCheckbox.disabled = false;
    persistCheckbox.checked = st === "writing";
    persistStatus.textContent =
      st === "writing"
        ? "Saving /data (shared with Jupyter, Containers & VS Code)"
        : st === "error"
          ? opfs.lastError() || "OPFS error"
          : "In-memory only";
  }

  if (persistCheckbox) {
    persistCheckbox.addEventListener("change", () => {
      const want = persistCheckbox.checked;
      persistCheckbox.disabled = true;
      void (want ? opfs.enableAndSync() : opfs.disable())
        .catch((err) => appendLog(`\nOPFS toggle failed: ${errorText(err)}\n`))
        .finally(() => {
          syncPersistUi();
          if (usageDetails?.open) void refreshUsage();
        });
    });
  }

  if (persistReloadBtn) {
    persistReloadBtn.addEventListener("click", () => {
      void (async () => {
        const free = await opfs.probeWriterLockAvailable();
        syncPersistUi();
        if (!free) {
          if (persistStatus) {
            persistStatus.textContent = "Another Neurodesk tab still holds the /data OPFS write lock.";
          }
          return;
        }
        reload();
      })();
    });
  }

  async function refreshUsage(): Promise<void> {
    if (disposed || !usageListEl || !usageTotalEl) return;
    const gen = ++usageRefreshGen;
    try {
      const { inspectWorkspaceUsage, deleteWorkspaceEntrySafe } = await import("./storage/workspace-usage.ts");
      const usage = inspectWorkspaceUsage(workspace);
      if (disposed || gen !== usageRefreshGen) return;
      usageTotalEl.textContent = `${usage.totalFiles} file(s) · ${formatSize(usage.totalBytes)}${usage.truncated ? " (truncated)" : ""}`;
      usageListEl.replaceChildren();
      if (usage.entries.length === 0 && usage.mountedFolders.length === 0) {
        const empty = document.createElement("div");
        empty.className = "muted";
        empty.textContent = "/data is empty.";
        usageListEl.append(empty);
        return;
      }
      for (const entry of usage.entries) {
        const row = document.createElement("div");
        row.className = "desktop-usage-row";
        row.dataset.testid = `desktop-usage-entry-${entry.path}`;

        const info = document.createElement("div");
        info.className = "desktop-usage-info";
        const name = document.createElement("code");
        name.textContent = entry.isDir ? `${entry.path}/` : entry.path;
        const meta = document.createElement("span");
        meta.className = "muted";
        meta.textContent = ` · ${formatSize(entry.bytes)} (${entry.fileCount} file${entry.fileCount === 1 ? "" : "s"})`;
        info.append(name, meta);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.textContent = "Delete";
        delBtn.dataset.testid = `desktop-usage-delete-${entry.path}`;
        const canDelete = entry.deletable && !opfs.isReadOnly() && !isDataMountFailed();
        delBtn.disabled = !canDelete;
        if (!canDelete) {
          delBtn.title = opfs.isReadOnly()
            ? "Tab is read-only — reload to take the /data write lock first."
            : isDataMountFailed()
              ? "Guest /data mount is unavailable."
              : (entry.reason ?? "Protected entry");
        }
        delBtn.addEventListener("click", () => {
          void (async () => {
            if (opfs.isReadOnly()) {
              setUsageNote("Tab is read-only — reload to take the /data write lock first.");
              return;
            }
            const label = entry.isDir
              ? `/data/${entry.path}/ (${entry.fileCount} files, ${formatSize(entry.bytes)})`
              : `/data/${entry.path} (${formatSize(entry.bytes)})`;
            const ok = await ask(
              `Delete ${label}? This removes it from /data${opfs.isEnabled() ? " and persisted OPFS storage" : ""}.`,
              { confirm: "Delete", cancel: "Cancel", danger: true },
            );
            if (!ok) return;
            try {
              const res = await deleteWorkspaceEntrySafe(workspace, {
                path: entry.path,
                expectedBytes: entry.bytes,
                expectedMtimeMs: entry.mtimeMs,
                isReadonlyTab: opfs.isReadOnly(),
              });
              setUsageNote(`Deleted /data/${res.path} (freed ${formatSize(res.freedBytes)}).`);
              await refreshUsage();
            } catch (err) {
              setUsageNote(`Delete failed: ${errorText(err)}`);
              await refreshUsage();
            }
          })();
        });

        row.append(info, delBtn);
        usageListEl.append(row);
      }
      if (usage.mountedFolders.length > 0) {
        const mounted = document.createElement("div");
        mounted.className = "muted";
        mounted.textContent = `Mounted host folders (not deleted here): ${usage.mountedFolders.join(", ")}`;
        usageListEl.append(mounted);
      }
    } catch (err) {
      if (!disposed) setUsageNote(`Could not inspect /data usage: ${errorText(err)}`);
    }
  }

  usageDetails?.addEventListener("toggle", () => {
    if (usageDetails.open) void refreshUsage();
  });
  usageRefreshBtn?.addEventListener("click", () => {
    setUsageNote("");
    void refreshUsage();
  });

  let localPanel: { render: () => void; dispose: () => void } | undefined;
  if (localFoldersHost) {
    localPanel = mountLocalFoldersPanel({
      host: localFoldersHost,
      workspace,
      localMounts,
      refreshExplorer: async () => {
        if (usageDetails?.open) await refreshUsage();
      },
      expandFolder: () => {},
      notify: (msg) => {
        setUsageNote(msg);
        appendLog(`\nLocal /data folder: ${msg}\n`);
      },
      confirm: ask,
      testIdPrefix: "desktop",
    });
  }

  function enableMountButton(): void {
    if (!mountFolderBtn) return;
    mountFolderBtn.disabled = localMounts.capability === "none";
    if (localMounts.capability === "none") {
      mountFolderBtn.title = "This browser cannot mount local folders into /data.";
    } else if (localMounts.capability === "file-list") {
      mountFolderBtn.title = "Mount a local folder into /data (read-only snapshot; nothing is uploaded).";
    } else {
      mountFolderBtn.title = "Mount a local folder into /data (read-only by default; Shift+click for read-write).";
    }
  }

  mountFolderBtn?.addEventListener("click", (event) => {
    void (async () => {
      try {
        const mode = event.shiftKey && localMounts.capability === "fsa" ? "readwrite" : "read";
        const mounted = await localMounts.mount(mode);
        if (!mounted) return;
        const msg = `Mounted /data/${mounted.name} (${mounted.kind === "file-list" ? "read-only snapshot" : mounted.access === "readwrite" ? "read-write" : "read-only"}).`;
        setUsageNote(msg);
        appendLog(`\n${msg}\n`);
        if (usageDetails?.open) await refreshUsage();
      } catch (err) {
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          const msg = `Mount failed: ${errorText(err)}`;
          setUsageNote(msg);
          appendLog(`\n${msg}\n`);
        }
      }
    })();
  });

  exportSessionBtn?.addEventListener("click", () => {
    exportSessionBtn.disabled = true;
    void (async () => {
      const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
        import("./session-bundle.ts"),
        import("./app/session-dialog.ts"),
      ]);
      const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(workspace, {
        sourceView: "desktop",
      });
      triggerZipDownload(zipBytes, filename);
      const pins = [...new Set(manifest.pinnedContainers.map((p) => p.container))];
      const skipNote = skippedCount > 0 || truncated ? ` · ${skippedCount} skipped` : "";
      const msg = `Exported ${manifest.files.length} artifact(s) into ${filename} (${formatSize(zipBytes.byteLength)})${skipNote}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`;
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
    })()
      .catch((err) => {
        const msg = `Session export failed: ${errorText(err)}`;
        setUsageNote(msg);
        appendLog(`\n${msg}\n`);
      })
      .finally(() => {
        exportSessionBtn.disabled = false;
      });
  });

  importSessionBtn?.addEventListener("click", () => {
    if (isDataMountFailed()) {
      setUsageNote("Guest /data mount is unavailable — restart desktop before importing a session.");
      return;
    }
    if (opfs.isReadOnly()) {
      setUsageNote("Tab is read-only — reload to take the /data write lock before importing a session.");
      return;
    }
    importSessionInput?.click();
  });

  importSessionInput?.addEventListener("change", () => {
    const file = importSessionInput.files?.[0];
    importSessionInput.value = "";
    if (!file) return;
    if (importSessionBtn) importSessionBtn.disabled = true;
    void (async () => {
      if (isDataMountFailed()) {
        setUsageNote("Guest /data mount is unavailable — restart desktop before importing a session.");
        return;
      }
      if (opfs.isReadOnly()) {
        setUsageNote("Tab is read-only — reload to take the /data write lock before importing a session.");
        return;
      }
      const [{ MAX_SESSION_ZIP_BYTES, previewSessionBundleImport, importSessionBundleZip }, { askSessionConflictAction }] =
        await Promise.all([import("./session-bundle.ts"), import("./app/session-dialog.ts")]);
      if (file.size > MAX_SESSION_ZIP_BYTES) {
        throw new Error(`Session archive is ${formatSize(file.size)} (limit ${formatSize(MAX_SESSION_ZIP_BYTES)}).`);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const { preview } = await previewSessionBundleImport(workspace, bytes);
      if (preview.entries.length === 0) {
        setUsageNote("Session bundle contained no importable artifacts.");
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
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${conflictText}${blockedText}`,
        );
        if (choice === "cancel") {
          setUsageNote("Session import cancelled.");
          return;
        }
        policy = choice;
      } else {
        const ok = await ask(
          `Import ${preview.entries.length} session file(s) (${formatSize(preview.totalBytes)}) into /data?${blockedText}`,
          { confirm: "Import Session", cancel: "Cancel" },
        );
        if (!ok) {
          setUsageNote("Session import cancelled.");
          return;
        }
      }
      const res = await importSessionBundleZip(workspace, bytes, {
        conflictPolicy: policy,
        expectedPreview: preview,
        canWrite: () => !opfs.isReadOnly() && !isDataMountFailed(),
      });
      const pins = [...new Set(res.pinnedContainers.map((p) => p.container))];
      const msg = `Imported ${res.written.length} file(s)${res.skipped.length ? `, skipped ${res.skipped.length}` : ""}${res.blocked.length ? `, blocked ${res.blocked.length}` : ""}${pins.length ? ` · pins: ${pins.join(", ")}` : ""}.`;
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
      if (usageDetails?.open) await refreshUsage();
    })()
      .catch((err) => {
        const msg = `Session import failed: ${errorText(err)}`;
        setUsageNote(msg);
        appendLog(`\n${msg}\n`);
      })
      .finally(() => {
        if (importSessionBtn) importSessionBtn.disabled = false;
      });
  });

  shareWorkshopBtn?.addEventListener("click", () => {
    void import("./storage/workshop-link-dialog.ts")
      .then(({ openWorkshopLinkDialog }) =>
        openWorkshopLinkDialog({
          defaultView: "desktop",
          onExportSession: async () => {
            const [{ exportSessionBundleZip }, { triggerZipDownload }] = await Promise.all([
              import("./session-bundle.ts"),
              import("./app/session-dialog.ts"),
            ]);
            const { zipBytes, manifest, filename } = await exportSessionBundleZip(workspace, {
              sourceView: "desktop",
            });
            triggerZipDownload(zipBytes, filename);
            return `Exported ${manifest.files.length} file(s) → ${filename} (${formatSize(zipBytes.byteLength)})`;
          },
        }),
      )
      .catch((err) => setUsageNote(`Workshop link builder failed: ${errorText(err)}`));
  });

  async function renderDesktopOfflineReadiness(): Promise<void> {
    if (disposed || !offlinePanelEl || !offlineListEl) return;
    const gen = ++offlineRefreshGen;
    const [{ inspectOfflineReadiness }, { repository }, activeCache] = await Promise.all([
      import("./storage/offline-readiness.ts"),
      import("./repository.ts"),
      options.getActiveDiskCache ? options.getActiveDiskCache().catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const report = await inspectOfflineReadiness({ workspace, opfs, repository, activeCache });
    if (disposed || gen !== offlineRefreshGen) return;
    offlinePanelEl.hidden = false;
    offlineListEl.replaceChildren();
    const head = document.createElement("div");
    head.className = "muted";
    head.textContent = `Offline readiness: ${report.overall.toUpperCase()} (${report.tutorialsInstalled}/${report.tutorialsTotal} tutorials · ${report.savedContainers} saved .simg)`;
    offlineListEl.append(head);
    for (const check of report.checks) {
      const row = document.createElement("div");
      row.className = "desktop-usage-row";
      row.dataset.testid = `desktop-offline-${check.id}`;
      const badge = check.status === "ready" ? "✓" : check.status === "partial" ? "◐" : "○";
      row.textContent = `${badge} ${check.label}: ${check.detail}`;
      offlineListEl.append(row);
    }
  }

  offlineReadinessBtn?.addEventListener("click", () => {
    offlineReadinessBtn.disabled = true;
    void renderDesktopOfflineReadiness()
      .catch((err) => setUsageNote(`Offline readiness check failed: ${errorText(err)}`))
      .finally(() => {
        offlineReadinessBtn.disabled = false;
      });
  });

  prepareOfflineBtn?.addEventListener("click", () => {
    if (isDataMountFailed()) {
      setUsageNote("Guest /data mount is unavailable — restart desktop first.");
      return;
    }
    if (opfs.isReadOnly()) {
      setUsageNote("Tab is read-only — reload to take the /data write lock before preparing offline tutorials.");
      return;
    }
    prepareOfflineBtn.disabled = true;
    void (async () => {
      const [{ prepareOfflineWorkspace }, { repository }, activeCache] = await Promise.all([
        import("./storage/offline-readiness.ts"),
        import("./repository.ts"),
        options.getActiveDiskCache ? options.getActiveDiskCache().catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const res = await prepareOfflineWorkspace({ workspace, opfs, repository, activeCache });
      await renderDesktopOfflineReadiness();
      if (usageDetails?.open) await refreshUsage();
      const msg = `Offline workshop prepared: installed ${res.installedPaths.length} tutorial(s)${res.skippedCount ? `, kept ${res.skippedCount} existing` : ""}${res.storagePersisted ? " · persistent storage granted" : ""}.`;
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
    })()
      .catch((err) => setUsageNote(`Offline prep failed: ${errorText(err)}`))
      .finally(() => {
        prepareOfflineBtn.disabled = false;
      });
  });

  cacheShellsBtn?.addEventListener("click", () => {
    if (shellPrecacheAbort) {
      shellPrecacheAbort.abort();
      return;
    }
    const ctrl = new AbortController();
    shellPrecacheAbort = ctrl;
    const origText = cacheShellsBtn.textContent || "Cache App Shells (Offline)";
    cacheShellsBtn.textContent = "Cancel Shell Cache";
    if (clearShellsBtn) clearShellsBtn.disabled = true;
    setUsageNote("Precaching host app shells for air-gapped offline boot…");
    void (async () => {
      const { cacheHostAppShells } = await import("./storage/offline-readiness.ts");
      const res = await cacheHostAppShells({
        signal: ctrl.signal,
        onProgress: (done, total) => {
          if (!disposed) setUsageNote(`Precaching host app shells (${done}/${total} files)…`);
        },
      });
      if (disposed) return;
      const msg = `Cached ${res.cachedFiles} host app shell file(s) (${formatSize(res.totalBytes)}, v${res.version}) for offline boot.`;
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
      await renderDesktopOfflineReadiness();
    })()
      .catch((err) => {
        if (disposed) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setUsageNote("Host app shell precaching cancelled.");
        } else {
          setUsageNote(`Cache App Shells failed: ${errorText(err)}`);
        }
      })
      .finally(() => {
        if (shellPrecacheAbort === ctrl) shellPrecacheAbort = null;
        cacheShellsBtn.textContent = origText;
        if (clearShellsBtn) clearShellsBtn.disabled = false;
      });
  });

  clearShellsBtn?.addEventListener("click", () => {
    if (shellPrecacheAbort) return;
    clearShellsBtn.disabled = true;
    if (cacheShellsBtn) cacheShellsBtn.disabled = true;
    void (async () => {
      const { clearHostAppShellsCache } = await import("./storage/offline-readiness.ts");
      await clearHostAppShellsCache();
      if (disposed) return;
      const msg = "Cleared opt-in Host App Shell offline cache.";
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
      await renderDesktopOfflineReadiness();
    })()
      .catch((err) => {
        if (!disposed) setUsageNote(`Clear Shell Cache failed: ${errorText(err)}`);
      })
      .finally(() => {
        clearShellsBtn.disabled = false;
        if (cacheShellsBtn) cacheShellsBtn.disabled = false;
      });
  });

  cacheJupyterBtn?.addEventListener("click", () => {
    if (jupyterPrecacheAbort) {
      jupyterPrecacheAbort.abort();
      return;
    }
    const ctrl = new AbortController();
    jupyterPrecacheAbort = ctrl;
    const origText = cacheJupyterBtn.textContent || "Cache JupyterLite Shell";
    cacheJupyterBtn.textContent = "Cancel Jupyter Cache";
    setUsageNote("Precaching JupyterLite shell for offline notebook boot…");
    void (async () => {
      const { cacheJupyterLiteShell } = await import("./storage/offline-readiness.ts");
      const res = await cacheJupyterLiteShell({
        signal: ctrl.signal,
        onProgress: (done, total) => {
          if (!disposed) setUsageNote(`Precaching JupyterLite shell (${done}/${total} files)…`);
        },
      });
      if (disposed) return;
      const msg = `Cached ${res.cachedFiles} JupyterLite shell file(s) (${formatSize(res.totalBytes)}, v${res.version}) for offline boot.`;
      setUsageNote(msg);
      appendLog(`\n${msg}\n`);
      await renderDesktopOfflineReadiness();
    })()
      .catch((err) => {
        if (disposed) return;
        if (err instanceof DOMException && err.name === "AbortError") {
          setUsageNote("JupyterLite shell precaching cancelled.");
        } else {
          setUsageNote(`Cache JupyterLite Shell failed: ${errorText(err)}`);
        }
      })
      .finally(() => {
        if (jupyterPrecacheAbort === ctrl) jupyterPrecacheAbort = null;
        cacheJupyterBtn.textContent = origText;
      });
  });

  syncPersistUi();

  return {
    syncPersistUi,
    refreshUsage,
    enableMountButton,
    dispose: () => {
      disposed = true;
      shellPrecacheAbort?.abort();
      shellPrecacheAbort = null;
      jupyterPrecacheAbort?.abort();
      jupyterPrecacheAbort = null;
      localPanel?.dispose();
    },
  };
}
