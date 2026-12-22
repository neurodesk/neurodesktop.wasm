import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge } from "./bridge.ts";
import {
  buildQcReportHtmlFromTsv,
  escapeSpreadsheetTsvField,
  escapeTsvField,
  unescapeSpreadsheetTsvField,
} from "./qc-report.ts";
import { CMD_OPEN_QC_GALLERY } from "./command-ids.ts";
import { hasUnsavedQcDrafts } from "./qc-drafts.ts";

export {
  buildQcReportHtmlFromTsv,
  CMD_OPEN_QC_GALLERY,
  escapeSpreadsheetTsvField,
  escapeTsvField,
  hasUnsavedQcDrafts,
  unescapeSpreadsheetTsvField,
};
import {
  renderNiftiMosaicFromWorkspace,
  renderPairComparisonFromWorkspace,
  type PairComparisonResult,
} from "./nifti-slices.ts";
import {
  parseBidsEntityMeta,
  type DraftRecord,
  type OverlayDisplayMode,
  type QcEntry,
  type QcRating,
} from "./qc-entries.ts";
import { isQcEntryStale, loadExistingQcRatings, scanWorkspaceQcEntries } from "./qc-scan.ts";
import { buildQcCard, renderPairComparisonResult } from "./qc-card-ui.ts";
import { copyQcWarnFailPaths, exportQcHtmlReport, exportQcTsv, type QcExportContext } from "./qc-export-actions.ts";

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:4px 11px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;";
const FIELD_CSS =
  "padding:4px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return true;
  return target.isContentEditable;
}

