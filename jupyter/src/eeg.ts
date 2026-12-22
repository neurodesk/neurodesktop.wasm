import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";
import {
  deriveBidsChannelsPath,
  deriveBidsEventsPath,
  LosslessBidsChannelsModel,
  LosslessBidsEventsModel,
  MAX_BIDS_CHANNELS_BYTES,
  MAX_BIDS_EVENTS_BYTES,
  type ParsedBidsEvent,
} from "./eeg-bids-models.ts";
import {
  buildChannelDerivations,
  ELECTRODE_2D_COORDS,
  extractBadIntervals,
  isBadEventLabel,
  parseElectrodeLabel,
  type BadTimeInterval,
  type ChannelDerivation,
  type EegFilterConfig,
  type EegMontageMode,
} from "./eeg-dsp.ts";
import { openEegRecording, type EegMarker, type EegRecording, type EegSegment } from "./eeg-parsers.ts";
import {
  renderEegTracesCanvas,
  type DisplayMarker,
} from "./eeg-render.ts";
import {
  collectGoodMappedTopoChannels,
  computeCarPoolIndices,
  type MappedTopoChannel,
} from "./eeg-analysis.ts";
import { loadEegWindow, type RenderedChannelStats } from "./eeg-window.ts";
import {
  readBoundedBidsSidecar,
  renderBidsChannelsDrawer,
  renderBidsEventsDrawer,
  writeOptimisticBidsSidecar,
} from "./eeg-bids-ui.ts";
import {
  buildEegViewerDom,
  type MarkerSourceMode,
} from "./eeg-viewer-dom.ts";
import { EegAnalysisController } from "./eeg-viewer-analysis.ts";
import { openEegAnalysisNotebook } from "./eeg-viewer-notebook.ts";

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
  private readonly _excludeBadCb: HTMLInputElement;
  private readonly _excludeBadLabel: HTMLSpanElement;
  private readonly _editEventsBtn: HTMLButtonElement;
  private readonly _channelsBtn: HTMLButtonElement;
  private readonly _demeanCb: HTMLInputElement;
  private readonly _pageEl: HTMLSpanElement;
  private readonly _timeInput: HTMLInputElement;
  private readonly _canvas: HTMLCanvasElement;
  private readonly _psdChannelSelect: HTMLSelectElement;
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
  private readonly _analysis: EegAnalysisController;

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
  private _excludeBadSegments = true;
  private _bidsEventsRev = 0;
  private _eventsSaving = false;
  private _bidsEventsLastSavedContent: string | undefined;
  private _eventsEditMode = false;
  private _bidsChannelsModel: LosslessBidsChannelsModel | undefined;
  private _bidsChannelsLoadState: "loading" | "loaded" | "absent" | "error" | "non-bids" = "loading";
  private _bidsChannelsLoadError: string | undefined;
  private _bidsChannelsExistsOnDisk = false;
  private _bidsChannelsMtimeMs: number | undefined;
  private _bidsChannelsLastSavedContent: string | undefined;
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

    this._analysis = new EegAnalysisController({
      path,
      isDisposed: () => this.isDisposed,
      getRenderGen: () => this._renderGen,
      getRecording: () => this._recording,
      getDerivations: () => this._derivations,
      getLastSegments: () => this._lastSegments,
      getBidsEvents: () => this._bidsEvents,
      getBidsEventsRev: () => this._bidsEventsRev,
      getChannelsRev: () => this._channelsRev,
      getMarkerSource: () => this._markerSource,
      getMontage: () => this._montage,
      getFilter: () => this._filter,
      getStartSec: () => this._startSec,
      getWindowSec: () => this._windowSec,
      getExcludeBadSegments: () => this._excludeBadSegments,
      activeBadIntervals: (includeWindowMarkers = false) => this._activeBadIntervals(includeWindowMarkers),
      isChannelBad: (label) => this._isChannelBad(label),
      computeCarPoolIndices: (rec) => this._computeCarPoolIndices(rec),
      goodMappedTopoChannels: (rec) => this._goodMappedTopoChannels(rec),
      publishState: () => {
        this.node.dataset.eegState = JSON.stringify(this._exportState());
      },
      rerenderWindow: () => {
        void this._renderWindow();
      },
    });

    const clearDerivedAnalysis = () => {
      this._analysis.clearEventLockedResults();
      this._analysis.syncCsvButton();
    };

    const dom = buildEegViewerDom(
      {
        path,
        windowSec: this._windowSec,
        uvPerDiv: this._uvPerDiv,
        demean: this._demean,
        excludeBadSegments: this._excludeBadSegments,
        topoBandId: this._analysis.topoBandId,
        erpRejectUv: this._analysis.erpRejectUv,
      },
      {
        onPrevTime: () => this._seek(this._startSec - this._windowSec),
        onNextTime: () => this._seek(this._startSec + this._windowSec),
        onSeek: (sec) => this._seek(sec),
        onWindowSecChange: (sec) => {
          this._windowSec = sec;
          void this._renderWindow();
        },
        onScaleChange: (uv) => {
          this._uvPerDiv = uv;
          this._drawCurrent();
        },
        onMontageChange: (mode) => {
          this._montage = mode;
          this._chPage = 0;
          this._rebuildDerivations();
          void this._renderWindow();
        },
        onHighPassChange: (hz) => {
          this._filter = { ...this._filter, highPassHz: hz };
          this._syncDemeanCheckbox();
          void this._renderWindow();
        },
        onLowPassChange: (hz) => {
          this._filter = { ...this._filter, lowPassHz: hz };
          void this._renderWindow();
        },
        onNotchChange: (hz) => {
          this._filter = { ...this._filter, notchHz: hz };
          void this._renderWindow();
        },
        onMarkerSourceChange: (mode) => {
          this._markerSource = mode;
          void this._renderWindow();
        },
        onDemeanChange: (enabled) => {
          this._demean = enabled;
          void this._renderWindow();
        },
        onToggleAnalysis: (mode) => this._analysis.toggleMode(mode),
        onExcludeBadChange: (enabled) => {
          this._excludeBadSegments = enabled;
          this._analysis.clearCaches(true);
          void this._renderWindow();
        },
        onToggleEventsEdit: () => this._toggleEventsEditMode(),
        onToggleChannels: () => this._toggleChannelsDrawer(),
        onOpenNotebook: () => void this._openInNotebook(),
        onPrevCh: () => {
          if (this._chPage > 0) {
            this._chPage--;
            void this._renderWindow();
          }
        },
        onNextCh: () => {
          if ((this._chPage + 1) * this._chPerPage < this._derivations.length) {
            this._chPage++;
            void this._renderWindow();
          }
        },
        onCanvasHover: (e) => this._handleHover(e),
        onCanvasClick: (e) => this._handleCanvasClick(e),
        onPsdChannelChange: (channelId) => {
          this._analysis.psdChannelId = channelId;
          this._analysis.lastPsd = undefined;
          this._analysis.lastPsdMeta = undefined;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onTopoBandChange: (bandId) => {
          this._analysis.topoBandId = bandId;
          this._analysis.updateDrawer();
        },
        onErpTrialChange: (trialType) => {
          this._analysis.erpTrialType = trialType;
          if (!this._analysis.erpTrialType || this._analysis.erpCompareTrialType === this._analysis.erpTrialType) {
            this._analysis.erpCompareTrialType = "";
          }
          clearDerivedAnalysis();
          this._analysis.refreshErpTrialOptions();
          void this._renderWindow();
        },
        onErpCompareChange: (trialType) => {
          this._analysis.erpCompareTrialType = trialType;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onErpRejectChange: (uv) => {
          this._analysis.erpRejectUv = uv;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onErpTopoToggle: () => {
          this._analysis.erpTopoEnabled = !this._analysis.erpTopoEnabled;
          this._analysis.erpTopoLatencyUserPinned = false;
          this._analysis.syncErpTopoControlsVisibility();
          this._analysis.syncCsvButton();
          if (this._analysis.erpTopoEnabled) {
            void this._renderWindow();
          } else {
            this._analysis.lastErpTopomap = undefined;
            this.node.dataset.eegState = JSON.stringify(this._exportState());
            this._analysis.drawCanvas();
          }
        },
        onErpTopoSourceChange: (src) => {
          this._analysis.erpTopoSource = src;
          this._analysis.erpTopoLatencyUserPinned = false;
          this._analysis.rebuildErpTopomapSlice();
          this.node.dataset.eegState = JSON.stringify(this._exportState());
          this._analysis.drawCanvas();
        },
        onErpTopoLatencyInput: (ms) => {
          this._analysis.erpTopoLatencyMs = ms;
          this._analysis.erpTopoLatencyUserPinned = true;
          this._analysis.rebuildErpTopomapSlice();
          this.node.dataset.eegState = JSON.stringify(this._exportState());
          this._analysis.drawCanvas();
        },
        onDownloadAnalysisCsv: () => this._analysis.downloadCsv(),
        onAddEvent: () => this._addEventFromForm(),
        onMarkBad: () => this._markBadFromForm(),
        onSaveEvents: () => void this._saveBidsEvents(),
        onSaveChannels: () => void this._saveBidsChannels(),
      },
    );

    this._infoEl = dom.infoEl;
    this._hoverEl = dom.hoverEl;
    this._windowSelect = dom.windowSelect;
    this._scaleSelect = dom.scaleSelect;
    this._montageSelect = dom.montageSelect;
    this._hpSelect = dom.hpSelect;
    this._lpSelect = dom.lpSelect;
    this._notchSelect = dom.notchSelect;
    this._markerSourceSelect = dom.markerSourceSelect;
    this._excludeBadCb = dom.excludeBadCb;
    this._excludeBadLabel = dom.excludeBadLabel;
    this._editEventsBtn = dom.editEventsBtn;
    this._channelsBtn = dom.channelsBtn;
    this._demeanCb = dom.demeanCb;
    this._pageEl = dom.pageEl;
    this._timeInput = dom.timeInput;
    this._canvas = dom.canvas;
    this._psdChannelSelect = dom.psdChannelSelect;
    this._eventsDrawer = dom.eventsDrawer;
    this._eventsStatusEl = dom.eventsStatusEl;
    this._eventOnsetInput = dom.eventOnsetInput;
    this._eventDurInput = dom.eventDurInput;
    this._eventLabelInput = dom.eventLabelInput;
    this._eventsAddBtn = dom.eventsAddBtn;
    this._eventsSaveBtn = dom.eventsSaveBtn;
    this._eventsListEl = dom.eventsListEl;
    this._channelsDrawer = dom.channelsDrawer;
    this._channelsStatusEl = dom.channelsStatusEl;
    this._channelsSaveBtn = dom.channelsSaveBtn;
    this._channelsListEl = dom.channelsListEl;

    this._analysis.bindElements({
      psdDrawer: dom.psdDrawer,
      drawerTitleEl: dom.drawerTitleEl,
      psdToggleBtn: dom.psdToggleBtn,
      stftToggleBtn: dom.stftToggleBtn,
      topoToggleBtn: dom.topoToggleBtn,
      erpToggleBtn: dom.erpToggleBtn,
      erspToggleBtn: dom.erspToggleBtn,
      psdChannelSelect: dom.psdChannelSelect,
      topoBandSelect: dom.topoBandSelect,
      erpTrialSelect: dom.erpTrialSelect,
      erpCompareSelect: dom.erpCompareSelect,
      erpRejectSelect: dom.erpRejectSelect,
      erpTopoBtn: dom.erpTopoBtn,
      erpTopoSourceSelect: dom.erpTopoSourceSelect,
      erpTopoLatencyInput: dom.erpTopoLatencyInput,
      erpTopoLatencyLabel: dom.erpTopoLatencyLabel,
      analysisCsvBtn: dom.analysisCsvBtn,
      psdMetaEl: dom.psdMetaEl,
      psdCanvas: dom.psdCanvas,
    });

    this.node.append(dom.bar, dom.statusBar, dom.canvasWrap, dom.psdDrawer, this._eventsDrawer, this._channelsDrawer);

    this._resizeObs = new ResizeObserver(() => {
      if (this._recording) {
        this._drawCurrent();
        if (this._analysis.analysisMode !== "none") this._analysis.drawCanvas();
      }
    });
    this._resizeObs.observe(dom.canvasWrap);
    this._resizeObs.observe(dom.psdCanvasWrap);

    // Expose deterministic state inspector for automated smoke verification.
    (this.node as unknown as { __ndEegState?: () => object }).__ndEegState = () => this._exportState();

    void this._load();
  }

  private _exportState(): object {
    const analysisState = this._analysis.exportAnalysisState();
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
      psdOpen: analysisState.psdOpen,
      analysisMode: analysisState.analysisMode,
      psd: analysisState.psd,
      stft: analysisState.stft,
      topomap: analysisState.topomap,
      erp: analysisState.erp,
      eventsEditMode: this._eventsEditMode,
      eventsDirty: this._bidsEventsModel?.dirty ?? false,
      eventsCanSave: this._bidsEventsModel?.canSave ?? false,
      excludeBadSegments: this._excludeBadSegments,
      badIntervalsCount: this._getAllBadIntervals().length,
      ersp: analysisState.ersp,
      bidsChannelsPath: this._bidsChannelsPath ?? null,
      badChannels: [...this._badChannelNames].sort(),
      channelsDirty: this._bidsChannelsModel?.dirty ?? false,
      erpTopomap: analysisState.erpTopomap,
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

  private async _openInNotebook(): Promise<void> {
    if (!this._recording) {
      this._infoEl.textContent = "Wait for EEG recording to finish loading before generating a notebook.";
      return;
    }
    await openEegAnalysisNotebook({
      path: this._path,
      commands: this._commands,
      recording: this._recording,
      montage: this._montage,
      startSec: this._startSec,
      windowSec: this._windowSec,
      filter: this._filter,
      demean: this._demean,
      chPage: this._chPage,
      chPerPage: this._chPerPage,
      derivations: this._derivations,
      carPoolIndices: this._computeCarPoolIndices(this._recording),
      badChannels: [...this._badChannelNames].sort(),
      goodTopoLabels: this._goodMappedTopoChannels(this._recording).map((c) => c.label),
      markerSource: this._markerSource,
      excludeBadSegments: this._excludeBadSegments,
      bidsEventsDirty: Boolean(this._bidsEventsModel?.dirty),
      bidsEventsExistsOnDisk: this._bidsEventsExistsOnDisk,
      bidsEventsPath: this._bidsEventsPath,
      bidsChannelsExistsOnDisk: this._bidsChannelsExistsOnDisk,
      bidsChannelsPath: this._bidsChannelsPath,
      psdChannelId: this._analysis.psdChannelId,
      analysisMode: this._analysis.analysisMode,
      erpTrialType: this._analysis.erpTrialType,
      erpCompareTrialType: this._analysis.erpCompareTrialType,
      erpRejectUv: this._analysis.erpRejectUv,
      erpTopoEnabled: this._analysis.erpTopoEnabled,
      erpTopoLatencyMs: this._analysis.erpTopoLatencyMs,
      onInfo: (msg) => { this._infoEl.textContent = msg; },
      onEventsStatus: (msg) => { this._eventsStatusEl.textContent = msg; },
    });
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
    renderBidsEventsDrawer({
      listEl: this._eventsListEl,
      statusEl: this._eventsStatusEl,
      addBtn: this._eventsAddBtn,
      saveBtn: this._eventsSaveBtn,
      loadState: this._bidsEventsLoadState,
      loadError: this._bidsEventsLoadError,
      saving: this._eventsSaving,
      bidsEventsPath: this._bidsEventsPath,
      model,
      onJump: (onsetSec) => this._seek(Math.max(0, onsetSec - this._windowSec * 0.25)),
      onDelete: (eventId) => {
        if (model?.deleteEvent(eventId)) {
          this._bidsEvents = model.events();
          this._bidsEventsRev++;
          this._renderEventsEditor();
          void this._renderWindow();
        }
      },
    });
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
    this._analysis.clearCaches(true);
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
    this._analysis.clearCaches(true);
    this._updateBadBadge();
    this._renderEventsEditor();
    void this._renderWindow();
  }

  private async _saveBidsEvents(): Promise<void> {
    const model = this._bidsEventsModel;
    const targetPath = this._bidsEventsPath;
    if (this._eventsSaving || !model || !targetPath) return;
    if (this._bidsEventsLoadState !== "loaded" && this._bidsEventsLoadState !== "absent") {
      this._eventsStatusEl.textContent = "Refused save: sibling *_events.tsv was not cleanly loaded.";
      return;
    }
    if (!model.canSave) {
      this._eventsStatusEl.textContent = `Refused save: ${model.readOnlyReason}`;
      return;
    }
    this._eventsSaving = true;
    this._eventsSaveBtn.disabled = true;
    let revAtSerialize = this._bidsEventsRev;
    try {
      const res = await writeOptimisticBidsSidecar(getBridge(), {
        path: targetPath,
        label: "*_events.tsv",
        getContent: () => {
          revAtSerialize = this._bidsEventsRev;
          return model.serialize();
        },
        existedOnDisk: this._bidsEventsExistsOnDisk,
        expectedMtimeMs: this._bidsEventsMtimeMs,
        expectedContent: this._bidsEventsLastSavedContent,
      });
      if (res.status !== "saved") {
        this._eventsStatusEl.textContent = res.status === "conflict" ? res.message : `Save failed: ${res.message}`;
        return;
      }
      const savedPath = res.savedPath ?? targetPath;
      if (res.redirected && res.savedPath) {
        this._bidsEventsPath = res.savedPath;
      }
      this._bidsEventsExistsOnDisk = true;
      this._bidsEventsLoadState = "loaded";
      this._bidsEventsMtimeMs = res.mtimeMs;
      this._bidsEventsLastSavedContent = res.writtenContent;
      if (this._bidsEventsRev === revAtSerialize) {
        model.markSaved();
        this._renderEventsEditor();
        this._eventsStatusEl.textContent = res.redirected
          ? `Saved copy to /data/${savedPath} (read-only mount redirected)`
          : `Saved lossless TSV to /data/${savedPath}`;
      } else {
        this._renderEventsEditor();
        this._eventsStatusEl.textContent = `Saved earlier revision of /data/${savedPath}; newer event edits remain unsaved.`;
      }
      this.node.dataset.eegState = JSON.stringify(this._exportState());
    } catch (err) {
      this._eventsStatusEl.textContent = `Save failed: ${errorMessage(err)}`;
    } finally {
      this._eventsSaving = false;
      this._eventsSaveBtn.disabled = !Boolean(this._bidsEventsPath && this._bidsEventsModel?.canSave && this._bidsEventsModel.dirty);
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
    const prevId = this._analysis.psdChannelId;
    this._psdChannelSelect.replaceChildren();
    const voltageDerivs = this._derivations.filter((d) => d.isVoltage && d.isEegEligible);
    for (const d of voltageDerivs) {
      this._psdChannelSelect.append(new Option(d.label, d.id));
    }
    if (voltageDerivs.some((d) => d.id === prevId)) {
      this._analysis.psdChannelId = prevId;
      this._psdChannelSelect.value = prevId;
    } else {
      this._analysis.psdChannelId = voltageDerivs[0]?.id ?? "";
      this._psdChannelSelect.value = this._analysis.psdChannelId;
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
    const mappedEvents = bridge.outputPathFor ? bridge.outputPathFor(eventsPath) : { path: eventsPath, redirected: false };
    let effectiveEventsPath = eventsPath;
    let res = mappedEvents.redirected
      ? await readBoundedBidsSidecar(bridge, mappedEvents.path, MAX_BIDS_EVENTS_BYTES)
      : await readBoundedBidsSidecar(bridge, eventsPath, MAX_BIDS_EVENTS_BYTES);
    if (mappedEvents.redirected && res.status === "loaded") {
      effectiveEventsPath = mappedEvents.path;
    } else if (mappedEvents.redirected && res.status === "absent") {
      res = await readBoundedBidsSidecar(bridge, eventsPath, MAX_BIDS_EVENTS_BYTES);
    }
    if (gen !== this._loadGen || this.isDisposed) return;
    if (res.status === "absent") {
      this._bidsEventsLoadState = "absent";
      this._bidsEventsExistsOnDisk = false;
      this._bidsEventsPath = mappedEvents.redirected ? mappedEvents.path : eventsPath;
      if (this._eventsEditMode && !this._bidsEventsModel) {
        this._bidsEventsModel = LosslessBidsEventsModel.createEmpty();
      }
      if (this._eventsEditMode) this._renderEventsEditor();
      return;
    }
    if (res.status === "error") {
      this._bidsEventsLoadState = "error";
      this._bidsEventsLoadError = res.message;
      this._bidsEventsExistsOnDisk = true;
      if (this._eventsEditMode) this._renderEventsEditor();
      return;
    }
    try {
      const model = LosslessBidsEventsModel.parse(res.text, { byteTruncated: res.byteTruncated });
      this._bidsEventsModel = model;
      this._bidsEventsMtimeMs = res.mtimeMs;
      this._bidsEventsLastSavedContent = undefined;
      this._bidsEventsExistsOnDisk = true;
      this._bidsEventsLoadState = "loaded";
      this._bidsEvents = model.events();
      this._bidsEventsRev++;
      this._bidsEventsPath = effectiveEventsPath;
      this._bidsEventsTruncated = !model.canSave;
      this._updateInfoBar();
      if (this._eventsEditMode) this._renderEventsEditor();
      void this._renderWindow();
    } catch (err) {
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
    const mappedChannels = bridge.outputPathFor ? bridge.outputPathFor(channelsPath) : { path: channelsPath, redirected: false };
    let effectiveChannelsPath = channelsPath;
    let res = mappedChannels.redirected
      ? await readBoundedBidsSidecar(bridge, mappedChannels.path, MAX_BIDS_CHANNELS_BYTES)
      : await readBoundedBidsSidecar(bridge, channelsPath, MAX_BIDS_CHANNELS_BYTES);
    if (mappedChannels.redirected && res.status === "loaded") {
      effectiveChannelsPath = mappedChannels.path;
    } else if (mappedChannels.redirected && res.status === "absent") {
      res = await readBoundedBidsSidecar(bridge, channelsPath, MAX_BIDS_CHANNELS_BYTES);
    }
    if (gen !== this._loadGen || this.isDisposed) return;
    if (res.status === "absent") {
      this._bidsChannelsLoadState = "absent";
      this._bidsChannelsExistsOnDisk = false;
      this._bidsChannelsPath = mappedChannels.redirected ? mappedChannels.path : channelsPath;
      if (this._channelsEditMode && !this._bidsChannelsModel && this._recording) {
        this._bidsChannelsModel = LosslessBidsChannelsModel.createFromChannels(this._recording.channels);
      }
      if (this._channelsEditMode) this._renderChannelsEditor();
      return;
    }
    if (res.status === "error") {
      this._bidsChannelsLoadState = "error";
      this._bidsChannelsLoadError = res.message;
      this._bidsChannelsExistsOnDisk = true;
      if (this._channelsEditMode) this._renderChannelsEditor();
      return;
    }
    try {
      const model = LosslessBidsChannelsModel.parse(res.text, { byteTruncated: res.byteTruncated });
      this._bidsChannelsModel = model;
      this._bidsChannelsMtimeMs = res.mtimeMs;
      this._bidsChannelsLastSavedContent = undefined;
      this._bidsChannelsExistsOnDisk = true;
      this._bidsChannelsLoadState = "loaded";
      this._bidsChannelsPath = effectiveChannelsPath;
      this._badChannelNames = model.badChannelNames();
      this._channelsRev++;
      this._analysis.clearCaches(false);
      this._updateInfoBar();
      if (this._channelsEditMode) this._renderChannelsEditor();
    } catch (err) {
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
    this._analysis.clearCaches(false);
    this._updateInfoBar();
    this._renderChannelsEditor();
    void this._renderWindow();
  }

  private async _saveBidsChannels(): Promise<void> {
    if (this._channelsSaving || !this._bidsChannelsPath || !this._bidsChannelsModel || !this._bidsChannelsModel.canSave) return;
    const model = this._bidsChannelsModel;
    this._channelsSaving = true;
    this._channelsSaveBtn.disabled = true;
    let revAtSerialize = this._channelsRev;
    let savedBadCount = this._badChannelNames.size;
    try {
      const res = await writeOptimisticBidsSidecar(getBridge(), {
        path: this._bidsChannelsPath,
        label: this._bidsChannelsPath,
        getContent: () => {
          revAtSerialize = this._channelsRev;
          savedBadCount = this._badChannelNames.size;
          return model.serialize();
        },
        existedOnDisk: this._bidsChannelsExistsOnDisk,
        expectedMtimeMs: this._bidsChannelsMtimeMs,
        expectedContent: this._bidsChannelsLastSavedContent,
        mtimeToleranceMs: 0,
      });
      if (res.status !== "saved") {
        this._channelsStatusEl.textContent =
          res.status === "conflict"
            ? `Conflict: ${this._bidsChannelsPath} changed externally. Reopen recording to reload.`
            : `Save failed (edits kept): ${res.message}`;
        return;
      }
      const savedPath = res.savedPath ?? this._bidsChannelsPath;
      if (res.redirected && res.savedPath) {
        this._bidsChannelsPath = res.savedPath;
      }
      this._bidsChannelsExistsOnDisk = true;
      this._bidsChannelsMtimeMs = res.mtimeMs;
      this._bidsChannelsLastSavedContent = res.writtenContent;
      this._bidsChannelsLoadState = "loaded";
      if (this._channelsRev === revAtSerialize) {
        model.markSaved();
        this._channelsStatusEl.textContent = res.redirected
          ? `Saved copy to /data/${savedPath} (${savedBadCount} bad; read-only mount redirected).`
          : `Saved /data/${savedPath} (${savedBadCount} bad).`;
      } else {
        this._channelsStatusEl.textContent = `Saved earlier revision of /data/${savedPath}; newer channel edits remain unsaved.`;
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
    renderBidsChannelsDrawer({
      listEl: this._channelsListEl,
      statusEl: this._channelsStatusEl,
      saveBtn: this._channelsSaveBtn,
      recording: this._recording,
      loadState: this._bidsChannelsLoadState,
      loadError: this._bidsChannelsLoadError,
      saving: this._channelsSaving,
      bidsChannelsPath: this._bidsChannelsPath,
      model: this._bidsChannelsModel,
      badChannelNames: this._badChannelNames,
      onToggleBad: (key) => this._toggleChannelBadStatus(key),
    });
  }

  private _computeCarPoolIndices(rec: EegRecording): number[] {
    return computeCarPoolIndices(rec, (label) => this._isChannelBad(label));
  }

  private _goodMappedTopoChannels(rec: EegRecording): MappedTopoChannel[] {
    return collectGoodMappedTopoChannels(rec, this._derivations, this._analysis.psdChannelId, (label) => this._isChannelBad(label));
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

    let loaded;
    try {
      loaded = await loadEegWindow({
        recording: rec,
        allDerivations: this._derivations,
        visibleDerivations: visible,
        analysisMode: this._analysis.analysisMode,
        psdChannelId: this._analysis.psdChannelId,
        montage: this._montage,
        carPoolIndices: this._montage === "car" ? this._computeCarPoolIndices(rec) : [],
        filter: this._filter,
        demean: this._demean,
        startSec: this._startSec,
        windowSec: this._windowSec,
        markerSource: this._markerSource,
        bidsEvents: this._bidsEvents,
      });
    } catch (err) {
      if (gen === this._renderGen) this._hoverEl.textContent = errorMessage(err);
      return;
    }
    if (gen !== this._renderGen || this.isDisposed) return;

    this._lastSegments = loaded.segments;
    this._lastCarPoolSize = loaded.carPoolSize;
    this._lastStats = loaded.stats;
    this._lastWindowMarkers = loaded.windowMarkers;
    this._lastMarkers = loaded.markers;

    this._updateBadBadge();
    if (this._analysis.analysisMode !== "none") {
      this._analysis.updateDrawer(gen);
    } else {
      this._analysis.clearAllResults();
    }

    this.node.dataset.eegState = JSON.stringify(this._exportState());
    this._drawCurrent();
  }

  private _drawCurrent(): void {
    const rec = this._recording;
    if (!rec) return;
    renderEegTracesCanvas(this._canvas, {
      startSec: this._startSec,
      windowSec: this._windowSec,
      uvPerDiv: this._uvPerDiv,
      excludeBadSegments: this._excludeBadSegments,
      allBadIntervals: this._getAllBadIntervals(true),
      markers: this._lastMarkers,
      visibleDerivations: this._visibleDerivations(),
      segmentsByDerivation: this._lastSegments,
      isDerivationBad: (deriv) => Boolean(
        this._isChannelBad(rec.channels[deriv.posIdx]?.label)
        || (deriv.negIdx !== undefined && this._isChannelBad(rec.channels[deriv.negIdx]?.label)),
      ),
    });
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
