import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget, showErrorMessage } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge } from "./bridge";
import { renderNiftiMosaicFromWorkspace, type NiftiMosaicResult } from "./nifti-slices";

export const CMD_OPEN_QC_GALLERY = "neurodesk:open-qc-gallery";

const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:4px 11px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;";
const FIELD_CSS =
  "padding:4px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

type QcRating = "unrated" | "pass" | "warn" | "fail";
type OverlayDisplayMode = "off" | "tint" | "contour" | "both";

interface QcEntry {
  path: string;
  subject: string;
  size: number;
  mtimeMs: number;
  rating: QcRating;
  note: string;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  updatedAt?: string;
  draftEditedAt?: number;
  draftEditToken?: string;
  draftBaseTsvMtime?: number;
  selectedOverlayPath?: string;
  mosaic?: NiftiMosaicResult;
  error?: string;
}

interface DraftRecord {
  rating: QcRating;
  note: string;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  updatedAt?: string;
  draftEditedAt: number;
  editToken?: string;
  baseTsvMtime?: number;
}

function reconcileDraftStorage(
  draftKey: string,
  exportedTokens: Map<string, string | undefined>,
  committedTsvMtime: number,
): void {
  try {
    const raw = localStorage.getItem(draftKey);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, DraftRecord>;
    if (!parsed || typeof parsed !== "object") return;
    const remaining: Record<string, DraftRecord> = {};
    for (const [path, rec] of Object.entries(parsed)) {
      if (!rec || typeof rec !== "object") continue;
      if (exportedTokens.has(path) && rec.editToken === exportedTokens.get(path)) {
        continue;
      }
      remaining[path] = { ...rec, baseTsvMtime: committedTsvMtime };
    }
    if (Object.keys(remaining).length > 0) {
      localStorage.setItem(draftKey, JSON.stringify(remaining));
    } else {
      localStorage.removeItem(draftKey);
    }
  } catch {}
}

