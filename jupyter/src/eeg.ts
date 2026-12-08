import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge";
import { buildEegAnalysisNotebook } from "./eeg-notebook";
import {
  buildChannelDerivations,
  buildFilterChain,
  chooseErspNperseg,
  chooseWelchNperseg,
  computeErpAverage,
  computeErpDifference,
  computeErpTopomapGrid,
  computeErsp,
  computeJointMultiChannelErp,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  deriveBidsChannelsPath,
  deriveBidsEventsPath,
  ELECTRODE_2D_COORDS,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  formatErpCsv,
  formatErspCsv,
  formatWelchPsdCsv,
  intervalOverlapsBad,
  isBadEventLabel,
  LosslessBidsChannelsModel,
  LosslessBidsEventsModel,
  maskSegmentsWithBadIntervals,
  MAX_BIDS_CHANNELS_BYTES,
  MAX_BIDS_EVENTS_BYTES,
  MAX_ERP_EPOCHS,
  parseElectrodeLabel,
  TOPOMAP_BANDS,
  voltageScaleToUv,
  type BadTimeInterval,
  type ChannelDerivation,
  type EegFilterConfig,
  type EegMontageMode,
  type ErpDifferenceResult,
  type ErpResult,
  type ErpTopomapGridResult,
  type ErspResult,
  type JointMultiChannelErpResult,
  type ParsedBidsEvent,
  type StftSpectrogramResult,
  type TopomapGridResult,
  type WelchPsdResult,
} from "./eeg-dsp";
import { extractChannelEpochs } from "./eeg-epochs";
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
type AnalysisDrawerMode = "none" | "psd" | "stft" | "topomap" | "erp" | "ersp";

/** Perceptually smooth Inferno-like RGB ramp for STFT & Topomap rendering (t in [0, 1]). */
function heatColorRgb(t: number): [number, number, number] {
  const c = Math.max(0, Math.min(1, t));
  if (c < 0.25) {
    const u = c / 0.25;
    return [Math.round(16 + u * 72), Math.round(12 + u * 16), Math.round(48 + u * 86)];
  }
  if (c < 0.5) {
    const u = (c - 0.25) / 0.25;
    return [Math.round(88 + u * 102), Math.round(28 + u * 28), Math.round(134 - u * 30)];
  }
  if (c < 0.75) {
    const u = (c - 0.5) / 0.25;
    return [Math.round(190 + u * 55), Math.round(56 + u * 88), Math.round(104 - u * 72)];
  }
  const u = (c - 0.75) / 0.25;
  return [Math.round(245 + u * 10), Math.round(144 + u * 104), Math.round(32 + u * 138)];
}

/** Symmetric diverging blue (-1) -> neutral white (0) -> red (+1) RGB ramp for signed ERP scalp topomaps. */
function divergingColorRgb(u: number): [number, number, number] {
  const c = Math.max(-1, Math.min(1, u));
  if (c < 0) {
    const t = -c;
    return [
      Math.round(242 - t * (242 - 37)),
      Math.round(245 - t * (245 - 99)),
      Math.round(250 - t * (250 - 235)),
    ];
  }
  const t = c;
  return [
    Math.round(242 - t * (242 - 220)),
    Math.round(245 - t * (245 - 38)),
    Math.round(250 - t * (250 - 38)),
  ];
}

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

export class EegViewerWidget extends Widget {
  private readonly _commands: JupyterFrontEnd["commands"];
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
  private readonly _stftToggleBtn: HTMLButtonElement;
  private readonly _topoToggleBtn: HTMLButtonElement;
  private readonly _erpToggleBtn: HTMLButtonElement;
  private readonly _erspToggleBtn: HTMLButtonElement;
  private readonly _excludeBadCb: HTMLInputElement;
  private readonly _excludeBadLabel: HTMLSpanElement;
  private readonly _editEventsBtn: HTMLButtonElement;
  private readonly _channelsBtn: HTMLButtonElement;
  private readonly _demeanCb: HTMLInputElement;
  private readonly _pageEl: HTMLSpanElement;
  private readonly _timeInput: HTMLInputElement;
  private readonly _canvas: HTMLCanvasElement;
  private readonly _psdDrawer: HTMLDivElement;
  private readonly _drawerTitleEl: HTMLElement;
  private readonly _psdChannelSelect: HTMLSelectElement;
  private readonly _topoBandSelect: HTMLSelectElement;
  private readonly _erpTrialSelect: HTMLSelectElement;
  private readonly _erpCompareSelect: HTMLSelectElement;
  private readonly _erpRejectSelect: HTMLSelectElement;
  private readonly _erpTopoBtn: HTMLButtonElement;
  private readonly _erpTopoSourceSelect: HTMLSelectElement;
  private readonly _erpTopoLatencyInput: HTMLInputElement;
  private readonly _erpTopoLatencyLabel: HTMLSpanElement;
  private readonly _analysisCsvBtn: HTMLButtonElement;
  private readonly _psdMetaEl: HTMLSpanElement;
  private readonly _psdCanvas: HTMLCanvasElement;
  private readonly _eventsDrawer: HTMLDivElement;
  private readonly _eventsStatusEl: HTMLSpanElement;
  private readonly _eventOnsetInput: HTMLInputElement;
  private readonly _eventDurInput: HTMLInputElement;
  private readonly _eventLabelInput: HTMLInputElement;
  private readonly _eventsAddBtn: HTMLButtonElement;
  private readonly _eventsSaveBtn: HTMLButtonElement;
  private readonly _eventsListEl: HTMLDivElement;
  private readonly _channelsDrawer: HTMLDivElement;
  private readonly _channelsStatusEl: HTMLSpanElement;
  private readonly _channelsSaveBtn: HTMLButtonElement;
  private readonly _channelsListEl: HTMLDivElement;
  private readonly _resizeObs: ResizeObserver;

  private _recording: EegRecording | undefined;
  private _bidsEvents: ParsedBidsEvent[] = [];
  private _bidsEventsModel: LosslessBidsEventsModel | undefined;
  private _bidsEventsLoadState: "loading" | "loaded" | "absent" | "error" | "non-bids" = "loading";
  private _bidsEventsLoadError: string | undefined;
  private _bidsEventsExistsOnDisk = false;
  private _bidsEventsMtimeMs: number | undefined;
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
  private _lastWindowMarkers: EegMarker[] = [];
  private _lastStats: RenderedChannelStats[] = [];
  private _psdOpen = false;
  private _analysisMode: AnalysisDrawerMode = "none";
  private _psdChannelId = "";
  private _topoBandId = "alpha";
  private _erpTrialType = "";
  private _erpCompareTrialType = "";
  private _erpRejectUv = 150;
  private _lastPsd: WelchPsdResult | undefined;
  private _lastPsdMeta: { channelLabel: string } | undefined;
  private _lastStft: StftSpectrogramResult | undefined;
  private _lastTopomap: TopomapGridResult | undefined;
  private _lastErp: ErpResult | undefined;
  private _lastErpB: ErpResult | undefined;
  private _lastErpDiff: ErpDifferenceResult | undefined;
  private _lastErpMeta: { channelLabel: string; conditionALabel: string; conditionBLabel?: string } | undefined;
  private _lastErsp: ErspResult | undefined;
  private _lastErspMeta: { channelLabel: string; conditionLabel: string } | undefined;
  private _excludeBadSegments = true;
  private readonly _erpCache = new Map<string, ErpResult>();
  private readonly _erspCache = new Map<string, ErspResult>();
  private readonly _erpTopoCache = new Map<string, JointMultiChannelErpResult>();
  private _erpTopoEnabled = false;
  private _erpTopoSource: "a" | "b" | "diff" = "a";
  private _erpTopoLatencyMs = 0;
  private _erpTopoLatencyUserPinned = false;
  private _lastJointErpA: JointMultiChannelErpResult | undefined;
  private _lastJointErpB: JointMultiChannelErpResult | undefined;
  private _lastErpTopomap: ErpTopomapGridResult | undefined;
  private _bidsEventsRev = 0;
  private _eventsEditMode = false;
  private _bidsChannelsModel: LosslessBidsChannelsModel | undefined;
  private _bidsChannelsLoadState: "loading" | "loaded" | "absent" | "error" | "non-bids" = "loading";
  private _bidsChannelsLoadError: string | undefined;
  private _bidsChannelsExistsOnDisk = false;
  private _bidsChannelsMtimeMs: number | undefined;
  private _bidsChannelsPath: string | undefined;
  private _badChannelNames = new Set<string>();
  private _channelsRev = 0;
  private _channelsSaving = false;
  private _channelsEditMode = false;

