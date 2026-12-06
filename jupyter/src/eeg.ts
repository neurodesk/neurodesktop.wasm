import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge";
import { openEegRecording, type EegMarker, type EegRecording, type EegSegment } from "./eeg-parsers";

const FACTORY_NAME = "Neurodesk EEG Viewer";
const MODEL_NAME = "neurodesk-eeg-model";

function stripDrivePrefix(path: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Returns the multiplier that converts a voltage unit string into microvolts (µV),
 * or `undefined` for non-voltage physical dimensions.
 */
function voltageScaleToUv(unit: string): number | undefined {
  const norm = unit.trim().toLowerCase().replace(/μ/g, "µ");
  if (!norm || norm === "uv" || norm === "µv" || norm === "microvolt" || norm === "microvolts") return 1;
  if (norm === "mv" || norm === "millivolt" || norm === "millivolts") return 1000;
  if (norm === "v" || norm === "volt" || norm === "volts") return 1_000_000;
  if (norm === "nv" || norm === "nanovolt" || norm === "nanovolts") return 0.001;
  return undefined;
}

class EegModelFactory implements DocumentRegistry.IModelFactory<DocumentRegistry.IModel> {
  private _isDisposed = false;
  get name(): string { return MODEL_NAME; }
  get contentType(): "file" { return "file"; }
  get fileFormat(): null { return null; }
  get isDisposed(): boolean { return this._isDisposed; }
  createNew(_options?: DocumentRegistry.IModelOptions): DocumentRegistry.IModel { return new DocumentModel(); }
  preferredLanguage(): string { return ""; }
  dispose(): void { this._isDisposed = true; }
}

const BTN_CSS =
  "padding:3px 8px;border:1px solid #3c4250;border-radius:4px;background:#242833;color:#e6e8ec;cursor:pointer;font-size:11px;";
const SELECT_CSS =
  "padding:3px 6px;border:1px solid #3c4250;border-radius:4px;background:#111318;color:#e6e8ec;font-size:11px;";

interface RenderedChannelStats {
  label: string;
  min: number;
  max: number;
  samples: number;
}

class EegViewerWidget extends Widget {
  private readonly _path: string;
  private readonly _infoEl: HTMLDivElement;
  private readonly _hoverEl: HTMLDivElement;
  private readonly _windowSelect: HTMLSelectElement;
  private readonly _scaleSelect: HTMLSelectElement;
  private readonly _montageSelect: HTMLSelectElement;
  private readonly _demeanCb: HTMLInputElement;
  private readonly _pageEl: HTMLSpanElement;
  private readonly _timeInput: HTMLInputElement;
  private readonly _canvas: HTMLCanvasElement;
  private readonly _resizeObs: ResizeObserver;

  private _recording: EegRecording | undefined;
  private _startSec = 0;
  private _windowSec = 10;
  private _uvPerDiv = 100;
  private _montage: "raw" | "car" = "raw";
  private _demean = true;
  private _chPage = 0;
  private readonly _chPerPage = 16;
  private _renderGen = 0;
  private _lastSegments = new Map<number, EegSegment[]>();
  private _lastMarkers: EegMarker[] = [];
  private _lastStats: RenderedChannelStats[] = [];

  constructor(path: string) {
    super();
    this._path = path;
    this.addClass("nd-eeg-viewer");
    this.node.style.cssText =
      "display:flex;flex-direction:column;width:100%;height:100%;background:#111318;color:#e6e8ec;font-family:system-ui,-apple-system,sans-serif;font-size:12px;overflow:hidden;";

    const bar = document.createElement("div");
    bar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 10px;background:#1a1d24;border-bottom:1px solid #2c313b;";

    const prevTime = document.createElement("button");
    prevTime.type = "button";
    prevTime.textContent = "◀";
    prevTime.title = "Previous time window";
    prevTime.style.cssText = BTN_CSS;
    prevTime.addEventListener("click", () => this._seek(this._startSec - this._windowSec));

    const nextTime = document.createElement("button");
    nextTime.type = "button";
    nextTime.textContent = "▶";
    nextTime.title = "Next time window";
    nextTime.style.cssText = BTN_CSS;
    nextTime.addEventListener("click", () => this._seek(this._startSec + this._windowSec));

    this._timeInput = document.createElement("input");
    this._timeInput.type = "range";
    this._timeInput.min = "0";
    this._timeInput.max = "0";
    this._timeInput.step = "0.1";
    this._timeInput.value = "0";
    this._timeInput.style.width = "140px";
    this._timeInput.addEventListener("input", () => this._seek(Number(this._timeInput.value)));

    this._windowSelect = document.createElement("select");
    this._windowSelect.setAttribute("aria-label", "Time window");
    this._windowSelect.style.cssText = SELECT_CSS;
    for (const sec of [1, 5, 10, 30, 60]) {
      const opt = new Option(`${sec} s`, String(sec));
      if (sec === this._windowSec) opt.selected = true;
      this._windowSelect.append(opt);
    }
    this._windowSelect.addEventListener("change", () => {
      this._windowSec = Number(this._windowSelect.value);
      void this._renderWindow();
    });

    this._scaleSelect = document.createElement("select");
    this._scaleSelect.setAttribute("aria-label", "Amplitude scale");
    this._scaleSelect.style.cssText = SELECT_CSS;
    for (const uv of [20, 50, 100, 200, 500, 1000]) {
      const opt = new Option(`±${uv} µV`, String(uv));
      if (uv === this._uvPerDiv) opt.selected = true;
      this._scaleSelect.append(opt);
    }
    this._scaleSelect.addEventListener("change", () => {
      this._uvPerDiv = Number(this._scaleSelect.value);
      void this._renderWindow();
    });

    this._montageSelect = document.createElement("select");
    this._montageSelect.setAttribute("aria-label", "Montage");
    this._montageSelect.style.cssText = SELECT_CSS;
    this._montageSelect.append(new Option("Raw", "raw"), new Option("CAR (EEG avg)", "car"));
    this._montageSelect.addEventListener("change", () => {
      this._montage = this._montageSelect.value === "car" ? "car" : "raw";
      void this._renderWindow();
    });

    const demeanWrap = document.createElement("label");
    demeanWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer;";
    this._demeanCb = document.createElement("input");
    this._demeanCb.type = "checkbox";
    this._demeanCb.checked = this._demean;
    this._demeanCb.addEventListener("change", () => {
      this._demean = this._demeanCb.checked;
      void this._renderWindow();
    });
    demeanWrap.append(this._demeanCb, document.createTextNode("Demean"));

    const prevCh = document.createElement("button");
    prevCh.type = "button";
    prevCh.textContent = "Ch ▲";
    prevCh.style.cssText = BTN_CSS;
    prevCh.addEventListener("click", () => {
      if (this._chPage > 0) {
        this._chPage--;
        void this._renderWindow();
      }
    });

    const nextCh = document.createElement("button");
    nextCh.type = "button";
    nextCh.textContent = "Ch ▼";
    nextCh.style.cssText = BTN_CSS;
    nextCh.addEventListener("click", () => {
      if (!this._recording) return;
      if ((this._chPage + 1) * this._chPerPage < this._recording.channels.length) {
        this._chPage++;
        void this._renderWindow();
      }
    });

    this._pageEl = document.createElement("span");
    this._pageEl.style.cssText = "color:#9aa1ad;font-size:11px;";

    bar.append(
      prevTime,
      nextTime,
      this._timeInput,
      this._windowSelect,
      this._scaleSelect,
      this._montageSelect,
      demeanWrap,
      prevCh,
      nextCh,
      this._pageEl,
    );

    const statusBar = document.createElement("div");
    statusBar.style.cssText =
      "display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding:4px 10px;background:#161920;border-bottom:1px solid #262b35;font-size:11px;color:#9aa1ad;";
    this._infoEl = document.createElement("div");
    this._infoEl.textContent = `Loading ${path}…`;
    this._hoverEl = document.createElement("div");
    this._hoverEl.textContent = "Hover trace to inspect";
    statusBar.append(this._infoEl, this._hoverEl);

    const canvasWrap = document.createElement("div");
    canvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:180px;";
    this._canvas = document.createElement("canvas");
    this._canvas.style.cssText = "display:block;width:100%;height:100%;";
    this._canvas.addEventListener("mousemove", (e) => this._handleHover(e));
    canvasWrap.append(this._canvas);

    this.node.append(bar, statusBar, canvasWrap);

    this._resizeObs = new ResizeObserver(() => {
      if (this._recording) this._drawCurrent();
    });
    this._resizeObs.observe(canvasWrap);

    // Expose deterministic state inspector for automated smoke verification.
    (this.node as unknown as { __ndEegState?: () => object }).__ndEegState = () => ({
      ready: Boolean(this._recording),
      format: this._recording?.format,
      channels: this._recording?.channels.length ?? 0,
      durationSec: this._recording?.durationSec ?? 0,
      markers: this._lastMarkers,
      warnings: this._recording?.warnings ?? [],
      montage: this._montage,
      demean: this._demean,
      stats: this._lastStats,
    });

    void this._load();
  }

  override dispose(): void {
    this._renderGen++;
    this._resizeObs.disconnect();
    super.dispose();
  }

  private _seek(sec: number): void {
    if (!this._recording) return;
    const maxStart = Math.max(0, this._recording.durationSec - this._windowSec);
    this._startSec = Math.max(0, Math.min(maxStart, sec));
    this._timeInput.value = String(this._startSec);
    void this._renderWindow();
  }

  private async _load(): Promise<void> {
    try {
      const rec = await openEegRecording(getBridge(), this._path);
      if (this.isDisposed) return;
      this._recording = rec;
      const maxStart = Math.max(0, rec.durationSec - this._windowSec);
      this._timeInput.max = String(maxStart);
      if (rec.durationSec > 0 && rec.durationSec < this._windowSec) {
        this._windowSec = rec.durationSec <= 1 ? 1 : rec.durationSec <= 5 ? 5 : 10;
        this._windowSelect.value = String(this._windowSec);
      }
      const warnSuffix = rec.warnings.length ? ` · ⚠ ${rec.warnings[0]}` : "";
      const srSet = [...new Set(rec.channels.map((c) => Math.round(c.sampleRate)))];
      const srText = srSet.length === 1 ? `${srSet[0]} Hz` : `${srSet.join("/")} Hz`;
      this._infoEl.textContent =
        `${rec.format} · ${rec.channels.length} ch · ${srText} · ${rec.durationSec.toFixed(2)} s · ${rec.markers.length} marker(s)${warnSuffix}`;
      await this._renderWindow();
    } catch (err) {
      this._infoEl.textContent = `Could not open EEG recording: ${errorMessage(err)}`;
    }
  }

  private _visibleChannelIndices(): number[] {
    if (!this._recording) return [];
    const start = this._chPage * this._chPerPage;
    const end = Math.min(this._recording.channels.length, start + this._chPerPage);
    const out: number[] = [];
    for (let i = start; i < end; i++) out.push(i);
    return out;
  }

  private async _renderWindow(): Promise<void> {
    const rec = this._recording;
    if (!rec) return;
    const gen = ++this._renderGen;

    const visible = this._visibleChannelIndices();
    const totalCh = rec.channels.length;
    this._pageEl.textContent = totalCh
      ? `Ch ${visible[0] + 1}–${visible[visible.length - 1] + 1} / ${totalCh}`
      : "No signal channels";

    // For CAR, read ALL voltage-compatible, sample-rate-aligned EEG-eligible channels so
    // channel paging NEVER changes the Common Average Reference and mV/uV/µV convert cleanly!
    let readIndices = visible;
    let carPool: number[] = [];
    if (this._montage === "car" && visible.length > 0) {
      const refCh = rec.channels.find((c) => c.isEegEligible);
      const refScale = refCh ? voltageScaleToUv(refCh.unit) : undefined;
      const refUnit = refCh?.unit.trim().toLowerCase().replace(/μ/g, "µ") ?? "";
      const refSr = refCh?.sampleRate ?? 0;
      carPool = refCh
        ? rec.channels
            .filter((c) => {
              if (!c.isEegEligible || Math.abs(c.sampleRate - refSr) >= 1e-3) return false;
              if (refScale !== undefined) return voltageScaleToUv(c.unit) !== undefined;
              return c.unit.trim().toLowerCase().replace(/μ/g, "µ") === refUnit;
            })
            .map((c) => c.index)
        : [];
      if (carPool.length >= 2) {
        readIndices = [...new Set([...visible, ...carPool])];
      } else {
        carPool = [];
      }
    }

    let win;
    try {
      win = await rec.readWindow(this._startSec, this._windowSec, readIndices);
    } catch (err) {
      if (gen === this._renderGen) this._hoverEl.textContent = errorMessage(err);
      return;
    }
    if (gen !== this._renderGen || this.isDisposed) return;

    // 1. Convert voltage-unit channels to µV and compute CAR reference BEFORE demean/decimation.
    const processed = new Map<number, EegSegment[]>();
    const carSegsByKey = new Map<string, { sum: Float64Array; count: number }>();

    if (carPool.length >= 2) {
      for (const ci of carPool) {
        const scale = voltageScaleToUv(rec.channels[ci].unit) ?? 1;
        const segs = win.segments.get(ci) ?? [];
        for (const seg of segs) {
          const key = `${seg.startSec.toFixed(6)}:${seg.values.length}`;
          let acc = carSegsByKey.get(key);
          if (!acc) {
            acc = { sum: new Float64Array(seg.values.length), count: 0 };
            carSegsByKey.set(key, acc);
          }
          for (let i = 0; i < seg.values.length; i++) acc.sum[i] += seg.values[i] * scale;
          acc.count++;
        }
      }
    }

    const stats: RenderedChannelStats[] = [];
    for (const ci of visible) {
      const ch = rec.channels[ci];
      const scale = voltageScaleToUv(ch.unit) ?? 1;
      const segs = win.segments.get(ci) ?? [];
      const outSegs: EegSegment[] = [];
      let chMin = Infinity;
      let chMax = -Infinity;
      let chSamples = 0;

      for (const seg of segs) {
        const vals = new Float64Array(seg.values.length);
        for (let i = 0; i < seg.values.length; i++) vals[i] = seg.values[i] * scale;
        if (carPool.includes(ci)) {
          const key = `${seg.startSec.toFixed(6)}:${seg.values.length}`;
          const acc = carSegsByKey.get(key);
          if (acc && acc.count >= 2) {
            for (let i = 0; i < vals.length; i++) {
              vals[i] -= acc.sum[i] / acc.count;
            }
          }
        }
        if (this._demean && vals.length > 0) {
          let sum = 0;
          for (let i = 0; i < vals.length; i++) sum += vals[i];
          const mean = sum / vals.length;
          for (let i = 0; i < vals.length; i++) vals[i] -= mean;
        }
        for (let i = 0; i < vals.length; i++) {
          const v = vals[i];
          if (v < chMin) chMin = v;
          if (v > chMax) chMax = v;
        }
        chSamples += vals.length;
        outSegs.push({ startSec: seg.startSec, sampleRate: seg.sampleRate, values: vals });
      }
      processed.set(ci, outSegs);
      stats.push({
        label: ch.label,
        min: Number.isFinite(chMin) ? chMin : 0,
        max: Number.isFinite(chMax) ? chMax : 0,
        samples: chSamples,
      });
    }

    this._lastSegments = processed;
    this._lastStats = stats;
    this._lastMarkers = [
      ...rec.markers.filter((m) => m.onsetSec >= this._startSec && m.onsetSec <= this._startSec + this._windowSec),
      ...win.windowMarkers.filter((m) => m.onsetSec >= this._startSec && m.onsetSec <= this._startSec + this._windowSec),
    ];
    this.node.dataset.eegState = JSON.stringify({
      format: rec.format,
      durationSec: rec.durationSec,
      channelCount: rec.channels.length,
      montage: this._montage,
      demean: this._demean,
      carPoolSize: carPool.length,
      markers: this._lastMarkers,
      stats: this._lastStats,
      warnings: rec.warnings,
    });
    this._drawCurrent();
  }

  private _drawCurrent(): void {
    const rec = this._recording;
    if (!rec) return;
    const rect = this._canvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.floor(rect.width));
    const cssH = Math.max(180, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._canvas.width = Math.floor(cssW * dpr);
    this._canvas.height = Math.floor(cssH * dpr);

    const ctx = this._canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const padLeft = 72;
    const padRight = 14;
    const padTop = 20;
    const padBottom = 24;
    const plotW = Math.max(40, cssW - padLeft - padRight);
    const plotH = Math.max(40, cssH - padTop - padBottom);

    ctx.fillStyle = "#111318";
    ctx.fillRect(0, 0, cssW, cssH);

    // Time grid
    ctx.strokeStyle = "#222631";
    ctx.lineWidth = 1;
    const ticks = 10;
    ctx.fillStyle = "#8a92a0";
    ctx.font = "10px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    for (let i = 0; i <= ticks; i++) {
      const frac = i / ticks;
      const x = padLeft + frac * plotW;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
      const t = this._startSec + frac * this._windowSec;
      ctx.fillText(`${t.toFixed(1)}s`, x, padTop + plotH + 15);
    }

    // Event markers
    for (const mk of this._lastMarkers) {
      const frac = (mk.onsetSec - this._startSec) / this._windowSec;
      if (frac < 0 || frac > 1) continue;
      const x = padLeft + frac * plotW;
      ctx.strokeStyle = "rgba(245, 196, 107, 0.7)";
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
      ctx.fillStyle = "#f5c46b";
      ctx.textAlign = "left";
      ctx.fillText(mk.label.slice(0, 18), x + 3, padTop + 10);
    }

    const visible = this._visibleChannelIndices();
    const n = visible.length;
    if (!n) return;
    const rowH = plotH / n;
    const pxPerUv = (rowH * 0.45) / this._uvPerDiv;

    // Draw each channel with pixel-column min/max envelope decimation so single-sample spikes survive!
    for (let row = 0; row < n; row++) {
      const ci = visible[row];
      const ch = rec.channels[ci];
      const midY = padTop + (row + 0.5) * rowH;

      // Baseline + label
      ctx.strokeStyle = "#1c202a";
      ctx.beginPath();
      ctx.moveTo(padLeft, midY);
      ctx.lineTo(padLeft + plotW, midY);
      ctx.stroke();

      ctx.fillStyle = "#cfd5e0";
      ctx.font = "11px ui-monospace, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.fillText(ch.label.slice(0, 10), padLeft - 8, midY + 4);

      const segs = this._lastSegments.get(ci) ?? [];
      ctx.strokeStyle = "#5aa9ff";
      ctx.lineWidth = 1.1;

      for (const seg of segs) {
        if (!seg.values.length) continue;
        const samplesPerPixel = (this._windowSec * seg.sampleRate) / plotW;
        ctx.beginPath();
        let penDown = false;

        if (samplesPerPixel <= 2) {
          for (let i = 0; i < seg.values.length; i++) {
            const t = seg.startSec + i / seg.sampleRate;
            if (t < this._startSec || t > this._startSec + this._windowSec) continue;
            const x = padLeft + ((t - this._startSec) / this._windowSec) * plotW;
            const y = midY - seg.values[i] * pxPerUv;
            if (!penDown) {
              ctx.moveTo(x, y);
              penDown = true;
            } else {
              ctx.lineTo(x, y);
            }
          }
        } else {
          // Min/max envelope per pixel column
          const cols = Math.floor(plotW);
          for (let col = 0; col < cols; col++) {
            const t0 = this._startSec + (col / cols) * this._windowSec;
            const t1 = this._startSec + ((col + 1) / cols) * this._windowSec;
            const i0 = Math.max(0, Math.floor((t0 - seg.startSec) * seg.sampleRate));
            const i1 = Math.min(seg.values.length, Math.ceil((t1 - seg.startSec) * seg.sampleRate));
            if (i1 <= i0) {
              penDown = false;
              continue;
            }
            let mn = Infinity;
            let mx = -Infinity;
            for (let i = i0; i < i1; i++) {
              const v = seg.values[i];
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
            const x = padLeft + col + 0.5;
            const yTop = midY - mx * pxPerUv;
            const yBot = midY - mn * pxPerUv;
            if (!penDown) {
              ctx.moveTo(x, yTop);
              penDown = true;
            } else {
              ctx.lineTo(x, yTop);
            }
            if (yBot !== yTop) ctx.lineTo(x, yBot);
          }
        }
        ctx.stroke();
      }
    }
  }

  private _handleHover(event: MouseEvent): void {
    const rec = this._recording;
    if (!rec) return;
    const rect = this._canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const padLeft = 72;
    const padRight = 14;
    const padTop = 20;
    const padBottom = 24;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    const plotH = Math.max(40, rect.height - padTop - padBottom);
    if (x < padLeft || x > padLeft + plotW || y < padTop || y > padTop + plotH) return;

    const visible = this._visibleChannelIndices();
    if (!visible.length) return;
    const row = Math.min(visible.length - 1, Math.max(0, Math.floor(((y - padTop) / plotH) * visible.length)));
    const ci = visible[row];
    const ch = rec.channels[ci];
    const t = this._startSec + ((x - padLeft) / plotW) * this._windowSec;
    const segs = this._lastSegments.get(ci) ?? [];

    let valText = "gap (no data)";
    const displayUnit = voltageScaleToUv(ch.unit) !== undefined ? "µV" : ch.unit;
    for (const seg of segs) {
      const idx = Math.round((t - seg.startSec) * seg.sampleRate);
      if (idx >= 0 && idx < seg.values.length) {
        valText = `${seg.values[idx].toFixed(2)} ${displayUnit}`;
        break;
      }
    }
    this._hoverEl.textContent = `${ch.label} @ ${t.toFixed(3)} s: ${valText}`;
  }
}

class EegWidgetFactory extends ABCWidgetFactory<DocumentWidget<EegViewerWidget>> {
  protected createNewWidget(context: DocumentRegistry.Context): DocumentWidget<EegViewerWidget> {
    const path = stripDrivePrefix(context.path);
    const content = new EegViewerWidget(path);
    return new DocumentWidget({ content, context });
  }
}

export const neurodeskEegPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:eeg-viewer",
  description: "Registers bounded-range EDF/EDF+/BDF/BDF+/BrainVision EEG trace viewer.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const registry = app.docRegistry;
    registry.addModelFactory(new EegModelFactory());

    registry.addFileType({
      name: "neurodesk-edf",
      displayName: "EEG Recording (EDF/BDF)",
      extensions: [".edf", ".EDF", ".bdf", ".BDF"],
      mimeTypes: ["application/octet-stream"],
      fileFormat: "base64",
    });

    registry.addFileType({
      name: "neurodesk-brainvision",
      displayName: "BrainVision EEG Header (.vhdr)",
      extensions: [".vhdr", ".VHDR"],
      mimeTypes: ["text/plain"],
      fileFormat: "text",
    });

    const factory = new EegWidgetFactory({
      name: FACTORY_NAME,
      modelName: MODEL_NAME,
      fileTypes: ["neurodesk-edf", "neurodesk-brainvision"],
      defaultFor: ["neurodesk-edf", "neurodesk-brainvision"],
      readOnly: true,
    });
    registry.addWidgetFactory(factory);
  },
};
