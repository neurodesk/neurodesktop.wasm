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

interface QcEntry {
  path: string;
  subject: string;
  size: number;
  mtimeMs: number;
  rating: QcRating;
  note: string;
  ratedFingerprint?: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  updatedAt?: string;
  mosaic?: NiftiMosaicResult;
  error?: string;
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

function ratingColor(rating: QcRating): string {
  if (rating === "pass") return "#4cc38a";
  if (rating === "warn") return "#f5c46b";
  if (rating === "fail") return "#ff6b6b";
  return "var(--jp-ui-font-color2)";
}

function drawMosaicCanvas(canvas: HTMLCanvasElement, mosaic: NiftiMosaicResult): void {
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

class QcGalleryWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _exportBtn: HTMLButtonElement;
  private readonly _rootInput: HTMLInputElement;
  private readonly _filterInput: HTMLInputElement;
  private readonly _ratingFilter: HTMLSelectElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _gridEl: HTMLDivElement;
  private _entries: QcEntry[] = [];
  private _scanning = false;
  private _scanGen = 0;
  private _tsvPath = "qc_ratings.tsv";
  private _lastLoadedTsvMtime?: number;

  constructor(app: JupyterFrontEnd, initialRoot = "") {
    super();
    this._app = app;
    this.addClass("nd-qc-gallery");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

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
    this._filterInput.style.cssText = `${FIELD_CSS}width:180px;`;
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

    controls.append(this._rootInput, scanBtn, this._filterInput, this._ratingFilter);

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Scanning /data for NIfTI-1 volumes…";

    top.append(headRow, controls, this._statusEl);

    this._gridEl = document.createElement("div");
    this._gridEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:14px 16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:12px;align-content:start;";

    this.node.append(top, this._gridEl);
    void this._scan();
  }

  override dispose(): void {
    this._scanGen++;
    super.dispose();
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
        out.set(path, {
          rating: safeRating,
          note,
          ratedFingerprint,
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
            const prev = saved.get(item.path);
            found.push({
              path: item.path,
              subject: inferSubject(item.path),
              size: item.size,
              mtimeMs: item.mtimeMs,
              rating: prev?.rating ?? "unrated",
              note: prev?.note ?? "",
              ratedFingerprint: prev?.ratedFingerprint,
              ratedSize: prev?.ratedSize,
              ratedMtimeMs: prev?.ratedMtimeMs,
              updatedAt: prev?.updatedAt,
            });
          }
        }
      };

      await walk(root, 0);
      if (isCancelled()) return;

      found.sort((a, b) => a.path.localeCompare(b.path));
      this._entries = found;
      this._renderGrid();

      if (!found.length) {
        this._statusEl.textContent = `No .nii / .nii.gz volumes found under /data/${root}.`;
        return;
      }

      // Decode thumbnails sequentially so peak browser memory stays strictly bounded.
      for (let i = 0; i < found.length; i++) {
        if (isCancelled()) return;
        const entry = found[i];
        this._statusEl.textContent = `Rendering QC mosaic ${i + 1}/${found.length}: ${entry.path}…`;
        try {
          entry.mosaic = await renderNiftiMosaicFromWorkspace(bridge, entry.path, entry.size, isCancelled);
        } catch (err) {
          if (isCancelled()) return;
          entry.error = errorMessage(err);
        }
        this._renderCardByPath(entry.path);
      }

      if (!isCancelled()) {
        const okCount = found.filter((e) => Boolean(e.mosaic)).length;
        this._statusEl.textContent = `Loaded ${okCount}/${found.length} NIfTI-1 volume(s) from /data/${root}. Click any mosaic to open in NiiVue.`;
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
    // Prefer exact content fingerprint so same-size/same-second edits are caught while
    // unchanged files restored from OPFS (with refreshed mtimes) stay valid.
    if (entry.ratedFingerprint && entry.mosaic?.fingerprint) {
      return entry.ratedFingerprint !== entry.mosaic.fingerprint;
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
    const q = this._filterInput.value.trim().toLowerCase();
    const rf = this._ratingFilter.value;
    this._gridEl.replaceChildren();

    for (const entry of this._entries) {
      if (q && !entry.path.toLowerCase().includes(q) && !entry.subject.toLowerCase().includes(q)) continue;
      if (rf !== "all" && entry.rating !== rf) continue;
      this._gridEl.append(this._buildCard(entry));
    }
  }

  private _buildCard(entry: QcEntry): HTMLDivElement {
    const card = document.createElement("div");
    card.dataset.qcPath = entry.path;
    card.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:10px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:7px;";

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
    visualWrap.title = "Open full volume in NiiVue";
    visualWrap.addEventListener("click", () => {
      void this._app.commands.execute("docmanager:open", { path: entry.path, factory: "NiiVue" });
    });

    if (entry.mosaic) {
      const canvas = document.createElement("canvas");
      drawMosaicCanvas(canvas, entry.mosaic);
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
      const frameTag = m.frames > 1 ? ` · ${m.frames} frames (showing t=0)` : "";
      const orientTag = m.oriented ? "RAS" : "unoriented";
      meta.textContent = `${m.dims.join("×")}${frameTag} · ${m.voxelMm.map((v) => v.toFixed(2)).join("×")} mm · ${orientTag}`;
    } else {
      meta.textContent = `${(entry.size / 1024).toFixed(1)} KB`;
    }

    const ratingRow = document.createElement("div");
    ratingRow.style.cssText = "display:flex;gap:4px;align-items:center;";
    for (const r of ["pass", "warn", "fail", "unrated"] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = r === "unrated" ? "Clear" : r[0].toUpperCase() + r.slice(1);
      btn.style.cssText =
        `padding:2px 7px;border:1px solid ${entry.rating === r ? ratingColor(r) : "var(--jp-border-color1)"};border-radius:4px;background:${entry.rating === r ? "var(--jp-layout-color3)" : "var(--jp-layout-color2)"};color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;`;
      btn.addEventListener("click", () => {
        entry.rating = r;
        if (r === "unrated") {
          entry.ratedFingerprint = undefined;
          entry.ratedSize = undefined;
          entry.ratedMtimeMs = undefined;
          entry.updatedAt = undefined;
        } else {
          entry.ratedFingerprint = entry.mosaic?.fingerprint;
          entry.ratedSize = entry.size;
          entry.ratedMtimeMs = entry.mtimeMs;
          entry.updatedAt = new Date().toISOString();
        }
        this._renderCardByPath(entry.path);
      });
      ratingRow.append(btn);
    }

    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.placeholder = "QC note (motion, artifact, crop…)";
    noteInput.value = entry.note;
    noteInput.style.cssText = `${FIELD_CSS}width:100%;box-sizing:border-box;font-size:11px;`;
    noteInput.addEventListener("input", () => {
      entry.note = noteInput.value;
      // Do NOT refresh ratedFingerprint/ratedMtimeMs on note edit; only explicit rating clicks certify a changed image.
    });

    card.append(head, visualWrap, meta, ratingRow, noteInput);
    return card;
  }

  private async _exportTsv(): Promise<void> {
    if (this._scanning) return;
    const bridge = getBridge();
    // Capture a consistent snapshot of target TSV path, entries, scan generation, and mtime
    // so a concurrent scan of another folder cannot redirect this export across folders.
    const scanGen = this._scanGen;
    const tsvPath = this._tsvPath;
    const expectedMtime = this._lastLoadedTsvMtime;
    const entries = this._entries.map((e) => ({ ...e }));

    this._exportBtn.disabled = true;
    try {
      // Guard against silently clobbering an existing TSV with empty scan results or external edits.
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

      const header = "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint";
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
        ].join("\t");
      });

      await bridge.write(tsvPath, new TextEncoder().encode([header, ...rows].join("\n") + "\n"));
      const st = await bridge.stat(tsvPath);
      if (scanGen === this._scanGen && !this.isDisposed) {
        this._lastLoadedTsvMtime = st.mtimeMs;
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
  description: "Multi-subject NIfTI-1 QC slice mosaic gallery with TSV rating export.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_QC_GALLERY, {
      label: "QC Slice Mosaic Gallery",
      caption: "Inspect orthogonal NIfTI mid-slices across /data and export QC ratings TSV",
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
