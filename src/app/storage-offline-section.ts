import type { ArchiveLibrary } from "../archives/library.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import type { OpfsPersistence } from "../storage/opfs.ts";
import type { StorageSummary } from "../storage/storage-summary.ts";
import { formatSize, type Workspace } from "./files.ts";

type SavedArchiveList = Awaited<ReturnType<ArchiveLibrary["listSaved"]>>;

export interface StorageOfflineSectionDeps {
  workspace: Workspace;
  opfs: OpfsPersistence;
  getActiveDiskCache: () => DiskCache | undefined;
  getArchiveLibrary: () => Promise<ArchiveLibrary>;
  refreshWorkspace: () => Promise<void>;
  refreshStoragePopover: (force?: boolean) => Promise<void>;
  setStorageNote: (text: string) => void;
  errorText: (error: unknown) => string;
}

/**
 * Renders the Offline / Air-Gapped Readiness checklist inside the Containers view
 * Storage popover. Returns early if `isStale()` turns true across any await.
 */
export async function renderStorageOfflineReadiness(params: {
  workspace: Workspace;
  opfs: OpfsPersistence;
  repository: typeof import("../repository.ts").repository;
  activeCache: DiskCache | undefined;
  summary: StorageSummary;
  savedArchives: SavedArchiveList;
  isStale: () => boolean;
  errorText: (error: unknown) => string;
}): Promise<void> {
  const offlineStatusEl = document.querySelector<HTMLElement>("#storage-offline-status");
  const offlineListEl = document.querySelector<HTMLElement>("#storage-offline-list");
  if (!offlineStatusEl || !offlineListEl) return;

  try {
    const { inspectOfflineReadiness } = await import("../storage/offline-readiness.ts");
    const offlineReport = await inspectOfflineReadiness({
      workspace: params.workspace,
      opfs: params.opfs,
      repository: params.repository,
      activeCache: params.activeCache,
      getSummary: async () => params.summary,
      listSavedArchives: async () => [...params.savedArchives],
    });
    if (params.isStale()) return;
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
    if (params.isStale()) return;
    offlineStatusEl.textContent = `Error: ${params.errorText(offlineErr)}`;
  }
}

/**
 * Wires the Containers view Storage popover Offline controls:
 * - `#storage-offline-cache-shells`
 * - `#storage-offline-clear-shells`
 * - `#storage-prepare-offline`
 */
export function wireStorageOfflineSection(deps: StorageOfflineSectionDeps): void {
  const { workspace, opfs, setStorageNote, errorText, refreshStoragePopover, refreshWorkspace } = deps;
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
        deps.getArchiveLibrary(),
      ]);
      const res = await prepareOfflineWorkspace({
        workspace,
        opfs,
        repository,
        activeCache: deps.getActiveDiskCache(),
        listSavedArchives: () => archiveLibrary.listSaved().catch(() => []),
      });
      await refreshWorkspace();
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
}
