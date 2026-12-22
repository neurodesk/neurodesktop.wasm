/**
 * Declarative DOM construction for the Neurodesk EEG Viewer toolbar, status bar,
 * trace canvas, analysis drawer, and BIDS *_events.tsv / *_channels.tsv drawers.
 */

import { TOPOMAP_BANDS, type EegMontageMode } from "./eeg-dsp.ts";

export const EEG_BTN_CSS =
  "padding:3px 8px;border:1px solid #3c4250;border-radius:4px;background:#242833;color:#e6e8ec;cursor:pointer;font-size:11px;";
export const EEG_SELECT_CSS =
  "padding:3px 6px;border:1px solid #3c4250;border-radius:4px;background:#111318;color:#e6e8ec;font-size:11px;";

export type MarkerSourceMode = "both" | "file" | "bids";
export type AnalysisDrawerMode = "none" | "psd" | "stft" | "topomap" | "erp" | "ersp";

export interface EegViewerDomRefs {
  bar: HTMLDivElement;
  statusBar: HTMLDivElement;
  canvasWrap: HTMLDivElement;
  psdCanvasWrap: HTMLDivElement;
  infoEl: HTMLDivElement;
  hoverEl: HTMLDivElement;
  windowSelect: HTMLSelectElement;
  scaleSelect: HTMLSelectElement;
  montageSelect: HTMLSelectElement;
  hpSelect: HTMLSelectElement;
  lpSelect: HTMLSelectElement;
  notchSelect: HTMLSelectElement;
  markerSourceSelect: HTMLSelectElement;
  psdToggleBtn: HTMLButtonElement;
  stftToggleBtn: HTMLButtonElement;
  topoToggleBtn: HTMLButtonElement;
  erpToggleBtn: HTMLButtonElement;
  erspToggleBtn: HTMLButtonElement;
  excludeBadCb: HTMLInputElement;
  excludeBadLabel: HTMLSpanElement;
  editEventsBtn: HTMLButtonElement;
  channelsBtn: HTMLButtonElement;
  demeanCb: HTMLInputElement;
  pageEl: HTMLSpanElement;
  timeInput: HTMLInputElement;
  canvas: HTMLCanvasElement;
  psdDrawer: HTMLDivElement;
  drawerTitleEl: HTMLElement;
  psdChannelSelect: HTMLSelectElement;
  topoBandSelect: HTMLSelectElement;
  erpTrialSelect: HTMLSelectElement;
  erpCompareSelect: HTMLSelectElement;
  erpRejectSelect: HTMLSelectElement;
  erpTopoBtn: HTMLButtonElement;
  erpTopoSourceSelect: HTMLSelectElement;
  erpTopoLatencyInput: HTMLInputElement;
  erpTopoLatencyLabel: HTMLSpanElement;
  analysisCsvBtn: HTMLButtonElement;
  psdMetaEl: HTMLSpanElement;
  psdCanvas: HTMLCanvasElement;
  eventsDrawer: HTMLDivElement;
  eventsStatusEl: HTMLSpanElement;
  eventOnsetInput: HTMLInputElement;
  eventDurInput: HTMLInputElement;
  eventLabelInput: HTMLInputElement;
  eventsAddBtn: HTMLButtonElement;
  eventsSaveBtn: HTMLButtonElement;
  eventsListEl: HTMLDivElement;
  channelsDrawer: HTMLDivElement;
  channelsStatusEl: HTMLSpanElement;
  channelsSaveBtn: HTMLButtonElement;
  channelsListEl: HTMLDivElement;
}

export interface EegViewerDomDefaults {
  path: string;
  windowSec: number;
  uvPerDiv: number;
  demean: boolean;
  excludeBadSegments: boolean;
  topoBandId: string;
  erpRejectUv: number;
}

