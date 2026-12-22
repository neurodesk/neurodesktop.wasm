import type { JupyterFrontEnd } from "@jupyterlab/application";
import { CMD_OPEN_IN_WEBAPP } from "./command-ids.ts";
import type { NiftiMosaicResult, NiftiSlicePlane, PairComparisonResult } from "./nifti-slices.ts";
import { ratingColor, type OverlayDisplayMode, type QcEntry, type QcRating } from "./qc-entries.ts";
import { drawMosaicCanvas } from "./qc-mosaic-canvas.ts";

export interface QcCardRenderCallbacks {
  app: JupyterFrontEnd;
  hostNode: HTMLElement;
  btnCss: string;
  fieldCss: string;
  entries: readonly QcEntry[];
  getActivePath: () => string | undefined;
  overlayMode: OverlayDisplayMode;
  isEditableElement: (target: EventTarget | null) => boolean;
  isStale: (entry: QcEntry) => boolean;
  setActivePath: (path: string) => void;
  setActivePathRaw: (path: string) => void;
  applyRating: (entry: QcEntry, rating: QcRating) => boolean;
  rerenderSingleEntry: (entry: QcEntry) => void;
  onNoteEdited: (entry: QcEntry, value: string) => void;
}

export function buildQcCard(entry: QcEntry, cb: QcCardRenderCallbacks): HTMLDivElement {
  const isActive = entry.path === cb.getActivePath();
  const card = document.createElement("div");
  card.dataset.qcPath = entry.path;
  card.dataset.qcActive = String(isActive);
  card.style.cssText =
    `border:2px solid ${isActive ? "var(--jp-brand-color1)" : "var(--jp-border-color2)"};border-radius:6px;padding:10px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:7px;`;
  card.addEventListener("click", (ev) => {
    if (!cb.isEditableElement(ev.target)) {
      cb.hostNode.focus({ preventScroll: true });
    }
    if (cb.getActivePath() !== entry.path) cb.setActivePath(entry.path);
  });

  const head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;";
  const pathEl = document.createElement("div");
  pathEl.style.cssText = "font-weight:600;font-size:12px;word-break:break-all;";
  pathEl.textContent = entry.path;

  const badge = document.createElement("span");
  badge.style.cssText = `font-size:10px;font-weight:700;text-transform:uppercase;color:${ratingColor(entry.rating)};white-space:nowrap;`;
  badge.textContent = cb.isStale(entry) ? `${entry.rating} (stale)` : entry.rating;
  head.append(pathEl, badge);

  const visualWrap = document.createElement("div");
  visualWrap.style.cssText =
    "cursor:pointer;border-radius:4px;overflow:hidden;background:#111318;min-height:110px;display:flex;align-items:center;justify-content:center;";
  visualWrap.title = "Double-click to open full volume in NiiVue";
  visualWrap.addEventListener("dblclick", () => {
    void cb.app.commands.execute("docmanager:open", { path: entry.path, factory: "NiiVue" });
  });

  if (entry.mosaic) {
    const canvas = document.createElement("canvas");
    drawMosaicCanvas(canvas, entry.mosaic, cb.overlayMode);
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
  const siblings = cb.entries.filter((e) => {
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
    ovSel.style.cssText = `${cb.fieldCss}flex:1;min-width:0;font-size:11px;padding:2px 5px;`;
    ovSel.append(new Option("None", ""));
    for (const s of siblings) {
      const opt = new Option(s.path.split("/").pop() ?? s.path, s.path);
      if (s.path === entry.selectedOverlayPath) opt.selected = true;
      ovSel.append(opt);
    }
    ovSel.addEventListener("change", () => {
      entry.selectedOverlayPath = ovSel.value || undefined;
      cb.rerenderSingleEntry(entry);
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
      cb.setActivePathRaw(entry.path);
      cb.applyRating(entry, r);
    });
    ratingRow.append(btn);
  }

  const openBtn = document.createElement("button");
  openBtn.type = "button";
  openBtn.textContent = "NiiVue";
  openBtn.title = "Open full volume in NiiVue";
  openBtn.style.cssText =
    "margin-left:auto;padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
  openBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void cb.app.commands.execute("docmanager:open", { path: entry.path, factory: "NiiVue" });
  });

  const webappBtn = document.createElement("button");
  webappBtn.type = "button";
  webappBtn.textContent = "Webapp ↗";
  webappBtn.title = "Prepare this volume and open a compatible Neurodesk Webapp";
  webappBtn.style.cssText =
    "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
  webappBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void cb.app.commands.execute(CMD_OPEN_IN_WEBAPP, { path: entry.path, isDir: false });
  });
  ratingRow.append(openBtn, webappBtn);

  const noteInput = document.createElement("input");
  noteInput.type = "text";
  noteInput.placeholder = "QC note (motion, artifact, crop…)";
  noteInput.value = entry.note;
  noteInput.style.cssText = `${cb.fieldCss}width:100%;box-sizing:border-box;font-size:11px;`;
  noteInput.addEventListener("input", () => cb.onNoteEdited(entry, noteInput.value));

  card.append(head, visualWrap, meta);
  if (siblings.length > 0) card.append(ovRow);
  if (ovErrEl) card.append(ovErrEl);
  card.append(ratingRow, noteInput);
  return card;
}

