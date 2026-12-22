import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ArchiveLibrary, ArchiveSaveProgress } from "../../src/archives/library.ts";
import type { SavedArchiveEntry } from "../../src/archives/storage.ts";
import type { CacheBudgetPreset } from "../../src/cvmfs/cache.ts";
import type { OpfsPersistence } from "../../src/storage/opfs.ts";
import type { StorageSummary } from "../../src/storage/storage-summary.ts";
import type { Workspace } from "../../src/app/files.ts";
import { mountStorageAndDiagnosticsPanel } from "../../src/app/storage-panel.ts";
import { deferred } from "./helpers/deferred.ts";
import { installMiniDom } from "./helpers/mini-dom.ts";

function setupStorageDom() {
  const dom = installMiniDom();
  dom.register("input", "persist-data");
  dom.register("span", "persist-note");
  dom.register("button", "persist-reload");
  const storageMenu = dom.register("details", "storage-menu");
  dom.register("div", "storage-lock-banner");
  dom.register("button", "storage-reload-lock");
  const storageSummary = dom.register("pre", "storage-summary");
  const storageNote = dom.register("div", "storage-note");
  dom.register("span", "storage-usage-total");
  dom.register("div", "storage-usage-list");
  const savedList = dom.register("div", "storage-saved-list");
  const cvmfsBudget = dom.register("select", "cvmfs-budget", (el) => {
    el.value = "auto";
  });
  const containerSource = dom.register("select", "container-source", (el) => {
    el.value = "auto";
  });
  dom.register("button", "storage-refresh");
  dom.register("button", "storage-prune");
  dom.register("button", "storage-clear-cvmfs");
  dom.register("button", "storage-clear-ml");
  dom.register("button", "storage-clear-opfs");
  const saveArchiveBtn = dom.register("button", "save-archive");
  const saveArchiveProgress = dom.register("div", "save-archive-progress");
  dom.register("details", "diagnostics-menu");
  dom.register("pre", "diagnostics-output");
  dom.register("button", "diagnostics-refresh");
  dom.register("button", "diagnostics-copy");
  return {
    dom,
    storageMenu,
    storageSummary,
    storageNote,
    savedList,
    cvmfsBudget,
    containerSource,
    saveArchiveBtn,
    saveArchiveProgress,
  };
}

function makeSummary(preset: CacheBudgetPreset, budgetBytes?: number): StorageSummary {
  return {
    opfsSupported: true,
    persistEnabled: true,
    opfsState: "writing",
    writerLockAvailable: false,
    opfsFiles: 1,
    opfsBytes: 1024,
    cvmfsObjects: 2,
    cvmfsBytes: 2048,
    cvmfsBudgetPreset: preset,
    cvmfsBudgetBytes: budgetBytes,
    archiveRangeEntries: 0,
    mlCacheEntries: 0,
    mlCacheBytes: 0,
    mlCacheUnknownSizeEntries: 0,
    pyodideCacheEntries: 0,
    pyodideCacheBytes: 0,
    pyodideCacheUnknownSizeEntries: 0,
    assetCacheEntries: 0,
    assetCacheBytes: 0,
    containerSource: "auto",
  };
}