export interface EegViewerDomHandlers {
  onPrevTime: () => void;
  onNextTime: () => void;
  onSeek: (sec: number) => void;
  onWindowSecChange: (sec: number) => void;
  onScaleChange: (uv: number) => void;
  onMontageChange: (mode: EegMontageMode) => void;
  onHighPassChange: (hz: number) => void;
  onLowPassChange: (hz: number) => void;
  onNotchChange: (hz: number) => void;
  onMarkerSourceChange: (mode: MarkerSourceMode) => void;
  onDemeanChange: (enabled: boolean) => void;
  onToggleAnalysis: (mode: "psd" | "stft" | "topomap" | "erp" | "ersp") => void;
  onExcludeBadChange: (enabled: boolean) => void;
  onToggleEventsEdit: () => void;
  onToggleChannels: () => void;
  onOpenNotebook: () => void;
  onPrevCh: () => void;
  onNextCh: () => void;
  onCanvasHover: (event: MouseEvent) => void;
  onCanvasClick: (event: MouseEvent) => void;
  onPsdChannelChange: (channelId: string) => void;
  onTopoBandChange: (bandId: string) => void;
  onErpTrialChange: (trialType: string) => void;
  onErpCompareChange: (trialType: string) => void;
  onErpRejectChange: (uv: number) => void;
  onErpTopoToggle: () => void;
  onErpTopoSourceChange: (src: "a" | "b" | "diff") => void;
  onErpTopoLatencyInput: (ms: number) => void;
  onDownloadAnalysisCsv: () => void;
  onAddEvent: () => void;
  onMarkBad: () => void;
  onSaveEvents: () => void;
  onSaveChannels: () => void;
}

