import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge";
import {
  buildChannelDerivations,
  buildFilterChain,
  computeWelchPsd,
  deriveBidsEventsPath,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  MAX_BIDS_EVENTS_BYTES,
  parseBidsEventsTsv,
  voltageScaleToUv,
  type ChannelDerivation,
  type EegFilterConfig,
  type EegMontageMode,
  type ParsedBidsEvent,
  type WelchPsdResult,
} from "./eeg-dsp";
import { openEegRecording, type EegMarker, type EegRecording, type EegSegment } from "./eeg-parsers";

const FACTORY_NAME = "Neurodesk EEG Viewer";
const MODEL_NAME = "neurodesk-eeg-model";

function stripDrivePrefix(path: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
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
  id: string;
  label: string;
  min: number;
  max: number;
  samples: number;
  fs: number;
}

type MarkerSourceMode = "both" | "file" | "bids";

interface DisplayMarker {
  onsetSec: number;
  durationSec: number;
  label: string;
  source: "file" | "bids";
}

const FREQ_BANDS: { name: string; lo: number; hi: number; color: string }[] = [
  { name: "δ", lo: 0.5, hi: 4, color: "rgba(90, 169, 255, 0.14)" },
  { name: "θ", lo: 4, hi: 8, color: "rgba(76, 195, 138, 0.14)" },
  { name: "α", lo: 8, hi: 13, color: "rgba(245, 196, 107, 0.18)" },
  { name: "β", lo: 13, hi: 30, color: "rgba(186, 128, 255, 0.14)" },
  { name: "γ", lo: 30, hi: 80, color: "rgba(255, 107, 107, 0.12)" },
];

/** Crops a segment's samples strictly to `[winStart, winEnd]` without losing sample timing. */
function cropSegmentToWindow(seg: EegSegment, winStart: number, winEnd: number): EegSegment | undefined {
  if (!seg.values.length || !(seg.sampleRate > 0)) return undefined;
  const i0 = Math.max(0, Math.ceil((winStart - seg.startSec) * seg.sampleRate - 1e-9));
  const i1 = Math.min(seg.values.length, Math.floor((winEnd - seg.startSec) * seg.sampleRate + 1e-9) + 1);
  if (i1 <= i0) return undefined;
  return {
    startSec: seg.startSec + i0 / seg.sampleRate,
    sampleRate: seg.sampleRate,
    values: seg.values.subarray(i0, i1).slice(),
  };
}

/** Subtracts overlapping sample runs of `negSegs` from `posSegs` at identical sample rates. */
function subtractSegments(
  posSegs: EegSegment[],
  posScale: number,
  negSegs: EegSegment[],
  negScale: number,
): EegSegment[] {
  const out: EegSegment[] = [];
  for (const p of posSegs) {
    if (!p.values.length || !(p.sampleRate > 0)) continue;
    const sr = p.sampleRate;
    const pEnd = p.startSec + (p.values.length - 1) / sr;
    for (const q of negSegs) {
      if (!q.values.length || Math.abs(q.sampleRate - sr) >= 1e-3) continue;
      const qEnd = q.startSec + (q.values.length - 1) / sr;
      const ovStart = Math.max(p.startSec, q.startSec);
      const ovEnd = Math.min(pEnd, qEnd);
      if (ovEnd < ovStart - 0.5 / sr) continue;
      const pi0 = Math.max(0, Math.round((ovStart - p.startSec) * sr));
      const qi0 = Math.max(0, Math.round((ovStart - q.startSec) * sr));
      const count = Math.min(p.values.length - pi0, q.values.length - qi0);
      if (count <= 0) continue;
      const vals = new Float64Array(count);
      for (let i = 0; i < count; i++) {
        vals[i] = p.values[pi0 + i] * posScale - q.values[qi0 + i] * negScale;
      }
      out.push({ startSec: p.startSec + pi0 / sr, sampleRate: sr, values: vals });
    }
  }
  return out;
}

/** Binary search for first index with `arr[idx].onsetSec >= target` (or overlapping interval). */
function filterSortedBidsEvents(events: ParsedBidsEvent[], winStart: number, winEnd: number): DisplayMarker[] {
  if (!events.length) return [];
  // Scan from first event whose onset <= winEnd; track long-duration events starting before winStart.
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].onsetSec <= winEnd) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  // Find earliest potential starting point (backtrack slightly or scan bounded window if intervals exist).
  let startIdx = 0;
  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].onsetSec < winStart - 600) lo = mid + 1;
    else hi = mid;
  }
  startIdx = lo;

  const out: DisplayMarker[] = [];
  for (let i = startIdx; i < upper; i++) {
    const ev = events[i];
    const evEnd = ev.onsetSec + Math.max(0, ev.durationSec);
    if (evEnd >= winStart && ev.onsetSec <= winEnd) {
      out.push({
        onsetSec: ev.onsetSec,
        durationSec: ev.durationSec,
        label: ev.label,
        source: "bids",
      });
    }
  }
  return out;
}