export class QcGalleryWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _exportBtn: HTMLButtonElement;
  private readonly _exportHtmlBtn: HTMLButtonElement;
  private readonly _rootInput: HTMLInputElement;
  private readonly _filterInput: HTMLInputElement;
  private readonly _ratingFilter: HTMLSelectElement;
  private readonly _subFilter: HTMLSelectElement;
  private readonly _sesFilter: HTMLSelectElement;
  private readonly _taskFilter: HTMLSelectElement;
  private readonly _runFilter: HTMLSelectElement;
  private readonly _suffixFilter: HTMLSelectElement;
  private readonly _overlayModeSelect: HTMLSelectElement;
  private readonly _compareASelect: HTMLSelectElement;
  private readonly _compareBSelect: HTMLSelectElement;
  private readonly _compareBtn: HTMLButtonElement;
  private readonly _comparePanel: HTMLDivElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _gridEl: HTMLDivElement;
  private _entries: QcEntry[] = [];
  private _activePath: string | undefined;
  private _overlayMode: OverlayDisplayMode = "both";
  private _compareGen = 0;
  private _scanning = false;
  private _scanGen = 0;
  private _tsvPath = "qc_ratings.tsv";
  private _lastLoadedTsvMtime?: number;
  private _unsavedCount = 0;
  private _draftRevision = 0;
  private readonly _sessionId = Math.random().toString(36).slice(2, 10);
  private readonly _onKeyDown: (ev: KeyboardEvent) => void;

  constructor(app: JupyterFrontEnd, initialRoot = "") {
    super();
    this._app = app;
    this.addClass("nd-qc-gallery");
    this.node.tabIndex = 0;
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;outline:none;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const top = document.createElement("div");
    top.style.cssText =
      "padding:12px 16px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:8px;";

    const headRow = document.createElement("div");
    headRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;";
    const title = document.createElement("h2");
    title.style.cssText = "margin:0;font-size:16px;";
    title.textContent = "Neuroimaging QC Slice Mosaic Gallery";

    const exportBtns = document.createElement("div");
    exportBtns.style.cssText = "display:flex;gap:6px;align-items:center;";

    this._exportBtn = document.createElement("button");
    this._exportBtn.type = "button";
    this._exportBtn.textContent = "Export qc_ratings.tsv";
    this._exportBtn.style.cssText = PRIMARY_CSS;
    this._exportBtn.addEventListener("click", () => void this._exportTsv());

    this._exportHtmlBtn = document.createElement("button");
    this._exportHtmlBtn.type = "button";
    this._exportHtmlBtn.textContent = "Export HTML Report";
    this._exportHtmlBtn.title = "Export a self-contained script-free qc_report.html into /data";
    this._exportHtmlBtn.style.cssText = BTN_CSS;
    this._exportHtmlBtn.addEventListener("click", () => void this._exportHtmlReport());

    const copyWarnFailBtn = document.createElement("button");
    copyWarnFailBtn.type = "button";
    copyWarnFailBtn.textContent = "Copy Warn/Fail";
    copyWarnFailBtn.title = "Copy paths of all volumes rated Warn or Fail (for re-running or exclusion lists)";
    copyWarnFailBtn.setAttribute("data-testid", "nd-qc-copy-warn-fail");
    copyWarnFailBtn.style.cssText = BTN_CSS;
    copyWarnFailBtn.addEventListener("click", () => void this._copyWarnFailPaths());

    const openCohortBtn = document.createElement("button");
    openCohortBtn.type = "button";
    openCohortBtn.textContent = "Open in Cohort Summary";
    openCohortBtn.title = "Open BIDS Cohort & ROI Summary preselected to this root folder";
    openCohortBtn.setAttribute("data-testid", "nd-qc-open-cohort");
    openCohortBtn.style.cssText = BTN_CSS;
    openCohortBtn.addEventListener("click", () => {
      const root = this._rootInput.value.trim().replace(/^\/+|\/+$/g, "");
      void this._app.commands.execute("neurodesk:open-cohort-workbench", { root });
    });

    exportBtns.append(this._exportBtn, this._exportHtmlBtn, copyWarnFailBtn, openCohortBtn);
    headRow.append(title, exportBtns);

    const controls = document.createElement("div");
    controls.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:6px;";

    this._rootInput = document.createElement("input");
    this._rootInput.type = "text";
    this._rootInput.placeholder = "Folder in /data (empty = all)";
    this._rootInput.value = initialRoot;
    this._rootInput.style.cssText = `${FIELD_CSS}width:180px;`;

    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.textContent = "Scan NIfTI";
    scanBtn.style.cssText = BTN_CSS;
    scanBtn.addEventListener("click", () => void this._scan());

    this._filterInput = document.createElement("input");
    this._filterInput.type = "search";
    this._filterInput.placeholder = "Filter filename / subject…";
    this._filterInput.style.cssText = `${FIELD_CSS}width:170px;`;
    this._filterInput.addEventListener("input", () => this._renderGrid());

    this._ratingFilter = document.createElement("select");
    this._ratingFilter.setAttribute("aria-label", "Filter by QC rating");
    this._ratingFilter.style.cssText = FIELD_CSS;
    for (const [val, lbl] of [
      ["all", "All ratings"],
      ["unrated", "Unrated"],
      ["pass", "Pass"],
      ["warn", "Warn"],
      ["fail", "Fail"],
    ] as const) {
      this._ratingFilter.append(new Option(lbl, val));
    }
    this._ratingFilter.addEventListener("change", () => this._renderGrid());

    this._overlayModeSelect = document.createElement("select");
    this._overlayModeSelect.setAttribute("aria-label", "Overlay mask rendering mode");
    this._overlayModeSelect.title = "Mask overlay display mode (requires matching voxel-to-world affine)";
    this._overlayModeSelect.style.cssText = FIELD_CSS;
    for (const [val, lbl] of [
      ["both", "Overlay: Tint + Contour"],
      ["contour", "Overlay: Contour (1px)"],
      ["tint", "Overlay: Tint"],
      ["off", "Overlay: Off"],
    ] as const) {
      this._overlayModeSelect.append(new Option(lbl, val));
    }
    this._overlayModeSelect.addEventListener("change", () => {
      this._overlayMode = this._overlayModeSelect.value as OverlayDisplayMode;
      this._renderGrid();
    });

    const shortcutHint = document.createElement("span");
    shortcutHint.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);margin-left:auto;";
    shortcutHint.textContent = "Keys: j/k nav · 1 Pass · 2 Warn · 3 Fail · 0 Clear";

    controls.append(this._rootInput, scanBtn, this._filterInput, this._ratingFilter, this._overlayModeSelect, shortcutHint);

    // BIDS entity filters + Side-by-Side Before/After Comparison bar
    const entityRow = document.createElement("div");
    entityRow.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;gap:6px;";

    const makeEntitySelect = (aria: string, placeholder: string): HTMLSelectElement => {
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", aria);
      sel.style.cssText = `${FIELD_CSS}font-size:11px;`;
      sel.append(new Option(placeholder, ""));
      sel.addEventListener("change", () => this._renderGrid());
      return sel;
    };
    this._subFilter = makeEntitySelect("Filter by BIDS subject", "All subjects");
    this._sesFilter = makeEntitySelect("Filter by BIDS session", "All sessions");
    this._taskFilter = makeEntitySelect("Filter by BIDS task", "All tasks");
    this._runFilter = makeEntitySelect("Filter by BIDS run", "All runs");
    this._suffixFilter = makeEntitySelect("Filter by BIDS suffix", "All suffixes");

    this._compareASelect = document.createElement("select");
    this._compareASelect.setAttribute("aria-label", "Compare volume A (before)");
    this._compareASelect.style.cssText = `${FIELD_CSS}font-size:11px;max-width:170px;`;
    this._compareASelect.append(new Option("Compare A…", ""));

    this._compareBSelect = document.createElement("select");
    this._compareBSelect.setAttribute("aria-label", "Compare volume B (after)");
    this._compareBSelect.style.cssText = `${FIELD_CSS}font-size:11px;max-width:170px;`;
    this._compareBSelect.append(new Option("Compare B…", ""));

    this._compareBtn = document.createElement("button");
    this._compareBtn.type = "button";
    this._compareBtn.textContent = "Compare A vs B";
    this._compareBtn.style.cssText = BTN_CSS;
    this._compareBtn.addEventListener("click", () => void this._runComparison());

    entityRow.append(
      this._subFilter,
      this._sesFilter,
      this._taskFilter,
      this._runFilter,
      this._suffixFilter,
      this._compareASelect,
      this._compareBSelect,
      this._compareBtn,
    );

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Scanning /data for NIfTI-1/2 volumes…";

    this._comparePanel = document.createElement("div");
    this._comparePanel.className = "nd-qc-compare-panel";
    this._comparePanel.hidden = true;
    this._comparePanel.style.cssText =
      "padding:10px 16px;border-bottom:1px solid var(--jp-border-color2);background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:8px;";

    top.append(headRow, controls, entityRow, this._statusEl);

    this._gridEl = document.createElement("div");
    this._gridEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:14px 16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px;align-content:start;";

    this.node.append(top, this._comparePanel, this._gridEl);

    this._onKeyDown = (ev: KeyboardEvent) => this._handleKeyDown(ev);
    this.node.addEventListener("keydown", this._onKeyDown);

    void this._scan();
  }

  override dispose(): void {
    this._scanGen++;
    this._compareGen++;
    this.node.removeEventListener("keydown", this._onKeyDown);
    super.dispose();
  }

  private _draftKey(): string {
    return `neurodesk.qc.draft:${this._tsvPath}`;
  }

  private _saveDraft(): void {
    let dirtyEntries = 0;
    try {
      const payload: Record<string, DraftRecord> = {};
      for (const e of this._entries) {
        if (e.draftEditedAt !== undefined) {
          dirtyEntries++;
          payload[e.path] = {
            rating: e.rating,
            note: e.note,
            ratedFingerprint: e.ratedFingerprint,
            ratedOverlayPath: e.ratedOverlayPath,
            ratedOverlayFingerprint: e.ratedOverlayFingerprint,
            ratedSize: e.ratedSize,
            ratedMtimeMs: e.ratedMtimeMs,
            updatedAt: e.updatedAt,
            draftEditedAt: e.draftEditedAt,
            editToken: e.draftEditToken,
            baseTsvMtime: e.draftBaseTsvMtime,
          };
        }
      }
      if (dirtyEntries > 0) {
        localStorage.setItem(this._draftKey(), JSON.stringify(payload));
      } else {
        localStorage.removeItem(this._draftKey());
      }
    } catch {}
    this._unsavedCount = dirtyEntries;
    this._exportBtn.textContent =
      this._unsavedCount > 0 ? `Export qc_ratings.tsv (${this._unsavedCount} unsaved)` : "Export qc_ratings.tsv";
  }

  private _loadDraft(): Map<string, DraftRecord> {
    const out = new Map<string, DraftRecord>();
    try {
      const raw = localStorage.getItem(this._draftKey());
      if (!raw) return out;
      const parsed = JSON.parse(raw) as Record<string, DraftRecord>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === "object") out.set(k, v);
        }
      }
    } catch {}
    return out;
  }

  private _reconcileInMemoryDrafts(
    exportedTokens: Map<string, string | undefined>,
    committedTsvMtime: number,
  ): void {
    let dirtyEntries = 0;
    for (const e of this._entries) {
      if (e.draftEditedAt === undefined) continue;
      if (exportedTokens.has(e.path) && e.draftEditToken === exportedTokens.get(e.path)) {
        e.draftEditedAt = undefined;
        e.draftEditToken = undefined;
        e.draftBaseTsvMtime = undefined;
      } else {
        e.draftBaseTsvMtime = committedTsvMtime;
        dirtyEntries++;
      }
    }
    this._unsavedCount = dirtyEntries;
    this._exportBtn.textContent =
      this._unsavedCount > 0 ? `Export qc_ratings.tsv (${this._unsavedCount} unsaved)` : "Export qc_ratings.tsv";
  }

  private _populateEntityAndCompareControls(): void {
    const subs = new Set<string>();
    const sess = new Set<string>();
    const tasks = new Set<string>();
    const runs = new Set<string>();
    const suffixes = new Set<string>();
    for (const e of this._entries) {
      const m = parseBidsEntityMeta(e.path);
      if (m.sub) subs.add(m.sub);
      if (m.ses) sess.add(m.ses);
      if (m.task) tasks.add(m.task);
      if (m.run) runs.add(m.run);
      if (m.suffix) suffixes.add(m.suffix);
    }

    const refill = (sel: HTMLSelectElement, allLabel: string, values: Set<string>) => {
      const prev = sel.value;
      sel.replaceChildren();
      sel.append(new Option(values.size ? `${allLabel} (${values.size})` : allLabel, ""));
      for (const v of [...values].sort()) sel.append(new Option(v, v));
      sel.value = values.has(prev) ? prev : "";
      sel.hidden = values.size === 0;
    };
    refill(this._subFilter, "All subjects", subs);
    refill(this._sesFilter, "All sessions", sess);
    refill(this._taskFilter, "All tasks", tasks);
    refill(this._runFilter, "All runs", runs);
    refill(this._suffixFilter, "All suffixes", suffixes);

    const refillCompare = (sel: HTMLSelectElement, placeholder: string, defaultIdx: number) => {
      const prev = sel.value;
      sel.replaceChildren();
      sel.append(new Option(placeholder, ""));
      for (const e of this._entries) {
        sel.append(new Option(e.path, e.path));
      }
      if (prev && this._entries.some((e) => e.path === prev)) {
        sel.value = prev;
      } else if (this._entries[defaultIdx]) {
        sel.value = this._entries[defaultIdx].path;
      }
    };
    refillCompare(this._compareASelect, "Compare A…", 0);
    refillCompare(this._compareBSelect, "Compare B…", Math.min(1, this._entries.length - 1));
  }

  private _visibleEntries(): QcEntry[] {
    const q = this._filterInput.value.trim().toLowerCase();
    const rf = this._ratingFilter.value;
    const sub = this._subFilter.value;
    const ses = this._sesFilter.value;
    const task = this._taskFilter.value;
    const run = this._runFilter.value;
    const suffix = this._suffixFilter.value;
    return this._entries.filter((entry) => {
      if (q && !entry.path.toLowerCase().includes(q) && !entry.subject.toLowerCase().includes(q)) return false;
      if (rf !== "all" && entry.rating !== rf) return false;
      if (sub || ses || task || run || suffix) {
        const m = parseBidsEntityMeta(entry.path);
        if (sub && m.sub !== sub) return false;
        if (ses && m.ses !== ses) return false;
        if (task && m.task !== task) return false;
        if (run && m.run !== run) return false;
        if (suffix && m.suffix !== suffix) return false;
      }
      return true;
    });
  }

  private _applyRating(entry: QcEntry, rating: QcRating): boolean {
    // Block certifying a rating before the thumbnail/fingerprint has loaded so ratings always carry a fingerprint.
    if (rating !== "unrated" && !entry.mosaic) {
      this._statusEl.textContent = `Wait for ${entry.path} thumbnail to finish loading before rating.`;
      return false;
    }
    const visibleBefore = this._visibleEntries();
    const idxBefore = visibleBefore.findIndex((e) => e.path === entry.path);

    entry.rating = rating;
    if (rating === "unrated") {
      entry.ratedFingerprint = undefined;
      entry.ratedOverlayPath = undefined;
      entry.ratedOverlayFingerprint = undefined;
      entry.ratedSize = undefined;
      entry.ratedMtimeMs = undefined;
      entry.updatedAt = undefined;
    } else {
      entry.ratedFingerprint = entry.mosaic?.fingerprint;
      entry.ratedOverlayPath = entry.mosaic?.overlayPath;
      entry.ratedOverlayFingerprint = entry.mosaic?.overlayFingerprint;
      entry.ratedSize = entry.size;
      entry.ratedMtimeMs = entry.mtimeMs;
      entry.updatedAt = new Date().toISOString();
    }
    entry.draftEditedAt = Date.now();
    entry.draftEditToken = `${this._sessionId}:${++this._draftRevision}`;
    entry.draftBaseTsvMtime = this._lastLoadedTsvMtime;
    this._saveDraft();

    const rf = this._ratingFilter.value;
    if (rf !== "all" && entry.rating !== rf) {
      const visibleAfter = this._visibleEntries();
      const next = visibleAfter[Math.min(idxBefore, visibleAfter.length - 1)];
      this._activePath = next?.path;
      this._renderGrid();
    } else {
      this._renderCardByPath(entry.path);
    }
    return true;
  }

  private _handleKeyDown(ev: KeyboardEvent): void {
    if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (isEditableElement(ev.target)) return;

    const visible = this._visibleEntries();
    if (!visible.length) return;
    let idx = visible.findIndex((e) => e.path === this._activePath);

    if (ev.key === "j" || ev.key === "ArrowDown") {
      ev.preventDefault();
      idx = idx < 0 ? 0 : Math.min(visible.length - 1, idx + 1);
      this._setActivePath(visible[idx].path, true);
      return;
    }
    if (ev.key === "k" || ev.key === "ArrowUp") {
      ev.preventDefault();
      idx = idx < 0 ? 0 : Math.max(0, idx - 1);
      this._setActivePath(visible[idx].path, true);
      return;
    }

    const ratingByKey: Record<string, QcRating> = {
      "1": "pass",
      "2": "warn",
      "3": "fail",
      "0": "unrated",
    };
    const nextRating = ratingByKey[ev.key];
    if (nextRating !== undefined) {
      if (ev.repeat) return;
      ev.preventDefault();
      const target = idx >= 0 ? visible[idx] : visible[0];
      if (!target) return;
      this._activePath = target.path;
      this._applyRating(target, nextRating);
    }
  }

  private _setActivePath(path: string, scrollIntoView = false): void {
    const prev = this._activePath;
    this._activePath = path;
    if (prev && prev !== path) this._renderCardByPath(prev);
    this._renderCardByPath(path);
    if (scrollIntoView) {
      const el = this._gridEl.querySelector<HTMLElement>(`[data-qc-path="${CSS.escape(path)}"]`);
      el?.scrollIntoView({ block: "nearest" });
    }
  }

  private async _loadExistingRatings(
    tsvPath: string,
  ): Promise<{ ratings: Map<string, Partial<QcEntry>>; mtimeMs?: number }> {
    return loadExistingQcRatings(getBridge(), tsvPath);
  }

  private async _renderSingleEntry(entry: QcEntry, gen: number): Promise<void> {
    const isCancelled = () => gen !== this._scanGen || this.isDisposed;
    const bridge = getBridge();
    const ovEntry = entry.selectedOverlayPath
      ? this._entries.find((e) => e.path === entry.selectedOverlayPath)
      : undefined;
    entry.error = undefined;
    try {
      entry.mosaic = await renderNiftiMosaicFromWorkspace(
        bridge,
        entry.path,
        entry.size,
        isCancelled,
        ovEntry ? { path: ovEntry.path, size: ovEntry.size } : undefined,
      );
    } catch (err) {
      if (isCancelled()) return;
      entry.mosaic = undefined;
      entry.error = errorMessage(err);
    }
    if (!isCancelled()) this._renderCardByPath(entry.path);
  }

  private async _scan(): Promise<void> {
    const gen = ++this._scanGen;
    const isCancelled = () => gen !== this._scanGen || this.isDisposed;
    const bridge = getBridge();
    const root = this._rootInput.value.trim().replace(/^\/+|\/+$/g, "");
    const rawTsvPath = root ? `${root}/qc_ratings.tsv` : "qc_ratings.tsv";
    const mappedTsv = bridge.outputPathFor ? bridge.outputPathFor(rawTsvPath) : { path: rawTsvPath, redirected: false };
    const tsvPath = mappedTsv.path;
    this._tsvPath = tsvPath;
    this._scanning = true;
    this._exportBtn.disabled = true;
    this._statusEl.textContent = `Scanning /data/${root}…`;

    try {
      let { ratings: saved, mtimeMs } = await this._loadExistingRatings(tsvPath);
      if (mappedTsv.redirected && saved.size === 0 && mtimeMs === undefined) {
        const fallback = await this._loadExistingRatings(rawTsvPath);
        if (fallback.ratings.size > 0) {
          saved = fallback.ratings;
        }
      }
      if (isCancelled()) return;
      this._lastLoadedTsvMtime = mtimeMs;
      const drafts = this._loadDraft();

      const found = await scanWorkspaceQcEntries({
        bridge,
        root,
        saved,
        mtimeMs,
        drafts,
        isCancelled,
      });
      if (isCancelled()) return;

      this._entries = found;
      this._populateEntityAndCompareControls();
      this._unsavedCount = found.filter((e) => e.draftEditedAt !== undefined).length;
      this._exportBtn.textContent =
        this._unsavedCount > 0 ? `Export qc_ratings.tsv (${this._unsavedCount} unsaved)` : "Export qc_ratings.tsv";
      if (!this._activePath || !found.some((e) => e.path === this._activePath)) {
        this._activePath = found[0]?.path;
      }
      this._renderGrid();

      if (!found.length) {
        this._statusEl.textContent = `No .nii / .nii.gz volumes found under /data/${root}.`;
        return;
      }

      for (let i = 0; i < found.length; i++) {
        if (isCancelled()) return;
        const entry = found[i];
        this._statusEl.textContent = `Rendering QC mosaic ${i + 1}/${found.length}: ${entry.path}…`;
        await this._renderSingleEntry(entry, gen);
      }

      if (!isCancelled()) {
        const okCount = found.filter((e) => Boolean(e.mosaic)).length;
        this._statusEl.textContent = `Loaded ${okCount}/${found.length} NIfTI volume(s) from /data/${root}. Click a card and use j/k + 1/2/3/0 to rate.`;
      }
    } finally {
      if (!isCancelled()) {
        this._scanning = false;
        this._exportBtn.disabled = false;
      }
    }
  }

  private _isStale(entry: QcEntry): boolean {
    return isQcEntryStale(entry);
  }

  private _renderCardByPath(path: string): void {
    const existing = this._gridEl.querySelector<HTMLElement>(`[data-qc-path="${CSS.escape(path)}"]`);
    const entry = this._entries.find((e) => e.path === path);
    if (!entry || !existing) return;
    existing.replaceWith(this._buildCard(entry));
  }

  private _renderGrid(): void {
    const visible = this._visibleEntries();
    if (this._activePath && !visible.some((e) => e.path === this._activePath)) {
      this._activePath = visible[0]?.path;
    }
    this._gridEl.replaceChildren();
    for (const entry of visible) {
      this._gridEl.append(this._buildCard(entry));
    }
  }

  private _buildCard(entry: QcEntry): HTMLDivElement {
    return buildQcCard(entry, {
      app: this._app,
      hostNode: this.node,
      btnCss: BTN_CSS,
      fieldCss: FIELD_CSS,
      entries: this._entries,
      getActivePath: () => this._activePath,
      overlayMode: this._overlayMode,
      isEditableElement,
      isStale: (e) => this._isStale(e),
      setActivePath: (p) => this._setActivePath(p),
      setActivePathRaw: (p) => {
        this._activePath = p;
      },
      applyRating: (e, r) => this._applyRating(e, r),
      rerenderSingleEntry: (e) => {
        void this._renderSingleEntry(e, this._scanGen);
      },
      onNoteEdited: (e, value) => {
        e.note = value;
        e.draftEditedAt = Date.now();
        e.draftEditToken = `${this._sessionId}:${++this._draftRevision}`;
        e.draftBaseTsvMtime = this._lastLoadedTsvMtime;
        this._saveDraft();
      },
    });
  }

  private async _runComparison(): Promise<void> {
    const pathA = this._compareASelect.value;
    const pathB = this._compareBSelect.value;
    if (!pathA || !pathB) {
      this._statusEl.textContent = "Select two volumes (Compare A and Compare B) first.";
      return;
    }
    const entryA = this._entries.find((e) => e.path === pathA);
    const entryB = this._entries.find((e) => e.path === pathB);
    if (!entryA || !entryB) return;

    const gen = ++this._compareGen;
    this._compareBtn.disabled = true;
    this._comparePanel.hidden = false;
    this._comparePanel.replaceChildren();
    const loading = document.createElement("div");
    loading.style.color = "var(--jp-ui-font-color2)";
    loading.textContent = `Comparing ${pathA} vs ${pathB}…`;
    this._comparePanel.append(loading);

    try {
      const res = await renderPairComparisonFromWorkspace(
        getBridge(),
        entryA.path,
        entryA.size,
        entryB.path,
        entryB.size,
        () => gen !== this._compareGen || this.isDisposed,
      );
      if (gen !== this._compareGen || this.isDisposed) return;
      this._renderComparisonResult(res);
    } catch (err) {
      if (gen !== this._compareGen || this.isDisposed) return;
      this._comparePanel.replaceChildren();
      const errEl = document.createElement("div");
      errEl.style.color = "#ff6b6b";
      errEl.textContent = `Comparison failed: ${errorMessage(err)}`;
      this._comparePanel.append(errEl);
    } finally {
      if (!this.isDisposed) this._compareBtn.disabled = false;
    }
  }

  private _renderComparisonResult(res: PairComparisonResult): void {
    renderPairComparisonResult(this._comparePanel, res, BTN_CSS, () => {
      this._compareGen++;
      this._comparePanel.hidden = true;
      this._comparePanel.replaceChildren();
    });
  }

  private _exportCtx(): QcExportContext {
    return {
      app: this._app,
      isDisposed: () => this.isDisposed,
      isScanning: () => this._scanning,
      getScanGen: () => this._scanGen,
      getRoot: () => this._rootInput.value.trim().replace(/^\/+|\/+$/g, ""),
      getTsvPath: () => this._tsvPath,
      setTsvPath: (p) => {
        this._tsvPath = p;
      },
      getLastLoadedTsvMtime: () => this._lastLoadedTsvMtime,
      setLastLoadedTsvMtime: (m) => {
        this._lastLoadedTsvMtime = m;
      },
      getDraftKey: () => this._draftKey(),
      getEntries: () => this._entries,
      getVisibleEntries: () => this._visibleEntries(),
      getOverlayMode: () => this._overlayMode,
      reconcileInMemoryDrafts: (tokens, mtime) => this._reconcileInMemoryDrafts(tokens, mtime),
      setStatus: (text) => {
        this._statusEl.textContent = text;
      },
      exportHtmlBtn: this._exportHtmlBtn,
      exportTsvBtn: this._exportBtn,
    };
  }

  private async _exportHtmlReport(): Promise<void> {
    await exportQcHtmlReport(this._exportCtx());
  }

  private async _copyWarnFailPaths(): Promise<void> {
    await copyQcWarnFailPaths(this._entries, (text) => {
      this._statusEl.textContent = text;
    });
  }

  private async _exportTsv(): Promise<void> {
    await exportQcTsv(this._exportCtx());
  }
}
