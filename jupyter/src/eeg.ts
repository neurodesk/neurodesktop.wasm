import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import {
  ABCWidgetFactory,
  DocumentModel,
  DocumentWidget,
  type DocumentRegistry,
} from "@jupyterlab/docregistry";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";
import { buildEegAnalysisNotebook } from "./eeg-notebook.ts";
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
  buildFilterChain,
  chooseWelchNperseg,
  computeErpDifference,
  computeErpTopomapGrid,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  ELECTRODE_2D_COORDS,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  isBadEventLabel,
  maskSegmentsWithBadIntervals,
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
  type StftSpectrogramResult,
  type TopomapGridResult,
  type WelchPsdResult,
} from "./eeg-dsp.ts";
import { openEegRecording, type EegMarker, type EegRecording, type EegSegment } from "./eeg-parsers.ts";
import {
  renderBandTopomapCanvas,
  renderEegTracesCanvas,
  renderErpCanvas,
  renderErspCanvas,
  renderStftCanvas,
  renderWelchPsdCanvas,
  type DisplayMarker,
} from "./eeg-render.ts";
import {
  buildAnalysisCsvPayload,
  buildErpTopomapSlice,
  collectGoodMappedTopoChannels,
  collectStimulusEvents,
  computeCarPoolIndices,
  computeConditionErpFromRecording,
  computeConditionErspFromRecording,
  cropSegmentToWindow,
  extractJointMultiChannelErp,
  filterSortedBidsEvents,
  subtractSegments,
  type MappedTopoChannel,
} from "./eeg-analysis.ts";
import {
  readBoundedBidsSidecar,
  renderBidsChannelsDrawer,
  renderBidsEventsDrawer,
  writeOptimisticBidsSidecar,
} from "./eeg-bids-ui.ts";
import {
  buildEegViewerDom,
  type AnalysisDrawerMode,
  type MarkerSourceMode,
} from "./eeg-viewer-dom.ts";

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

interface RenderedChannelStats {
  id: string;
  label: string;
  min: number;
  max: number;
  samples: number;
  fs: number;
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

    const clearDerivedAnalysis = () => {
      this._lastErp = undefined;
      this._lastErpB = undefined;
      this._lastErpDiff = undefined;
      this._lastErpMeta = undefined;
      this._lastErsp = undefined;
      this._lastErspMeta = undefined;
      this._syncAnalysisCsvButton();
    };