class EegViewerWidget extends Widget {
  private readonly _path: string;
  private readonly _infoEl: HTMLDivElement;
  private readonly _hoverEl: HTMLDivElement;
  private readonly _windowSelect: HTMLSelectElement;
  private readonly _scaleSelect: HTMLSelectElement;
  private readonly _montageSelect: HTMLSelectElement;
  private readonly _hpSelect: HTMLSelectElement;
  private readonly _lpSelect: HTMLSelectElement;
  private readonly _notchSelect: HTMLSelectElement;
  private readonly _markerSourceSelect: HTMLSelectElement;
  private readonly _psdToggleBtn: HTMLButtonElement;
  private readonly _demeanCb: HTMLInputElement;
  private readonly _pageEl: HTMLSpanElement;
  private readonly _timeInput: HTMLInputElement;
  private readonly _canvas: HTMLCanvasElement;
  private readonly _psdDrawer: HTMLDivElement;
  private readonly _psdChannelSelect: HTMLSelectElement;
  private readonly _psdMetaEl: HTMLSpanElement;
  private readonly _psdCanvas: HTMLCanvasElement;
  private readonly _resizeObs: ResizeObserver;

  private _recording: EegRecording | undefined;
  private _bidsEvents: ParsedBidsEvent[] = [];
  private _bidsEventsPath: string | undefined;
  private _bidsEventsTruncated = false;
  private _markerSource: MarkerSourceMode = "both";
  private _startSec = 0;
  private _windowSec = 10;
  private _uvPerDiv = 100;
  private _montage: EegMontageMode = "raw";
  private _filter: EegFilterConfig = { highPassHz: 0, lowPassHz: 0, notchHz: 0, notchQ: 30 };
  private _demean = true;
  private _chPage = 0;
  private readonly _chPerPage = 16;
  private _loadGen = 0;
  private _renderGen = 0;
  private _derivations: ChannelDerivation[] = [];
  private _lastSegments = new Map<string, EegSegment[]>();
  private _lastCarPoolSize = 0;
  private _lastMarkers: DisplayMarker[] = [];
  private _lastStats: RenderedChannelStats[] = [];
  private _psdOpen = false;
  private _psdChannelId = "";
  private _lastPsd: WelchPsdResult | undefined;

