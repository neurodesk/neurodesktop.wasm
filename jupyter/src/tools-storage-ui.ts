import type { JupyterFrontEnd } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import {
  errorMessage,
  getBridge,
  type BridgeArchiveSaveProgress,
  type BridgeCacheBudgetPreset,
  type BridgeContainerSourceMode,
  type BridgeSavedArchive,
  type BridgeStorageSummary,
  type BridgeWorkspaceUsageSummary,
} from "./bridge.ts";

export const TOOLS_BTN_CSS =
  "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";

export function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface ToolsStorageContext {
  app: JupyterFrontEnd;
  persistCb: HTMLInputElement;
  budgetSelect: HTMLSelectElement;
  sourceSelect: HTMLSelectElement;
  storageStatsEl: HTMLDivElement;
  workspaceUsageEl: HTMLDivElement;
  savedArchivesEl: HTMLDivElement;
  getSavedArchives: () => BridgeSavedArchive[];
  setSavedArchives: (next: BridgeSavedArchive[]) => void;
  activeArchiveSaves: Map<string, BridgeArchiveSaveProgress>;
  updateReadonlyBanner: (isReadonly: boolean, writerLockAvailable: boolean) => void;
  renderCatalogList: () => void;
}

export function renderStorageSummary(
  ctx: ToolsStorageContext,
  info: BridgeStorageSummary,
  note?: string,
): void {
  ctx.persistCb.checked = info.persistEnabled;
  ctx.persistCb.disabled = !info.opfsSupported;
  ctx.updateReadonlyBanner(info.opfsState === "readonly", Boolean(info.writerLockAvailable));
  ctx.budgetSelect.value = info.cvmfsBudgetPreset;
  ctx.sourceSelect.value = info.containerSource;
  const durability = info.storagePersisted === undefined
    ? ""
    : info.storagePersisted
      ? " (durable)"
      : " (best-effort)";
  const stateTag = info.opfsState === "writing"
    ? " · saving"
    : info.opfsState === "readonly"
      ? " · not saving in this tab"
      : info.opfsState === "error"
        ? " · error"
        : "";
  const budgetText = info.cvmfsBudgetBytes !== undefined
    ? `budget: ${formatStorageBytes(info.cvmfsBudgetBytes)}`
    : "budget: unlimited";
  const mlSizeText = info.mlCacheError
    ? `unavailable (${info.mlCacheError})`
    : info.mlCacheEntries === 0
      ? "0 cached file(s)"
      : info.mlCacheUnknownSizeEntries > 0
        ? `${info.mlCacheEntries} file(s) · ~${formatStorageBytes(info.mlCacheBytes)} (+${info.mlCacheUnknownSizeEntries} unknown size)`
        : `${info.mlCacheEntries} file(s) · ${formatStorageBytes(info.mlCacheBytes)}`;
  const pyEntries = info.pyodideCacheEntries ?? 0;
  const pyBytes = info.pyodideCacheBytes ?? 0;
  const pyUnknown = info.pyodideCacheUnknownSizeEntries ?? 0;
  const pySizeText = info.pyodideCacheError
    ? `unavailable (${info.pyodideCacheError})`
    : pyEntries === 0
      ? "not cached yet (loads on first Python run)"
      : pyUnknown > 0
        ? `${pyEntries} file(s) · ~${formatStorageBytes(pyBytes)} (+${pyUnknown} unknown size)`
        : `${pyEntries} file(s) · ${formatStorageBytes(pyBytes)}`;
  const lines = [
    `OPFS /data: ${info.opfsFiles} file(s) · ${formatStorageBytes(info.opfsBytes)}${stateTag}${durability}`,
    `CVMFS cache: ${info.cvmfsObjects} object(s) · ${formatStorageBytes(info.cvmfsBytes)} (${budgetText})`,
    `Archive ranges: ${info.archiveRangeEntries} cached block(s)`,
    `Pyodide runtime: ${pySizeText}`,
    `ML models (lmLite): ${mlSizeText}`,
  ];
  if (info.usageBytes !== undefined && info.quotaBytes !== undefined) {
    lines.push(`Browser quota: ${formatStorageBytes(info.usageBytes)} / ${formatStorageBytes(info.quotaBytes)}`);
  }
  if (note) {
    lines.push(note);
  }
  if (info.lastError) {
    lines.push(`Warning: ${info.lastError}`);
  }
  ctx.storageStatsEl.textContent = lines.join("\n");
}