function makeFakeArchiveLibrary(initialSaved: SavedArchiveEntry[]) {
  const listeners = new Set<(ev: ArchiveSaveProgress) => void>();
  const active = new Map<string, ArchiveSaveProgress>();
  const remote = new Map<string, ArchiveSaveProgress>();
  let saved = initialSaved;
  const cancels: string[] = [];

  const lib = {
    canDelete: () => true,
    isSaving: (b: string) => active.has(b),
    activeProgress: (b: string) => active.get(b),
    isSavingRemotely: (b: string) => {
      const r = remote.get(b);
      return Boolean(r && (r.state === "starting" || r.state === "downloading" || r.state === "verifying"));
    },
    remoteProgress: (b: string) => remote.get(b),
    subscribe(fn: (ev: ArchiveSaveProgress) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async listSaved() {
      return saved;
    },
    async reconcileRemote() {
      return false;
    },
    cancelSave(b: string) {
      cancels.push(b);
    },
    async saveBuild() {},
    async removeBuild() {
      return { ok: true as const };
    },
    // Test helpers
    setSaved(next: SavedArchiveEntry[]) {
      saved = next;
    },
    emit(ev: ArchiveSaveProgress) {
      if (ev.remote) {
        if (ev.state === "complete" || ev.state === "cancelled" || ev.state === "error") remote.delete(ev.build);
        else remote.set(ev.build, ev);
      } else {
        if (ev.state === "complete" || ev.state === "cancelled" || ev.state === "error") active.delete(ev.build);
        else active.set(ev.build, ev);
      }
      for (const fn of [...listeners]) fn(ev);
    },
    cancels,
  };
  return lib;
}

const fakeOpfs = {
  state: () => "writing",
  isEnabled: () => true,
  isReadOnly: () => false,
  writerLockAvailable: () => false,
  probeWriterLockAvailable: async () => false,
  lastError: () => undefined,
  enableAndSync: async () => {},
  disable: async () => {},
  clearStored: async () => {},
} as unknown as OpfsPersistence;

describe("Wave Z Track 2 — storage-panel controller", () => {
  it("supersedes an in-flight refresh when CVMFS budget changes and rolls back on write error", async () => {
    const ui = setupStorageDom();
    try {
      const slowRefresh = deferred<StorageSummary>();
      let currentPreset: CacheBudgetPreset = "auto";
      let failNextSet = false;
      let summaryCall = 0;
      const lib = makeFakeArchiveLibrary([]);

      const panel = mountStorageAndDiagnosticsPanel({
        workspace: {} as Workspace,
        opfs: fakeOpfs,
        getArchiveLibrary: async () => lib as unknown as ArchiveLibrary,
        peekArchiveLibrary: () => lib as unknown as ArchiveLibrary,
        getRuntime: () => undefined,
        getActiveDiskCache: () => undefined,
        getSelectedBuild: () => undefined,
        isJobRunning: () => false,
        closeTabsUnderPath: () => {},
        refreshWorkspace: async () => {},
        errorText: (e) => (e instanceof Error ? e.message : String(e)),
        loadStorageSummaryModule: async () =>
          ({
            getStorageSummary: async () => {
              summaryCall++;
              if (summaryCall === 1) return slowRefresh.promise;
              return makeSummary(currentPreset, currentPreset === "unlimited" ? undefined : 1024 ** 3);
            },
            pruneCvmfsDiskCache: async () => ({ evictedCount: 0, evictedBytes: 0, remainingBytes: 0 }),
          }) as never,
        loadCacheModule: async () => ({
          setCvmfsBudgetPreset(preset: CacheBudgetPreset) {
            if (failNextSet) throw new Error("QuotaExceeded");
            currentPreset = preset;
          },
        }),
        loadWorkspaceUsageModule: async () =>
          ({
            inspectWorkspaceUsage: () => ({
              totalFiles: 0,
              totalBytes: 0,
              truncated: false,
              entries: [],
              mountedFolders: [],
            }),
          }) as never,
      });

      // Kick off slow refresh #1 while dropdown is "auto".
      const refresh1 = panel.refreshStoragePopover();
      // User changes budget to "unlimited" while refresh #1 is still in flight.
      ui.cvmfsBudget.value = "unlimited";
      ui.cvmfsBudget.dispatch("change");
      // Wait for budget mutation + forced refresh #2 to settle.
      await new Promise((r) => setTimeout(r, 20));
      // Now resolve stale refresh #1 with old "auto" preset.
      slowRefresh.resolve(makeSummary("auto", 1024 ** 3));
      await refresh1;

      assert.equal(ui.cvmfsBudget.value, "unlimited", "stale refresh must not overwrite newer budget select");
      assert.ok(ui.storageSummary.textContent.includes("budget: unlimited"));

      // Next change fails -> must roll back dropdown to "unlimited" and display error note.
      failNextSet = true;
      ui.cvmfsBudget.value = "1g";
      ui.cvmfsBudget.dispatch("change");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(ui.cvmfsBudget.value, "unlimited", "failed budget write must roll back select");
      assert.ok(ui.storageNote.textContent.includes("Could not save budget: QuotaExceeded"));
    } finally {
      ui.dom.restore();
    }
  });

  it("disables main + saved-row cancel during verifying, re-enables on fallback download, and reflects unverified & remote saves", async () => {
    const ui = setupStorageDom();
    try {
      const build = "niimath_1.0_arm64_20250101";
      let selectedBuild: string | undefined = build;
      const lib = makeFakeArchiveLibrary([
        {
          build,
          complete: false,
          enabled: false,
          corrupt: false,
          phase: "unverified",
          bytesOnDisk: 1024,
          expectedBytes: 1024,
          etag: '"e1"',
          url: "https://example.test/niimath.simg",
        },
      ]);

      const panel = mountStorageAndDiagnosticsPanel({
        workspace: {} as Workspace,
        opfs: fakeOpfs,
        getArchiveLibrary: async () => lib as unknown as ArchiveLibrary,
        peekArchiveLibrary: () => lib as unknown as ArchiveLibrary,
        getRuntime: () => undefined,
        getActiveDiskCache: () => undefined,
        getSelectedBuild: () => selectedBuild,
        isJobRunning: () => false,
        closeTabsUnderPath: () => {},
        refreshWorkspace: async () => {},
        errorText: (e) => (e instanceof Error ? e.message : String(e)),
        loadStorageSummaryModule: async () =>
          ({
            getStorageSummary: async () => makeSummary("auto", 1024 ** 3),
          }) as never,
        loadWorkspaceUsageModule: async () =>
          ({
            inspectWorkspaceUsage: () => ({
              totalFiles: 0,
              totalBytes: 0,
              truncated: false,
              entries: [],
              mountedFolders: [],
            }),
          }) as never,
      });

      ui.storageMenu.open = true;
      await panel.refreshStoragePopover(true);

      // Unverified row should display "Verify" button and "downloaded · verification pending".
      const buttons = ui.savedList.querySelectorAll("button");
      assert.equal(buttons.length, 2);
      const [rowActionBtn, rowDeleteBtn] = buttons;
      assert.equal(rowActionBtn!.textContent, "Verify");
      assert.ok(ui.savedList.textContent.includes("downloaded · verification pending"));

      // Transition to verifying -> both main button and row button disable and show "Verifying…".
      lib.emit({ build, done: 1024, total: 1024, state: "verifying" });
      assert.equal(ui.saveArchiveBtn.disabled, true);
      assert.equal(ui.saveArchiveBtn.textContent, "Verifying…");
      assert.equal(rowActionBtn!.disabled, true);
      assert.equal(rowActionBtn!.textContent, "Verifying…");
      assert.equal(rowDeleteBtn!.disabled, true);

      // Clicking row button while verifying must NOT call cancelSave.
      rowActionBtn!.dispatch("click");
      assert.deepEqual(lib.cancels, []);

      // Mirror fallback to downloading -> both buttons re-enable as Cancel.
      lib.emit({ build, done: 100, total: 1024, state: "downloading" });
      assert.equal(ui.saveArchiveBtn.disabled, false);
      assert.equal(ui.saveArchiveBtn.textContent, "Cancel save");
      assert.equal(rowActionBtn!.disabled, false);
      assert.equal(rowActionBtn!.textContent, "Cancel");

      // Even with no build selected, row button tracks verifying state.
      selectedBuild = undefined;
      lib.emit({ build, done: 1024, total: 1024, state: "verifying" });
      assert.equal(rowActionBtn!.disabled, true);
      assert.equal(rowActionBtn!.textContent, "Verifying…");

      // Finish local save, then simulate a remote tab saving the build.
      selectedBuild = build;
      lib.emit({ build, done: 1024, total: 1024, state: "cancelled" });
      await new Promise((r) => setTimeout(r, 15));

      lib.emit({ build, done: 512, total: 1024, state: "downloading", remote: true });
      assert.equal(ui.saveArchiveBtn.disabled, true);
      assert.equal(ui.saveArchiveBtn.textContent, "Saving in other tab…");
      assert.ok(ui.saveArchiveProgress.textContent.includes("50%"));
      const refreshedBtns = ui.savedList.querySelectorAll("button");
      assert.equal(refreshedBtns[0]!.textContent, "Saving in other tab…");
      assert.equal(refreshedBtns[0]!.disabled, true);
      assert.equal(refreshedBtns[1]!.disabled, true);
    } finally {
      ui.dom.restore();
    }
  });
});