  constructor(path: string) {
    super();
    this._path = path;
    this.addClass("nd-eeg-viewer");
    this.node.style.cssText =
      "display:flex;flex-direction:column;width:100%;height:100%;background:#111318;color:#e6e8ec;font-family:system-ui,-apple-system,sans-serif;font-size:12px;overflow:hidden;";

    const bar = document.createElement("div");
    bar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;background:#1a1d24;border-bottom:1px solid #2c313b;";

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
    this._timeInput.style.width = "120px";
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
      this._drawCurrent();
    });

    this._montageSelect = document.createElement("select");
    this._montageSelect.setAttribute("aria-label", "Montage");
    this._montageSelect.style.cssText = SELECT_CSS;
    this._montageSelect.append(
      new Option("Raw", "raw"),
      new Option("CAR (EEG avg)", "car"),
      new Option("Bipolar (10–20)", "bipolar"),
      new Option("Adjacent diff", "adjacent"),
    );
    this._montageSelect.addEventListener("change", () => {
      this._montage = this._montageSelect.value as EegMontageMode;
      this._chPage = 0;
      this._rebuildDerivations();
      void this._renderWindow();
    });

    this._hpSelect = document.createElement("select");
    this._hpSelect.setAttribute("aria-label", "High-pass filter");
    this._hpSelect.title = "Zero-phase 2nd-order Butterworth high-pass (filtfilt, −6 dB at cutoff)";
    this._hpSelect.style.cssText = SELECT_CSS;
    for (const [val, lbl] of [["0", "HP: Off"], ["0.5", "HP: 0.5 Hz"], ["1", "HP: 1 Hz"]] as const) {
      this._hpSelect.append(new Option(lbl, val));
    }
    this._hpSelect.addEventListener("change", () => {
      this._filter = { ...this._filter, highPassHz: Number(this._hpSelect.value) };
      this._syncDemeanCheckbox();
      void this._renderWindow();
    });

    this._lpSelect = document.createElement("select");
    this._lpSelect.setAttribute("aria-label", "Low-pass filter");
    this._lpSelect.title = "Zero-phase 2nd-order Butterworth low-pass (filtfilt, −6 dB at cutoff)";
    this._lpSelect.style.cssText = SELECT_CSS;
    for (const [val, lbl] of [["0", "LP: Off"], ["30", "LP: 30 Hz"], ["45", "LP: 45 Hz"], ["70", "LP: 70 Hz"]] as const) {
      this._lpSelect.append(new Option(lbl, val));
    }
    this._lpSelect.addEventListener("change", () => {
      this._filter = { ...this._filter, lowPassHz: Number(this._lpSelect.value) };
      void this._renderWindow();
    });

    this._notchSelect = document.createElement("select");
    this._notchSelect.setAttribute("aria-label", "Notch filter");
    this._notchSelect.title = "Zero-phase IIR line-noise notch filter (Q=30)";
    this._notchSelect.style.cssText = SELECT_CSS;
    for (const [val, lbl] of [["0", "Notch: Off"], ["50", "Notch: 50 Hz"], ["60", "Notch: 60 Hz"]] as const) {
      this._notchSelect.append(new Option(lbl, val));
    }
    this._notchSelect.addEventListener("change", () => {
      this._filter = { ...this._filter, notchHz: Number(this._notchSelect.value) };
      void this._renderWindow();
    });

    this._markerSourceSelect = document.createElement("select");
    this._markerSourceSelect.setAttribute("aria-label", "Event marker source");
    this._markerSourceSelect.title = "Choose whether to display file annotations, BIDS *_events.tsv, or both";
    this._markerSourceSelect.style.cssText = SELECT_CSS;
    this._markerSourceSelect.append(
      new Option("Events: Both", "both"),
      new Option("Events: File", "file"),
      new Option("Events: BIDS", "bids"),
    );
    this._markerSourceSelect.addEventListener("change", () => {
      this._markerSource = this._markerSourceSelect.value as MarkerSourceMode;
      void this._renderWindow();
    });

    const demeanWrap = document.createElement("label");
    demeanWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer;";
    demeanWrap.title = "Subtract per-window mean (automatically disabled when high-pass filter is active)";
    this._demeanCb = document.createElement("input");
    this._demeanCb.type = "checkbox";
    this._demeanCb.checked = this._demean;
    this._demeanCb.addEventListener("change", () => {
      this._demean = this._demeanCb.checked;
      void this._renderWindow();
    });
    demeanWrap.append(this._demeanCb, document.createTextNode("Demean"));

    this._psdToggleBtn = document.createElement("button");
    this._psdToggleBtn.type = "button";
    this._psdToggleBtn.textContent = "PSD";
    this._psdToggleBtn.title = "Toggle Welch Power Spectral Density drawer";
    this._psdToggleBtn.style.cssText = BTN_CSS;
    this._psdToggleBtn.addEventListener("click", () => {
      this._psdOpen = !this._psdOpen;
      this._psdDrawer.style.display = this._psdOpen ? "flex" : "none";
      this._psdToggleBtn.style.borderColor = this._psdOpen ? "#5aa9ff" : "#3c4250";
      if (this._psdOpen) this._updatePsd();
      this._drawCurrent();
    });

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
      if ((this._chPage + 1) * this._chPerPage < this._derivations.length) {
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
      this._hpSelect,
      this._lpSelect,
      this._notchSelect,
      this._markerSourceSelect,
      demeanWrap,
      this._psdToggleBtn,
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
    canvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:160px;";
    this._canvas = document.createElement("canvas");
    this._canvas.style.cssText = "display:block;width:100%;height:100%;";
    this._canvas.addEventListener("mousemove", (e) => this._handleHover(e));
    canvasWrap.append(this._canvas);

    // Collapsible Welch PSD spectrum drawer
    this._psdDrawer = document.createElement("div");
    this._psdDrawer.className = "nd-eeg-psd-drawer";
    this._psdDrawer.style.cssText =
      "display:none;flex-direction:column;height:190px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
    const psdBar = document.createElement("div");
    psdBar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
    const psdTitle = document.createElement("strong");
    psdTitle.textContent = "Welch PSD (dB µV²/Hz)";
    this._psdChannelSelect = document.createElement("select");
    this._psdChannelSelect.setAttribute("aria-label", "PSD channel");
    this._psdChannelSelect.style.cssText = SELECT_CSS;
    this._psdChannelSelect.addEventListener("change", () => {
      this._psdChannelId = this._psdChannelSelect.value;
      this._updatePsd();
    });
    this._psdMetaEl = document.createElement("span");
    this._psdMetaEl.style.cssText = "color:#9aa1ad;";
    psdBar.append(psdTitle, this._psdChannelSelect, this._psdMetaEl);

    const psdCanvasWrap = document.createElement("div");
    psdCanvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:110px;";
    this._psdCanvas = document.createElement("canvas");
    this._psdCanvas.style.cssText = "display:block;width:100%;height:100%;";
    psdCanvasWrap.append(this._psdCanvas);
    this._psdDrawer.append(psdBar, psdCanvasWrap);

    this.node.append(bar, statusBar, canvasWrap, this._psdDrawer);

    this._resizeObs = new ResizeObserver(() => {
      if (this._recording) {
        this._drawCurrent();
        if (this._psdOpen) this._drawPsd();
      }
    });
    this._resizeObs.observe(canvasWrap);
    this._resizeObs.observe(psdCanvasWrap);

    // Expose deterministic state inspector for automated smoke verification.
    (this.node as unknown as { __ndEegState?: () => object }).__ndEegState = () => this._exportState();

    void this._load();
  }

  private _exportState(): object {
    const psdSummary = this._lastPsd && !this._lastPsd.insufficientData
      ? (() => {
          let peakIdx = 1;
          for (let i = 2; i < this._lastPsd!.psd.length; i++) {
            if (this._lastPsd!.psd[i] > this._lastPsd!.psd[peakIdx]) peakIdx = i;
          }
          let totalPower = 0;
          for (let i = 0; i < this._lastPsd!.psd.length; i++) {
            totalPower += this._lastPsd!.psd[i] * this._lastPsd!.df;
          }
          return {
            channelId: this._psdChannelId,
            df: this._lastPsd!.df,
            nperseg: this._lastPsd!.nperseg,
            segmentCount: this._lastPsd!.segmentCount,
            peakFreqHz: this._lastPsd!.freqs[peakIdx] ?? 0,
            peakDb: this._lastPsd!.db[peakIdx] ?? -240,
            integratedPowerUv2: totalPower,
          };
        })()
      : null;

    return {
      ready: Boolean(this._recording),
      format: this._recording?.format,
      channels: this._recording?.channels.length ?? 0,
      channelCount: this._recording?.channels.length ?? 0,
      carPoolSize: this._lastCarPoolSize,
      derivations: this._derivations.map((d) => ({ id: d.id, label: d.label, fs: d.sampleRate })),
      durationSec: this._recording?.durationSec ?? 0,
      startSec: this._startSec,
      windowSec: this._windowSec,
      markers: this._lastMarkers,
      markerSource: this._markerSource,
      bidsEventsPath: this._bidsEventsPath ?? null,
      bidsEventsCount: this._bidsEvents.length,
      bidsEventsTruncated: this._bidsEventsTruncated,
      warnings: this._recording?.warnings ?? [],
      montage: this._montage,
      filter: this._filter,
      demean: this._demean && this._filter.highPassHz === 0,
      psdOpen: this._psdOpen,
      psd: psdSummary,
      stats: this._lastStats,
    };
  }

  override dispose(): void {
    this._loadGen++;
    this._renderGen++;
    this._resizeObs.disconnect();
    super.dispose();
  }

  private _syncDemeanCheckbox(): void {
    const hpActive = this._filter.highPassHz > 0;
    this._demeanCb.disabled = hpActive;
    if (hpActive) this._demeanCb.checked = false;
    else this._demeanCb.checked = this._demean;
  }

  private _updateFilterOptionAvailability(): void {
    const rec = this._recording;
    if (!rec || !rec.channels.length) return;
    const maxFs = Math.max(...rec.channels.map((c) => c.sampleRate));
    for (const opt of Array.from(this._lpSelect.options)) {
      const hz = Number(opt.value);
      opt.disabled = hz > 0 && hz >= 0.4 * maxFs;
    }
    if (this._filter.lowPassHz > 0 && this._filter.lowPassHz >= 0.4 * maxFs) {
      this._filter = { ...this._filter, lowPassHz: 0 };
      this._lpSelect.value = "0";
    }
    for (const opt of Array.from(this._notchSelect.options)) {
      const hz = Number(opt.value);
      opt.disabled = hz > 0 && hz >= 0.45 * maxFs;
    }
    if (this._filter.notchHz > 0 && this._filter.notchHz >= 0.45 * maxFs) {
      this._filter = { ...this._filter, notchHz: 0 };
      this._notchSelect.value = "0";
    }
  }

  private _rebuildDerivations(): void {
    const rec = this._recording;
    if (!rec) {
      this._derivations = [];
      return;
    }
    // Check bipolar & adjacent availability to annotate dropdown options honestly.
    const bipolarCheck = buildChannelDerivations(rec.channels, "bipolar");
    const bipolarOpt = this._montageSelect.querySelector<HTMLOptionElement>('option[value="bipolar"]');
    if (bipolarOpt) {
      bipolarOpt.disabled = bipolarCheck.derivations.length === 0;
      bipolarOpt.title = bipolarCheck.unavailableReason ?? "Standard 10–20 double-banana bipolar montage";
    }
    const adjCheck = buildChannelDerivations(rec.channels, "adjacent");
    const adjOpt = this._montageSelect.querySelector<HTMLOptionElement>('option[value="adjacent"]');
    if (adjOpt) {
      adjOpt.disabled = adjCheck.derivations.length === 0;
      adjOpt.title = adjCheck.unavailableReason ?? "Adjacent voltage channel difference";
    }

    const res = buildChannelDerivations(rec.channels, this._montage);
    if (res.derivations.length === 0 && this._montage !== "raw") {
      this._montage = "raw";
      this._montageSelect.value = "raw";
      this._derivations = buildChannelDerivations(rec.channels, "raw").derivations;
    } else {
      this._derivations = res.derivations;
    }

    // Refresh PSD channel selector with voltage-eligible derivations
    const prevId = this._psdChannelId;
    this._psdChannelSelect.replaceChildren();
    const voltageDerivs = this._derivations.filter((d) => d.isVoltage && d.isEegEligible);
    for (const d of voltageDerivs) {
      this._psdChannelSelect.append(new Option(d.label, d.id));
    }
    if (voltageDerivs.some((d) => d.id === prevId)) {
      this._psdChannelId = prevId;
      this._psdChannelSelect.value = prevId;
    } else {
      this._psdChannelId = voltageDerivs[0]?.id ?? "";
      this._psdChannelSelect.value = this._psdChannelId;
    }
  }

  private _seek(sec: number): void {
    if (!this._recording) return;
    const maxStart = Math.max(0, this._recording.durationSec - this._windowSec);
    this._startSec = Math.max(0, Math.min(maxStart, sec));
    this._timeInput.value = String(this._startSec);
    void this._renderWindow();
  }

  private async _loadBidsEvents(gen: number): Promise<void> {
    const eventsPath = deriveBidsEventsPath(this._path);
    if (!eventsPath) return;
    const bridge = getBridge();
    try {
      const st = await bridge.stat(eventsPath);
      if (gen !== this._loadGen || this.isDisposed || st.dir || st.size <= 0) return;
      const toRead = Math.min(st.size, MAX_BIDS_EVENTS_BYTES);
      const raw = await bridge.readRange(eventsPath, 0, toRead);
      if (gen !== this._loadGen || this.isDisposed) return;
      const text = new TextDecoder("utf-8").decode(raw);
      const parsed = parseBidsEventsTsv(text);
      this._bidsEvents = parsed.events;
      this._bidsEventsPath = eventsPath;
      this._bidsEventsTruncated = parsed.truncated || st.size > MAX_BIDS_EVENTS_BYTES;
      this._updateInfoBar();
      void this._renderWindow();
    } catch {
      // No sibling *_events.tsv present — normal for standalone recordings.
    }
  }

  private _updateInfoBar(): void {
    const rec = this._recording;
    if (!rec) return;
    const warnSuffix = rec.warnings.length ? ` · ⚠ ${rec.warnings[0]}` : "";
    const srSet = [...new Set(rec.channels.map((c) => Math.round(c.sampleRate)))];
    const srText = srSet.length === 1 ? `${srSet[0]} Hz` : `${srSet.join("/")} Hz`;
    const bidsText = this._bidsEventsPath
      ? ` · BIDS events: ${this._bidsEvents.length}${this._bidsEventsTruncated ? "+" : ""}`
      : "";
    this._infoEl.textContent =
      `${rec.format} · ${rec.channels.length} ch · ${srText} · ${rec.durationSec.toFixed(2)} s · ${rec.markers.length} file marker(s)${bidsText}${warnSuffix}`;
  }

  private async _load(): Promise<void> {
    const gen = ++this._loadGen;
    try {
      const rec = await openEegRecording(getBridge(), this._path);
      if (gen !== this._loadGen || this.isDisposed) return;
      this._recording = rec;
      const maxStart = Math.max(0, rec.durationSec - this._windowSec);
      this._timeInput.max = String(maxStart);
      if (rec.durationSec > 0 && rec.durationSec < this._windowSec) {
        this._windowSec = rec.durationSec <= 1 ? 1 : rec.durationSec <= 5 ? 5 : 10;
        this._windowSelect.value = String(this._windowSec);
      }
      this._updateFilterOptionAvailability();
      this._rebuildDerivations();
      this._syncDemeanCheckbox();
      this._updateInfoBar();
      await this._loadBidsEvents(gen);
      if (gen !== this._loadGen || this.isDisposed) return;
      await this._renderWindow();
    } catch (err) {
      this._infoEl.textContent = `Could not open EEG recording: ${errorMessage(err)}`;
    }
  }

  private _visibleDerivations(): ChannelDerivation[] {
    const start = this._chPage * this._chPerPage;
    return this._derivations.slice(start, start + this._chPerPage);
  }

  private async _renderWindow(): Promise<void> {
    const rec = this._recording;
    if (!rec) return;
    const gen = ++this._renderGen;

    const visible = this._visibleDerivations();
    const totalDerivs = this._derivations.length;
    this._pageEl.textContent = totalDerivs
      ? `Ch ${this._chPage * this._chPerPage + 1}–${this._chPage * this._chPerPage + visible.length} / ${totalDerivs}`
      : "No signal channels";

    // Also include the currently selected PSD channel if PSD drawer is open and off-page.
    const psdDeriv = this._psdOpen && this._psdChannelId
      ? this._derivations.find((d) => d.id === this._psdChannelId)
      : undefined;
    const activeDerivs = psdDeriv && !visible.some((d) => d.id === psdDeriv.id)
      ? [...visible, psdDeriv]
      : visible;

    const neededRaw = new Set<number>();
    for (const d of activeDerivs) {
      neededRaw.add(d.posIdx);
      if (d.negIdx !== undefined) neededRaw.add(d.negIdx);
    }

    // For CAR, read ALL voltage-compatible, sample-rate-aligned EEG-eligible channels so
    // channel paging NEVER alters the Common Average Reference.
    let carPool: number[] = [];
    if (this._montage === "car" && activeDerivs.length > 0) {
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
        for (const ci of carPool) neededRaw.add(ci);
      } else {
        carPool = [];
      }
    }

    // Read bounded context margins on both sides of the viewport when filters are active so
    // zero-phase `filtfilt` traces remain invariant while panning/scrolling!
    const marginSec = filterContextMarginSec(this._filter);
    const winStart = this._startSec;
    const winEnd = this._startSec + this._windowSec;
    const readStart = Math.max(0, winStart - marginSec);
    const readEnd = Math.min(rec.durationSec || winEnd + marginSec, winEnd + marginSec);
    const readDur = Math.max(this._windowSec, readEnd - readStart);

    let win;
    try {
      win = await rec.readWindow(readStart, readDur, [...neededRaw]);
    } catch (err) {
      if (gen === this._renderGen) this._hoverEl.textContent = errorMessage(err);
      return;
    }
    if (gen !== this._renderGen || this.isDisposed) return;

    // 1. Compute CAR reference across the full margin window BEFORE filtering/cropping.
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

    // 2. Build each derived channel, apply per-rate zero-phase filters on contiguous finite runs,
    //    crop strictly to [winStart, winEnd], and optionally demean when HP is off.
    const processed = new Map<string, EegSegment[]>();
    const stats: RenderedChannelStats[] = [];
    const applyDemean = this._demean && this._filter.highPassHz === 0;

    for (const deriv of activeDerivs) {
      const posCh = rec.channels[deriv.posIdx];
      const posScale = voltageScaleToUv(posCh.unit) ?? 1;
      const posSegs = win.segments.get(deriv.posIdx) ?? [];

      let rawDerived: EegSegment[];
      if (deriv.negIdx !== undefined) {
        const negCh = rec.channels[deriv.negIdx];
        const negScale = voltageScaleToUv(negCh.unit) ?? 1;
        const negSegs = win.segments.get(deriv.negIdx) ?? [];
        rawDerived = subtractSegments(posSegs, posScale, negSegs, negScale);
      } else {
        rawDerived = posSegs.map((seg) => {
          const vals = new Float64Array(seg.values.length);
          for (let i = 0; i < seg.values.length; i++) vals[i] = seg.values[i] * posScale;
          if (carPool.includes(deriv.posIdx)) {
            const key = `${seg.startSec.toFixed(6)}:${seg.values.length}`;
            const acc = carSegsByKey.get(key);
            if (acc && acc.count >= 2) {
              for (let i = 0; i < vals.length; i++) vals[i] -= acc.sum[i] / acc.count;
            }
          }
          return { startSec: seg.startSec, sampleRate: seg.sampleRate, values: vals };
        });
      }

      // Skip filtering non-voltage / non-EEG trigger/status channels.
      const chain = deriv.isVoltage && deriv.isEegEligible
        ? buildFilterChain(this._filter, deriv.sampleRate)
        : [];

      const outSegs: EegSegment[] = [];
      let chMin = Infinity;
      let chMax = -Infinity;
      let chSamples = 0;

      for (const seg of rawDerived) {
        const filtered = chain.length > 0 ? filterContiguousFiniteRuns(seg.values, chain) : seg.values;
        const cropped = cropSegmentToWindow(
          { startSec: seg.startSec, sampleRate: seg.sampleRate, values: filtered },
          winStart,
          winEnd,
        );
        if (!cropped || !cropped.values.length) continue;

        if (applyDemean) {
          let sum = 0;
          let count = 0;
          for (let i = 0; i < cropped.values.length; i++) {
            const v = cropped.values[i];
            if (Number.isFinite(v)) {
              sum += v;
              count++;
            }
          }
          if (count > 0) {
            const mean = sum / count;
            for (let i = 0; i < cropped.values.length; i++) {
              if (Number.isFinite(cropped.values[i])) cropped.values[i] -= mean;
            }
          }
        }

        for (let i = 0; i < cropped.values.length; i++) {
          const v = cropped.values[i];
          if (!Number.isFinite(v)) continue;
          if (v < chMin) chMin = v;
          if (v > chMax) chMax = v;
        }
        chSamples += cropped.values.length;
        outSegs.push(cropped);
      }

      processed.set(deriv.id, outSegs);
      if (visible.some((v) => v.id === deriv.id)) {
        stats.push({
          id: deriv.id,
          label: deriv.label,
          min: Number.isFinite(chMin) ? chMin : 0,
          max: Number.isFinite(chMax) ? chMax : 0,
          samples: chSamples,
          fs: deriv.sampleRate,
        });
      }
    }

    this._lastSegments = processed;
    this._lastCarPoolSize = carPool.length;
    this._lastStats = stats;

    // 3. Collect markers according to explicit Marker Source toggle (`file`, `bids`, `both`).
    const markers: DisplayMarker[] = [];
    if (this._markerSource === "file" || this._markerSource === "both") {
      const addFileMarkers = (list: readonly EegMarker[]) => {
        for (const m of list) {
          const dur = Math.max(0, m.durationSec ?? 0);
          if (m.onsetSec + dur >= winStart && m.onsetSec <= winEnd) {
            markers.push({ onsetSec: m.onsetSec, durationSec: dur, label: m.label, source: "file" });
          }
        }
      };
      addFileMarkers(rec.markers);
      addFileMarkers(win.windowMarkers);
    }
    if (this._markerSource === "bids" || this._markerSource === "both") {
      markers.push(...filterSortedBidsEvents(this._bidsEvents, winStart, winEnd));
    }
    markers.sort((a, b) => a.onsetSec - b.onsetSec);
    this._lastMarkers = markers;

    if (this._psdOpen) {
      this._updatePsd();
    } else {
      this._lastPsd = undefined;
    }

    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawCurrent();
  }

  private _updatePsd(): void {
    const deriv = this._derivations.find((d) => d.id === this._psdChannelId);
    if (!deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this._lastPsd = undefined;
      this._psdMetaEl.textContent = "Select a voltage EEG channel to compute PSD.";
      this._drawPsd();
      return;
    }
    const segs = this._lastSegments.get(deriv.id) ?? [];
    const psd = computeWelchPsd(
      segs.map((s) => s.values),
      deriv.sampleRate,
    );
    this._lastPsd = psd;
    const filterNote =
      this._filter.highPassHz || this._filter.lowPassHz || this._filter.notchHz
        ? `filtered (HP ${this._filter.highPassHz || "off"}, LP ${this._filter.lowPassHz || "off"}, Notch ${this._filter.notchHz || "off"})`
        : "unfiltered";
    if (psd.insufficientData) {
      this._psdMetaEl.textContent = `${deriv.label} · ${psd.reason ?? "Insufficient data"}`;
    } else {
      let peakIdx = 1;
      for (let i = 2; i < psd.psd.length; i++) {
        if (psd.psd[i] > psd.psd[peakIdx]) peakIdx = i;
      }
      const peakHz = psd.freqs[peakIdx] ?? 0;
      this._psdMetaEl.textContent =
        `${deriv.label} (${this._montage}, ${filterNote}) · Δf=${psd.df.toFixed(2)} Hz · ${psd.segmentCount} seg(s) · nperseg=${psd.nperseg} · peak ${peakHz.toFixed(1)} Hz`;
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawPsd();
  }

  private _drawPsd(): void {
    const rect = this._psdCanvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.floor(rect.width));
    const cssH = Math.max(100, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._psdCanvas.width = Math.floor(cssW * dpr);
    this._psdCanvas.height = Math.floor(cssH * dpr);

    const ctx = this._psdCanvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#111318";
    ctx.fillRect(0, 0, cssW, cssH);

    const psd = this._lastPsd;
    if (!psd || psd.insufficientData || psd.freqs.length < 2) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(psd?.reason ?? "No PSD available for current selection.", cssW / 2, cssH / 2);
      return;
    }

    const padLeft = 48;
    const padRight = 14;
    const padTop = 14;
    const padBottom = 22;
    const plotW = Math.max(40, cssW - padLeft - padRight);
    const plotH = Math.max(40, cssH - padTop - padBottom);
    const maxFreq = Math.min(80, psd.fs / 2);

    // Draw frequency band backgrounds clipped to [0, maxFreq]
    for (const band of FREQ_BANDS) {
      if (band.lo >= maxFreq) continue;
      const hi = Math.min(band.hi, maxFreq);
      const x0 = padLeft + (band.lo / maxFreq) * plotW;
      const x1 = padLeft + (hi / maxFreq) * plotW;
      ctx.fillStyle = band.color;
      ctx.fillRect(x0, padTop, Math.max(1, x1 - x0), plotH);
      ctx.fillStyle = "#cfd5e0";
      ctx.font = "10px system-ui, sans-serif";
      ctx.textAlign = "center";
      if (x1 - x0 >= 14) ctx.fillText(band.name, (x0 + x1) / 2, padTop + 10);
    }

    // Y range in dB
    let minDb = Infinity;
    let maxDb = -Infinity;
    for (let i = 1; i < psd.freqs.length; i++) {
      if (psd.freqs[i] > maxFreq) break;
      const v = psd.db[i];
      if (v < minDb) minDb = v;
      if (v > maxDb) maxDb = v;
    }
    if (!Number.isFinite(minDb) || !Number.isFinite(maxDb)) {
      minDb = -40;
      maxDb = 40;
    }
    const yMax = Math.ceil(maxDb / 10) * 10 + 5;
    const yMin = Math.max(yMax - 80, Math.floor(minDb / 10) * 10 - 5);
    const ySpan = Math.max(10, yMax - yMin);

    // Axes & grid
    ctx.strokeStyle = "#222631";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#8a92a0";
    ctx.font = "9px ui-monospace, Menlo, monospace";
    for (let f = 0; f <= maxFreq; f += 10) {
      const x = padLeft + (f / maxFreq) * plotW;
      ctx.beginPath();
      ctx.moveTo(x, padTop);
      ctx.lineTo(x, padTop + plotH);
      ctx.stroke();
      ctx.textAlign = "center";
      ctx.fillText(`${f}Hz`, x, padTop + plotH + 14);
    }
    for (let k = 0; k <= 4; k++) {
      const val = yMin + (k / 4) * ySpan;
      const y = padTop + plotH - (k / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();
      ctx.textAlign = "right";
      ctx.fillText(`${val.toFixed(0)}`, padLeft - 5, y + 3);
    }

    // Spectrum curve
    ctx.strokeStyle = "#5aa9ff";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < psd.freqs.length; i++) {
      const f = psd.freqs[i];
      if (f > maxFreq) break;
      const x = padLeft + (f / maxFreq) * plotW;
      const clampedDb = Math.max(yMin, Math.min(yMax, psd.db[i]));
      const y = padTop + plotH - ((clampedDb - yMin) / ySpan) * plotH;
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  private _drawCurrent(): void {
    const rec = this._recording;
    if (!rec) return;
    const rect = this._canvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.floor(rect.width));
    const cssH = Math.max(160, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._canvas.width = Math.floor(cssW * dpr);
    this._canvas.height = Math.floor(cssH * dpr);

    const ctx = this._canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const padLeft = 82;
    const padRight = 14;
    const padTop = 22;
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

    // Event markers (point & interval markers, distinguishing File vs BIDS color)
    for (const mk of this._lastMarkers) {
      const startFrac = (mk.onsetSec - this._startSec) / this._windowSec;
      const endFrac = (mk.onsetSec + Math.max(0, mk.durationSec) - this._startSec) / this._windowSec;
      if (endFrac < 0 || startFrac > 1) continue;
      const clampedStart = Math.max(0, startFrac);
      const clampedEnd = Math.min(1, endFrac);
      const xStart = padLeft + clampedStart * plotW;
      const isBids = mk.source === "bids";

      if (mk.durationSec > 0 && clampedEnd > clampedStart) {
        const w = Math.max(2, (clampedEnd - clampedStart) * plotW);
        ctx.fillStyle = isBids ? "rgba(0, 212, 255, 0.12)" : "rgba(245, 196, 107, 0.12)";
        ctx.fillRect(xStart, padTop, w, plotH);
      }
      if (startFrac >= 0 && startFrac <= 1) {
        ctx.strokeStyle = isBids ? "rgba(0, 212, 255, 0.8)" : "rgba(245, 196, 107, 0.75)";
        ctx.beginPath();
        ctx.moveTo(xStart, padTop);
        ctx.lineTo(xStart, padTop + plotH);
        ctx.stroke();
      }
      ctx.fillStyle = isBids ? "#00d4ff" : "#f5c46b";
      ctx.textAlign = "left";
      ctx.fillText(mk.label.slice(0, 18), xStart + 3, isBids ? padTop + 18 : padTop + 10);
    }

    const visible = this._visibleDerivations();
    const n = visible.length;
    if (!n) return;
    const rowH = plotH / n;
    const pxPerUv = (rowH * 0.45) / this._uvPerDiv;

    for (let row = 0; row < n; row++) {
      const deriv = visible[row];
      const midY = padTop + (row + 0.5) * rowH;

      ctx.strokeStyle = "#1c202a";
      ctx.beginPath();
      ctx.moveTo(padLeft, midY);
      ctx.lineTo(padLeft + plotW, midY);
      ctx.stroke();

      ctx.fillStyle = "#cfd5e0";
      ctx.font = "11px ui-monospace, Menlo, monospace";
      ctx.textAlign = "right";
      ctx.fillText(deriv.label.slice(0, 12), padLeft - 8, midY + 4);

      const segs = this._lastSegments.get(deriv.id) ?? [];
      ctx.strokeStyle = "#5aa9ff";
      ctx.lineWidth = 1.1;

      for (const seg of segs) {
        if (!seg.values.length) continue;
        const samplesPerPixel = (this._windowSec * seg.sampleRate) / plotW;
        ctx.beginPath();
        let penDown = false;

        if (samplesPerPixel <= 2) {
          for (let i = 0; i < seg.values.length; i++) {
            const v = seg.values[i];
            if (!Number.isFinite(v)) {
              penDown = false;
              continue;
            }
            const t = seg.startSec + i / seg.sampleRate;
            if (t < this._startSec || t > this._startSec + this._windowSec) continue;
            const x = padLeft + ((t - this._startSec) / this._windowSec) * plotW;
            const y = midY - v * pxPerUv;
            if (!penDown) {
              ctx.moveTo(x, y);
              penDown = true;
            } else {
              ctx.lineTo(x, y);
            }
          }
        } else {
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
              if (!Number.isFinite(v)) continue;
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
            if (!Number.isFinite(mn)) {
              penDown = false;
              continue;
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
    if (!this._recording) return;
    const rect = this._canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const padLeft = 82;
    const padRight = 14;
    const padTop = 22;
    const padBottom = 24;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    const plotH = Math.max(40, rect.height - padTop - padBottom);
    if (x < padLeft || x > padLeft + plotW || y < padTop || y > padTop + plotH) return;

    const visible = this._visibleDerivations();
    if (!visible.length) return;
    const row = Math.min(visible.length - 1, Math.max(0, Math.floor(((y - padTop) / plotH) * visible.length)));
    const deriv = visible[row];
    const t = this._startSec + ((x - padLeft) / plotW) * this._windowSec;
    const segs = this._lastSegments.get(deriv.id) ?? [];

    let valText = "gap (no data)";
    for (const seg of segs) {
      const idx = Math.round((t - seg.startSec) * seg.sampleRate);
      if (idx >= 0 && idx < seg.values.length) {
        const v = seg.values[idx];
        valText = Number.isFinite(v) ? `${v.toFixed(2)} ${deriv.unit}` : "NaN";
        break;
      }
    }
    this._hoverEl.textContent = `${deriv.label} @ ${t.toFixed(3)} s: ${valText}`;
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
  description: "Registers bounded-range EDF/EDF+/BDF/BDF+/BrainVision EEG trace viewer with zero-phase DSP, Bipolar montage, Welch PSD, and BIDS events.",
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