export function renderWorkspaceUsageList(
  ctx: ToolsStorageContext,
  usage: BridgeWorkspaceUsageSummary,
  refreshStorage: (note?: string) => Promise<void>,
): void {
  ctx.workspaceUsageEl.replaceChildren();
  if (!usage.entries.length && !usage.mountedFolders.length) {
    const empty = document.createElement("div");
    empty.style.color = "var(--jp-ui-font-color2)";
    empty.textContent = "No files in /data yet.";
    ctx.workspaceUsageEl.append(empty);
    return;
  }
  const header = document.createElement("div");
  header.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
  header.textContent =
    `In-memory /data: ${usage.totalFiles} file(s) · ${formatStorageBytes(usage.totalBytes)}${usage.truncated ? " (truncated scan)" : ""}`;
  ctx.workspaceUsageEl.append(header);

  for (const entry of usage.entries.slice(0, 12)) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;";
    const left = document.createElement("span");
    left.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;";
    left.title = entry.reason ? `${entry.path} — ${entry.reason}` : entry.path;
    left.textContent = `${entry.isDir ? "📁" : "📄"} ${entry.path} (${formatStorageBytes(entry.bytes)})`;

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.textContent = "Delete";
    delBtn.style.cssText = TOOLS_BTN_CSS;
    delBtn.disabled = !entry.deletable;
    if (entry.reason) delBtn.title = entry.reason;
    delBtn.addEventListener("click", () => {
      void (async () => {
        const confirm = await showDialog({
          title: "Delete from /data?",
          body: `Permanently delete /data/${entry.path} (${formatStorageBytes(entry.bytes)}, ${entry.fileCount} file(s))?`,
          buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Delete" })],
        });
        if (!confirm.button.accept) return;
        try {
          const res = await getBridge().deleteWorkspaceEntry(entry.path, entry.bytes, entry.mtimeMs);
          await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
          await refreshStorage(`Deleted /data/${res.path} (${formatStorageBytes(res.freedBytes)}).`);
        } catch (err) {
          void showErrorMessage("Delete Failed", errorMessage(err));
          await refreshStorage();
        }
      })();
    });
    row.append(left, delBtn);
    ctx.workspaceUsageEl.append(row);
  }

  for (const mount of usage.mountedFolders) {
    const row = document.createElement("div");
    row.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";
    row.textContent = `🔗 /data/${mount} (mounted host folder — never deleted here)`;
    ctx.workspaceUsageEl.append(row);
  }
}