    const dom = buildEegViewerDom(
      {
        path,
        windowSec: this._windowSec,
        uvPerDiv: this._uvPerDiv,
        demean: this._demean,
        excludeBadSegments: this._excludeBadSegments,
        topoBandId: this._topoBandId,
        erpRejectUv: this._erpRejectUv,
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
        onToggleAnalysis: (mode) => this._toggleAnalysisMode(mode),
        onExcludeBadChange: (enabled) => {
          this._excludeBadSegments = enabled;
          this._erpCache.clear();
          this._erspCache.clear();
          this._erpTopoCache.clear();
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
          this._psdChannelId = channelId;
          this._lastPsd = undefined;
          this._lastPsdMeta = undefined;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onTopoBandChange: (bandId) => {
          this._topoBandId = bandId;
          this._updateAnalysisDrawer();
        },
        onErpTrialChange: (trialType) => {
          this._erpTrialType = trialType;
          if (!this._erpTrialType || this._erpCompareTrialType === this._erpTrialType) {
            this._erpCompareTrialType = "";
          }
          clearDerivedAnalysis();
          this._refreshErpTrialOptions();
          void this._renderWindow();
        },
        onErpCompareChange: (trialType) => {
          this._erpCompareTrialType = trialType;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onErpRejectChange: (uv) => {
          this._erpRejectUv = uv;
          clearDerivedAnalysis();
          void this._renderWindow();
        },
        onErpTopoToggle: () => {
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
        },
        onErpTopoSourceChange: (src) => {
          this._erpTopoSource = src;
          this._erpTopoLatencyUserPinned = false;
          this._rebuildErpTopomapSlice();
          this.node.dataset.eegState = JSON.stringify(this._exportState());
          this._drawErp();
        },
        onErpTopoLatencyInput: (ms) => {
          this._erpTopoLatencyMs = ms;
          this._erpTopoLatencyUserPinned = true;
          this._rebuildErpTopomapSlice();
          this.node.dataset.eegState = JSON.stringify(this._exportState());
          this._drawErp();
        },
        onDownloadAnalysisCsv: () => this._downloadAnalysisCsv(),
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
    this._psdToggleBtn = dom.psdToggleBtn;
    this._stftToggleBtn = dom.stftToggleBtn;
    this._topoToggleBtn = dom.topoToggleBtn;
    this._erpToggleBtn = dom.erpToggleBtn;
    this._erspToggleBtn = dom.erspToggleBtn;
    this._excludeBadCb = dom.excludeBadCb;
    this._excludeBadLabel = dom.excludeBadLabel;
    this._editEventsBtn = dom.editEventsBtn;
    this._channelsBtn = dom.channelsBtn;
    this._demeanCb = dom.demeanCb;
    this._pageEl = dom.pageEl;
    this._timeInput = dom.timeInput;
    this._canvas = dom.canvas;
    this._psdDrawer = dom.psdDrawer;
    this._drawerTitleEl = dom.drawerTitleEl;
    this._psdChannelSelect = dom.psdChannelSelect;
    this._topoBandSelect = dom.topoBandSelect;
    this._erpTrialSelect = dom.erpTrialSelect;
    this._erpCompareSelect = dom.erpCompareSelect;
    this._erpRejectSelect = dom.erpRejectSelect;
    this._erpTopoBtn = dom.erpTopoBtn;
    this._erpTopoSourceSelect = dom.erpTopoSourceSelect;
    this._erpTopoLatencyInput = dom.erpTopoLatencyInput;
    this._erpTopoLatencyLabel = dom.erpTopoLatencyLabel;
    this._analysisCsvBtn = dom.analysisCsvBtn;
    this._psdMetaEl = dom.psdMetaEl;
    this._psdCanvas = dom.psdCanvas;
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

    this.node.append(dom.bar, dom.statusBar, dom.canvasWrap, this._psdDrawer, this._eventsDrawer, this._channelsDrawer);

    this._resizeObs = new ResizeObserver(() => {
      if (this._recording) {
        this._drawCurrent();
        if (this._analysisMode !== "none") this._drawAnalysisCanvas();
      }
    });
    this._resizeObs.observe(dom.canvasWrap);
    this._resizeObs.observe(dom.psdCanvasWrap);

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
      this._bidsEventsExistsOnDisk = true;
      this._bidsEventsLoadState = "loaded";
      this._bidsEventsMtimeMs = res.mtimeMs;
      this._bidsEventsLastSavedContent = res.writtenContent;
      if (this._bidsEventsRev === revAtSerialize) {
        model.markSaved();
        this._renderEventsEditor();
        this._eventsStatusEl.textContent = `Saved lossless TSV to /data/${targetPath}`;
      } else {
        this._renderEventsEditor();
        this._eventsStatusEl.textContent = `Saved earlier revision of /data/${targetPath}; newer event edits remain unsaved.`;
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
    const res = await readBoundedBidsSidecar(getBridge(), eventsPath, MAX_BIDS_EVENTS_BYTES);
    if (gen !== this._loadGen || this.isDisposed) return;
    if (res.status === "absent") {
      this._bidsEventsLoadState = "absent";
      this._bidsEventsExistsOnDisk = false;
      this._bidsEventsPath = eventsPath;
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
      this._bidsEventsPath = eventsPath;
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
    const res = await readBoundedBidsSidecar(getBridge(), channelsPath, MAX_BIDS_CHANNELS_BYTES);
    if (gen !== this._loadGen || this.isDisposed) return;
    if (res.status === "absent") {
      this._bidsChannelsLoadState = "absent";
      this._bidsChannelsExistsOnDisk = false;
      this._bidsChannelsPath = channelsPath;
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
      this._bidsChannelsPath = channelsPath;
      this._badChannelNames = model.badChannelNames();
      this._channelsRev++;
      this._erpCache.clear();
      this._erpTopoCache.clear();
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
    this._erpCache.clear();
    this._erpTopoCache.clear();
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
      this._bidsChannelsExistsOnDisk = true;
      this._bidsChannelsMtimeMs = res.mtimeMs;
      this._bidsChannelsLastSavedContent = res.writtenContent;
      this._bidsChannelsLoadState = "loaded";
      if (this._channelsRev === revAtSerialize) {
        model.markSaved();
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
    return collectGoodMappedTopoChannels(rec, this._derivations, this._psdChannelId, (label) => this._isChannelBad(label));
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
    return collectStimulusEvents(rec, this._bidsEvents, this._markerSource, trialType);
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

    const erp = await computeConditionErpFromRecording({
      rec,
      deriv,
      allEvents: this._collectStimulusEvents(rec, trialType),
      filter: this._filter,
      carPool: this._montage === "car" ? this._computeCarPoolIndices(rec) : [],
      badIntervals: this._activeBadIntervals(),
      excludeBadSegments: this._excludeBadSegments,
      rejectPeakToPeakUv: this._erpRejectUv,
      isCancelled: () => gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp",
    });
    if (!erp) return undefined;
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
    topoChannels: readonly MappedTopoChannel[],
    trialType: string,
    baseCacheKey: string,
  ): Promise<JointMultiChannelErpResult | undefined> {
    const cacheKey = `joint|${baseCacheKey}|${trialType}|${topoChannels.map((c) => c.index).join(",")}`;
    const cached = this._erpTopoCache.get(cacheKey);
    if (cached) return cached;

    const joint = await extractJointMultiChannelErp({
      rec,
      topoChannels,
      allEvents: this._collectStimulusEvents(rec, trialType),
      filter: this._filter,
      carPool: this._montage === "car" ? this._computeCarPoolIndices(rec) : [],
      badIntervals: this._activeBadIntervals(),
      excludeBadSegments: this._excludeBadSegments,
      rejectPeakToPeakUv: this._erpRejectUv,
      isCancelled: () => gen !== this._renderGen || this.isDisposed || this._analysisMode !== "erp",
    });
    if (!joint) return undefined;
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
    if (!jointA) return;
    const res = buildErpTopomapSlice({
      jointA,
      jointB: this._lastJointErpB,
      erpA: this._lastErp,
      erpB: this._lastErpB,
      erpDiff: this._lastErpDiff,
      montage: this._montage,
      trialTypeA: this._erpTrialType,
      trialTypeB: this._erpCompareTrialType,
      requestedSource: this._erpTopoSource,
      requestedLatencyMs: this._erpTopoLatencyMs,
      userPinnedLatency: this._erpTopoLatencyUserPinned,
    });
    this._erpTopoLatencyMs = res.snappedLatencyMs;
    if (res.minMs !== undefined && res.maxMs !== undefined) {
      this._erpTopoLatencyInput.min = String(res.minMs);
      this._erpTopoLatencyInput.max = String(res.maxMs);
      this._erpTopoLatencyInput.value = String(Math.round(res.snappedLatencyMs));
      this._erpTopoLatencyLabel.textContent = `${Math.round(res.snappedLatencyMs)} ms`;
    }
    this._lastErpTopomap = res.topomap;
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
      ersp = await computeConditionErspFromRecording({
        rec,
        deriv,
        allEvents: this._collectStimulusEvents(rec, trialType),
        filter: this._filter,
        carPool: this._montage === "car" ? this._computeCarPoolIndices(rec) : [],
        badIntervals: this._activeBadIntervals(),
        excludeBadSegments: this._excludeBadSegments,
        rejectPeakToPeakUv: this._erpRejectUv,
        isCancelled: () => gen !== this._renderGen || this.isDisposed || this._analysisMode !== "ersp",
      });
      if (!ersp) return;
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
    renderErspCanvas(this._psdCanvas, this._lastErsp);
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
    const payload = buildAnalysisCsvPayload({
      mode: this._analysisMode,
      lastPsd: this._lastPsd,
      lastPsdMeta: this._lastPsdMeta,
      lastErp: this._lastErp,
      lastErpB: this._lastErpB,
      lastErpDiff: this._lastErpDiff,
      lastErpMeta: this._lastErpMeta,
      lastErsp: this._lastErsp,
      lastErspMeta: this._lastErspMeta,
    });
    if (!payload) return;
    const blob = new Blob([payload.csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = payload.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  private _drawErp(): void {
    this._syncAnalysisCsvButton();
    renderErpCanvas(this._psdCanvas, {
      erpA: this._lastErp,
      erpB: this._lastErpB,
      erpDiff: this._lastErpDiff,
      trialTypeA: this._erpTrialType,
      trialTypeB: this._erpCompareTrialType,
      topoEnabled: this._erpTopoEnabled,
      topoLatencyMs: this._erpTopoLatencyMs,
      erpTopomap: this._lastErpTopomap,
    });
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
    renderStftCanvas(this._psdCanvas, this._lastStft, this._startSec, this._windowSec);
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
    renderBandTopomapCanvas(this._psdCanvas, this._lastTopomap);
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
    renderWelchPsdCanvas(this._psdCanvas, this._lastPsd);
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