  constructor(path: string, commands: JupyterFrontEnd["commands"]) {
    super();
    this._commands = commands;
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
    this._psdToggleBtn.addEventListener("click", () => this._toggleAnalysisMode("psd"));

    this._stftToggleBtn = document.createElement("button");
    this._stftToggleBtn.type = "button";
    this._stftToggleBtn.textContent = "STFT";
    this._stftToggleBtn.title = "Toggle STFT time-frequency spectrogram drawer";
    this._stftToggleBtn.style.cssText = BTN_CSS;
    this._stftToggleBtn.addEventListener("click", () => this._toggleAnalysisMode("stft"));

    this._topoToggleBtn = document.createElement("button");
    this._topoToggleBtn.type = "button";
    this._topoToggleBtn.textContent = "Topomap";
    this._topoToggleBtn.title = "Toggle 2D 10–20 scalp band-power topography drawer";
    this._topoToggleBtn.style.cssText = BTN_CSS;
    this._topoToggleBtn.addEventListener("click", () => this._toggleAnalysisMode("topomap"));

    this._erpToggleBtn = document.createElement("button");
    this._erpToggleBtn.type = "button";
    this._erpToggleBtn.textContent = "ERP";
    this._erpToggleBtn.title = "Toggle event-locked ERP averaging drawer (-200..+800 ms)";
    this._erpToggleBtn.setAttribute("data-testid", "nd-eeg-erp-toggle");
    this._erpToggleBtn.style.cssText = BTN_CSS;
    this._erpToggleBtn.addEventListener("click", () => this._toggleAnalysisMode("erp"));

    this._erspToggleBtn = document.createElement("button");
    this._erspToggleBtn.type = "button";
    this._erspToggleBtn.textContent = "ERSP";
    this._erspToggleBtn.title = "Toggle baseline-normalized Total-Power ERSP time-frequency drawer (-600..+1000 ms)";
    this._erspToggleBtn.setAttribute("data-testid", "nd-eeg-ersp-toggle");
    this._erspToggleBtn.style.cssText = BTN_CSS;
    this._erspToggleBtn.addEventListener("click", () => this._toggleAnalysisMode("ersp"));

    const badWrap = document.createElement("label");
    badWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#cfd5e0;cursor:pointer;";
    badWrap.title = "MNE-aligned BAD_* exclusion: filter contiguous recording segments first, then mask BAD_* intervals to NaN in PSD/STFT/Topomap and reject BAD_*-overlapping epochs in ERP/ERSP.";
    this._excludeBadCb = document.createElement("input");
    this._excludeBadCb.type = "checkbox";
    this._excludeBadCb.checked = this._excludeBadSegments;
    this._excludeBadCb.setAttribute("data-testid", "nd-eeg-exclude-bad");
    this._excludeBadCb.addEventListener("change", () => {
      this._excludeBadSegments = this._excludeBadCb.checked;
      this._erpCache.clear();
      this._erspCache.clear();
      this._erpTopoCache.clear();
      void this._renderWindow();
    });
    this._excludeBadLabel = document.createElement("span");
    this._excludeBadLabel.textContent = "Excl. BAD";
    badWrap.append(this._excludeBadCb, this._excludeBadLabel);

    this._editEventsBtn = document.createElement("button");
    this._editEventsBtn.type = "button";
    this._editEventsBtn.textContent = "Edit Events";
    this._editEventsBtn.title = "Enable lossless BIDS *_events.tsv editing mode";
    this._editEventsBtn.style.cssText = BTN_CSS;
    this._editEventsBtn.addEventListener("click", () => this._toggleEventsEditMode());

    this._channelsBtn = document.createElement("button");
    this._channelsBtn.type = "button";
    this._channelsBtn.textContent = "Channels";
    this._channelsBtn.title = "Inspect and mark bad channels in BIDS *_channels.tsv (excluded from CAR & Topomap)";
    this._channelsBtn.setAttribute("data-testid", "nd-eeg-channels-btn");
    this._channelsBtn.style.cssText = BTN_CSS;
    this._channelsBtn.addEventListener("click", () => this._toggleChannelsDrawer());

    const openNbBtn = document.createElement("button");
    openNbBtn.type = "button";
    openNbBtn.textContent = "Open in Notebook";
    openNbBtn.title = "Generate a Pyodide analysis notebook matching the current window, montage, and filter settings";
    openNbBtn.setAttribute("data-testid", "nd-eeg-open-notebook");
    openNbBtn.style.cssText = BTN_CSS;
    openNbBtn.addEventListener("click", () => void this._openInNotebook());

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
      this._stftToggleBtn,
      this._topoToggleBtn,
      this._erpToggleBtn,
      this._erspToggleBtn,
      badWrap,
      this._editEventsBtn,
      this._channelsBtn,
      openNbBtn,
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
    this._canvas.addEventListener("click", (e) => this._handleCanvasClick(e));
    canvasWrap.append(this._canvas);

    // Collapsible spectral / topomap analysis drawer (Welch PSD, STFT Spectrogram, 10-20 Topomap)
    this._psdDrawer = document.createElement("div");
    this._psdDrawer.className = "nd-eeg-psd-drawer";
    this._psdDrawer.style.cssText =
      "display:none;flex-direction:column;height:210px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
    const psdBar = document.createElement("div");
    psdBar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
    this._drawerTitleEl = document.createElement("strong");
    this._drawerTitleEl.textContent = "Welch PSD (dB µV²/Hz)";
    this._psdChannelSelect = document.createElement("select");
    this._psdChannelSelect.setAttribute("aria-label", "PSD channel");
    this._psdChannelSelect.style.cssText = SELECT_CSS;
    this._psdChannelSelect.addEventListener("change", () => {
      this._psdChannelId = this._psdChannelSelect.value;
      this._lastPsd = undefined;
      this._lastPsdMeta = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._syncAnalysisCsvButton();
      void this._renderWindow();
    });
    this._topoBandSelect = document.createElement("select");
    this._topoBandSelect.setAttribute("aria-label", "Topomap frequency band");
    this._topoBandSelect.style.cssText = `${SELECT_CSS}display:none;`;
    for (const b of TOPOMAP_BANDS) {
      const opt = new Option(b.label, b.id);
      if (b.id === this._topoBandId) opt.selected = true;
      this._topoBandSelect.append(opt);
    }
    this._topoBandSelect.addEventListener("change", () => {
      this._topoBandId = this._topoBandSelect.value;
      this._updateAnalysisDrawer();
    });
    this._erpTrialSelect = document.createElement("select");
    this._erpTrialSelect.setAttribute("aria-label", "ERP condition A trial type");
    this._erpTrialSelect.setAttribute("data-testid", "nd-eeg-erp-trial");
    this._erpTrialSelect.style.cssText = `${SELECT_CSS}display:none;`;
    this._erpTrialSelect.append(new Option("All events", ""));
    this._erpTrialSelect.addEventListener("change", () => {
      this._erpTrialType = this._erpTrialSelect.value;
      if (!this._erpTrialType || this._erpCompareTrialType === this._erpTrialType) {
        this._erpCompareTrialType = "";
      }
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._syncAnalysisCsvButton();
      this._refreshErpTrialOptions();
      void this._renderWindow();
    });
    this._erpCompareSelect = document.createElement("select");
    this._erpCompareSelect.setAttribute("aria-label", "ERP compare condition B");
    this._erpCompareSelect.setAttribute("data-testid", "nd-eeg-erp-compare");
    this._erpCompareSelect.style.cssText = `${SELECT_CSS}display:none;`;
    this._erpCompareSelect.append(new Option("Compare: None", ""));
    this._erpCompareSelect.disabled = true;
    this._erpCompareSelect.addEventListener("change", () => {
      this._erpCompareTrialType = this._erpCompareSelect.value;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._syncAnalysisCsvButton();
      void this._renderWindow();
    });
    this._erpRejectSelect = document.createElement("select");
    this._erpRejectSelect.setAttribute("aria-label", "ERP artifact rejection threshold");
    this._erpRejectSelect.setAttribute("data-testid", "nd-eeg-erp-reject");
    this._erpRejectSelect.style.cssText = `${SELECT_CSS}display:none;`;
    for (const [val, label] of [
      ["0", "Reject: Off"],
      ["100", "Reject >100 µV"],
      ["150", "Reject >150 µV"],
      ["250", "Reject >250 µV"],
      ["500", "Reject >500 µV"],
    ]) {
      const opt = new Option(label, val);
      if (Number(val) === this._erpRejectUv) opt.selected = true;
      this._erpRejectSelect.append(opt);
    }
    this._erpRejectSelect.addEventListener("change", () => {
      this._erpRejectUv = Number(this._erpRejectSelect.value) || 0;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._syncAnalysisCsvButton();
      void this._renderWindow();
    });
    this._erpTopoBtn = document.createElement("button");
    this._erpTopoBtn.type = "button";
    this._erpTopoBtn.textContent = "Scalp Map";
    this._erpTopoBtn.title = "Compute joint-rejection 10-20 scalp topography at peak or scrubbed ERP latency";
    this._erpTopoBtn.setAttribute("data-testid", "nd-eeg-erp-topo-toggle");
    this._erpTopoBtn.style.cssText = `${BTN_CSS}display:none;`;
    this._erpTopoBtn.addEventListener("click", () => {
      this._erpTopoEnabled = !this._erpTopoEnabled;
      this._erpTopoLatencyUserPinned = false;
      this._syncErpTopoControlsVisibility();
      this._syncAnalysisCsvButton();
      if (this._erpTopoEnabled) {
        void this._renderWindow();
      } else {
        this._lastErpTopomap = undefined;
        this.node.dataset.eegState = JSON.stringify(this._exportState());
        this._drawErp();
      }
    });
    this._erpTopoSourceSelect = document.createElement("select");
    this._erpTopoSourceSelect.setAttribute("aria-label", "ERP topomap condition source");
    this._erpTopoSourceSelect.setAttribute("data-testid", "nd-eeg-erp-topo-source");
    this._erpTopoSourceSelect.style.cssText = `${SELECT_CSS}display:none;`;
    this._erpTopoSourceSelect.append(
      new Option("Map: A", "a"),
      new Option("Map: B", "b"),
      new Option("Map: A−B", "diff"),
    );
    this._erpTopoSourceSelect.addEventListener("change", () => {
      this._erpTopoSource = (this._erpTopoSourceSelect.value as "a" | "b" | "diff") || "a";
      this._erpTopoLatencyUserPinned = false;
      this._rebuildErpTopomapSlice();
      this.node.dataset.eegState = JSON.stringify(this._exportState());
      this._drawErp();
    });
    this._erpTopoLatencyInput = document.createElement("input");
    this._erpTopoLatencyInput.type = "range";
    this._erpTopoLatencyInput.min = "-200";
    this._erpTopoLatencyInput.max = "800";
    this._erpTopoLatencyInput.step = "5";
    this._erpTopoLatencyInput.value = "0";
    this._erpTopoLatencyInput.setAttribute("aria-label", "ERP topomap latency ms");
    this._erpTopoLatencyInput.setAttribute("data-testid", "nd-eeg-erp-topo-latency");
    this._erpTopoLatencyInput.style.cssText = "width:90px;display:none;";
    this._erpTopoLatencyInput.addEventListener("input", () => {
      this._erpTopoLatencyMs = Number(this._erpTopoLatencyInput.value) || 0;
      this._erpTopoLatencyUserPinned = true;
      this._rebuildErpTopomapSlice();
      this.node.dataset.eegState = JSON.stringify(this._exportState());
      this._drawErp();
    });
    this._erpTopoLatencyLabel = document.createElement("span");
    this._erpTopoLatencyLabel.setAttribute("data-testid", "nd-eeg-erp-topo-latency-val");
    this._erpTopoLatencyLabel.style.cssText = "color:#cfd5e0;font-family:ui-monospace,Menlo,monospace;display:none;";
    this._analysisCsvBtn = document.createElement("button");
    this._analysisCsvBtn.type = "button";
    this._analysisCsvBtn.textContent = "Export CSV";
    this._analysisCsvBtn.title = "Download current Welch PSD or ERP table as RFC-4180 CSV";
    this._analysisCsvBtn.setAttribute("data-testid", "nd-eeg-analysis-csv");
    this._analysisCsvBtn.style.cssText = `${BTN_CSS}display:none;`;
    this._analysisCsvBtn.disabled = true;
    this._analysisCsvBtn.addEventListener("click", () => this._downloadAnalysisCsv());
    this._psdMetaEl = document.createElement("span");
    this._psdMetaEl.style.cssText = "color:#9aa1ad;";
    psdBar.append(
      this._drawerTitleEl,
      this._psdChannelSelect,
      this._topoBandSelect,
      this._erpTrialSelect,
      this._erpCompareSelect,
      this._erpRejectSelect,
      this._erpTopoBtn,
      this._erpTopoSourceSelect,
      this._erpTopoLatencyInput,
      this._erpTopoLatencyLabel,
      this._analysisCsvBtn,
      this._psdMetaEl,
    );

    const psdCanvasWrap = document.createElement("div");
    psdCanvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:110px;";
    this._psdCanvas = document.createElement("canvas");
    this._psdCanvas.style.cssText = "display:block;width:100%;height:100%;";
    psdCanvasWrap.append(this._psdCanvas);
    this._psdDrawer.append(psdBar, psdCanvasWrap);

    // Collapsible lossless BIDS *_events.tsv editor drawer (only active in Edit Events mode)
    this._eventsDrawer = document.createElement("div");
    this._eventsDrawer.className = "nd-eeg-events-drawer";
    this._eventsDrawer.style.cssText =
      "display:none;flex-direction:column;max-height:185px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
    const evBar = document.createElement("div");
    evBar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
    const evTitle = document.createElement("strong");
    evTitle.textContent = "BIDS Events Editor";

    this._eventOnsetInput = document.createElement("input");
    this._eventOnsetInput.type = "number";
    this._eventOnsetInput.step = "0.01";
    this._eventOnsetInput.min = "0";
    this._eventOnsetInput.placeholder = "onset (s)";
    this._eventOnsetInput.setAttribute("aria-label", "Event onset seconds");
    this._eventOnsetInput.style.cssText = `${SELECT_CSS}width:74px;`;

    this._eventDurInput = document.createElement("input");
    this._eventDurInput.type = "number";
    this._eventDurInput.step = "0.01";
    this._eventDurInput.min = "0";
    this._eventDurInput.value = "0";
    this._eventDurInput.placeholder = "dur (s)";
    this._eventDurInput.setAttribute("aria-label", "Event duration seconds");
    this._eventDurInput.style.cssText = `${SELECT_CSS}width:64px;`;

    this._eventLabelInput = document.createElement("input");
    this._eventLabelInput.type = "text";
    this._eventLabelInput.placeholder = "trial_type / label";
    this._eventLabelInput.setAttribute("aria-label", "Event label");
    this._eventLabelInput.style.cssText = `${SELECT_CSS}width:130px;`;

    this._eventsAddBtn = document.createElement("button");
    this._eventsAddBtn.type = "button";
    this._eventsAddBtn.textContent = "+ Add";
    this._eventsAddBtn.style.cssText = BTN_CSS;
    this._eventsAddBtn.addEventListener("click", () => this._addEventFromForm());

    const markBadBtn = document.createElement("button");
    markBadBtn.type = "button";
    markBadBtn.textContent = "+ Mark BAD";
    markBadBtn.title = "Add a BAD_artifact segment at the entered onset/duration (defaults to 1.0 s if duration is 0)";
    markBadBtn.setAttribute("data-testid", "nd-eeg-mark-bad");
    markBadBtn.style.cssText = `${BTN_CSS}border-color:#ef4444;color:#fca5a5;`;
    markBadBtn.addEventListener("click", () => this._markBadFromForm());

    this._eventsSaveBtn = document.createElement("button");
    this._eventsSaveBtn.type = "button";
    this._eventsSaveBtn.textContent = "Save *_events.tsv";
    this._eventsSaveBtn.style.cssText = `${BTN_CSS}border-color:#5aa9ff;`;
    this._eventsSaveBtn.addEventListener("click", () => void this._saveBidsEvents());

    this._eventsStatusEl = document.createElement("span");
    this._eventsStatusEl.style.cssText = "color:#9aa1ad;";
    evBar.append(
      evTitle,
      this._eventOnsetInput,
      this._eventDurInput,
      this._eventLabelInput,
      this._eventsAddBtn,
      markBadBtn,
      this._eventsSaveBtn,
      this._eventsStatusEl,
    );

    this._eventsListEl = document.createElement("div");
    this._eventsListEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:4px 10px;display:flex;flex-direction:column;gap:3px;font-size:11px;";
    this._eventsDrawer.append(evBar, this._eventsListEl);

    // Collapsible lossless BIDS *_channels.tsv bad-channel drawer
    this._channelsDrawer = document.createElement("div");
    this._channelsDrawer.className = "nd-eeg-channels-drawer";
    this._channelsDrawer.style.cssText =
      "display:none;flex-direction:column;max-height:190px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
    const chBar = document.createElement("div");
    chBar.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
    const chTitle = document.createElement("strong");
    chTitle.textContent = "BIDS Channels (Good / Bad)";
    this._channelsSaveBtn = document.createElement("button");
    this._channelsSaveBtn.type = "button";
    this._channelsSaveBtn.textContent = "Save *_channels.tsv";
    this._channelsSaveBtn.setAttribute("data-testid", "nd-eeg-channels-save");
    this._channelsSaveBtn.style.cssText = `${BTN_CSS}border-color:#5aa9ff;`;
    this._channelsSaveBtn.addEventListener("click", () => void this._saveBidsChannels());
    this._channelsStatusEl = document.createElement("span");
    this._channelsStatusEl.setAttribute("data-testid", "nd-eeg-channels-status");
    this._channelsStatusEl.style.cssText = "color:#9aa1ad;";
    chBar.append(chTitle, this._channelsSaveBtn, this._channelsStatusEl);
    this._channelsListEl = document.createElement("div");
    this._channelsListEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:4px 10px;display:flex;flex-direction:column;gap:3px;font-size:11px;";
    this._channelsDrawer.append(chBar, this._channelsListEl);

    this.node.append(bar, statusBar, canvasWrap, this._psdDrawer, this._eventsDrawer, this._channelsDrawer);

    this._resizeObs = new ResizeObserver(() => {
      if (this._recording) {
        this._drawCurrent();
        if (this._analysisMode !== "none") this._drawAnalysisCanvas();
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
      analysisMode: this._analysisMode,
      psd: psdSummary,
      stft: this._lastStft && !this._lastStft.insufficientData
        ? {
            nCols: this._lastStft.nCols,
            nFreqs: this._lastStft.nFreqs,
            nperseg: this._lastStft.nperseg,
            minDb: this._lastStft.minDb,
            maxDb: this._lastStft.maxDb,
          }
        : null,
      topomap: this._lastTopomap
        ? {
            available: this._lastTopomap.available,
            reason: this._lastTopomap.reason ?? null,
            sparseWarning: this._lastTopomap.sparseWarning ?? null,
            electrodeCount: this._lastTopomap.electrodes.length,
            band: this._lastTopomap.band.id,
          }
        : null,
      erp: this._lastErp
        ? {
            available: this._lastErp.available,
            reason: this._lastErp.reason ?? null,
            trialType: this._erpTrialType || "all",
            compareTrialType: this._erpCompareTrialType || null,
            rejectPeakToPeakUv: this._erpRejectUv,
            totalEvents: this._lastErp.totalEvents,
            acceptedEpochs: this._lastErp.acceptedEpochs,
            rejectedArtifact: this._lastErp.rejectedArtifact,
            rejectedBad: this._lastErp.rejectedBad,
            skippedBoundary: this._lastErp.skippedBoundary,
            truncated: this._lastErp.truncated,
            peakLatencyMs: this._lastErp.peakLatencyMs,
            peakAmplitudeUv: this._lastErp.peakAmplitudeUv,
            conditionB: this._lastErpB
              ? {
                  available: this._lastErpB.available,
                  reason: this._lastErpB.reason ?? null,
                  trialType: this._erpCompareTrialType,
                  totalEvents: this._lastErpB.totalEvents,
                  acceptedEpochs: this._lastErpB.acceptedEpochs,
                  rejectedArtifact: this._lastErpB.rejectedArtifact,
                  skippedBoundary: this._lastErpB.skippedBoundary,
                  truncated: this._lastErpB.truncated,
                  peakLatencyMs: this._lastErpB.peakLatencyMs,
                  peakAmplitudeUv: this._lastErpB.peakAmplitudeUv,
                }
              : null,
            difference: this._lastErpDiff
              ? {
                  available: this._lastErpDiff.available,
                  reason: this._lastErpDiff.reason ?? null,
                  peakLatencyMs: this._lastErpDiff.peakLatencyMs,
                  peakAmplitudeUv: this._lastErpDiff.peakAmplitudeUv,
                }
              : null,
          }
        : null,
      eventsEditMode: this._eventsEditMode,
      eventsDirty: this._bidsEventsModel?.dirty ?? false,
      eventsCanSave: this._bidsEventsModel?.canSave ?? false,
      excludeBadSegments: this._excludeBadSegments,
      badIntervalsCount: this._getAllBadIntervals().length,
      ersp: this._lastErsp
        ? {
            available: this._lastErsp.available,
            reason: this._lastErsp.reason ?? null,
            trialType: this._erpTrialType || "all",
            nCols: this._lastErsp.nCols,
            nFreqs: this._lastErsp.nFreqs,
            nperseg: this._lastErsp.nperseg,
            baselineFrameCount: this._lastErsp.baselineFrameCount,
            acceptedEpochs: this._lastErsp.acceptedEpochs,
            rejectedArtifact: this._lastErsp.rejectedArtifact,
            rejectedBad: this._lastErsp.rejectedBad,
            skippedBoundary: this._lastErsp.skippedBoundary,
            minDb: this._lastErsp.minDb,
            maxDb: this._lastErsp.maxDb,
          }
        : null,
      bidsChannelsPath: this._bidsChannelsPath ?? null,
      badChannels: [...this._badChannelNames].sort(),
      channelsDirty: this._bidsChannelsModel?.dirty ?? false,
      erpTopomap: this._lastErpTopomap
        ? {
            available: this._lastErpTopomap.available,
            reason: this._lastErpTopomap.reason ?? null,
            latencyMs: this._lastErpTopomap.latencyMs,
            maxAbsUv: this._lastErpTopomap.maxAbsUv,
            conditionLabel: this._lastErpTopomap.conditionLabel,
            acceptedEpochs: this._lastErpTopomap.acceptedEpochs,
            rejectedArtifact: this._lastErpTopomap.rejectedArtifact,
            skippedBoundary: this._lastErpTopomap.skippedBoundary,
            electrodeCount: this._lastErpTopomap.electrodes.length,
            electrodes: this._lastErpTopomap.electrodes.map((e) => ({
              label: e.label,
              canonical: e.canonical,
              amplitudeUv: e.amplitudeUv,
            })),
          }
        : null,
      stats: this._lastStats,
    };
  }

  private _getAllBadIntervals(includeWindowMarkers = false): BadTimeInterval[] {
    const bounds = this._recording && this._recording.durationSec > 0
      ? { startSec: 0, endSec: this._recording.durationSec }
      : undefined;
    const sources: { onsetSec: number; durationSec: number; label: string }[] = [...this._bidsEvents];
    for (const m of this._recording?.markers ?? []) {
      const dur = Math.max(0, m.durationSec ?? 0);
      if (dur > 0 && isBadEventLabel(m.label)) {
        sources.push({ onsetSec: m.onsetSec, durationSec: dur, label: m.label });
      }
    }
    if (includeWindowMarkers) {
      for (const m of this._lastWindowMarkers) {
        const dur = Math.max(0, m.durationSec ?? 0);
        if (dur > 0 && isBadEventLabel(m.label)) {
          sources.push({ onsetSec: m.onsetSec, durationSec: dur, label: m.label });
        }
      }
    }
    return extractBadIntervals(sources, bounds);
  }

  private _activeBadIntervals(includeWindowMarkers = false): BadTimeInterval[] {
    return this._excludeBadSegments ? this._getAllBadIntervals(includeWindowMarkers) : [];
  }

  private _updateBadBadge(): void {
    const count = this._getAllBadIntervals().length;
    this._excludeBadLabel.textContent = count > 0 ? `Excl. BAD (${count})` : "Excl. BAD";
    this._excludeBadLabel.style.color = count > 0 && this._excludeBadSegments ? "#fca5a5" : "#cfd5e0";
  }

  private _toggleAnalysisMode(mode: "psd" | "stft" | "topomap" | "erp" | "ersp"): void {
    this._analysisMode = this._analysisMode === mode ? "none" : mode;
    this._psdOpen = this._analysisMode === "psd";
    this._psdDrawer.style.display = this._analysisMode === "none" ? "none" : "flex";
    this._psdToggleBtn.style.borderColor = this._analysisMode === "psd" ? "#5aa9ff" : "#3c4250";
    this._stftToggleBtn.style.borderColor = this._analysisMode === "stft" ? "#5aa9ff" : "#3c4250";
    this._topoToggleBtn.style.borderColor = this._analysisMode === "topomap" ? "#5aa9ff" : "#3c4250";
    this._erpToggleBtn.style.borderColor = this._analysisMode === "erp" ? "#5aa9ff" : "#3c4250";
    this._erspToggleBtn.style.borderColor = this._analysisMode === "ersp" ? "#5aa9ff" : "#3c4250";
    this._psdChannelSelect.style.display = this._analysisMode === "topomap" ? "none" : "";
    this._topoBandSelect.style.display = this._analysisMode === "topomap" ? "" : "none";
    const isEventLocked = this._analysisMode === "erp" || this._analysisMode === "ersp";
    this._erpTrialSelect.style.display = isEventLocked ? "" : "none";
    this._erpCompareSelect.style.display = this._analysisMode === "erp" ? "" : "none";
    this._erpRejectSelect.style.display = isEventLocked ? "" : "none";
    this._syncErpTopoControlsVisibility();
    this._syncAnalysisCsvButton();
    this._drawerTitleEl.textContent =
      this._analysisMode === "stft"
        ? "STFT Spectrogram (dB µV²/Hz)"
        : this._analysisMode === "topomap"
          ? "10–20 Scalp Topomap (dB µV²)"
          : this._analysisMode === "erp"
            ? "Event-Locked ERP (−200..+800 ms, µV)"
            : this._analysisMode === "ersp"
              ? "Total-Power ERSP (−600..+1000 ms, dB rel. baseline)"
              : "Welch PSD (dB µV²/Hz)";
    if (isEventLocked) {
      this._refreshErpTrialOptions();
    }
    if (this._analysisMode !== "none") {
      void this._renderWindow();
    } else {
      this._lastPsd = undefined;
      this._lastPsdMeta = undefined;
      this._lastStft = undefined;
      this._lastTopomap = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._lastErpTopomap = undefined;
      this._syncAnalysisCsvButton();
      this.node.dataset.eegState = JSON.stringify(this._exportState());
      this._drawCurrent();
    }
  }

  private async _openInNotebook(): Promise<void> {
    if (!this._recording) {
      this._infoEl.textContent = "Wait for EEG recording to finish loading before generating a notebook.";
      return;
    }
    const eventsDirty = Boolean(this._bidsEventsModel?.dirty);
    if (eventsDirty) {
      this._eventsStatusEl.textContent =
        "Note: unsaved *_events.tsv edits are NOT included in the notebook — click Save *_events.tsv first.";
    }
    try {
      const bridge = getBridge();
      const chLabelByIdx = new Map(this._recording.channels.map((c) => [c.index, c.label]));
      const carIndices = this._montage === "car" ? this._computeCarPoolIndices(this._recording) : [];
      const carIndexSet = new Set(carIndices);
      const startCh = this._chPage * this._chPerPage;
      const visibleDerivs = this._derivations.slice(startCh, startCh + this._chPerPage);
      const psdDeriv = this._derivations.find((d) => d.id === this._psdChannelId);
      const exportDerivs = [...visibleDerivs];
      if (psdDeriv && !exportDerivs.some((d) => d.id === psdDeriv.id)) {
        exportDerivs.push(psdDeriv);
      }
      const structuredDerivs = exportDerivs
        .map((d) => {
          const primary = chLabelByIdx.get(d.posIdx);
          if (!primary) return undefined;
          const secondary = d.negIdx !== undefined ? chLabelByIdx.get(d.negIdx) : undefined;
          const kind: "raw" | "bipolar" | "car" =
            secondary !== undefined
              ? "bipolar"
              : this._montage === "car" && carIndexSet.size >= 2 && carIndexSet.has(d.posIdx)
                ? "car"
                : "raw";
          return { label: d.label, kind, primary, ...(secondary ? { secondary } : {}) };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      const carPool =
        carIndices.length >= 2
          ? carIndices.map((idx) => chLabelByIdx.get(idx)).filter((lbl): lbl is string => Boolean(lbl))
          : undefined;
      const fileMarkersForNb =
        (this._markerSource === "file" || this._markerSource === "both") && this._recording.markers.length > 0
          ? this._recording.markers
              .slice(0, 5000)
              .map((m) => ({ onsetSec: m.onsetSec, durationSec: Math.max(0, m.durationSec ?? 0), label: m.label }))
          : undefined;
      const fileBadIntervalsForNb: [number, number][] = [];
      for (const m of this._recording.markers) {
        if (fileBadIntervalsForNb.length >= 5000) break;
        const dur = Math.max(0, m.durationSec ?? 0);
        if (dur > 0 && isBadEventLabel(m.label)) {
          fileBadIntervalsForNb.push([m.onsetSec, m.onsetSec + dur]);
        }
      }
      const hasAnyErpEvents = Boolean(
        (this._bidsEventsExistsOnDisk && (this._markerSource === "bids" || this._markerSource === "both")) ||
        (fileMarkersForNb && fileMarkersForNb.length > 0),
      );
      const badChannels = [...this._badChannelNames].sort();
      const goodTopoLabels = this._goodMappedTopoChannels(this._recording).map((c) => c.label);
      const nb = buildEegAnalysisNotebook({
        recordingPath: this._path,
        format: this._recording.format,
        discontinuous: this._recording.discontinuous,
        montage: this._montage,
        startSec: this._startSec,
        windowSec: this._windowSec,
        highPassHz: this._filter.highPassHz,
        lowPassHz: this._filter.lowPassHz,
        notchHz: this._filter.notchHz,
        demean: this._demean,
        channels: structuredDerivs.map((d) => d.label),
        derivations: structuredDerivs,
        carPool,
        badChannels: badChannels.length ? badChannels : undefined,
        channelsTsvPath: this._bidsChannelsExistsOnDisk ? this._bidsChannelsPath : undefined,
        psdChannel: psdDeriv?.label ?? structuredDerivs[0]?.label,
        eventsTsvPath: this._bidsEventsExistsOnDisk ? this._bidsEventsPath : undefined,
        excludeBadSegments: this._excludeBadSegments,
        fileBadIntervals: fileBadIntervalsForNb.length > 0 ? fileBadIntervalsForNb : undefined,
        erp: hasAnyErpEvents
          ? {
              channel: psdDeriv?.label ?? structuredDerivs[0]?.label,
              trialType: this._erpTrialType,
              ...(this._erpTrialType && this._erpCompareTrialType && this._erpCompareTrialType !== this._erpTrialType
                ? { trialTypeB: this._erpCompareTrialType }
                : {}),
              preSec: 0.2,
              postSec: 0.8,
              rejectPeakToPeakUv: this._erpRejectUv,
              markerSource: this._markerSource,
              fileEvents: fileMarkersForNb,
              ...(this._analysisMode === "ersp" ? { includeErsp: true, erspPreSec: 0.6, erspPostSec: 1.0 } : {}),
              ...(this._erpTopoEnabled && goodTopoLabels.length >= 4
                ? {
                    topomapChannels: goodTopoLabels,
                    topomapLatencyMs: this._erpTopoLatencyMs,
                  }
                : {}),
            }
          : undefined,
      });
      const slash = this._path.lastIndexOf("/");
      const dir = slash >= 0 ? this._path.slice(0, slash) : "";
      const leaf = (slash >= 0 ? this._path.slice(slash + 1) : this._path).replace(/\.[^.]+$/, "");
      const safeLeaf = leaf.replace(/[^A-Za-z0-9._-]+/g, "_") || "eeg";
      const nbPath = await bridge.unique(dir, `${safeLeaf}_analysis.ipynb`);
      await bridge.write(nbPath, new TextEncoder().encode(JSON.stringify(nb, null, 2)));
      await this._commands.execute("filebrowser:refresh").catch(() => {});
      await this._commands.execute("docmanager:open", { path: nbPath });
      this._infoEl.textContent = `Opened Pyodide EEG analysis notebook: /data/${nbPath}${eventsDirty ? " (warning: unsaved event edits excluded)" : ""}`;
    } catch (err) {
      this._infoEl.textContent = `Could not create EEG notebook: ${errorMessage(err)}`;
    }
  }

  private _toggleEventsEditMode(): void {
    this._eventsEditMode = !this._eventsEditMode;
    this._editEventsBtn.style.borderColor = this._eventsEditMode ? "#00d4ff" : "#3c4250";
    this._eventsDrawer.style.display = this._eventsEditMode ? "flex" : "none";
    if (this._eventsEditMode) {
      if (!this._bidsEventsModel && this._bidsEventsLoadState === "absent") {
        const derived = deriveBidsEventsPath(this._path);
        if (derived) {
          this._bidsEventsPath = derived;
          this._bidsEventsModel = LosslessBidsEventsModel.createEmpty();
        }
      }
      this._renderEventsEditor();
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawCurrent();
  }

  private _handleCanvasClick(event: MouseEvent): void {
    if (!this._eventsEditMode || !this._recording) return;
    const rect = this._canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const padLeft = 82;
    const padRight = 14;
    const plotW = Math.max(40, rect.width - padLeft - padRight);
    if (x < padLeft || x > padLeft + plotW) return;
    const t = Math.max(0, this._startSec + ((x - padLeft) / plotW) * this._windowSec);
    this._eventOnsetInput.value = t.toFixed(3);
    if (!this._eventLabelInput.value.trim()) this._eventLabelInput.value = "event";
    this._eventLabelInput.focus();
  }

  private _renderEventsEditor(): void {
    const model = this._bidsEventsModel;
    this._eventsListEl.replaceChildren();
    if (this._bidsEventsLoadState === "loading") {
      this._eventsAddBtn.disabled = true;
      this._eventsSaveBtn.disabled = true;
      this._eventsStatusEl.textContent = "Loading sibling *_events.tsv…";
      return;
    }
    if (this._bidsEventsLoadState === "error") {
      this._eventsAddBtn.disabled = true;
      this._eventsSaveBtn.disabled = true;
      this._eventsStatusEl.textContent = `Read-only (load error): ${this._bidsEventsLoadError ?? "Could not read *_events.tsv"}`;
      return;
    }
    if (!this._bidsEventsPath || !model) {
      this._eventsAddBtn.disabled = true;
      this._eventsSaveBtn.disabled = true;
      this._eventsStatusEl.textContent = "BIDS event editing requires a BIDS *_eeg.<ext> filename.";
      return;
    }
    const canSave = model.canSave;
    this._eventsAddBtn.disabled = !canSave;
    this._eventsSaveBtn.disabled = !canSave || !model.dirty;
    this._eventsStatusEl.textContent = !canSave
      ? `Read-only: ${model.readOnlyReason}`
      : model.dirty
        ? `Unsaved changes to /data/${this._bidsEventsPath} (click waveform to pick onset)`
        : `/data/${this._bidsEventsPath} · click waveform to pick onset`;

    const events = model.events();
    if (!events.length) {
      const empty = document.createElement("div");
      empty.style.color = "#8a92a0";
      empty.textContent = "No events yet. Click the waveform or enter onset + label above to add one.";
      this._eventsListEl.append(empty);
      return;
    }
    for (const ev of events.slice(0, 200)) {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 6px;border-radius:3px;background:#1a1d24;";
      const txt = document.createElement("span");
      txt.style.cssText = "font-family:ui-monospace,Menlo,monospace;";
      txt.textContent = `${ev.onsetSec.toFixed(3)}s (+${ev.durationSec.toFixed(2)}s) · ${ev.label}`;
      const btns = document.createElement("span");
      btns.style.cssText = "display:flex;gap:4px;";

      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.textContent = "Go";
      jumpBtn.style.cssText = BTN_CSS;
      jumpBtn.addEventListener("click", () => this._seek(Math.max(0, ev.onsetSec - this._windowSec * 0.25)));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "Delete";
      delBtn.style.cssText = BTN_CSS;
      delBtn.disabled = !canSave;
      delBtn.addEventListener("click", () => {
        if (model.deleteEvent(ev.id)) {
          this._bidsEvents = model.events(); this._bidsEventsRev++;
          this._renderEventsEditor();
          void this._renderWindow();
        }
      });

      btns.append(jumpBtn, delBtn);
      row.append(txt, btns);
      this._eventsListEl.append(row);
    }
  }

  private _addEventFromForm(): void {
    const model = this._bidsEventsModel;
    if (!model || !model.canSave) return;
    const onset = Number(this._eventOnsetInput.value);
    const dur = Number(this._eventDurInput.value || "0");
    const label = this._eventLabelInput.value.trim() || "event";
    if (!Number.isFinite(onset) || onset < 0) {
      this._eventsStatusEl.textContent = "Enter a valid non-negative onset (seconds).";
      return;
    }
    model.addEvent(onset, Number.isFinite(dur) && dur >= 0 ? dur : 0, label);
    this._bidsEvents = model.events(); this._bidsEventsRev++;
    this._erpCache.clear();
    this._erspCache.clear();
    this._erpTopoCache.clear();
    this._updateBadBadge();
    this._renderEventsEditor();
    void this._renderWindow();
  }

  private _markBadFromForm(): void {
    const model = this._bidsEventsModel;
    if (!model || !model.canSave) return;
    const rawOnset = Number(this._eventOnsetInput.value);
    const onset = Number.isFinite(rawOnset) && rawOnset >= 0 ? rawOnset : this._startSec;
    const rawDur = Number(this._eventDurInput.value);
    const dur = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 1.0;
    const rawLabel = this._eventLabelInput.value.trim();
    const label = rawLabel && isBadEventLabel(rawLabel) ? rawLabel : "BAD_artifact";
    model.addEvent(onset, dur, label);
    this._bidsEvents = model.events(); this._bidsEventsRev++;
    this._erpCache.clear();
    this._erspCache.clear();
    this._erpTopoCache.clear();
    this._updateBadBadge();
    this._renderEventsEditor();
    void this._renderWindow();
  }

  private async _saveBidsEvents(): Promise<void> {
    const model = this._bidsEventsModel;
    const targetPath = this._bidsEventsPath;
    if (!model || !targetPath) return;
    if (this._bidsEventsLoadState !== "loaded" && this._bidsEventsLoadState !== "absent") {
      this._eventsStatusEl.textContent = "Refused save: sibling *_events.tsv was not cleanly loaded.";
      return;
    }
    if (!model.canSave) {
      this._eventsStatusEl.textContent = `Refused save: ${model.readOnlyReason}`;
      return;
    }
    const bridge = getBridge();
    try {
      let existing: Awaited<ReturnType<typeof bridge.stat>> | undefined;
      let confirmedAbsent = false;
      try {
        existing = await bridge.stat(targetPath);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = errorMessage(err);
        if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg)) {
          confirmedAbsent = true;
        } else {
          this._eventsStatusEl.textContent = `Refused save: could not verify ${targetPath} on disk (${msg}).`;
          return;
        }
      }

      if (!this._bidsEventsExistsOnDisk) {
        if (!confirmedAbsent || existing) {
          this._eventsStatusEl.textContent =
            "Conflict: *_events.tsv already exists on disk. Reload before saving to avoid overwriting it.";
          return;
        }
      } else {
        if (!existing || existing.dir) {
          this._eventsStatusEl.textContent =
            "Conflict: *_events.tsv was deleted or replaced on disk since opened. Reload before saving.";
          return;
        }
        if (
          this._bidsEventsMtimeMs === undefined
          || Math.abs(existing.mtimeMs - this._bidsEventsMtimeMs) > 1
        ) {
          this._eventsStatusEl.textContent =
            "Conflict: *_events.tsv changed on disk since opened. Reload before saving to avoid overwriting external edits.";
          return;
        }
      }
      const serialized = model.serialize();
      await bridge.write(targetPath, new TextEncoder().encode(serialized));
      const updated = await bridge.stat(targetPath).catch(() => undefined);
      this._bidsEventsExistsOnDisk = true;
      this._bidsEventsLoadState = "loaded";
      this._bidsEventsMtimeMs = updated?.mtimeMs ?? Date.now();
      model.markSaved();
      this._eventsStatusEl.textContent = `Saved lossless TSV to /data/${targetPath}`;
      this._renderEventsEditor();
      this.node.dataset.eegState = JSON.stringify(this._exportState());
    } catch (err) {
      this._eventsStatusEl.textContent = `Save failed: ${errorMessage(err)}`;
    }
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
    if (!eventsPath) {
      this._bidsEventsLoadState = "non-bids";
      if (this._eventsEditMode) this._renderEventsEditor();
      return;
    }
    this._bidsEventsLoadState = "loading";
    this._bidsEventsLoadError = undefined;
    const bridge = getBridge();
    let st;
    try {
      st = await bridge.stat(eventsPath);
    } catch (err) {
      if (gen !== this._loadGen || this.isDisposed) return;
      const code = (err as { code?: string })?.code;
      const msg = errorMessage(err);
      if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg)) {
        this._bidsEventsLoadState = "absent";
        this._bidsEventsExistsOnDisk = false;
        this._bidsEventsPath = eventsPath;
        if (this._eventsEditMode && !this._bidsEventsModel) {
          this._bidsEventsModel = LosslessBidsEventsModel.createEmpty();
        }
      } else {
        this._bidsEventsLoadState = "error";
        this._bidsEventsLoadError = msg;
        this._bidsEventsExistsOnDisk = true;
      }
      if (this._eventsEditMode) this._renderEventsEditor();
      return;
    }

    if (gen !== this._loadGen || this.isDisposed) return;
    if (st.dir) {
      this._bidsEventsLoadState = "error";
      this._bidsEventsLoadError = `${eventsPath} is a directory.`;
      this._bidsEventsExistsOnDisk = true;
      if (this._eventsEditMode) this._renderEventsEditor();
      return;
    }

    try {
      const toRead = Math.min(st.size, MAX_BIDS_EVENTS_BYTES);
      const raw = toRead > 0 ? await bridge.readRange(eventsPath, 0, toRead) : new Uint8Array(0);
      if (gen !== this._loadGen || this.isDisposed) return;
      const byteTruncated = st.size > MAX_BIDS_EVENTS_BYTES;
      // Preserve UTF-8 BOM verbatim; use fatal decoding for full editable files,
      // and non-fatal only for >2 MiB truncated read-only previews where the cut may split a codepoint.
      const text = new TextDecoder("utf-8", { ignoreBOM: true, fatal: !byteTruncated }).decode(raw);
      const model = LosslessBidsEventsModel.parse(text, { byteTruncated });
      this._bidsEventsModel = model;
      this._bidsEventsMtimeMs = st.mtimeMs;
      this._bidsEventsExistsOnDisk = true;
      this._bidsEventsLoadState = "loaded";
      this._bidsEvents = model.events(); this._bidsEventsRev++;
      this._bidsEventsPath = eventsPath;
      this._bidsEventsTruncated = !model.canSave;
      this._updateInfoBar();
      if (this._eventsEditMode) this._renderEventsEditor();
      void this._renderWindow();
    } catch (err) {
      if (gen !== this._loadGen || this.isDisposed) return;
      this._bidsEventsLoadState = "error";
      this._bidsEventsLoadError = errorMessage(err);
      this._bidsEventsExistsOnDisk = true;
      if (this._eventsEditMode) this._renderEventsEditor();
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
    const badText = this._badChannelNames.size > 0 ? ` · ${this._badChannelNames.size} bad ch` : "";
    this._infoEl.textContent =
      `${rec.format} · ${rec.channels.length} ch · ${srText} · ${rec.durationSec.toFixed(2)} s · ${rec.markers.length} file marker(s)${bidsText}${badText}${warnSuffix}`;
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
      await Promise.all([this._loadBidsEvents(gen), this._loadBidsChannels(gen)]);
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

  private _isChannelBad(label: string | undefined): boolean {
    if (!label) return false;
    return this._badChannelNames.has(label.trim());
  }

  private _syncErpTopoControlsVisibility(): void {
    const isErp = this._analysisMode === "erp";
    this._erpTopoBtn.style.display = isErp ? "" : "none";
    this._erpTopoBtn.style.borderColor = this._erpTopoEnabled ? "#5aa9ff" : "#3c4250";
    const showSub = isErp && this._erpTopoEnabled;
    const hasCompare = Boolean(
      this._erpTrialType && this._erpCompareTrialType && this._erpCompareTrialType !== this._erpTrialType,
    );
    this._erpTopoSourceSelect.style.display = showSub && hasCompare ? "" : "none";
    if (!hasCompare && this._erpTopoSource !== "a") {
      this._erpTopoSource = "a";
      this._erpTopoSourceSelect.value = "a";
    }
    this._erpTopoLatencyInput.style.display = showSub ? "" : "none";
    this._erpTopoLatencyLabel.style.display = showSub ? "" : "none";
    this._erpTopoLatencyLabel.textContent = `${Math.round(this._erpTopoLatencyMs)} ms`;
  }

  private _toggleChannelsDrawer(): void {
    this._channelsEditMode = !this._channelsEditMode;
    this._channelsDrawer.style.display = this._channelsEditMode ? "flex" : "none";
    this._channelsBtn.style.borderColor = this._channelsEditMode ? "#5aa9ff" : "#3c4250";
    if (this._channelsEditMode) {
      if (this._bidsChannelsLoadState === "absent" && !this._bidsChannelsModel && this._recording) {
        this._bidsChannelsModel = LosslessBidsChannelsModel.createFromChannels(this._recording.channels);
      }
      this._renderChannelsEditor();
    }
  }

  private async _loadBidsChannels(gen: number): Promise<void> {
    const channelsPath = deriveBidsChannelsPath(this._path);
    if (!channelsPath) {
      this._bidsChannelsLoadState = "non-bids";
      this._bidsChannelsPath = undefined;
      if (this._channelsEditMode) this._renderChannelsEditor();
      return;
    }
    this._bidsChannelsLoadState = "loading";
    this._bidsChannelsLoadError = undefined;
    const bridge = getBridge();
    let st;
    try {
      st = await bridge.stat(channelsPath);
    } catch (err) {
      if (gen !== this._loadGen || this.isDisposed) return;
      const code = (err as { code?: string })?.code;
      const msg = errorMessage(err);
      if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg)) {
        this._bidsChannelsLoadState = "absent";
        this._bidsChannelsExistsOnDisk = false;
        this._bidsChannelsPath = channelsPath;
        if (this._channelsEditMode && !this._bidsChannelsModel && this._recording) {
          this._bidsChannelsModel = LosslessBidsChannelsModel.createFromChannels(this._recording.channels);
        }
      } else {
        this._bidsChannelsLoadState = "error";
        this._bidsChannelsLoadError = msg;
        this._bidsChannelsExistsOnDisk = true;
      }
      if (this._channelsEditMode) this._renderChannelsEditor();
      return;
    }

    if (gen !== this._loadGen || this.isDisposed) return;
    if (st.dir) {
      this._bidsChannelsLoadState = "error";
      this._bidsChannelsLoadError = `${channelsPath} is a directory.`;
      this._bidsChannelsExistsOnDisk = true;
      if (this._channelsEditMode) this._renderChannelsEditor();
      return;
    }

    try {
      const toRead = Math.min(st.size, MAX_BIDS_CHANNELS_BYTES);
      const raw = toRead > 0 ? await bridge.readRange(channelsPath, 0, toRead) : new Uint8Array(0);
      if (gen !== this._loadGen || this.isDisposed) return;
      const byteTruncated = st.size > MAX_BIDS_CHANNELS_BYTES;
      const text = new TextDecoder("utf-8", { ignoreBOM: true, fatal: !byteTruncated }).decode(raw);
      const model = LosslessBidsChannelsModel.parse(text, { byteTruncated });
      this._bidsChannelsModel = model;
      this._bidsChannelsMtimeMs = st.mtimeMs;
      this._bidsChannelsExistsOnDisk = true;
      this._bidsChannelsLoadState = "loaded";
      this._bidsChannelsPath = channelsPath;
      this._badChannelNames = model.badChannelNames();
      this._channelsRev++;
      this._erpCache.clear();
      this._erpTopoCache.clear();
      this._updateInfoBar();
      if (this._channelsEditMode) this._renderChannelsEditor();
    } catch (err) {
      if (gen !== this._loadGen || this.isDisposed) return;
      this._bidsChannelsLoadState = "error";
      this._bidsChannelsLoadError = errorMessage(err);
      this._bidsChannelsExistsOnDisk = true;
      if (this._channelsEditMode) this._renderChannelsEditor();
    }
  }

  private _toggleChannelBadStatus(chLabel: string, description?: string): void {
    const rec = this._recording;
    if (!rec || this._bidsChannelsLoadState === "loading") return;
    const key = chLabel.trim();
    const currentlyBad = this._badChannelNames.has(key);
    const nextStatus: "good" | "bad" = currentlyBad ? "good" : "bad";
    const chMeta = rec.channels.find((c) => c.label.trim() === key);

    if (this._bidsChannelsPath) {
      if (!this._bidsChannelsModel && this._bidsChannelsLoadState === "absent") {
        this._bidsChannelsModel = LosslessBidsChannelsModel.createFromChannels(rec.channels);
      }
      if (this._bidsChannelsModel?.canSave) {
        this._bidsChannelsModel.setChannelStatus(key, nextStatus, description, {
          unit: chMeta?.unit,
          isEegEligible: chMeta?.isEegEligible,
        });
        this._badChannelNames = this._bidsChannelsModel.badChannelNames();
      } else {
        if (nextStatus === "bad") this._badChannelNames.add(key);
        else this._badChannelNames.delete(key);
      }
    } else {
      if (nextStatus === "bad") this._badChannelNames.add(key);
      else this._badChannelNames.delete(key);
    }

    this._channelsRev++;
    this._erpCache.clear();
    this._erpTopoCache.clear();
    this._updateInfoBar();
    this._renderChannelsEditor();
    void this._renderWindow();
  }

  private async _saveBidsChannels(): Promise<void> {
    if (this._channelsSaving || !this._bidsChannelsPath || !this._bidsChannelsModel || !this._bidsChannelsModel.canSave) return;
    const bridge = getBridge();
    this._channelsSaving = true;
    this._channelsSaveBtn.disabled = true;
    const revAtSaveStart = this._channelsRev;
    try {
      // Check for external modification / creation before overwriting.
      let diskExists = false;
      let diskMtime: number | undefined;
      try {
        const st = await bridge.stat(this._bidsChannelsPath);
        diskExists = true;
        diskMtime = st.mtimeMs;
      } catch (err) {
        const msg = errorMessage(err);
        if (!/ENOENT|not found|no such file/i.test(msg)) throw err;
      }
      if (
        (this._bidsChannelsExistsOnDisk && (!diskExists || (this._bidsChannelsMtimeMs !== undefined && diskMtime !== this._bidsChannelsMtimeMs))) ||
        (!this._bidsChannelsExistsOnDisk && diskExists)
      ) {
        this._channelsStatusEl.textContent = `Conflict: ${this._bidsChannelsPath} changed externally. Reopen recording to reload.`;
        return;
      }
      const serialized = this._bidsChannelsModel.serialize();
      const savedBadCount = this._badChannelNames.size;
      await bridge.write(this._bidsChannelsPath, new TextEncoder().encode(serialized));
      const newSt = await bridge.stat(this._bidsChannelsPath).catch(() => undefined);
      this._bidsChannelsExistsOnDisk = true;
      this._bidsChannelsMtimeMs = newSt?.mtimeMs;
      this._bidsChannelsLoadState = "loaded";
      if (this._channelsRev === revAtSaveStart) {
        this._bidsChannelsModel.markSaved();
        this._channelsStatusEl.textContent = `Saved /data/${this._bidsChannelsPath} (${savedBadCount} bad).`;
      } else {
        this._channelsStatusEl.textContent = `Saved earlier revision of /data/${this._bidsChannelsPath}; newer channel edits remain unsaved.`;
      }
      this.node.dataset.eegState = JSON.stringify(this._exportState());
    } catch (err) {
      this._channelsStatusEl.textContent = `Save failed (edits kept): ${errorMessage(err)}`;
    } finally {
      this._channelsSaving = false;
      this._channelsSaveBtn.disabled = !Boolean(this._bidsChannelsPath && this._bidsChannelsModel?.canSave);
    }
  }

  private _renderChannelsEditor(): void {
    this._channelsListEl.replaceChildren();
    const rec = this._recording;
    if (!rec) {
      this._channelsStatusEl.textContent = "Loading recording…";
      this._channelsSaveBtn.disabled = true;
      return;
    }
    const isLoading = this._bidsChannelsLoadState === "loading";
    const canPersist = Boolean(!isLoading && !this._channelsSaving && this._bidsChannelsPath && this._bidsChannelsModel?.canSave);
    this._channelsSaveBtn.disabled = !canPersist;
    if (isLoading) {
      this._channelsStatusEl.textContent = "Loading *_channels.tsv…";
    } else if (!this._bidsChannelsPath) {
      this._channelsStatusEl.textContent = "Non-BIDS filename: bad flags apply to this session only (rename *_eeg.<ext> to save *_channels.tsv).";
    } else if (this._bidsChannelsLoadState === "error") {
      this._channelsStatusEl.textContent = `Read-only: ${this._bidsChannelsLoadError ?? "could not read *_channels.tsv"}`;
    } else if (this._bidsChannelsModel && !this._bidsChannelsModel.canSave) {
      this._channelsStatusEl.textContent = `Read-only: ${this._bidsChannelsModel.readOnlyReason}`;
    } else {
      const dirtyStr = this._bidsChannelsModel?.dirty ? " · unsaved edits" : "";
      this._channelsStatusEl.textContent = `${this._bidsChannelsPath} · ${this._badChannelNames.size} bad / ${rec.channels.length} ch${dirtyStr}`;
    }

    for (const ch of rec.channels) {
      const key = ch.label.trim();
      const isBad = this._badChannelNames.has(key);
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;gap:8px;padding:2px 4px;border-bottom:1px solid rgba(255,255,255,0.05);";
      const nameSpan = document.createElement("span");
      nameSpan.style.cssText = `min-width:90px;font-family:ui-monospace,Menlo,monospace;color:${isBad ? "#f87171" : "#cfd5e0"};`;
      nameSpan.textContent = ch.label;
      const metaSpan = document.createElement("span");
      metaSpan.style.cssText = "min-width:85px;color:#8a92a0;";
      metaSpan.textContent = `${Math.round(ch.sampleRate)} Hz · ${ch.unit || "n/a"}`;
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.disabled = isLoading;
      toggleBtn.setAttribute("data-channel-name", key);
      toggleBtn.setAttribute("data-channel-status", isBad ? "bad" : "good");
      toggleBtn.textContent = isBad ? "BAD (click → good)" : "good (click → bad)";
      toggleBtn.style.cssText = isBad
        ? `${BTN_CSS}border-color:#f87171;color:#fca5a5;`
        : BTN_CSS;
      toggleBtn.addEventListener("click", () => this._toggleChannelBadStatus(key));
      row.append(nameSpan, metaSpan, toggleBtn);
      const desc = this._bidsChannelsModel?.getStatus(key).description;
      if (desc) {
        const descEl = document.createElement("span");
        descEl.style.cssText = "color:#9aa1ad;font-style:italic;";
        descEl.textContent = desc;
        row.append(descEl);
      }
      this._channelsListEl.append(row);
    }
  }

  /**
   * Selects the exact voltage-compatible, sample-rate-aligned, GOOD EEG-eligible channel pool
   * for Common Average Reference (returns empty when fewer than 2 channels qualify).
   * Bad channels from `*_channels.tsv` are filtered BEFORE selecting the anchor channel so a bad
   * first channel never drops CAR or biases the reference.
   */
  private _computeCarPoolIndices(rec: EegRecording): number[] {
    const refCh = rec.channels.find((c) => c.isEegEligible && !this._isChannelBad(c.label));
    if (!refCh) return [];
    const refScale = voltageScaleToUv(refCh.unit);
    const refUnit = refCh.unit.trim().toLowerCase().replace(/μ/g, "µ");
    const refSr = refCh.sampleRate;
    const pool = rec.channels
      .filter((c) => {
        if (!c.isEegEligible || this._isChannelBad(c.label) || Math.abs(c.sampleRate - refSr) >= 1e-3) return false;
        if (refScale !== undefined) return voltageScaleToUv(c.unit) !== undefined;
        return c.unit.trim().toLowerCase().replace(/μ/g, "µ") === refUnit;
      })
      .map((c) => c.index);
    return pool.length >= 2 ? pool : [];
  }

  private _goodMappedTopoChannels(rec: EegRecording): { index: number; label: string; sampleRate: number; unit: string }[] {
    const out: { index: number; label: string; sampleRate: number; unit: string }[] = [];
    const seenCanonical = new Set<string>();
    const refSr = this._derivations.find((d) => d.id === this._psdChannelId)?.sampleRate ?? rec.channels.find((c) => c.isEegEligible && !this._isChannelBad(c.label))?.sampleRate;
    for (const c of rec.channels) {
      if (!c.isEegEligible || this._isChannelBad(c.label)) continue;
      if (voltageScaleToUv(c.unit) === undefined) continue;
      if (refSr !== undefined && Math.abs(c.sampleRate - refSr) >= 1e-3) continue;
      const parsed = parseElectrodeLabel(c.label);
      if (!parsed || parsed.alreadyBipolar || !ELECTRODE_2D_COORDS[parsed.canonical]) continue;
      if (seenCanonical.has(parsed.canonical)) continue;
      seenCanonical.add(parsed.canonical);
      out.push({ index: c.index, label: c.label, sampleRate: c.sampleRate, unit: c.unit });
      if (out.length >= 64) break;
    }
    return out;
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

    // Include off-page selected PSD/STFT channel or all 10-20 mapped electrodes when Topomap is open.
    const activeMap = new Map<string, ChannelDerivation>();
    for (const d of visible) activeMap.set(d.id, d);
    if ((this._analysisMode === "psd" || this._analysisMode === "stft") && this._psdChannelId) {
      const sel = this._derivations.find((d) => d.id === this._psdChannelId);
      if (sel) activeMap.set(sel.id, sel);
    } else if (this._analysisMode === "topomap") {
      let added = 0;
      for (const d of this._derivations) {
        if (!d.isVoltage || !d.isEegEligible) continue;
        const parsed = parseElectrodeLabel(d.label);
        if (parsed && !parsed.alreadyBipolar && ELECTRODE_2D_COORDS[parsed.canonical]) {
          activeMap.set(d.id, d);
          if (++added >= 64) break;
        }
      }
    }
    const activeDerivs = [...activeMap.values()];

    const neededRaw = new Set<number>();
    for (const d of activeDerivs) {
      neededRaw.add(d.posIdx);
      if (d.negIdx !== undefined) neededRaw.add(d.negIdx);
    }

    // For CAR, read ALL voltage-compatible, sample-rate-aligned EEG-eligible channels so
    // channel paging NEVER alters the Common Average Reference.
    const carPool = this._montage === "car" && activeDerivs.length > 0 ? this._computeCarPoolIndices(rec) : [];
    for (const ci of carPool) neededRaw.add(ci);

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
    this._lastWindowMarkers = win.windowMarkers.slice();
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

    this._updateBadBadge();
    if (this._analysisMode !== "none") {
      this._updateAnalysisDrawer(gen);
    } else {
      this._lastPsd = undefined;
      this._lastStft = undefined;
      this._lastTopomap = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
    }

    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawCurrent();
  }

  private _refreshErpTrialOptions(): void {
    const labels = new Set<string>();
    if (this._markerSource === "bids" || this._markerSource === "both") {
      for (const ev of this._bidsEvents) {
        if (ev.label && !isBadEventLabel(ev.label)) labels.add(ev.label);
      }
    }
    if (this._markerSource === "file" || this._markerSource === "both") {
      for (const m of this._recording?.markers ?? []) {
        if (m.label && !isBadEventLabel(m.label)) labels.add(m.label);
      }
    }
    const sorted = [...labels].sort();
    const prev = this._erpTrialType;
    this._erpTrialSelect.replaceChildren();
    this._erpTrialSelect.append(new Option("All events", ""));
    for (const lbl of sorted) {
      this._erpTrialSelect.append(new Option(lbl, lbl));
    }
    if (prev && sorted.includes(prev)) {
      this._erpTrialSelect.value = prev;
    } else {
      this._erpTrialType = "";
      this._erpTrialSelect.value = "";
    }

    const prevB = this._erpCompareTrialType;
    this._erpCompareSelect.replaceChildren();
    this._erpCompareSelect.append(new Option("Compare: None", ""));
    const compareEligible = Boolean(this._erpTrialType) && sorted.length >= 2;
    this._erpCompareSelect.disabled = !compareEligible;
    this._erpCompareSelect.title = compareEligible
      ? "Overlay a second trial type (B) and plot difference wave (A − B)"
      : "Select a specific Condition A trial type (not All events) to compare with Condition B";
    if (compareEligible) {
      for (const lbl of sorted) {
        if (lbl === this._erpTrialType) continue;
        this._erpCompareSelect.append(new Option(`vs ${lbl}`, lbl));
      }
      if (prevB && prevB !== this._erpTrialType && sorted.includes(prevB)) {
        this._erpCompareSelect.value = prevB;
      } else {
        this._erpCompareTrialType = "";
        this._erpCompareSelect.value = "";
      }
    } else {
      this._erpCompareTrialType = "";
      this._erpCompareSelect.value = "";
    }
  }

  private _updateAnalysisDrawer(gen = this._renderGen): void {
    if (this._analysisMode === "psd") {
      this._lastStft = undefined;
      this._lastTopomap = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._updatePsd();
      return;
    }
    if (this._analysisMode === "stft") {
      this._lastPsd = undefined;
      this._lastTopomap = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._updateStft();
      return;
    }
    if (this._analysisMode === "topomap") {
      this._lastPsd = undefined;
      this._lastStft = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._updateTopomap();
      return;
    }
    if (this._analysisMode === "erp") {
      this._lastPsd = undefined;
      this._lastStft = undefined;
      this._lastTopomap = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      void this._updateErp(gen);
      return;
    }
    if (this._analysisMode === "ersp") {
      this._lastPsd = undefined;
      this._lastStft = undefined;
      this._lastTopomap = undefined;
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      void this._updateErsp(gen);
    }
  }

  private _drawAnalysisCanvas(): void {
    if (this._analysisMode === "psd") this._drawPsd();
    else if (this._analysisMode === "stft") this._drawStft();
    else if (this._analysisMode === "topomap") this._drawTopomap();
    else if (this._analysisMode === "erp") this._drawErp();
    else if (this._analysisMode === "ersp") this._drawErsp();
  }

  private _collectStimulusEvents(rec: EegRecording, trialType: string): { onsetSec: number; label: string }[] {
    const allEvents: { onsetSec: number; label: string }[] = [];
    if (this._markerSource === "bids" || this._markerSource === "both") {
      for (const ev of this._bidsEvents) {
        if (isBadEventLabel(ev.label)) continue;
        if (!trialType || ev.label === trialType) {
          allEvents.push({ onsetSec: ev.onsetSec, label: ev.label });
        }
      }
    }
    if (this._markerSource === "file" || this._markerSource === "both") {
      for (const m of rec.markers) {
        if (isBadEventLabel(m.label)) continue;
        if (!trialType || m.label === trialType) {
          allEvents.push({ onsetSec: m.onsetSec, label: m.label });
        }
      }
    }
    allEvents.sort((a, b) => a.onsetSec - b.onsetSec);
    return allEvents;
  }

  private async _computeSingleConditionErp(
    gen: number,
    rec: EegRecording,
    deriv: ChannelDerivation,
    trialType: string,
    baseCacheKey: string,
  ): Promise<ErpResult | undefined> {
    const cacheKey = `${baseCacheKey}|${trialType}`;
    const cached = this._erpCache.get(cacheKey);
    if (cached) return cached;

    const fs = deriv.sampleRate;
    const preSec = 0.2;
    const postSec = 0.8;
    const allEvents = this._collectStimulusEvents(rec, trialType);
    const carPool = this._montage === "car" ? this._computeCarPoolIndices(rec) : [];
    const badIntervals = this._activeBadIntervals();

    const ext = await extractChannelEpochs(
      rec,
      deriv,
      allEvents,
      {
        preSec,
        postSec,
        filter: this._filter,
        carPool,
        badIntervals,
        excludeEmbeddedBad: this._excludeBadSegments,
        maxEpochs: MAX_ERP_EPOCHS,
        isCancelled: () => gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp",
      },
      {
        voltageScaleToUv,
        buildFilterChain,
        filterContextMarginSec,
        filterContiguousFiniteRuns,
        intervalOverlapsBad,
      },
    );
    if (ext.cancelled || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return undefined;

    const erp = computeErpAverage(
      ext.epochs,
      { fs, preSec, postSec, rejectPeakToPeakUv: this._erpRejectUv },
      {
        totalEvents: ext.totalEvents,
        skippedBoundary: ext.skippedBoundary,
        rejectedBad: ext.rejectedBad,
        truncated: ext.truncated,
      },
    );
    if (this._erpCache.size >= 16) {
      const oldest = this._erpCache.keys().next().value;
      if (oldest !== undefined) this._erpCache.delete(oldest);
    }
    this._erpCache.set(cacheKey, erp);
    return erp;
  }

  private async _updateErp(gen: number): Promise<void> {
    const rec = this._recording;
    const deriv = this._derivations.find((d) => d.id === this._psdChannelId);
    this._refreshErpTrialOptions();
    if (!rec || !deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._psdMetaEl.textContent = "Select a voltage EEG channel to compute event-locked ERP.";
      this._drawErp();
      return;
    }

    const trialTypeA = this._erpTrialType;
    const baseCacheKey = [
      this._path,
      deriv.id,
      this._montage,
      this._filter.highPassHz,
      this._filter.lowPassHz,
      this._filter.notchHz,
      this._markerSource,
      this._erpRejectUv,
      this._excludeBadSegments ? "nobad" : "withbad",
      this._bidsEventsRev,
      this._channelsRev,
      rec.markers.length,
    ].join("|");

    const erpA = await this._computeSingleConditionErp(gen, rec, deriv, trialTypeA, baseCacheKey);
    if (!erpA || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return;

    const compareB =
      trialTypeA && this._erpCompareTrialType && this._erpCompareTrialType !== trialTypeA
        ? this._erpCompareTrialType
        : "";
    let erpB: ErpResult | undefined;
    let erpDiff: ErpDifferenceResult | undefined;
    if (compareB) {
      erpB = await this._computeSingleConditionErp(gen, rec, deriv, compareB, baseCacheKey);
      if (!erpB || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return;
      erpDiff = computeErpDifference(erpA, erpB);
    }

    this._lastErp = erpA;
    this._lastErpB = erpB;
    this._lastErpDiff = erpDiff;
    this._lastErpMeta = {
      channelLabel: deriv.label,
      conditionALabel: trialTypeA || "All events",
      conditionBLabel: compareB || undefined,
    };

    if (this._erpTopoEnabled) {
      await this._updateErpTopomap(gen, rec, compareB, baseCacheKey);
      if (gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return;
    } else {
      this._lastErpTopomap = undefined;
    }
    this._syncErpTopoControlsVisibility();
    this._syncAnalysisCsvButton();

    if (compareB && erpB) {
      const aPart = erpA.available
        ? `A(${this._erpTrialType}): n=${erpA.acceptedEpochs}, ${erpA.peakAmplitudeUv.toFixed(1)}µV@${erpA.peakLatencyMs.toFixed(0)}ms`
        : `A(${this._erpTrialType}): 0 ep`;
      const bPart = erpB.available
        ? `B(${compareB}): n=${erpB.acceptedEpochs}, ${erpB.peakAmplitudeUv.toFixed(1)}µV@${erpB.peakLatencyMs.toFixed(0)}ms`
        : `B(${compareB}): 0 ep`;
      const dPart = erpDiff?.available
        ? `A−B: ${erpDiff.peakAmplitudeUv.toFixed(1)}µV@${erpDiff.peakLatencyMs.toFixed(0)}ms`
        : `A−B: n/a`;
      this._psdMetaEl.textContent = `${deriv.label} (${this._montage}) · ${aPart} · ${bPart} · ${dPart}`;
    } else if (!erpA.available) {
      this._psdMetaEl.textContent = `${deriv.label} · ${erpA.reason ?? "No ERP available."}`;
    } else {
      const truncNote = erpA.truncated ? ` (capped at ${MAX_ERP_EPOCHS})` : "";
      const badNote = erpA.rejectedBad > 0 ? `, ${erpA.rejectedBad} BAD` : "";
      this._psdMetaEl.textContent =
        `${deriv.label} (${this._montage}) · n=${erpA.acceptedEpochs} accepted, ${erpA.rejectedArtifact} rej${badNote}, ${erpA.skippedBoundary} bnd${truncNote} · Peak ${erpA.peakAmplitudeUv.toFixed(1)} µV @ ${erpA.peakLatencyMs.toFixed(0)} ms`;
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawErp();
  }

  private async _computeJointErpForCondition(
    gen: number,
    rec: EegRecording,
    topoChannels: readonly { index: number; label: string; sampleRate: number; unit: string }[],
    trialType: string,
    baseCacheKey: string,
  ): Promise<JointMultiChannelErpResult | undefined> {
    const cacheKey = `joint|${baseCacheKey}|${trialType}|${topoChannels.map((c) => c.index).join(",")}`;
    const cached = this._erpTopoCache.get(cacheKey);
    if (cached) return cached;

    const fs = topoChannels[0]?.sampleRate ?? 0;
    const preSec = 0.2;
    const postSec = 0.8;
    const nPre = Math.round(preSec * fs);
    const nPost = Math.round(postSec * fs);
    const nSamples = nPre + nPost + 1;

    const allEvents = this._collectStimulusEvents(rec, trialType);
    const truncated = allEvents.length > MAX_ERP_EPOCHS;
    const candidateEvents = allEvents.slice(0, MAX_ERP_EPOCHS);
    const badIntervals = this._activeBadIntervals();

    const carPool = this._montage === "car" ? this._computeCarPoolIndices(rec) : [];
    const carPoolSet = new Set(carPool);
    const neededRaw = new Set<number>();
    for (const ch of topoChannels) neededRaw.add(ch.index);
    for (const ci of carPool) neededRaw.add(ci);
    const neededArr = [...neededRaw];

    const padSec = filterContextMarginSec(this._filter);
    const chain = buildFilterChain(this._filter, fs);
    const perChannelEpochs: (Float64Array | undefined)[][] = topoChannels.map(() => []);
    let skippedBoundary = 0;
    let rejectedBad = 0;

    for (const ev of candidateEvents) {
      if (gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return undefined;
      const epStart = ev.onsetSec - preSec;
      const epEnd = ev.onsetSec + postSec;
      if (epStart < -1e-6 || (rec.durationSec > 0 && epEnd > rec.durationSec + 1e-6)) {
        skippedBoundary++;
        continue;
      }
      const epSampleSpanEnd = fs > 0 ? epStart + nSamples / fs : epEnd;
      if (badIntervals.length > 0 && intervalOverlapsBad(epStart, epSampleSpanEnd, badIntervals)) {
        rejectedBad++;
        continue;
      }
      const rStart = Math.max(0, epStart - padSec);
      const rEnd = Math.min(rec.durationSec || epEnd + padSec, epEnd + padSec);
      const rDur = Math.max(preSec + postSec + 2 / Math.max(1, fs), rEnd - rStart);
      let win;
      try {
        win = await rec.readWindow(rStart, rDur, neededArr);
      } catch {
        skippedBoundary++;
        continue;
      }
      if (gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return undefined;

      if (this._excludeBadSegments && win.windowMarkers.length > 0) {
        const winBad = extractBadIntervals(
          win.windowMarkers.map((m) => ({ onsetSec: m.onsetSec, durationSec: Math.max(0, m.durationSec ?? 0), label: m.label })),
        );
        if (winBad.length > 0 && intervalOverlapsBad(epStart, epSampleSpanEnd, winBad)) {
          rejectedBad++;
          continue;
        }
      }

      const carSegsByKey = new Map<string, { sum: Float64Array; count: number }>();
      if (carPool.length >= 2) {
        for (const ci of carPool) {
          const sc = voltageScaleToUv(rec.channels[ci].unit) ?? 1;
          for (const seg of win.segments.get(ci) ?? []) {
            const key = `${seg.startSec.toFixed(6)}:${seg.values.length}`;
            let acc = carSegsByKey.get(key);
            if (!acc) {
              acc = { sum: new Float64Array(seg.values.length), count: 0 };
              carSegsByKey.set(key, acc);
            }
            for (let i = 0; i < seg.values.length; i++) acc.sum[i] += seg.values[i] * sc;
            acc.count++;
          }
        }
      }

      for (let cIdx = 0; cIdx < topoChannels.length; cIdx++) {
        const ch = topoChannels[cIdx];
        const sc = voltageScaleToUv(ch.unit) ?? 1;
        const segs = win.segments.get(ch.index) ?? [];
        let matched: Float64Array | undefined;
        for (const seg of segs) {
          if (Math.abs(seg.sampleRate - fs) > 1e-3 || seg.values.length < nSamples) continue;
          const vals = new Float64Array(seg.values.length);
          for (let i = 0; i < seg.values.length; i++) vals[i] = seg.values[i] * sc;
          if (carPoolSet.size >= 2 && carPoolSet.has(ch.index)) {
            const key = `${seg.startSec.toFixed(6)}:${seg.values.length}`;
            const acc = carSegsByKey.get(key);
            if (acc && acc.count >= 2) {
              for (let i = 0; i < vals.length; i++) vals[i] -= acc.sum[i] / acc.count;
            }
          }
          const filtered = chain.length > 0 ? filterContiguousFiniteRuns(vals, chain) : vals;
          const off = Math.round((epStart - seg.startSec) * fs);
          if (off >= 0 && off + nSamples <= filtered.length) {
            matched = filtered.subarray(off, off + nSamples).slice();
            break;
          }
        }
        perChannelEpochs[cIdx].push(matched);
      }
    }

    if (gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return undefined;

    const joint = computeJointMultiChannelErp(
      topoChannels.map((ch, idx) => ({ label: ch.label, epochs: perChannelEpochs[idx] })),
      { fs, preSec, postSec, rejectPeakToPeakUv: this._erpRejectUv },
      { totalEvents: allEvents.length, skippedBoundary, rejectedBad, truncated },
    );
    if (this._erpTopoCache.size >= 8) {
      const oldest = this._erpTopoCache.keys().next().value;
      if (oldest !== undefined) this._erpTopoCache.delete(oldest);
    }
    this._erpTopoCache.set(cacheKey, joint);
    return joint;
  }

  private async _updateErpTopomap(
    gen: number,
    rec: EegRecording,
    compareB: string,
    baseCacheKey: string,
  ): Promise<void> {
    if (this._montage === "bipolar" || this._montage === "adjacent") {
      this._lastJointErpA = undefined;
      this._lastJointErpB = undefined;
      this._lastErpTopomap = computeErpTopomapGrid([], this._montage, {
        latencyMs: 0,
        conditionLabel: this._erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: 0,
        skippedBoundary: 0,
      });
      return;
    }

    const topoChannels = this._goodMappedTopoChannels(rec);
    if (topoChannels.length < 4) {
      this._lastJointErpA = undefined;
      this._lastJointErpB = undefined;
      this._lastErpTopomap = computeErpTopomapGrid([], this._montage, {
        latencyMs: 0,
        conditionLabel: this._erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: 0,
        skippedBoundary: 0,
      });
      return;
    }

    const jointA = await this._computeJointErpForCondition(gen, rec, topoChannels, this._erpTrialType, baseCacheKey);
    if (!jointA || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return;
    let jointB: JointMultiChannelErpResult | undefined;
    if (compareB) {
      jointB = await this._computeJointErpForCondition(gen, rec, topoChannels, compareB, baseCacheKey);
      if (!jointB || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp") return;
    }

    this._lastJointErpA = jointA;
    this._lastJointErpB = jointB;
    if (!compareB && this._erpTopoSource !== "a") {
      this._erpTopoSource = "a";
      this._erpTopoSourceSelect.value = "a";
    }
    this._rebuildErpTopomapSlice();
  }

  private _rebuildErpTopomapSlice(): void {
    const jointA = this._lastJointErpA;
    const jointB = this._lastJointErpB;
    if (!jointA) {
      return;
    }
    const source = jointB ? this._erpTopoSource : "a";
    if (!this._erpTopoLatencyUserPinned) {
      const targetPeak =
        source === "diff" && this._lastErpDiff?.available
          ? this._lastErpDiff.peakLatencyMs
          : source === "b" && this._lastErpB?.available
            ? this._lastErpB.peakLatencyMs
            : this._lastErp?.available
              ? this._lastErp.peakLatencyMs
              : 0;
      this._erpTopoLatencyMs = targetPeak;
    }
    const times = jointA.timesMs;
    if (times.length < 2) {
      this._lastErpTopomap = computeErpTopomapGrid([], this._montage, {
        latencyMs: this._erpTopoLatencyMs,
        conditionLabel: this._erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: jointA.rejectedArtifact,
        skippedBoundary: jointA.skippedBoundary,
      });
      return;
    }
    this._erpTopoLatencyInput.min = String(Math.round(times[0]));
    this._erpTopoLatencyInput.max = String(Math.round(times[times.length - 1]));
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < times.length; i++) {
      const d = Math.abs(times[i] - this._erpTopoLatencyMs);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const snappedMs = times[bestIdx];
    this._erpTopoLatencyMs = snappedMs;
    this._erpTopoLatencyInput.value = String(Math.round(snappedMs));
    this._erpTopoLatencyLabel.textContent = `${Math.round(snappedMs)} ms`;

    const samples: { label: string; amplitudeUv: number }[] = [];
    if (source === "diff" && jointA.available && jointB?.available && jointB.timesMs.length === times.length) {
      for (const [label, meanA] of jointA.channelMeansUv.entries()) {
        const meanB = jointB.channelMeansUv.get(label);
        if (meanB) samples.push({ label, amplitudeUv: meanA[bestIdx] - meanB[bestIdx] });
      }
      this._lastErpTopomap = computeErpTopomapGrid(samples, this._montage, {
        latencyMs: snappedMs,
        conditionLabel: `${this._erpTrialType} − ${this._erpCompareTrialType}`,
        acceptedEpochs: Math.min(jointA.acceptedEpochs, jointB.acceptedEpochs),
        rejectedArtifact: jointA.rejectedArtifact + jointB.rejectedArtifact,
        skippedBoundary: jointA.skippedBoundary + jointB.skippedBoundary,
      }, 48);
    } else if (source === "b" && jointB?.available) {
      for (const [label, meanB] of jointB.channelMeansUv.entries()) {
        samples.push({ label, amplitudeUv: meanB[bestIdx] });
      }
      this._lastErpTopomap = computeErpTopomapGrid(samples, this._montage, {
        latencyMs: snappedMs,
        conditionLabel: this._erpCompareTrialType,
        acceptedEpochs: jointB.acceptedEpochs,
        rejectedArtifact: jointB.rejectedArtifact,
        skippedBoundary: jointB.skippedBoundary,
      }, 48);
    } else if (jointA.available) {
      for (const [label, meanA] of jointA.channelMeansUv.entries()) {
        samples.push({ label, amplitudeUv: meanA[bestIdx] });
      }
      this._lastErpTopomap = computeErpTopomapGrid(samples, this._montage, {
        latencyMs: snappedMs,
        conditionLabel: this._erpTrialType || "all",
        acceptedEpochs: jointA.acceptedEpochs,
        rejectedArtifact: jointA.rejectedArtifact,
        skippedBoundary: jointA.skippedBoundary,
      }, 48);
    } else {
      this._lastErpTopomap = {
        available: false,
        reason: jointA.reason ?? "No jointly accepted ERP epochs available for scalp topomap.",
        gridSize: 48,
        valuesUv: new Float64Array(0),
        maxAbsUv: 1,
        latencyMs: snappedMs,
        conditionLabel: this._erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: jointA.rejectedArtifact,
        skippedBoundary: jointA.skippedBoundary,
        electrodes: [],
        montage: this._montage,
      };
    }
  }

  private async _updateErsp(gen: number): Promise<void> {
    const rec = this._recording;
    const deriv = this._derivations.find((d) => d.id === this._psdChannelId);
    this._refreshErpTrialOptions();
    if (!rec || !deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._psdMetaEl.textContent = "Select a voltage EEG channel to compute ERSP.";
      this._drawErsp();
      return;
    }

    const trialType = this._erpTrialType;
    const fs = deriv.sampleRate;
    const preSec = 0.6;
    const postSec = 1.0;
    const baseStartSec = -preSec;
    const baseEndSec = -0.05;
    const nperseg = chooseErspNperseg(fs, undefined, Math.max(0, baseEndSec - baseStartSec));
    const padSamples = nperseg >> 1;

    const cacheKey = [
      this._path,
      deriv.id,
      this._montage,
      this._filter.highPassHz,
      this._filter.lowPassHz,
      this._filter.notchHz,
      this._markerSource,
      this._erpRejectUv,
      this._excludeBadSegments ? "nobad" : "withbad",
      this._bidsEventsRev,
      this._channelsRev,
      rec.markers.length,
      trialType,
    ].join("|");

    let ersp = this._erspCache.get(cacheKey);
    if (!ersp) {
      const allEvents = this._collectStimulusEvents(rec, trialType);
      const carPool = this._montage === "car" ? this._computeCarPoolIndices(rec) : [];
      const badIntervals = this._activeBadIntervals();
      const ext = await extractChannelEpochs(
        rec,
        deriv,
        allEvents,
        {
          preSec,
          postSec,
          padSamples,
          filter: this._filter,
          carPool,
          badIntervals,
          excludeEmbeddedBad: this._excludeBadSegments,
          maxEpochs: MAX_ERP_EPOCHS,
          isCancelled: () => gen !== this._renderGen || this.isDisposed || this._analysisMode !== "ersp",
        },
        {
          voltageScaleToUv,
          buildFilterChain,
          filterContextMarginSec,
          filterContiguousFiniteRuns,
          intervalOverlapsBad,
        },
      );
      if (ext.cancelled || gen !== this._renderGen || this.isDisposed || this._analysisMode !== "ersp") return;

      ersp = computeErsp(
        ext.epochs,
        {
          fs,
          preSec,
          postSec,
          baselineStartSec: baseStartSec,
          baselineEndSec: baseEndSec,
          padSamples,
          nperseg,
          rejectPeakToPeakUv: this._erpRejectUv,
          maxFreqHz: 45,
        },
        {
          totalEvents: ext.totalEvents,
          skippedBoundary: ext.skippedBoundary,
          rejectedBad: ext.rejectedBad,
          truncated: ext.truncated,
        },
      );
      if (this._erspCache.size >= 12) {
        const oldest = this._erspCache.keys().next().value;
        if (oldest !== undefined) this._erspCache.delete(oldest);
      }
      this._erspCache.set(cacheKey, ersp);
    }

    if (gen !== this._renderGen || this.isDisposed || this._analysisMode !== "ersp") return;
    this._lastErsp = ersp;
    this._lastErspMeta = {
      channelLabel: deriv.label,
      conditionLabel: trialType || "All events",
    };
    this._syncAnalysisCsvButton();

    if (!ersp.available) {
      this._psdMetaEl.textContent = `${deriv.label} · ${ersp.reason ?? "ERSP unavailable."}`;
    } else {
      const badNote = ersp.rejectedBad > 0 ? `, ${ersp.rejectedBad} BAD` : "";
      this._psdMetaEl.textContent =
        `${deriv.label} (${this._montage}, total power) · n=${ersp.acceptedEpochs} ep (${ersp.rejectedArtifact} rej${badNote}) · ` +
        `W=${(ersp.windowSec * 1000).toFixed(0)}ms (Δf=${ersp.dfHz.toFixed(1)}Hz, ≥${ersp.minReliableFreqHz.toFixed(1)}Hz) · ` +
        `base ${ersp.baselineFrameCount} fr · [${ersp.minDb.toFixed(1)}, ${ersp.maxDb.toFixed(1)}] dB`;
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawErsp();
  }

  private _drawErsp(): void {
    this._syncAnalysisCsvButton();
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

    const ersp = this._lastErsp;
    if (!ersp || !ersp.available || ersp.nCols < 2 || ersp.nFreqs < 2) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(ersp?.reason ?? "No ERSP available.", cssW / 2, cssH / 2);
      return;
    }

    const padLeft = 48;
    const padRight = 56;
    const padTop = 10;
    const padBottom = 22;
    const plotW = Math.max(40, cssW - padLeft - padRight);
    const plotH = Math.max(40, cssH - padTop - padBottom);
    const absMax = Math.max(3, Math.min(18, Math.max(Math.abs(ersp.minDb), Math.abs(ersp.maxDb))));
    const colW = plotW / ersp.nCols;
    const binH = plotH / ersp.nFreqs;

    for (let c = 0; c < ersp.nCols; c++) {
      const x = padLeft + c * colW;
      const base = c * ersp.nFreqs;
      for (let f = 0; f < ersp.nFreqs; f++) {
        const db = ersp.erspDbGrid[base + f];
        if (!Number.isFinite(db)) continue;
        const [r, g, b] = divergingColorRgb(db / absMax);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        const y = padTop + plotH - (f + 1) * binH;
        ctx.fillRect(x, y, Math.ceil(colW) + 0.5, Math.ceil(binH) + 0.5);
      }
    }

    // Stimulus t=0 vertical line
    const tMin = ersp.timesMs[0];
    const tMax = ersp.timesMs[ersp.nCols - 1];
    const tSpan = Math.max(1e-6, tMax - tMin);
    const x0 = padLeft + ((0 - tMin) / tSpan) * plotW;
    if (x0 >= padLeft && x0 <= padLeft + plotW) {
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x0, padTop);
      ctx.lineTo(x0, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Min reliable frequency (2 / windowSec) dashed line
    const fMax = ersp.freqsHz[ersp.nFreqs - 1] || 1;
    if (ersp.minReliableFreqHz > 0 && ersp.minReliableFreqHz < fMax) {
      const yRel = padTop + plotH * (1 - ersp.minReliableFreqHz / fMax);
      ctx.strokeStyle = "rgba(255,255,255,0.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(padLeft, yRel);
      ctx.lineTo(padLeft + plotW, yRel);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.strokeStyle = "#2c313b";
    ctx.strokeRect(padLeft, padTop, plotW, plotH);

    // Axes labels
    ctx.fillStyle = "#9aa1ad";
    ctx.font = "9px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.fillText(`${fMax.toFixed(0)} Hz`, padLeft - 4, padTop + 8);
    ctx.fillText(`${(fMax * 0.5).toFixed(0)} Hz`, padLeft - 4, padTop + plotH * 0.5 + 3);
    ctx.fillText("0 Hz", padLeft - 4, padTop + plotH);

    ctx.textAlign = "left";
    ctx.fillText(`${tMin.toFixed(0)}ms`, padLeft, padTop + plotH + 14);
    ctx.textAlign = "center";
    if (x0 >= padLeft + 24 && x0 <= padLeft + plotW - 24) {
      ctx.fillStyle = "#f59e0b";
      ctx.fillText("0ms", x0, padTop + plotH + 14);
    }
    ctx.fillStyle = "#9aa1ad";
    ctx.textAlign = "right";
    ctx.fillText(`+${tMax.toFixed(0)}ms`, padLeft + plotW, padTop + plotH + 14);

    // Diverging colorbar (+absMax / 0 / -absMax dB)
    const barX = padLeft + plotW + 10;
    const barW = 10;
    for (let py = 0; py < plotH; py++) {
      const u = 1 - (2 * py) / Math.max(1, plotH - 1);
      const [r, g, b] = divergingColorRgb(u);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(barX, padTop + py, barW, 1.5);
    }
    ctx.fillStyle = "#cfd5e0";
    ctx.textAlign = "left";
    ctx.fillText(`+${absMax.toFixed(0)}dB`, barX + barW + 4, padTop + 8);
    ctx.fillText("0", barX + barW + 4, padTop + plotH * 0.5 + 3);
    ctx.fillText(`-${absMax.toFixed(0)}dB`, barX + barW + 4, padTop + plotH);
  }

  private _syncAnalysisCsvButton(): void {
    const isPsd = this._analysisMode === "psd";
    const isErp = this._analysisMode === "erp";
    const isErsp = this._analysisMode === "ersp";
    this._analysisCsvBtn.style.display = isPsd || isErp || isErsp ? "" : "none";
    if (isPsd) {
      this._analysisCsvBtn.textContent = "PSD CSV";
      this._analysisCsvBtn.disabled = !(this._lastPsd && !this._lastPsd.insufficientData && this._lastPsd.freqs.length > 0);
    } else if (isErp) {
      this._analysisCsvBtn.textContent = "ERP CSV";
      this._analysisCsvBtn.disabled = !(this._lastErp && this._lastErp.available && this._lastErp.timesMs.length > 0);
    } else if (isErsp) {
      this._analysisCsvBtn.textContent = "ERSP CSV";
      this._analysisCsvBtn.disabled = !(this._lastErsp && this._lastErsp.available && this._lastErsp.nCols > 0);
    } else {
      this._analysisCsvBtn.disabled = true;
    }
  }

  private _downloadAnalysisCsv(): void {
    let csv = "";
    let filename = "eeg_analysis.csv";
    if (this._analysisMode === "psd" && this._lastPsd && !this._lastPsd.insufficientData) {
      const chLabel = this._lastPsdMeta?.channelLabel || "EEG";
      csv = formatWelchPsdCsv(this._lastPsd, { channelLabel: chLabel });
      filename = `psd_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`;
    } else if (this._analysisMode === "erp" && this._lastErp && this._lastErp.available) {
      const chLabel = this._lastErpMeta?.channelLabel || "EEG";
      csv = formatErpCsv(this._lastErp, {
        channelLabel: chLabel,
        conditionALabel: this._lastErpMeta?.conditionALabel || "All events",
        erpB: this._lastErpB,
        conditionBLabel: this._lastErpMeta?.conditionBLabel,
        diff: this._lastErpDiff,
      });
      filename = `erp_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`;
    } else if (this._analysisMode === "ersp" && this._lastErsp && this._lastErsp.available) {
      const chLabel = this._lastErspMeta?.channelLabel || "EEG";
      csv = formatErspCsv(this._lastErsp, {
        channelLabel: chLabel,
        conditionLabel: this._lastErspMeta?.conditionLabel || "All events",
      });
      filename = `ersp_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`;
    } else {
      return;
    }
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private _drawErp(): void {
    this._syncAnalysisCsvButton();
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

    const erpA = this._lastErp;
    const erpB = this._lastErpB;
    const erpDiff = this._lastErpDiff;
    const primary = erpA?.available ? erpA : (erpB?.available ? erpB : undefined);
    if (!primary || primary.timesMs.length < 3) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(erpA?.reason ?? erpB?.reason ?? "No event-locked ERP available.", cssW / 2, cssH / 2);
      return;
    }

    const padLeft = 52;
    const showSideTopo = this._erpTopoEnabled && cssW >= 340;
    const topoPanelW = showSideTopo ? Math.max(150, Math.floor(cssW * 0.34)) : 0;
    const padRight = showSideTopo ? topoPanelW + 14 : 16;
    const padTop = 12;
    const padBottom = 22;
    const plotW = Math.max(40, cssW - padLeft - padRight);
    const plotH = Math.max(40, cssH - padTop - padBottom);

    const tMin = primary.timesMs[0];
    const tMax = primary.timesMs[primary.timesMs.length - 1];
    const tSpan = Math.max(1, tMax - tMin);

    let yMin = 0;
    let yMax = 0;
    const extendY = (meanUv: Float64Array, semUv: Float64Array) => {
      for (let i = 0; i < meanUv.length; i++) {
        const lo = meanUv[i] - semUv[i];
        const hi = meanUv[i] + semUv[i];
        if (lo < yMin) yMin = lo;
        if (hi > yMax) yMax = hi;
      }
    };
    if (erpA?.available) extendY(erpA.meanUv, erpA.semUv);
    if (erpB?.available) extendY(erpB.meanUv, erpB.semUv);
    if (erpDiff?.available) extendY(erpDiff.meanUv, erpDiff.semUv);
    const maxAbs = Math.max(1, Math.abs(yMin), Math.abs(yMax)) * 1.15;
    const mapX = (ms: number) => padLeft + ((ms - tMin) / tSpan) * plotW;
    const mapY = (uv: number) => padTop + plotH * 0.5 - (uv / maxAbs) * (plotH * 0.5);

    // Baseline region shading [-pre, 0]
    const xZero = mapX(0);
    ctx.fillStyle = "rgba(90, 169, 255, 0.08)";
    ctx.fillRect(padLeft, padTop, Math.max(0, xZero - padLeft), plotH);

    // Zero axes
    ctx.strokeStyle = "#2b3140";
    ctx.lineWidth = 1;
    const yZero = mapY(0);
    ctx.beginPath();
    ctx.moveTo(padLeft, yZero);
    ctx.lineTo(padLeft + plotW, yZero);
    ctx.stroke();

    ctx.strokeStyle = "#f5c46b";
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(xZero, padTop);
    ctx.lineTo(xZero, padTop + plotH);
    ctx.stroke();
    ctx.setLineDash([]);

    const drawBandAndLine = (
      timesMs: Float64Array,
      meanUv: Float64Array,
      semUv: Float64Array,
      fillColor: string,
      strokeColor: string,
      peakMs: number,
      peakUv: number,
      peakColor: string,
      dashed = false,
    ) => {
      if (fillColor) {
        ctx.fillStyle = fillColor;
        ctx.beginPath();
        for (let i = 0; i < timesMs.length; i++) {
          const x = mapX(timesMs[i]);
          const y = mapY(meanUv[i] + semUv[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let i = timesMs.length - 1; i >= 0; i--) {
          ctx.lineTo(mapX(timesMs[i]), mapY(meanUv[i] - semUv[i]));
        }
        ctx.closePath();
        ctx.fill();
      }

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = dashed ? 1.4 : 1.6;
      ctx.setLineDash(dashed ? [5, 3] : []);
      ctx.beginPath();
      for (let i = 0; i < timesMs.length; i++) {
        const x = mapX(timesMs[i]);
        const y = mapY(meanUv[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = peakColor;
      ctx.beginPath();
      ctx.arc(mapX(peakMs), mapY(peakUv), 3.2, 0, Math.PI * 2);
      ctx.fill();
    };

    if (erpA?.available) {
      drawBandAndLine(
        erpA.timesMs,
        erpA.meanUv,
        erpA.semUv,
        "rgba(90, 169, 255, 0.22)",
        "#5aa9ff",
        erpA.peakLatencyMs,
        erpA.peakAmplitudeUv,
        "#ff8f5a",
      );
    }
    if (erpB?.available) {
      drawBandAndLine(
        erpB.timesMs,
        erpB.meanUv,
        erpB.semUv,
        "rgba(52, 211, 153, 0.18)",
        "#34d399",
        erpB.peakLatencyMs,
        erpB.peakAmplitudeUv,
        "#34d399",
      );
    }
    if (erpDiff?.available) {
      drawBandAndLine(
        erpDiff.timesMs,
        erpDiff.meanUv,
        erpDiff.semUv,
        "",
        "#c084fc",
        erpDiff.peakLatencyMs,
        erpDiff.peakAmplitudeUv,
        "#c084fc",
        true,
      );
    }

    // Compact legend when comparing two conditions
    if (erpB) {
      const items: [string, string][] = [
        [`A: ${this._erpTrialType}`, "#5aa9ff"],
        [`B: ${this._erpCompareTrialType}`, "#34d399"],
        ...(erpDiff?.available ? [["A−B", "#c084fc"] as [string, string]] : []),
      ];
      ctx.font = "9px ui-monospace, Menlo, monospace";
      ctx.textAlign = "right";
      let ly = padTop + 10;
      for (const [text, color] of items) {
        ctx.fillStyle = color;
        ctx.fillText(text, padLeft + plotW - 4, ly);
        ly += 11;
      }
    }

    // Axis ticks
    ctx.fillStyle = "#8a92a0";
    ctx.font = "9px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.fillText(`+${maxAbs.toFixed(0)}µV`, padLeft - 4, padTop + 8);
    ctx.fillText("0", padLeft - 4, yZero + 3);
    ctx.fillText(`-${maxAbs.toFixed(0)}µV`, padLeft - 4, padTop + plotH);

    ctx.textAlign = "center";
    for (const ms of [-200, 0, 200, 400, 600, 800]) {
      if (ms < tMin - 1 || ms > tMax + 1) continue;
      ctx.fillText(`${ms}ms`, mapX(ms), padTop + plotH + 14);
    }

    if (showSideTopo) {
      // Draw vertical latency cursor on ERP waveform
      const xLat = mapX(this._erpTopoLatencyMs);
      if (xLat >= padLeft && xLat <= padLeft + plotW) {
        ctx.strokeStyle = "#f43f5e";
        ctx.lineWidth = 1.2;
        ctx.setLineDash([3, 2]);
        ctx.beginPath();
        ctx.moveTo(xLat, padTop);
        ctx.lineTo(xLat, padTop + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      const panelX = cssW - topoPanelW;
      ctx.strokeStyle = "#262b35";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(panelX, 4);
      ctx.lineTo(panelX, cssH - 4);
      ctx.stroke();

      const topo = this._lastErpTopomap;
      if (!topo || !topo.available) {
        ctx.fillStyle = "#9aa1ad";
        ctx.font = "10px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(
          (topo?.reason ?? "ERP Topomap unavailable").slice(0, 42),
          panelX + topoPanelW * 0.5,
          cssH * 0.5,
        );
      } else {
        const radius = Math.max(28, Math.min(cssH * 0.36, (topoPanelW - 42) * 0.44));
        const cx = panelX + (topoPanelW - 34) * 0.5;
        const cy = cssH * 0.52;
        const cell = (2 * radius) / topo.gridSize;
        for (let r = 0; r < topo.gridSize; r++) {
          for (let c = 0; c < topo.gridSize; c++) {
            const v = topo.valuesUv[r * topo.gridSize + c];
            if (!Number.isFinite(v)) continue;
            const [red, grn, blu] = divergingColorRgb(v / topo.maxAbsUv);
            ctx.fillStyle = `rgb(${red},${grn},${blu})`;
            ctx.fillRect(cx - radius + c * cell, cy - radius + r * cell, Math.ceil(cell) + 0.5, Math.ceil(cell) + 0.5);
          }
        }
        ctx.strokeStyle = "#cfd5e0";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.stroke();
        // Nose
        ctx.beginPath();
        ctx.moveTo(cx - radius * 0.14, cy - radius * 0.99);
        ctx.lineTo(cx, cy - radius * 1.13);
        ctx.lineTo(cx + radius * 0.14, cy - radius * 0.99);
        ctx.stroke();
        // Electrodes
        ctx.font = "8px ui-monospace, Menlo, monospace";
        ctx.textAlign = "center";
        for (const el of topo.electrodes) {
          const ex = cx + el.x * radius;
          const ey = cy - el.y * radius;
          ctx.fillStyle = "#111318";
          ctx.beginPath();
          ctx.arc(ex, ey, 2.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#0f172a";
          ctx.fillText(el.label, ex, ey - 3.5);
        }
        // Symmetric diverging colorbar (+max / 0 / -max µV)
        const barX = panelX + topoPanelW - 28;
        const barTop = cy - radius;
        const barH = radius * 2;
        const barW = 7;
        for (let py = 0; py < barH; py++) {
          const u = 1 - (2 * py) / Math.max(1, barH - 1);
          const [r, g, b] = divergingColorRgb(u);
          ctx.fillStyle = `rgb(${r},${g},${b})`;
          ctx.fillRect(barX, barTop + py, barW, 1.5);
        }
        ctx.fillStyle = "#cfd5e0";
        ctx.font = "8px ui-monospace, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(`+${topo.maxAbsUv.toFixed(1)}`, barX + barW + 2, barTop + 6);
        ctx.fillText("0", barX + barW + 2, cy + 3);
        ctx.fillText(`-${topo.maxAbsUv.toFixed(1)}`, barX + barW + 2, barTop + barH);

        ctx.textAlign = "center";
        ctx.fillStyle = "#9aa1ad";
        ctx.fillText(
          `${topo.conditionLabel} @ ${Math.round(topo.latencyMs)}ms (n=${topo.acceptedEpochs}, ±µV)`,
          panelX + topoPanelW * 0.5,
          cssH - 6,
        );
      }
    }
  }

  private _updateStft(): void {
    const deriv = this._derivations.find((d) => d.id === this._psdChannelId);
    if (!deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this._lastStft = undefined;
      this._psdMetaEl.textContent = "Select a voltage EEG channel to compute STFT spectrogram.";
      this._drawStft();
      return;
    }
    const rawSegs = (this._lastSegments.get(deriv.id) ?? []).map((s) => ({ startSec: s.startSec, values: s.values }));
    const badIntervals = this._activeBadIntervals(true);
    const masked = badIntervals.length > 0
      ? maskSegmentsWithBadIntervals(rawSegs, deriv.sampleRate, badIntervals)
      : { segments: rawSegs, maskedSamples: 0 };
    const stft = computeStftSpectrogram(
      masked.segments,
      deriv.sampleRate,
      this._startSec,
      this._startSec + this._windowSec,
    );
    this._lastStft = stft;
    const badNote = masked.maskedSamples > 0 ? ` · ${masked.maskedSamples} BAD samples masked` : "";
    this._psdMetaEl.textContent = stft.insufficientData
      ? `${deriv.label} · ${stft.reason ?? "Insufficient data"}`
      : `${deriv.label} (${this._montage}) · ${stft.nCols} frames × ${stft.nFreqs} bins · nperseg=${stft.nperseg} · [${stft.minDb.toFixed(1)}, ${stft.maxDb.toFixed(1)}] dB${badNote}`;
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawStft();
  }

  private _drawStft(): void {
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

    const stft = this._lastStft;
    if (!stft || stft.insufficientData || stft.nCols < 1 || stft.nFreqs < 2) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(stft?.reason ?? "No STFT spectrogram available.", cssW / 2, cssH / 2);
      return;
    }

    const padLeft = 48;
    const padRight = 54;
    const padTop = 10;
    const padBottom = 22;
    const plotW = Math.max(40, cssW - padLeft - padRight);
    const plotH = Math.max(40, cssH - padTop - padBottom);
    const span = Math.max(6, stft.maxDb - stft.minDb);
    const colW = plotW / stft.nCols;
    const binH = plotH / stft.nFreqs;

    for (let c = 0; c < stft.nCols; c++) {
      if (!stft.validCols[c]) continue;
      const x = padLeft + c * colW;
      const base = c * stft.nFreqs;
      for (let f = 0; f < stft.nFreqs; f++) {
        const db = stft.dbGrid[base + f];
        if (!Number.isFinite(db)) continue;
        const t = (db - stft.minDb) / span;
        const [r, g, b] = heatColorRgb(t);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        const y = padTop + plotH - (f + 1) * binH;
        ctx.fillRect(x, y, Math.ceil(colW) + 0.5, Math.ceil(binH) + 0.5);
      }
    }

    // Frequency & time axes
    ctx.fillStyle = "#8a92a0";
    ctx.font = "9px ui-monospace, Menlo, monospace";
    const maxF = stft.freqsHz[stft.nFreqs - 1] ?? 0;
    for (let k = 0; k <= 4; k++) {
      const f = (k / 4) * maxF;
      const y = padTop + plotH - (k / 4) * plotH;
      ctx.textAlign = "right";
      ctx.fillText(`${f.toFixed(0)}Hz`, padLeft - 5, y + 3);
    }
    for (let k = 0; k <= 4; k++) {
      const tSec = this._startSec + (k / 4) * this._windowSec;
      const x = padLeft + (k / 4) * plotW;
      ctx.textAlign = "center";
      ctx.fillText(`${tSec.toFixed(1)}s`, x, padTop + plotH + 14);
    }

    // Colorbar
    const barX = padLeft + plotW + 10;
    const barW = 10;
    for (let py = 0; py < plotH; py++) {
      const t = 1 - py / Math.max(1, plotH - 1);
      const [r, g, b] = heatColorRgb(t);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(barX, padTop + py, barW, 1.5);
    }
    ctx.fillStyle = "#cfd5e0";
    ctx.textAlign = "left";
    ctx.fillText(`${stft.maxDb.toFixed(0)}`, barX + barW + 4, padTop + 8);
    ctx.fillText(`${stft.minDb.toFixed(0)}`, barX + barW + 4, padTop + plotH);
  }

  private _updateTopomap(): void {
    const band = TOPOMAP_BANDS.find((b) => b.id === this._topoBandId) ?? TOPOMAP_BANDS[2];
    const samples: { label: string; psd: WelchPsdResult }[] = [];
    const rec = this._recording;
    const badIntervals = this._activeBadIntervals(true);
    for (const d of this._derivations) {
      if (!d.isVoltage || !d.isEegEligible) continue;
      if (rec && this._isChannelBad(rec.channels[d.posIdx]?.label)) continue;
      const segs = this._lastSegments.get(d.id);
      if (!segs || !segs.length) continue;
      const unmaskedVals = segs.map((s) => s.values);
      const lockedNperseg = chooseWelchNperseg(unmaskedVals, d.sampleRate);
      const maskedSegs = badIntervals.length > 0
        ? maskSegmentsWithBadIntervals(segs.map((s) => ({ startSec: s.startSec, values: s.values })), d.sampleRate, badIntervals).segments
        : segs;
      const psd = computeWelchPsd(maskedSegs.map((s) => s.values), d.sampleRate, lockedNperseg || undefined);
      if (!psd.insufficientData) samples.push({ label: d.label, psd });
    }
    const topo = computeTopomapGrid(samples, this._montage, band, 56);
    this._lastTopomap = topo;
    if (!topo.available) {
      this._psdMetaEl.textContent = topo.reason ?? "Topomap unavailable.";
    } else {
      const warn = topo.sparseWarning ? ` · ⚠ ${topo.sparseWarning}` : "";
      this._psdMetaEl.textContent =
        `${band.label} · ${topo.electrodes.length} sites · montage=${this._montage} · [${topo.minDb.toFixed(1)}, ${topo.maxDb.toFixed(1)}] dB µV²${warn}`;
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawTopomap();
  }

  private _drawTopomap(): void {
    const rect = this._psdCanvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.floor(rect.width));
    const cssH = Math.max(110, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._psdCanvas.width = Math.floor(cssW * dpr);
    this._psdCanvas.height = Math.floor(cssH * dpr);

    const ctx = this._psdCanvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#111318";
    ctx.fillRect(0, 0, cssW, cssH);

    const topo = this._lastTopomap;
    if (!topo || !topo.available) {
      ctx.fillStyle = "#9aa1ad";
      ctx.font = "11px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(topo?.reason ?? "Topomap unavailable.", cssW / 2, cssH / 2);
      return;
    }

    const radius = Math.max(36, Math.min(cssH * 0.41, cssW * 0.34));
    const cx = cssW * 0.44;
    const cy = cssH * 0.54;
    const span = Math.max(1e-6, topo.maxDb - topo.minDb);
    const cell = (2 * radius) / topo.gridSize;

    // Interpolated scalp grid inside unit circle
    for (let r = 0; r < topo.gridSize; r++) {
      for (let c = 0; c < topo.gridSize; c++) {
        const v = topo.valuesDb[r * topo.gridSize + c];
        if (!Number.isFinite(v)) continue;
        const [red, grn, blu] = heatColorRgb((v - topo.minDb) / span);
        ctx.fillStyle = `rgb(${red},${grn},${blu})`;
        ctx.fillRect(cx - radius + c * cell, cy - radius + r * cell, Math.ceil(cell) + 0.5, Math.ceil(cell) + 0.5);
      }
    }

    // Head outline, nose (anterior), L/R ears
    ctx.strokeStyle = "#cfd5e0";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(cx - radius * 0.14, cy - radius * 0.99);
    ctx.lineTo(cx, cy - radius * 1.15);
    ctx.lineTo(cx + radius * 0.14, cy - radius * 0.99);
    ctx.stroke();

    ctx.fillStyle = "#cfd5e0";
    ctx.font = "10px system-ui, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText("L", cx - radius - 8, cy + 4);
    ctx.textAlign = "left";
    ctx.fillText("R", cx + radius + 8, cy + 4);

    // Electrode markers
    ctx.font = "9px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    for (const el of topo.electrodes) {
      const ex = cx + el.x * radius;
      const ey = cy - el.y * radius;
      ctx.fillStyle = "#111318";
      ctx.beginPath();
      ctx.arc(ex, ey, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(el.canonical, ex, ey - 5);
    }

    // Colorbar on right
    const barX = cx + radius + 34;
    const barTop = cy - radius * 0.8;
    const barH = radius * 1.6;
    const barW = 10;
    for (let py = 0; py < barH; py++) {
      const t = 1 - py / Math.max(1, barH - 1);
      const [r, g, b] = heatColorRgb(t);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(barX, barTop + py, barW, 1.5);
    }
    ctx.fillStyle = "#cfd5e0";
    ctx.textAlign = "left";
    ctx.fillText(`${topo.maxDb.toFixed(1)} dB`, barX + barW + 5, barTop + 8);
    ctx.fillText(`${topo.minDb.toFixed(1)} dB`, barX + barW + 5, barTop + barH);
    ctx.fillStyle = "#8a92a0";
    ctx.fillText("µV² (linear→dB)", barX, barTop + barH + 14);
  }

  private _updatePsd(): void {
    const deriv = this._derivations.find((d) => d.id === this._psdChannelId);
    if (!deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this._lastPsd = undefined;
      this._lastPsdMeta = undefined;
      this._psdMetaEl.textContent = "Select a voltage EEG channel to compute PSD.";
      this._drawPsd();
      return;
    }
    const segs = this._lastSegments.get(deriv.id) ?? [];
    const unmaskedVals = segs.map((s) => s.values);
    const lockedNperseg = chooseWelchNperseg(unmaskedVals, deriv.sampleRate);
    const badIntervals = this._activeBadIntervals(true);
    const masked = badIntervals.length > 0
      ? maskSegmentsWithBadIntervals(segs.map((s) => ({ startSec: s.startSec, values: s.values })), deriv.sampleRate, badIntervals)
      : { segments: segs.map((s) => ({ startSec: s.startSec, values: s.values })), maskedSamples: 0 };
    const psd = computeWelchPsd(
      masked.segments.map((s) => s.values),
      deriv.sampleRate,
      lockedNperseg || undefined,
    );
    this._lastPsd = psd;
    this._lastPsdMeta = { channelLabel: deriv.label };
    const filterNote =
      this._filter.highPassHz || this._filter.lowPassHz || this._filter.notchHz
        ? `filtered (HP ${this._filter.highPassHz || "off"}, LP ${this._filter.lowPassHz || "off"}, Notch ${this._filter.notchHz || "off"})`
        : "unfiltered";
    const badNote = masked.maskedSamples > 0 ? ` · ${masked.maskedSamples} BAD masked` : "";
    if (psd.insufficientData) {
      this._psdMetaEl.textContent = `${deriv.label} · ${psd.reason ?? "Insufficient data"}`;
    } else {
      let peakIdx = 1;
      for (let i = 2; i < psd.psd.length; i++) {
        if (psd.psd[i] > psd.psd[peakIdx]) peakIdx = i;
      }
      const peakHz = psd.freqs[peakIdx] ?? 0;
      this._psdMetaEl.textContent =
        `${deriv.label} (${this._montage}, ${filterNote}) · Δf=${psd.df.toFixed(2)} Hz · ${psd.segmentCount} seg(s) · nperseg=${psd.nperseg} · peak ${peakHz.toFixed(1)} Hz${badNote}`;
    }
    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawPsd();
  }

  private _drawPsd(): void {
    this._syncAnalysisCsvButton();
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

    // BAD_* artifact segment shading (includes BIDS events + recording & viewport-local file annotations).
    const allBadIntervals = this._getAllBadIntervals(true);
    for (const bad of allBadIntervals) {
      const startFrac = (bad.startSec - this._startSec) / this._windowSec;
      const endFrac = (bad.endSec - this._startSec) / this._windowSec;
      if (endFrac < 0 || startFrac > 1) continue;
      const cStart = Math.max(0, startFrac);
      const cEnd = Math.min(1, endFrac);
      const xStart = padLeft + cStart * plotW;
      const w = Math.max(2, (cEnd - cStart) * plotW);
      ctx.fillStyle = this._excludeBadSegments ? "rgba(239, 68, 68, 0.22)" : "rgba(239, 68, 68, 0.09)";
      ctx.fillRect(xStart, padTop, w, plotH);
      ctx.strokeStyle = "rgba(248, 113, 113, 0.85)";
      ctx.beginPath();
      ctx.moveTo(xStart, padTop);
      ctx.lineTo(xStart, padTop + plotH);
      ctx.stroke();
      ctx.fillStyle = "#fca5a5";
      ctx.textAlign = "left";
      ctx.fillText(this._excludeBadSegments ? "BAD (excl)" : "BAD", xStart + 3, padTop + 26);
    }

    // Event markers (point & interval markers, distinguishing File vs BIDS color)
    for (const mk of this._lastMarkers) {
      if (
        isBadEventLabel(mk.label)
        && mk.durationSec > 0
        && intervalOverlapsBad(mk.onsetSec, mk.onsetSec + mk.durationSec, allBadIntervals)
      ) {
        continue;
      }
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

      const rec = this._recording;
      const isBadDeriv = Boolean(
        rec && (
          this._isChannelBad(rec.channels[deriv.posIdx]?.label) ||
          (deriv.negIdx !== undefined && this._isChannelBad(rec.channels[deriv.negIdx]?.label))
        ),
      );
      ctx.fillStyle = isBadDeriv ? "#f87171" : "#cfd5e0";
      ctx.font = "11px ui-monospace, Menlo, monospace";
      ctx.textAlign = "right";
      const displayLbl = isBadDeriv ? `${deriv.label.slice(0, 7)}[BAD]` : deriv.label.slice(0, 12);
      ctx.fillText(displayLbl, padLeft - 8, midY + 4);

      const segs = this._lastSegments.get(deriv.id) ?? [];
      ctx.strokeStyle = isBadDeriv ? "rgba(248, 113, 113, 0.55)" : "#5aa9ff";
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