export function buildEegViewerDom(
  defaults: EegViewerDomDefaults,
  h: EegViewerDomHandlers,
): EegViewerDomRefs {
  const bar = document.createElement("div");
  bar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:6px 10px;background:#1a1d24;border-bottom:1px solid #2c313b;";

  const prevTime = document.createElement("button");
  prevTime.type = "button";
  prevTime.textContent = "◀";
  prevTime.title = "Previous time window";
  prevTime.style.cssText = EEG_BTN_CSS;
  prevTime.addEventListener("click", h.onPrevTime);

  const nextTime = document.createElement("button");
  nextTime.type = "button";
  nextTime.textContent = "▶";
  nextTime.title = "Next time window";
  nextTime.style.cssText = EEG_BTN_CSS;
  nextTime.addEventListener("click", h.onNextTime);

  const timeInput = document.createElement("input");
  timeInput.type = "range";
  timeInput.min = "0";
  timeInput.max = "0";
  timeInput.step = "0.1";
  timeInput.value = "0";
  timeInput.style.width = "120px";
  timeInput.addEventListener("input", () => h.onSeek(Number(timeInput.value)));

  const windowSelect = document.createElement("select");
  windowSelect.setAttribute("aria-label", "Time window");
  windowSelect.style.cssText = EEG_SELECT_CSS;
  for (const sec of [1, 5, 10, 30, 60]) {
    const opt = new Option(`${sec} s`, String(sec));
    if (sec === defaults.windowSec) opt.selected = true;
    windowSelect.append(opt);
  }
  windowSelect.addEventListener("change", () => h.onWindowSecChange(Number(windowSelect.value)));

  const scaleSelect = document.createElement("select");
  scaleSelect.setAttribute("aria-label", "Amplitude scale");
  scaleSelect.style.cssText = EEG_SELECT_CSS;
  for (const uv of [20, 50, 100, 200, 500, 1000]) {
    const opt = new Option(`±${uv} µV`, String(uv));
    if (uv === defaults.uvPerDiv) opt.selected = true;
    scaleSelect.append(opt);
  }
  scaleSelect.addEventListener("change", () => h.onScaleChange(Number(scaleSelect.value)));

  const montageSelect = document.createElement("select");
  montageSelect.setAttribute("aria-label", "Montage");
  montageSelect.style.cssText = EEG_SELECT_CSS;
  montageSelect.append(
    new Option("Raw", "raw"),
    new Option("CAR (EEG avg)", "car"),
    new Option("Bipolar (10–20)", "bipolar"),
    new Option("Adjacent diff", "adjacent"),
  );
  montageSelect.addEventListener("change", () => h.onMontageChange(montageSelect.value as EegMontageMode));

  const hpSelect = document.createElement("select");
  hpSelect.setAttribute("aria-label", "High-pass filter");
  hpSelect.title = "Zero-phase 2nd-order Butterworth high-pass (filtfilt, −6 dB at cutoff)";
  hpSelect.style.cssText = EEG_SELECT_CSS;
  for (const [val, lbl] of [["0", "HP: Off"], ["0.5", "HP: 0.5 Hz"], ["1", "HP: 1 Hz"]] as const) {
    hpSelect.append(new Option(lbl, val));
  }
  hpSelect.addEventListener("change", () => h.onHighPassChange(Number(hpSelect.value)));

  const lpSelect = document.createElement("select");
  lpSelect.setAttribute("aria-label", "Low-pass filter");
  lpSelect.title = "Zero-phase 2nd-order Butterworth low-pass (filtfilt, −6 dB at cutoff)";
  lpSelect.style.cssText = EEG_SELECT_CSS;
  for (const [val, lbl] of [["0", "LP: Off"], ["30", "LP: 30 Hz"], ["45", "LP: 45 Hz"], ["70", "LP: 70 Hz"]] as const) {
    lpSelect.append(new Option(lbl, val));
  }
  lpSelect.addEventListener("change", () => h.onLowPassChange(Number(lpSelect.value)));

  const notchSelect = document.createElement("select");
  notchSelect.setAttribute("aria-label", "Notch filter");
  notchSelect.title = "Zero-phase IIR line-noise notch filter (Q=30)";
  notchSelect.style.cssText = EEG_SELECT_CSS;
  for (const [val, lbl] of [["0", "Notch: Off"], ["50", "Notch: 50 Hz"], ["60", "Notch: 60 Hz"]] as const) {
    notchSelect.append(new Option(lbl, val));
  }
  notchSelect.addEventListener("change", () => h.onNotchChange(Number(notchSelect.value)));

  const markerSourceSelect = document.createElement("select");
  markerSourceSelect.setAttribute("aria-label", "Event marker source");
  markerSourceSelect.title = "Choose whether to display file annotations, BIDS *_events.tsv, or both";
  markerSourceSelect.style.cssText = EEG_SELECT_CSS;
  markerSourceSelect.append(
    new Option("Events: Both", "both"),
    new Option("Events: File", "file"),
    new Option("Events: BIDS", "bids"),
  );
  markerSourceSelect.addEventListener("change", () => h.onMarkerSourceChange(markerSourceSelect.value as MarkerSourceMode));

  const demeanWrap = document.createElement("label");
  demeanWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer;";
  demeanWrap.title = "Subtract per-window mean (automatically disabled when high-pass filter is active)";
  const demeanCb = document.createElement("input");
  demeanCb.type = "checkbox";
  demeanCb.checked = defaults.demean;
  demeanCb.addEventListener("change", () => h.onDemeanChange(demeanCb.checked));
  demeanWrap.append(demeanCb, document.createTextNode("Demean"));

  const psdToggleBtn = document.createElement("button");
  psdToggleBtn.type = "button";
  psdToggleBtn.textContent = "PSD";
  psdToggleBtn.title = "Toggle Welch Power Spectral Density drawer";
  psdToggleBtn.style.cssText = EEG_BTN_CSS;
  psdToggleBtn.addEventListener("click", () => h.onToggleAnalysis("psd"));

  const stftToggleBtn = document.createElement("button");
  stftToggleBtn.type = "button";
  stftToggleBtn.textContent = "STFT";
  stftToggleBtn.title = "Toggle STFT time-frequency spectrogram drawer";
  stftToggleBtn.style.cssText = EEG_BTN_CSS;
  stftToggleBtn.addEventListener("click", () => h.onToggleAnalysis("stft"));

  const topoToggleBtn = document.createElement("button");
  topoToggleBtn.type = "button";
  topoToggleBtn.textContent = "Topomap";
  topoToggleBtn.title = "Toggle 2D 10–20 scalp band-power topography drawer";
  topoToggleBtn.style.cssText = EEG_BTN_CSS;
  topoToggleBtn.addEventListener("click", () => h.onToggleAnalysis("topomap"));

  const erpToggleBtn = document.createElement("button");
  erpToggleBtn.type = "button";
  erpToggleBtn.textContent = "ERP";
  erpToggleBtn.title = "Toggle event-locked ERP averaging drawer (-200..+800 ms)";
  erpToggleBtn.setAttribute("data-testid", "nd-eeg-erp-toggle");
  erpToggleBtn.style.cssText = EEG_BTN_CSS;
  erpToggleBtn.addEventListener("click", () => h.onToggleAnalysis("erp"));

  const erspToggleBtn = document.createElement("button");
  erspToggleBtn.type = "button";
  erspToggleBtn.textContent = "ERSP";
  erspToggleBtn.title = "Toggle baseline-normalized Total-Power ERSP time-frequency drawer (-600..+1000 ms)";
  erspToggleBtn.setAttribute("data-testid", "nd-eeg-ersp-toggle");
  erspToggleBtn.style.cssText = EEG_BTN_CSS;
  erspToggleBtn.addEventListener("click", () => h.onToggleAnalysis("ersp"));

  const badWrap = document.createElement("label");
  badWrap.style.cssText = "display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#cfd5e0;cursor:pointer;";
  badWrap.title = "MNE-aligned BAD_* exclusion: filter contiguous recording segments first, then mask BAD_* intervals to NaN in PSD/STFT/Topomap and reject BAD_*-overlapping epochs in ERP/ERSP.";
  const excludeBadCb = document.createElement("input");
  excludeBadCb.type = "checkbox";
  excludeBadCb.checked = defaults.excludeBadSegments;
  excludeBadCb.setAttribute("data-testid", "nd-eeg-exclude-bad");
  excludeBadCb.addEventListener("change", () => h.onExcludeBadChange(excludeBadCb.checked));
  const excludeBadLabel = document.createElement("span");
  excludeBadLabel.textContent = "Excl. BAD";
  badWrap.append(excludeBadCb, excludeBadLabel);

  const editEventsBtn = document.createElement("button");
  editEventsBtn.type = "button";
  editEventsBtn.textContent = "Edit Events";
  editEventsBtn.title = "Enable lossless BIDS *_events.tsv editing mode";
  editEventsBtn.style.cssText = EEG_BTN_CSS;
  editEventsBtn.addEventListener("click", h.onToggleEventsEdit);

  const channelsBtn = document.createElement("button");
  channelsBtn.type = "button";
  channelsBtn.textContent = "Channels";
  channelsBtn.title = "Inspect and mark bad channels in BIDS *_channels.tsv (excluded from CAR & Topomap)";
  channelsBtn.setAttribute("data-testid", "nd-eeg-channels-btn");
  channelsBtn.style.cssText = EEG_BTN_CSS;
  channelsBtn.addEventListener("click", h.onToggleChannels);

  const openNbBtn = document.createElement("button");
  openNbBtn.type = "button";
  openNbBtn.textContent = "Open in Notebook";
  openNbBtn.title = "Generate a Pyodide analysis notebook matching the current window, montage, and filter settings";
  openNbBtn.setAttribute("data-testid", "nd-eeg-open-notebook");
  openNbBtn.style.cssText = EEG_BTN_CSS;
  openNbBtn.addEventListener("click", h.onOpenNotebook);

  const prevCh = document.createElement("button");
  prevCh.type = "button";
  prevCh.textContent = "Ch ▲";
  prevCh.style.cssText = EEG_BTN_CSS;
  prevCh.addEventListener("click", h.onPrevCh);

  const nextCh = document.createElement("button");
  nextCh.type = "button";
  nextCh.textContent = "Ch ▼";
  nextCh.style.cssText = EEG_BTN_CSS;
  nextCh.addEventListener("click", h.onNextCh);

  const pageEl = document.createElement("span");
  pageEl.style.cssText = "color:#9aa1ad;font-size:11px;";

  bar.append(
    prevTime,
    nextTime,
    timeInput,
    windowSelect,
    scaleSelect,
    montageSelect,
    hpSelect,
    lpSelect,
    notchSelect,
    markerSourceSelect,
    demeanWrap,
    psdToggleBtn,
    stftToggleBtn,
    topoToggleBtn,
    erpToggleBtn,
    erspToggleBtn,
    badWrap,
    editEventsBtn,
    channelsBtn,
    openNbBtn,
    prevCh,
    nextCh,
    pageEl,
  );

  const statusBar = document.createElement("div");
  statusBar.style.cssText =
    "display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding:4px 10px;background:#161920;border-bottom:1px solid #262b35;font-size:11px;color:#9aa1ad;";
  const infoEl = document.createElement("div");
  infoEl.textContent = `Loading ${defaults.path}…`;
  const hoverEl = document.createElement("div");
  hoverEl.textContent = "Hover trace to inspect";
  statusBar.append(infoEl, hoverEl);

  const canvasWrap = document.createElement("div");
  canvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:160px;";
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100%;height:100%;";
  canvas.addEventListener("mousemove", h.onCanvasHover);
  canvas.addEventListener("click", h.onCanvasClick);
  canvasWrap.append(canvas);

  // Collapsible spectral / topomap analysis drawer (Welch PSD, STFT Spectrogram, 10-20 Topomap, ERP, ERSP)
  const psdDrawer = document.createElement("div");
  psdDrawer.className = "nd-eeg-psd-drawer";
  psdDrawer.style.cssText =
    "display:none;flex-direction:column;height:210px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
  const psdBar = document.createElement("div");
  psdBar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
  const drawerTitleEl = document.createElement("strong");
  drawerTitleEl.textContent = "Welch PSD (dB µV²/Hz)";

  const psdChannelSelect = document.createElement("select");
  psdChannelSelect.setAttribute("aria-label", "PSD channel");
  psdChannelSelect.style.cssText = EEG_SELECT_CSS;
  psdChannelSelect.addEventListener("change", () => h.onPsdChannelChange(psdChannelSelect.value));

  const topoBandSelect = document.createElement("select");
  topoBandSelect.setAttribute("aria-label", "Topomap frequency band");
  topoBandSelect.style.cssText = `${EEG_SELECT_CSS}display:none;`;
  for (const b of TOPOMAP_BANDS) {
    const opt = new Option(b.label, b.id);
    if (b.id === defaults.topoBandId) opt.selected = true;
    topoBandSelect.append(opt);
  }
  topoBandSelect.addEventListener("change", () => h.onTopoBandChange(topoBandSelect.value));

  const erpTrialSelect = document.createElement("select");
  erpTrialSelect.setAttribute("aria-label", "ERP condition A trial type");
  erpTrialSelect.setAttribute("data-testid", "nd-eeg-erp-trial");
  erpTrialSelect.style.cssText = `${EEG_SELECT_CSS}display:none;`;
  erpTrialSelect.append(new Option("All events", ""));
  erpTrialSelect.addEventListener("change", () => h.onErpTrialChange(erpTrialSelect.value));

  const erpCompareSelect = document.createElement("select");
  erpCompareSelect.setAttribute("aria-label", "ERP compare condition B");
  erpCompareSelect.setAttribute("data-testid", "nd-eeg-erp-compare");
  erpCompareSelect.style.cssText = `${EEG_SELECT_CSS}display:none;`;
  erpCompareSelect.append(new Option("Compare: None", ""));
  erpCompareSelect.disabled = true;
  erpCompareSelect.addEventListener("change", () => h.onErpCompareChange(erpCompareSelect.value));

  const erpRejectSelect = document.createElement("select");
  erpRejectSelect.setAttribute("aria-label", "ERP artifact rejection threshold");
  erpRejectSelect.setAttribute("data-testid", "nd-eeg-erp-reject");
  erpRejectSelect.style.cssText = `${EEG_SELECT_CSS}display:none;`;
  for (const [val, label] of [
    ["0", "Reject: Off"],
    ["100", "Reject >100 µV"],
    ["150", "Reject >150 µV"],
    ["250", "Reject >250 µV"],
    ["500", "Reject >500 µV"],
  ]) {
    const opt = new Option(label, val);
    if (Number(val) === defaults.erpRejectUv) opt.selected = true;
    erpRejectSelect.append(opt);
  }
  erpRejectSelect.addEventListener("change", () => h.onErpRejectChange(Number(erpRejectSelect.value) || 0));

  const erpTopoBtn = document.createElement("button");
  erpTopoBtn.type = "button";
  erpTopoBtn.textContent = "Scalp Map";
  erpTopoBtn.title = "Compute joint-rejection 10-20 scalp topography at peak or scrubbed ERP latency";
  erpTopoBtn.setAttribute("data-testid", "nd-eeg-erp-topo-toggle");
  erpTopoBtn.style.cssText = `${EEG_BTN_CSS}display:none;`;
  erpTopoBtn.addEventListener("click", h.onErpTopoToggle);

  const erpTopoSourceSelect = document.createElement("select");
  erpTopoSourceSelect.setAttribute("aria-label", "ERP topomap condition source");
  erpTopoSourceSelect.setAttribute("data-testid", "nd-eeg-erp-topo-source");
  erpTopoSourceSelect.style.cssText = `${EEG_SELECT_CSS}display:none;`;
  erpTopoSourceSelect.append(
    new Option("Map: A", "a"),
    new Option("Map: B", "b"),
    new Option("Map: A−B", "diff"),
  );
  erpTopoSourceSelect.addEventListener("change", () =>
    h.onErpTopoSourceChange((erpTopoSourceSelect.value as "a" | "b" | "diff") || "a"),
  );

  const erpTopoLatencyInput = document.createElement("input");
  erpTopoLatencyInput.type = "range";
  erpTopoLatencyInput.min = "-200";
  erpTopoLatencyInput.max = "800";
  erpTopoLatencyInput.step = "5";
  erpTopoLatencyInput.value = "0";
  erpTopoLatencyInput.setAttribute("aria-label", "ERP topomap latency ms");
  erpTopoLatencyInput.setAttribute("data-testid", "nd-eeg-erp-topo-latency");
  erpTopoLatencyInput.style.cssText = "width:90px;display:none;";
  erpTopoLatencyInput.addEventListener("input", () => h.onErpTopoLatencyInput(Number(erpTopoLatencyInput.value) || 0));

  const erpTopoLatencyLabel = document.createElement("span");
  erpTopoLatencyLabel.setAttribute("data-testid", "nd-eeg-erp-topo-latency-val");
  erpTopoLatencyLabel.style.cssText = "color:#cfd5e0;font-family:ui-monospace,Menlo,monospace;display:none;";

  const analysisCsvBtn = document.createElement("button");
  analysisCsvBtn.type = "button";
  analysisCsvBtn.textContent = "Export CSV";
  analysisCsvBtn.title = "Download current Welch PSD or ERP table as RFC-4180 CSV";
  analysisCsvBtn.setAttribute("data-testid", "nd-eeg-analysis-csv");
  analysisCsvBtn.style.cssText = `${EEG_BTN_CSS}display:none;`;
  analysisCsvBtn.disabled = true;
  analysisCsvBtn.addEventListener("click", h.onDownloadAnalysisCsv);

  const psdMetaEl = document.createElement("span");
  psdMetaEl.style.cssText = "color:#9aa1ad;";
  psdBar.append(
    drawerTitleEl,
    psdChannelSelect,
    topoBandSelect,
    erpTrialSelect,
    erpCompareSelect,
    erpRejectSelect,
    erpTopoBtn,
    erpTopoSourceSelect,
    erpTopoLatencyInput,
    erpTopoLatencyLabel,
    analysisCsvBtn,
    psdMetaEl,
  );

  const psdCanvasWrap = document.createElement("div");
  psdCanvasWrap.style.cssText = "flex:1 1 auto;position:relative;min-height:110px;";
  const psdCanvas = document.createElement("canvas");
  psdCanvas.style.cssText = "display:block;width:100%;height:100%;";
  psdCanvasWrap.append(psdCanvas);
  psdDrawer.append(psdBar, psdCanvasWrap);

  // Collapsible lossless BIDS *_events.tsv editor drawer
  const eventsDrawer = document.createElement("div");
  eventsDrawer.className = "nd-eeg-events-drawer";
  eventsDrawer.style.cssText =
    "display:none;flex-direction:column;max-height:185px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
  const evBar = document.createElement("div");
  evBar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
  const evTitle = document.createElement("strong");
  evTitle.textContent = "BIDS Events Editor";

  const eventOnsetInput = document.createElement("input");
  eventOnsetInput.type = "number";
  eventOnsetInput.step = "0.01";
  eventOnsetInput.min = "0";
  eventOnsetInput.placeholder = "onset (s)";
  eventOnsetInput.setAttribute("aria-label", "Event onset seconds");
  eventOnsetInput.style.cssText = `${EEG_SELECT_CSS}width:74px;`;

  const eventDurInput = document.createElement("input");
  eventDurInput.type = "number";
  eventDurInput.step = "0.01";
  eventDurInput.min = "0";
  eventDurInput.value = "0";
  eventDurInput.placeholder = "dur (s)";
  eventDurInput.setAttribute("aria-label", "Event duration seconds");
  eventDurInput.style.cssText = `${EEG_SELECT_CSS}width:64px;`;

  const eventLabelInput = document.createElement("input");
  eventLabelInput.type = "text";
  eventLabelInput.placeholder = "trial_type / label";
  eventLabelInput.setAttribute("aria-label", "Event label");
  eventLabelInput.style.cssText = `${EEG_SELECT_CSS}width:130px;`;

  const eventsAddBtn = document.createElement("button");
  eventsAddBtn.type = "button";
  eventsAddBtn.textContent = "+ Add";
  eventsAddBtn.style.cssText = EEG_BTN_CSS;
  eventsAddBtn.addEventListener("click", h.onAddEvent);

  const markBadBtn = document.createElement("button");
  markBadBtn.type = "button";
  markBadBtn.textContent = "+ Mark BAD";
  markBadBtn.title = "Add a BAD_artifact segment at the entered onset/duration (defaults to 1.0 s if duration is 0)";
  markBadBtn.setAttribute("data-testid", "nd-eeg-mark-bad");
  markBadBtn.style.cssText = `${EEG_BTN_CSS}border-color:#ef4444;color:#fca5a5;`;
  markBadBtn.addEventListener("click", h.onMarkBad);

  const eventsSaveBtn = document.createElement("button");
  eventsSaveBtn.type = "button";
  eventsSaveBtn.textContent = "Save *_events.tsv";
  eventsSaveBtn.style.cssText = `${EEG_BTN_CSS}border-color:#5aa9ff;`;
  eventsSaveBtn.addEventListener("click", h.onSaveEvents);

  const eventsStatusEl = document.createElement("span");
  eventsStatusEl.style.cssText = "color:#9aa1ad;";
  evBar.append(
    evTitle,
    eventOnsetInput,
    eventDurInput,
    eventLabelInput,
    eventsAddBtn,
    markBadBtn,
    eventsSaveBtn,
    eventsStatusEl,
  );

  const eventsListEl = document.createElement("div");
  eventsListEl.style.cssText =
    "flex:1 1 auto;overflow-y:auto;padding:4px 10px;display:flex;flex-direction:column;gap:3px;font-size:11px;";
  eventsDrawer.append(evBar, eventsListEl);

  // Collapsible lossless BIDS *_channels.tsv bad-channel drawer
  const channelsDrawer = document.createElement("div");
  channelsDrawer.className = "nd-eeg-channels-drawer";
  channelsDrawer.style.cssText =
    "display:none;flex-direction:column;max-height:190px;flex-shrink:0;border-top:1px solid #2c313b;background:#14171f;";
  const chBar = document.createElement("div");
  chBar.style.cssText =
    "display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:5px 10px;background:#1a1d24;border-bottom:1px solid #262b35;font-size:11px;";
  const chTitle = document.createElement("strong");
  chTitle.textContent = "BIDS Channels (Good / Bad)";
  const channelsSaveBtn = document.createElement("button");
  channelsSaveBtn.type = "button";
  channelsSaveBtn.textContent = "Save *_channels.tsv";
  channelsSaveBtn.setAttribute("data-testid", "nd-eeg-channels-save");
  channelsSaveBtn.style.cssText = `${EEG_BTN_CSS}border-color:#5aa9ff;`;
  channelsSaveBtn.addEventListener("click", h.onSaveChannels);
  const channelsStatusEl = document.createElement("span");
  channelsStatusEl.setAttribute("data-testid", "nd-eeg-channels-status");
  channelsStatusEl.style.cssText = "color:#9aa1ad;";
  chBar.append(chTitle, channelsSaveBtn, channelsStatusEl);
  const channelsListEl = document.createElement("div");
  channelsListEl.style.cssText =
    "flex:1 1 auto;overflow-y:auto;padding:4px 10px;display:flex;flex-direction:column;gap:3px;font-size:11px;";
  channelsDrawer.append(chBar, channelsListEl);

  return {
    bar,
    statusBar,
    canvasWrap,
    psdCanvasWrap,
    infoEl,
    hoverEl,
    windowSelect,
    scaleSelect,
    montageSelect,
    hpSelect,
    lpSelect,
    notchSelect,
    markerSourceSelect,
    psdToggleBtn,
    stftToggleBtn,
    topoToggleBtn,
    erpToggleBtn,
    erspToggleBtn,
    excludeBadCb,
    excludeBadLabel,
    editEventsBtn,
    channelsBtn,
    demeanCb,
    pageEl,
    timeInput,
    canvas,
    psdDrawer,
    drawerTitleEl,
    psdChannelSelect,
    topoBandSelect,
    erpTrialSelect,
    erpCompareSelect,
    erpRejectSelect,
    erpTopoBtn,
    erpTopoSourceSelect,
    erpTopoLatencyInput,
    erpTopoLatencyLabel,
    analysisCsvBtn,
    psdMetaEl,
    psdCanvas,
    eventsDrawer,
    eventsStatusEl,
    eventOnsetInput,
    eventDurInput,
    eventLabelInput,
    eventsAddBtn,
    eventsSaveBtn,
    eventsListEl,
    channelsDrawer,
    channelsStatusEl,
    channelsSaveBtn,
    channelsListEl,
  };
}