function escapeTsvField(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

function unescapeTsvField(text: string): string {
  return text.replace(/\\([\\trn])/g, (_m, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    if (ch === "n") return "\n";
    return "\\";
  });
}

function inferSubject(path: string): string {
  const m = /(?:^|\/)(sub-[A-Za-z0-9]+)/.exec(path);
  return m ? m[1] : "";
}

function isMaskLikeFilename(path: string): boolean {
  const lower = path.toLowerCase();
  return /_(?:mask|probseg|dseg|brainmask)\.nii(?:\.gz)?$/.test(lower);
}

/** Extracts BIDS key-value entities (`sub-`, `ses-`, `run-`, `acq-`, `task-`, `space-`) for safe sibling matching. */
function extractBidsEntities(path: string): Map<string, string> {
  const file = path.split("/").pop() ?? path;
  const stem = file.replace(/\.nii(\.gz)?$/i, "");
  const out = new Map<string, string>();
  for (const part of stem.split("_")) {
    const dash = part.indexOf("-");
    if (dash > 0) {
      const key = part.slice(0, dash).toLowerCase();
      const val = part.slice(dash + 1);
      if (key !== "desc" && key !== "label") out.set(key, val);
    }
  }
  return out;
}

/**
 * Finds an unambiguous matching mask/derivative for `entryPath` in the same directory.
 * Never auto-picks if multiple candidates match equally.
 */
function findMatchingOverlay(entryPath: string, allEntries: QcEntry[]): string | undefined {
  if (isMaskLikeFilename(entryPath)) return undefined;
  const dir = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/")) : "";
  const baseFile = entryPath.split("/").pop() ?? entryPath;
  const baseStem = baseFile.replace(/\.nii(\.gz)?$/i, "");
  const baseEntities = extractBidsEntities(entryPath);

  const candidates = allEntries.filter((e) => {
    if (e.path === entryPath) return false;
    const eDir = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
    if (eDir !== dir) return false;
    return isMaskLikeFilename(e.path);
  });
  if (!candidates.length) return undefined;

  // 1. Direct stem prefix match (`foo.nii.gz` -> `foo_mask.nii.gz` or `foo_brain_mask.nii.gz`)
  const prefixMatches = candidates.filter((c) => {
    const cf = (c.path.split("/").pop() ?? c.path).replace(/\.nii(\.gz)?$/i, "");
    return cf.startsWith(`${baseStem}_`);
  });
  if (prefixMatches.length === 1) return prefixMatches[0].path;
  if (prefixMatches.length > 1) return undefined;

  // 2. Shared BIDS entities (every non-desc entity on base must match candidate, and vice versa)
  if (baseEntities.size > 0) {
    const entityMatches = candidates.filter((c) => {
      const ce = extractBidsEntities(c.path);
      if (ce.size === 0) return false;
      for (const [k, v] of baseEntities) {
        if (ce.get(k) !== v) return false;
      }
      for (const [k, v] of ce) {
        if (baseEntities.get(k) !== v) return false;
      }
      return true;
    });
    if (entityMatches.length === 1) return entityMatches[0].path;
  }
  return undefined;
}

function ratingColor(rating: QcRating): string {
  if (rating === "pass") return "#4cc38a";
  if (rating === "warn") return "#f5c46b";
  if (rating === "fail") return "#ff6b6b";
  return "var(--jp-ui-font-color2)";
}

/**
 * Renders the 3 orthogonal slices plus optional color-blind-safe cyan/magenta overlay
 * tint and/or display-space 1px contours onto `canvas`.
 */
function drawMosaicCanvas(
  canvas: HTMLCanvasElement,
  mosaic: NiftiMosaicResult,
  overlayMode: OverlayDisplayMode,
): void {
  const panelW = 104;
  const panelH = 104;
  const gap = 4;
  const totalW = panelW * 3 + gap * 2;
  const totalH = panelH + 16;
  canvas.width = totalW;
  canvas.height = totalH;
  canvas.style.width = "100%";
  canvas.style.height = "auto";

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, totalW, totalH);

  const tmp = document.createElement("canvas");
  const tmpCtx = tmp.getContext("2d");
  if (!tmpCtx) return;

  const ovTmp = document.createElement("canvas");
  const ovTmpCtx = ovTmp.getContext("2d");

  mosaic.planes.forEach((plane, idx) => {
    tmp.width = plane.width;
    tmp.height = plane.height;
    const imgData = tmpCtx.createImageData(plane.width, plane.height);
    imgData.data.set(plane.rgba);
    tmpCtx.putImageData(imgData, 0, 0);

    const x0 = idx * (panelW + gap);
    const scale = Math.min(panelW / Math.max(1e-6, plane.aspectW), panelH / Math.max(1e-6, plane.aspectH));
    const dw = Math.max(1, Math.round(plane.aspectW * scale));
    const dh = Math.max(1, Math.round(plane.aspectH * scale));
    const dx = x0 + Math.floor((panelW - dw) / 2);
    const dy = Math.floor((panelH - dh) / 2);

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(tmp, 0, 0, plane.width, plane.height, dx, dy, dw, dh);

    // Draw overlay tint and/or crisp 1px contours in display space using cyan/magenta (color-blind safe).
    if (overlayMode !== "off" && plane.overlayLabels && ovTmpCtx) {
      const labels = plane.overlayLabels;
      const w = plane.width;
      const h = plane.height;

      if (overlayMode === "tint" || overlayMode === "both") {
        ovTmp.width = w;
        ovTmp.height = h;
        const ovImg = ovTmpCtx.createImageData(w, h);
        const d = ovImg.data;
        for (let i = 0; i < labels.length; i++) {
          const lbl = labels[i];
          if (lbl === 0) continue;
          const off = i * 4;
          // Alternate cyan and magenta for multi-label dseg; cyan for single masks.
          if (lbl % 2 === 1) {
            d[off] = 0; d[off + 1] = 212; d[off + 2] = 255; d[off + 3] = 84;
          } else {
            d[off] = 255; d[off + 1] = 102; d[off + 2] = 204; d[off + 3] = 84;
          }
        }
        ovTmpCtx.putImageData(ovImg, 0, 0);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(ovTmp, 0, 0, w, h, dx, dy, dw, dh);
      }

      if (overlayMode === "contour" || overlayMode === "both") {
        // Sample nearest label at each display pixel and draw 1px boundary where 4-neighbor label differs.
        const contourImg = ctx.getImageData(dx, dy, dw, dh);
        const out = contourImg.data;
        const dispLabels = new Int32Array(dw * dh);
        for (let py = 0; py < dh; py++) {
          const sy = Math.min(h - 1, Math.floor((py / dh) * h));
          for (let px = 0; px < dw; px++) {
            const sx = Math.min(w - 1, Math.floor((px / dw) * w));
            dispLabels[py * dw + px] = labels[sy * w + sx];
          }
        }
        for (let py = 0; py < dh; py++) {
          for (let px = 0; px < dw; px++) {
            const lbl = dispLabels[py * dw + px];
            if (lbl === 0) continue;
            const isEdge =
              px === 0 || px === dw - 1 || py === 0 || py === dh - 1 ||
              dispLabels[py * dw + (px - 1)] !== lbl ||
              dispLabels[py * dw + (px + 1)] !== lbl ||
              dispLabels[(py - 1) * dw + px] !== lbl ||
              dispLabels[(py + 1) * dw + px] !== lbl;
            if (isEdge) {
              const off = (py * dw + px) * 4;
              if (lbl % 2 === 1) {
                out[off] = 0; out[off + 1] = 224; out[off + 2] = 255; out[off + 3] = 255;
              } else {
                out[off] = 255; out[off + 1] = 112; out[off + 2] = 216; out[off + 3] = 255;
              }
            }
          }
        }
        ctx.putImageData(contourImg, dx, dy);
      }
    }

    if (plane.edges) {
      ctx.fillStyle = "rgba(240, 244, 250, 0.85)";
      ctx.font = "bold 8px system-ui, sans-serif";
      ctx.textAlign = "left";
      ctx.fillText(plane.edges.left, x0 + 3, panelH / 2 + 3);
      ctx.textAlign = "right";
      ctx.fillText(plane.edges.right, x0 + panelW - 3, panelH / 2 + 3);
      ctx.textAlign = "center";
      ctx.fillText(plane.edges.top, x0 + panelW / 2, 9);
      ctx.fillText(plane.edges.bottom, x0 + panelW / 2, panelH - 3);
    }

    ctx.fillStyle = "#9aa1ad";
    ctx.font = "9px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(plane.label, x0 + panelW / 2, panelH + 12);
  });
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON") return true;
  return target.isContentEditable;
}

class QcGalleryWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _exportBtn: HTMLButtonElement;
  private readonly _rootInput: HTMLInputElement;
  private readonly _filterInput: HTMLInputElement;
  private readonly _ratingFilter: HTMLSelectElement;
  private readonly _overlayModeSelect: HTMLSelectElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _gridEl: HTMLDivElement;
  private _entries: QcEntry[] = [];
  private _activePath: string | undefined;
  private _overlayMode: OverlayDisplayMode = "both";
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

    this._exportBtn = document.createElement("button");
    this._exportBtn.type = "button";
    this._exportBtn.textContent = "Export qc_ratings.tsv";
    this._exportBtn.style.cssText = PRIMARY_CSS;
    this._exportBtn.addEventListener("click", () => void this._exportTsv());
    headRow.append(title, this._exportBtn);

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

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Scanning /data for NIfTI-1/2 volumes…";

    top.append(headRow, controls, this._statusEl);

    this._gridEl = document.createElement("div");
    this._gridEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:14px 16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px;align-content:start;";

    this.node.append(top, this._gridEl);

    this._onKeyDown = (ev: KeyboardEvent) => this._handleKeyDown(ev);
    this.node.addEventListener("keydown", this._onKeyDown);

    void this._scan();
  }

  override dispose(): void {
    this._scanGen++;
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

  private _visibleEntries(): QcEntry[] {
    const q = this._filterInput.value.trim().toLowerCase();
    const rf = this._ratingFilter.value;
    return this._entries.filter((entry) => {
      if (q && !entry.path.toLowerCase().includes(q) && !entry.subject.toLowerCase().includes(q)) return false;
      if (rf !== "all" && entry.rating !== rf) return false;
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
    const out = new Map<string, Partial<QcEntry>>();
    let mtimeMs: number | undefined;
    const bridge = getBridge();
    try {
      const st = await bridge.stat(tsvPath);
      mtimeMs = st.mtimeMs;
      const text = new TextDecoder().decode(await bridge.read(tsvPath));
      const lines = text.split(/\r?\n/).filter(Boolean);
      const headerCols = (lines[0] ?? "").split("\t").map((c) => c.trim());
      const fpIdx = headerCols.indexOf("fingerprint");
      const ovPathIdx = headerCols.indexOf("overlay_path");
      const ovFpIdx = headerCols.indexOf("overlay_fingerprint");
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split("\t");
        const path = unescapeTsvField(cols[0] ?? "").trim();
        if (!path) continue;
        const rating = (cols[2]?.trim() as QcRating) || "unrated";
        const safeRating: QcRating = rating === "pass" || rating === "warn" || rating === "fail" ? rating : "unrated";
        const note = unescapeTsvField(cols[3] ?? "");
        const ratedSize = cols[6] ? Number(cols[6]) : undefined;
        const ratedMtimeMs = cols[7] ? Number(cols[7]) : undefined;
        const updatedAt = cols[8]?.trim() || undefined;
        const ratedFingerprint = fpIdx >= 0 ? (cols[fpIdx]?.trim() || undefined) : undefined;
        const ratedOverlayPath = ovPathIdx >= 0 ? (unescapeTsvField(cols[ovPathIdx] ?? "").trim() || undefined) : undefined;
        const ratedOverlayFingerprint = ovFpIdx >= 0 ? (cols[ovFpIdx]?.trim() || undefined) : undefined;
        out.set(path, {
          rating: safeRating,
          note,
          ratedFingerprint,
          ratedOverlayPath,
          ratedOverlayFingerprint,
          ratedSize: Number.isFinite(ratedSize) ? ratedSize : undefined,
          ratedMtimeMs: Number.isFinite(ratedMtimeMs) ? ratedMtimeMs : undefined,
          updatedAt,
        });
      }
    } catch {
      mtimeMs = undefined;
    }
    return { ratings: out, mtimeMs };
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
    const tsvPath = root ? `${root}/qc_ratings.tsv` : "qc_ratings.tsv";
    this._tsvPath = tsvPath;
    this._scanning = true;
    this._exportBtn.disabled = true;
    this._statusEl.textContent = `Scanning /data/${root}…`;

    try {
      const { ratings: saved, mtimeMs } = await this._loadExistingRatings(tsvPath);
      if (isCancelled()) return;
      this._lastLoadedTsvMtime = mtimeMs;
      const drafts = this._loadDraft();

      const found: QcEntry[] = [];
      const walk = async (dir: string, depth: number) => {
        if (isCancelled()) return;
        let list;
        try {
          list = await bridge.list(dir);
        } catch {
          return;
        }
        for (const item of list) {
          if (isCancelled()) return;
          if (item.name.startsWith(".")) continue;
          if (item.dir) {
            if (depth < 5) await walk(item.path, depth + 1);
          } else if (/\.nii(\.gz)?$/i.test(item.name)) {
            const fromTsv = saved.get(item.path);
            const fromDraft = drafts.get(item.path);
            const tsvTime = Math.max(
              mtimeMs ?? 0,
              fromTsv?.updatedAt ? Date.parse(fromTsv.updatedAt) || 0 : 0,
            );
            const draftTime = typeof fromDraft?.draftEditedAt === "number"
              ? fromDraft.draftEditedAt
              : fromDraft?.updatedAt
                ? Date.parse(fromDraft.updatedAt) || 0
                : 0;
            const matchesBaseTsv =
              fromDraft?.baseTsvMtime !== undefined &&
              mtimeMs !== undefined &&
              fromDraft.baseTsvMtime === mtimeMs;
            const useDraft = Boolean(fromDraft && (draftTime > tsvTime || matchesBaseTsv));
            const prev = useDraft ? fromDraft : fromTsv;
            found.push({
              path: item.path,
              subject: inferSubject(item.path),
              size: item.size,
              mtimeMs: item.mtimeMs,
              rating: prev?.rating ?? "unrated",
              note: prev?.note ?? "",
              ratedFingerprint: prev?.ratedFingerprint,
              ratedOverlayPath: prev?.ratedOverlayPath,
              ratedOverlayFingerprint: prev?.ratedOverlayFingerprint,
              ratedSize: prev?.ratedSize,
              ratedMtimeMs: prev?.ratedMtimeMs,
              updatedAt: prev?.updatedAt,
              draftEditedAt: useDraft ? draftTime : undefined,
              draftEditToken: useDraft ? fromDraft?.editToken : undefined,
              draftBaseTsvMtime: useDraft ? fromDraft?.baseTsvMtime : undefined,
            });
          }
        }
      };

      await walk(root, 0);
      if (isCancelled()) return;

      found.sort((a, b) => a.path.localeCompare(b.path));
      // Auto-pair unambiguous sibling masks (entity-matched, same directory).
      for (const entry of found) {
        entry.selectedOverlayPath =
          entry.ratedOverlayPath && found.some((f) => f.path === entry.ratedOverlayPath)
            ? entry.ratedOverlayPath
            : findMatchingOverlay(entry.path, found);
      }

      this._entries = found;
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
    if (entry.rating === "unrated") return false;
    if (entry.ratedFingerprint && entry.mosaic?.fingerprint) {
      if (entry.ratedFingerprint !== entry.mosaic.fingerprint) return true;
      // Also detect changed overlay mask identity or content when rated with an overlay!
      const curOvPath = entry.mosaic.overlayPath ?? "";
      const ratedOvPath = entry.ratedOverlayPath ?? "";
      if (ratedOvPath !== curOvPath) return true;
      if (ratedOvPath && entry.ratedOverlayFingerprint && entry.mosaic.overlayFingerprint) {
        if (entry.ratedOverlayFingerprint !== entry.mosaic.overlayFingerprint) return true;
      }
      return false;
    }
    if (entry.ratedSize !== undefined && entry.ratedSize !== entry.size) return true;
    if (entry.ratedMtimeMs !== undefined && Math.abs(entry.ratedMtimeMs - entry.mtimeMs) > 1000) return true;
    return false;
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
    const isActive = entry.path === this._activePath;
    const card = document.createElement("div");
    card.dataset.qcPath = entry.path;
    card.dataset.qcActive = String(isActive);
    card.style.cssText =
      `border:2px solid ${isActive ? "var(--jp-brand-color1)" : "var(--jp-border-color2)"};border-radius:6px;padding:10px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:7px;`;
    card.addEventListener("click", (ev) => {
      if (!isEditableElement(ev.target)) {
        this.node.focus({ preventScroll: true });
      }
      if (this._activePath !== entry.path) this._setActivePath(entry.path);
    });

    const head = document.createElement("div");
    head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
    const pathEl = document.createElement("div");
    pathEl.style.cssText = "font-weight:600;font-size:12px;word-break:break-all;";
    pathEl.textContent = entry.path;

    const badge = document.createElement("span");
    badge.style.cssText = `font-size:10px;font-weight:700;text-transform:uppercase;color:${ratingColor(entry.rating)};white-space:nowrap;`;
    badge.textContent = this._isStale(entry) ? `${entry.rating} (stale)` : entry.rating;
    head.append(pathEl, badge);

    const visualWrap = document.createElement("div");
    visualWrap.style.cssText = "cursor:pointer;border-radius:4px;overflow:hidden;background:#111318;min-height:110px;display:flex;align-items:center;justify-content:center;";
    visualWrap.title = "Double-click to open full volume in NiiVue";
    visualWrap.addEventListener("dblclick", () => {
      void this._app.commands.execute("docmanager:open", { path: entry.path, factory: "NiiVue" });
    });

    if (entry.mosaic) {
      const canvas = document.createElement("canvas");
      drawMosaicCanvas(canvas, entry.mosaic, this._overlayMode);
      visualWrap.append(canvas);
    } else if (entry.error) {
      const errDiv = document.createElement("div");
      errDiv.style.cssText = "padding:10px;font-size:11px;color:#ff6b6b;text-align:center;";
      errDiv.textContent = entry.error;
      visualWrap.append(errDiv);
    } else {
      const pending = document.createElement("div");
      pending.style.cssText = "font-size:11px;color:#9aa1ad;";
      pending.textContent = "Rendering…";
      visualWrap.append(pending);
    }

    const meta = document.createElement("div");
    meta.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    if (entry.mosaic) {
      const m = entry.mosaic;
      const frameTag = m.frames > 1 ? ` · ${m.frames} frames (t=0)` : "";
      const orientTag = m.oriented ? "RAS" : "unoriented";
      const verTag = m.version === 2 ? "NIfTI-2 · " : "";
      const ovTag = m.overlayPath ? ` · mask: ${m.overlayPath.split("/").pop()}` : "";
      meta.textContent = `${verTag}${m.dims.join("×")}${frameTag} · ${m.voxelMm.map((v) => v.toFixed(2)).join("×")} mm · ${orientTag}${ovTag}`;
    } else {
      meta.textContent = `${(entry.size / 1024).toFixed(1)} KB`;
    }

    // Per-card overlay selector (same-folder candidates + None)
    const dir = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
    const siblings = this._entries.filter((e) => {
      if (e.path === entry.path) return false;
      const eDir = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
      return eDir === dir;
    });
    const ovRow = document.createElement("div");
    ovRow.style.cssText = "display:flex;align-items:center;gap:6px;font-size:11px;";
    if (siblings.length > 0) {
      const ovLbl = document.createElement("span");
      ovLbl.style.color = "var(--jp-ui-font-color2)";
      ovLbl.textContent = "Mask:";
      const ovSel = document.createElement("select");
      ovSel.setAttribute("aria-label", `Overlay mask for ${entry.path}`);
      ovSel.style.cssText = `${FIELD_CSS}flex:1;min-width:0;font-size:11px;padding:2px 5px;`;
      ovSel.append(new Option("None", ""));
      for (const s of siblings) {
        const opt = new Option(s.path.split("/").pop() ?? s.path, s.path);
        if (s.path === entry.selectedOverlayPath) opt.selected = true;
        ovSel.append(opt);
      }
      ovSel.addEventListener("change", () => {
        entry.selectedOverlayPath = ovSel.value || undefined;
        void this._renderSingleEntry(entry, this._scanGen);
      });
      ovRow.append(ovLbl, ovSel);
    }

    let ovErrEl: HTMLDivElement | undefined;
    if (entry.mosaic?.overlayError) {
      ovErrEl = document.createElement("div");
      ovErrEl.className = "nd-qc-overlay-error";
      ovErrEl.style.cssText = "font-size:11px;color:#f5c46b;";
      ovErrEl.textContent = `Overlay refused: ${entry.mosaic.overlayError}`;
    }

    const ratingRow = document.createElement("div");
    ratingRow.style.cssText = "display:flex;gap:4px;align-items:center;";
    for (const [r, keyHint] of [
      ["pass", "1"],
      ["warn", "2"],
      ["fail", "3"],
      ["unrated", "0"],
    ] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = r === "unrated" ? "Clear" : r[0].toUpperCase() + r.slice(1);
      btn.title = `Shortcut: ${keyHint}`;
      btn.style.cssText =
        `padding:2px 7px;border:1px solid ${entry.rating === r ? ratingColor(r) : "var(--jp-border-color1)"};border-radius:4px;background:${entry.rating === r ? "var(--jp-layout-color3)" : "var(--jp-layout-color2)"};color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;`;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._activePath = entry.path;
        this._applyRating(entry, r);
      });
      ratingRow.append(btn);
    }

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.textContent = "NiiVue";
    openBtn.title = "Open full volume in NiiVue";
    openBtn.style.cssText = "margin-left:auto;padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    openBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this._app.commands.execute("docmanager:open", { path: entry.path, factory: "NiiVue" });
    });
    ratingRow.append(openBtn);

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.placeholder = "QC note (motion, artifact, crop…)";
    noteInput.value = entry.note;
    noteInput.style.cssText = `${FIELD_CSS}width:100%;box-sizing:border-box;font-size:11px;`;
    noteInput.addEventListener("input", () => {
      entry.note = noteInput.value;
      entry.draftEditedAt = Date.now();
      entry.draftEditToken = `${this._sessionId}:${++this._draftRevision}`;
      entry.draftBaseTsvMtime = this._lastLoadedTsvMtime;
      this._saveDraft();
    });

    card.append(head, visualWrap, meta);
    if (siblings.length > 0) card.append(ovRow);
    if (ovErrEl) card.append(ovErrEl);
    card.append(ratingRow, noteInput);
    return card;
  }

  private async _exportTsv(): Promise<void> {
    if (this._scanning) return;
    const bridge = getBridge();
    const scanGen = this._scanGen;
    const tsvPath = this._tsvPath;
    const draftKey = this._draftKey();
    const expectedMtime = this._lastLoadedTsvMtime;
    const entries = this._entries.map((e) => ({ ...e }));
    const exportedDraftTokens = new Map(entries.map((e) => [e.path, e.draftEditToken]));

    this._exportBtn.disabled = true;
    try {
      try {
        const st = await bridge.stat(tsvPath);
        if (scanGen !== this._scanGen || this.isDisposed) return;
        if (entries.length === 0) {
          const ok = window.confirm(`No volumes are loaded. Overwrite existing ${tsvPath} with an empty table?`);
          if (!ok) return;
        } else if (expectedMtime !== undefined && st.mtimeMs !== expectedMtime) {
          const ok = window.confirm(`${tsvPath} was modified outside this QC session. Overwrite it?`);
          if (!ok) return;
        }
      } catch {}

      if (scanGen !== this._scanGen || this.isDisposed) return;

      // Append overlay columns at the END so legacy positional readers remain backwards-compatible.
      const header =
        "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint";
      const rows = entries.map((e) => {
        const dims = e.mosaic ? e.mosaic.dims.join("x") : "";
        const vox = e.mosaic ? e.mosaic.voxelMm.map((v) => v.toFixed(3)).join("x") : "";
        return [
          escapeTsvField(e.path),
          escapeTsvField(e.subject),
          e.rating,
          escapeTsvField(e.note),
          dims,
          vox,
          String(e.ratedSize ?? e.size),
          String(Math.round(e.ratedMtimeMs ?? e.mtimeMs)),
          e.updatedAt ?? "",
          e.ratedFingerprint ?? e.mosaic?.fingerprint ?? "",
          escapeTsvField(e.ratedOverlayPath ?? e.mosaic?.overlayPath ?? ""),
          e.ratedOverlayFingerprint ?? e.mosaic?.overlayFingerprint ?? "",
        ].join("\t");
      });

      await bridge.write(tsvPath, new TextEncoder().encode([header, ...rows].join("\n") + "\n"));
      const st = await bridge.stat(tsvPath);
      // Always reconcile persisted localStorage drafts for the captured TSV path after a committed
      // write, even if the gallery widget closed or started scanning another folder while pending.
      reconcileDraftStorage(draftKey, exportedDraftTokens, st.mtimeMs);
      if (scanGen === this._scanGen && !this.isDisposed) {
        this._lastLoadedTsvMtime = st.mtimeMs;
        this._reconcileInMemoryDrafts(exportedDraftTokens, st.mtimeMs);
        this._statusEl.textContent = `Saved ${rows.length} QC rating(s) to /data/${tsvPath}.`;
      }
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
    } catch (err) {
      void showErrorMessage("Export QC TSV Failed", errorMessage(err));
    } finally {
      if (!this._scanning && !this.isDisposed) {
        this._exportBtn.disabled = false;
      }
    }
  }
}

export const neurodeskQcGalleryPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:qc-gallery",
  description: "Multi-subject NIfTI-1/2 QC slice mosaic gallery with affine-checked mask overlays, keyboard rating shortcuts, and TSV export.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_QC_GALLERY, {
      label: "QC Slice Mosaic Gallery",
      caption: "Inspect orthogonal NIfTI-1/2 mid-slices across /data, overlay masks, and export QC ratings TSV",
      execute: (args) => {
        const root = typeof args.root === "string" ? args.root : "";
        const content = new QcGalleryWidget(app, root);
        const widget = new MainAreaWidget({ content });
        widget.id = `neurodesk-qc-gallery-${Date.now()}`;
        widget.title.label = root ? `QC Gallery (${root})` : "QC Gallery";
        widget.title.closable = true;
        app.shell.add(widget, "main");
        app.shell.activateById(widget.id);
      },
    });

    palette?.addItem({ command: CMD_OPEN_QC_GALLERY, category: "Neurodesk" });
    launcher?.add({ command: CMD_OPEN_QC_GALLERY, category: "Neurodesk", rank: 5 });
  },
};