export function renderPairComparisonResult(
  panel: HTMLElement,
  res: PairComparisonResult,
  btnCss: string,
  onClose: () => void,
): void {
  panel.replaceChildren();
  const head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;";
  const title = document.createElement("strong");
  title.textContent = res.geometryMatched
    ? `Before/After Comparison (matched geometry · shared window [${res.mosaicA.windowMin.toFixed(2)}, ${res.mosaicA.windowMax.toFixed(2)}])`
    : "Before/After Comparison (geometry mismatch — subtraction disabled)";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "Close Comparison";
  closeBtn.style.cssText = btnCss;
  closeBtn.addEventListener("click", onClose);
  head.append(title, closeBtn);
  panel.append(head);

  if (!res.geometryMatched) {
    const warn = document.createElement("div");
    warn.className = "nd-qc-compare-mismatch";
    warn.style.cssText =
      "padding:6px 8px;border:1px solid #f5c46b;border-radius:4px;background:rgba(245,196,107,0.12);color:#f5c46b;font-size:11px;";
    warn.textContent = `Voxel subtraction disabled: ${res.mismatchReason ?? "Affines or dimensions differ."}`;
    panel.append(warn);
  }

  const row = document.createElement("div");
  row.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;";

  const addPane = (caption: string, mosaic: NiftiMosaicResult) => {
    const box = document.createElement("div");
    box.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:5px;padding:6px;display:flex;flex-direction:column;gap:4px;";
    const lbl = document.createElement("div");
    lbl.style.cssText = "font-family:var(--jp-code-font-family);font-size:11px;word-break:break-all;";
    lbl.textContent = caption;
    const canvas = document.createElement("canvas");
    drawMosaicCanvas(canvas, mosaic, "off");
    box.append(lbl, canvas);
    row.append(box);
  };

  addPane(`A (Before): ${res.pathA}`, res.mosaicA);
  addPane(`B (After): ${res.pathB}`, res.mosaicB);

  if (res.geometryMatched && res.diffPlanes) {
    const diffMosaic: NiftiMosaicResult = {
      ...res.mosaicA,
      planes: res.diffPlanes as [NiftiSlicePlane, NiftiSlicePlane, NiftiSlicePlane],
    };
    addPane(
      `B − A (raw scaled diff · ±${(res.diffScaleMax ?? 0).toFixed(3)} · max|Δ|=${(res.maxAbsDiff ?? 0).toFixed(3)}, mean|Δ|=${(res.meanAbsDiff ?? 0).toFixed(4)})`,
      diffMosaic,
    );
  }

  panel.append(row);
}