export function renderSavedArchivesList(
  ctx: ToolsStorageContext,
  saveArchiveBuild: (build: string) => Promise<void>,
  removeArchiveBuild: (build: string) => Promise<void>,
): void {
  ctx.savedArchivesEl.replaceChildren();
  const saved = ctx.getSavedArchives();
  if (!saved.length) {
    const empty = document.createElement("div");
    empty.style.cssText = "color:var(--jp-ui-font-color2);";
    empty.textContent = "No locally saved .simg images.";
    ctx.savedArchivesEl.append(empty);
    return;
  }
  const canDelete = getBridge().canDeleteArchives();
  for (const entry of saved) {
    const row = document.createElement("div");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:6px;padding:3px 4px;border:1px solid var(--jp-border-color2);border-radius:4px;";

    const info = document.createElement("div");
    info.style.cssText = "min-width:0;overflow-wrap:anywhere;";
    const name = document.createElement("code");
    name.textContent = entry.build;
    const meta = document.createElement("span");
    meta.style.cssText = "display:block;font-size:10px;color:var(--jp-ui-font-color2);";
    const activeProg = ctx.activeArchiveSaves.get(entry.build);
    if (activeProg && (activeProg.state === "starting" || activeProg.state === "downloading" || activeProg.state === "verifying")) {
      const pct = activeProg.total > 0 ? ` (${Math.min(100, Math.round((activeProg.done / activeProg.total) * 100))}%)` : "";
      meta.textContent =
        activeProg.state === "verifying"
          ? "verifying…"
          : activeProg.total > 0
            ? `saving ${formatStorageBytes(activeProg.done)} / ${formatStorageBytes(activeProg.total)}${pct}`
            : "starting…";
    } else if (entry.corrupt) {
      meta.textContent = `corrupt (${formatStorageBytes(entry.bytesOnDisk)})${entry.error ? ` · ${entry.error}` : ""}`;
    } else if (entry.complete) {
      meta.textContent = `saved locally · ${formatStorageBytes(entry.bytesOnDisk)}`;
    } else if (entry.phase === "unverified") {
      meta.textContent = `downloaded · verification pending (${formatStorageBytes(entry.bytesOnDisk)})`;
    } else {
      meta.textContent = `partial · ${formatStorageBytes(entry.bytesOnDisk)}${entry.expectedBytes > 0 ? ` / ${formatStorageBytes(entry.expectedBytes)}` : ""}`;
    }
    info.append(name, meta);

    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:4px;flex-shrink:0;";
    const isSaving = ctx.activeArchiveSaves.has(entry.build);
    if (!entry.complete && !entry.corrupt) {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.style.cssText = TOOLS_BTN_CSS;
      const verifying = activeProg?.state === "verifying";
      resumeBtn.disabled = verifying;
      resumeBtn.textContent = verifying ? "Verifying…" : isSaving ? "Cancel" : entry.phase === "unverified" ? "Verify" : "Resume";
      resumeBtn.addEventListener("click", () => {
        if (ctx.activeArchiveSaves.has(entry.build)) {
          getBridge().cancelArchiveSave(entry.build);
        } else {
          void saveArchiveBuild(entry.build);
        }
      });
      btns.append(resumeBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.style.cssText = TOOLS_BTN_CSS;
    delBtn.textContent = "Delete";
    delBtn.disabled = !canDelete || isSaving;
    if (!canDelete) delBtn.title = "Deletion requires Web Locks support.";
    delBtn.addEventListener("click", () => void removeArchiveBuild(entry.build));
    btns.append(delBtn);

    row.append(info, btns);
    ctx.savedArchivesEl.append(row);
  }
}

export async function runSaveArchiveBuild(
  ctx: ToolsStorageContext,
  build: string,
  refreshStorage: (note?: string) => Promise<void>,
  rerenderArchives: () => void,
): Promise<void> {
  if (ctx.activeArchiveSaves.has(build)) {
    getBridge().cancelArchiveSave(build);
    return;
  }
  ctx.activeArchiveSaves.set(build, { build, done: 0, total: 0, state: "starting" });
  ctx.renderCatalogList();
  rerenderArchives();
  try {
    const res = await getBridge().saveArchive(build, (ev) => {
      ctx.activeArchiveSaves.set(build, ev);
      ctx.renderCatalogList();
      rerenderArchives();
    });
    ctx.activeArchiveSaves.delete(build);
    await refreshStorage(`Saved ${res.build} locally (${formatStorageBytes(res.size)}). Used on next prepare.`);
  } catch (err) {
    ctx.activeArchiveSaves.delete(build);
    const msg = errorMessage(err);
    if (/abort|cancel/i.test(msg)) {
      const saved = await getBridge().listSavedArchives().catch(() => []);
      const entry = saved.find((s) => s.build === build);
      const note =
        entry?.phase === "unverified"
          ? `Cancelled verifying ${build}. Download is complete — verification resumes without re-downloading.`
          : entry?.phase === "partial-resumable"
            ? `Cancelled saving ${build}. Partial download can be resumed.`
            : `Cancelled saving ${build}.`;
      await refreshStorage(note);
    } else {
      void showErrorMessage("Save Archive Error", msg);
      await refreshStorage();
    }
  } finally {
    ctx.renderCatalogList();
    rerenderArchives();
  }
}

export async function runRemoveArchiveBuild(
  ctx: ToolsStorageContext,
  build: string,
  refreshStorage: (note?: string) => Promise<void>,
): Promise<void> {
  const res = await showDialog({
    title: `Delete saved image ${build}?`,
    body: "This removes the locally saved .simg container image from browser OPFS. Your /data files are unaffected.",
    buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Delete Image" })],
  });
  if (!res.button.accept) return;
  try {
    const removed = await getBridge().removeArchive(build);
    if (!removed.ok) {
      void showErrorMessage("Cannot Delete Saved Image", removed.error);
    }
    await refreshStorage(removed.ok ? `Deleted saved image ${build}.` : removed.error);
    ctx.renderCatalogList();
  } catch (err) {
    void showErrorMessage("Delete Archive Error", errorMessage(err));
  }
}

export async function runRefreshStorage(
  ctx: ToolsStorageContext,
  note: string | undefined,
  saveArchiveBuild: (build: string) => Promise<void>,
  removeArchiveBuild: (build: string) => Promise<void>,
): Promise<void> {
  try {
    const [info, saved, usage] = await Promise.all([
      getBridge().storageInfo(),
      getBridge().listSavedArchives().catch(() => [] as BridgeSavedArchive[]),
      getBridge().workspaceUsage().catch(() => undefined),
    ]);
    ctx.setSavedArchives(saved);
    renderStorageSummary(ctx, info, note);
    if (usage) {
      renderWorkspaceUsageList(ctx, usage, (nextNote) =>
        runRefreshStorage(ctx, nextNote, saveArchiveBuild, removeArchiveBuild),
      );
    }
    renderSavedArchivesList(ctx, saveArchiveBuild, removeArchiveBuild);
  } catch (err) {
    ctx.storageStatsEl.textContent = errorMessage(err);
  }
}

export async function runTogglePersist(
  ctx: ToolsStorageContext,
  refreshStorage: (note?: string) => Promise<void>,
): Promise<void> {
  ctx.persistCb.disabled = true;
  try {
    const info = await getBridge().setPersistData(ctx.persistCb.checked);
    renderStorageSummary(ctx, info);
  } catch (err) {
    void showErrorMessage("Persistence Error", errorMessage(err));
    await refreshStorage();
  } finally {
    ctx.persistCb.disabled = false;
  }
}

export async function runChangeBudget(
  ctx: ToolsStorageContext,
  refreshStorage: (note?: string) => Promise<void>,
): Promise<void> {
  const preset = ctx.budgetSelect.value as BridgeCacheBudgetPreset;
  ctx.budgetSelect.disabled = true;
  try {
    const res = await getBridge().setCvmfsBudget(preset);
    renderStorageSummary(ctx, res.summary, res.pruneNote);
  } catch (err) {
    void showErrorMessage("CVMFS Budget Error", errorMessage(err));
    await refreshStorage();
  } finally {
    ctx.budgetSelect.disabled = false;
  }
}

export async function runChangeSource(
  ctx: ToolsStorageContext,
  refreshStorage: (note?: string) => Promise<void>,
): Promise<void> {
  const mode = ctx.sourceSelect.value as BridgeContainerSourceMode;
  ctx.sourceSelect.disabled = true;
  try {
    const info = await getBridge().setContainerSource(mode);
    renderStorageSummary(
      ctx,
      info,
      mode === "auto"
        ? "Container source: stream .simg → CVMFS (applies to newly prepared builds)."
        : "Container source: signed CVMFS (applies to newly prepared builds).",
    );
  } catch (err) {
    void showErrorMessage("Container Source Error", errorMessage(err));
    await refreshStorage();
  } finally {
    ctx.sourceSelect.disabled = false;
  }
}

export async function runClearArchiveRanges(ctx: ToolsStorageContext): Promise<void> {
  try {
    const info = await getBridge().clearArchiveRanges();
    renderStorageSummary(ctx, info, "Cleared cached .simg archive ranges.");
  } catch (err) {
    void showErrorMessage("Clear Archive Ranges Failed", errorMessage(err));
  }
}

export async function runClearMlCache(ctx: ToolsStorageContext): Promise<void> {
  try {
    const info = await getBridge().clearMlCache();
    renderStorageSummary(ctx, info, "Cleared cached lmLite / Transformers.js models. Restart any running Pyodide kernel to free in-memory models.");
  } catch (err) {
    void showErrorMessage("Clear ML Cache Failed", errorMessage(err));
  }
}

export async function runClearPyodideCache(ctx: ToolsStorageContext): Promise<void> {
  try {
    const info = await getBridge().clearPyodideCache();
    renderStorageSummary(ctx, info, "Cleared cached Pyodide runtime files. Next Python (Pyodide) start will re-download from CDN.");
  } catch (err) {
    void showErrorMessage("Clear Pyodide Cache Failed", errorMessage(err));
  }
}

export async function runPruneCvmfs(ctx: ToolsStorageContext): Promise<void> {
  try {
    const res = await getBridge().pruneCvmfsCache();
    const note = res.evictedCount > 0
      ? `Pruned ${res.evictedCount} object(s) (${formatStorageBytes(res.evictedBytes)}).`
      : "CVMFS cache is already within budget.";
    renderStorageSummary(ctx, res.summary, note);
  } catch (err) {
    void showErrorMessage("Prune CVMFS Cache Failed", errorMessage(err));
  }
}

export async function runClearCvmfs(ctx: ToolsStorageContext): Promise<void> {
  const confirm = await showDialog({
    title: "Clear CVMFS Disk Cache?",
    body: "Cached Neurodesk container objects will be deleted and re-downloaded on next use. Your /data files are unaffected.",
    buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Clear Cache" })],
  });
  if (!confirm.button.accept) return;
  try {
    const info = await getBridge().clearCvmfsCache();
    renderStorageSummary(ctx, info);
  } catch (err) {
    void showErrorMessage("Clear CVMFS Cache Failed", errorMessage(err));
  }
}

export async function runClearOpfs(ctx: ToolsStorageContext): Promise<void> {
  const confirm = await showDialog({
    title: "Clear Persisted OPFS Data?",
    body: "Delete all persisted /data files from browser OPFS storage? Currently open in-memory files stay until reload.",
    buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Clear OPFS" })],
  });
  if (!confirm.button.accept) return;
  try {
    const info = await getBridge().clearOpfsData();
    renderStorageSummary(ctx, info);
  } catch (err) {
    void showErrorMessage("Clear OPFS Failed", errorMessage(err));
  }
}
