import {
  buildAnalysisCsvPayload,
  buildErpTopomapSlice,
  collectStimulusEvents,
  computeConditionErpFromRecording,
  computeConditionErspFromRecording,
  extractJointMultiChannelErp,
  type MappedTopoChannel,
} from "./eeg-analysis.ts";
import type { ParsedBidsEvent } from "./eeg-bids-models.ts";
import {
  chooseWelchNperseg,
  computeErpDifference,
  computeErpTopomapGrid,
  computeStftSpectrogram,
  computeTopomapGrid,
  computeWelchPsd,
  isBadEventLabel,
  maskSegmentsWithBadIntervals,
  MAX_ERP_EPOCHS,
  TOPOMAP_BANDS,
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
import type { EegRecording, EegSegment } from "./eeg-parsers.ts";
import {
  renderBandTopomapCanvas,
  renderErpCanvas,
  renderErspCanvas,
  renderStftCanvas,
  renderWelchPsdCanvas,
} from "./eeg-render.ts";
import type { AnalysisDrawerMode, MarkerSourceMode } from "./eeg-viewer-dom.ts";

export interface EegAnalysisDrawerElements {
  psdDrawer: HTMLDivElement;
  drawerTitleEl: HTMLElement;
  psdToggleBtn: HTMLButtonElement;
  stftToggleBtn: HTMLButtonElement;
  topoToggleBtn: HTMLButtonElement;
  erpToggleBtn: HTMLButtonElement;
  erspToggleBtn: HTMLButtonElement;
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
}

export interface EegAnalysisHost {
  path: string;
  isDisposed: () => boolean;
  getRenderGen: () => number;
  getRecording: () => EegRecording | undefined;
  getDerivations: () => readonly ChannelDerivation[];
  getLastSegments: () => ReadonlyMap<string, EegSegment[]>;
  getBidsEvents: () => readonly ParsedBidsEvent[];
  getBidsEventsRev: () => number;
  getChannelsRev: () => number;
  getMarkerSource: () => MarkerSourceMode;
  getMontage: () => EegMontageMode;
  getFilter: () => EegFilterConfig;
  getStartSec: () => number;
  getWindowSec: () => number;
  getExcludeBadSegments: () => boolean;
  activeBadIntervals: (includeWindowMarkers?: boolean) => BadTimeInterval[];
  isChannelBad: (label: string | undefined) => boolean;
  computeCarPoolIndices: (rec: EegRecording) => number[];
  goodMappedTopoChannels: (rec: EegRecording) => MappedTopoChannel[];
  publishState: () => void;
  rerenderWindow: () => void;
}

/**
 * Self-contained analysis drawer controller (PSD, STFT, Band Topomap, ERP + A−B + Topomap, ERSP, CSV export)
 * extracted from `EegViewerWidget` in `eeg.ts`. Preserves exact `_renderGen` staleness checks and state export shape.
 */
export class EegAnalysisController {
  psdOpen = false;
  analysisMode: AnalysisDrawerMode = "none";
  psdChannelId = "";
  topoBandId = "alpha";
  erpTrialType = "";
  erpCompareTrialType = "";
  erpRejectUv = 150;
  erpTopoEnabled = false;
  erpTopoSource: "a" | "b" | "diff" = "a";
  erpTopoLatencyMs = 0;
  erpTopoLatencyUserPinned = false;

  lastPsd: WelchPsdResult | undefined;
  lastPsdMeta: { channelLabel: string } | undefined;
  lastStft: StftSpectrogramResult | undefined;
  lastTopomap: TopomapGridResult | undefined;
  lastErp: ErpResult | undefined;
  lastErpB: ErpResult | undefined;
  lastErpDiff: ErpDifferenceResult | undefined;
  lastErpMeta: { channelLabel: string; conditionALabel: string; conditionBLabel?: string } | undefined;
  lastErsp: ErspResult | undefined;
  lastErspMeta: { channelLabel: string; conditionLabel: string } | undefined;
  lastJointErpA: JointMultiChannelErpResult | undefined;
  lastJointErpB: JointMultiChannelErpResult | undefined;
  lastErpTopomap: ErpTopomapGridResult | undefined;

  private readonly erpCache = new Map<string, ErpResult>();
  private readonly erspCache = new Map<string, ErspResult>();
  private readonly erpTopoCache = new Map<string, JointMultiChannelErpResult>();
  private readonly host: EegAnalysisHost;
  private els!: EegAnalysisDrawerElements;

  constructor(host: EegAnalysisHost) {
    this.host = host;
  }

  bindElements(els: EegAnalysisDrawerElements): void {
    this.els = els;
  }

  clearCaches(includeErsp = true): void {
    this.erpCache.clear();
    this.erpTopoCache.clear();
    if (includeErsp) this.erspCache.clear();
  }

  clearEventLockedResults(): void {
    this.lastErp = undefined;
    this.lastErpB = undefined;
    this.lastErpDiff = undefined;
    this.lastErpMeta = undefined;
    this.lastErsp = undefined;
    this.lastErspMeta = undefined;
  }

  clearAllResults(): void {
    this.lastPsd = undefined;
    this.lastPsdMeta = undefined;
    this.lastStft = undefined;
    this.lastTopomap = undefined;
    this.clearEventLockedResults();
    this.lastErpTopomap = undefined;
  }

  syncErpTopoControlsVisibility(): void {
    const isErp = this.analysisMode === "erp";
    this.els.erpTopoBtn.style.display = isErp ? "" : "none";
    this.els.erpTopoBtn.style.borderColor = this.erpTopoEnabled ? "#5aa9ff" : "#3c4250";
    const showSub = isErp && this.erpTopoEnabled;
    const hasCompare = Boolean(
      this.erpTrialType && this.erpCompareTrialType && this.erpCompareTrialType !== this.erpTrialType,
    );
    this.els.erpTopoSourceSelect.style.display = showSub && hasCompare ? "" : "none";
    if (!hasCompare && this.erpTopoSource !== "a") {
      this.erpTopoSource = "a";
      this.els.erpTopoSourceSelect.value = "a";
    }
    this.els.erpTopoLatencyInput.style.display = showSub ? "" : "none";
    this.els.erpTopoLatencyLabel.style.display = showSub ? "" : "none";
    this.els.erpTopoLatencyLabel.textContent = `${Math.round(this.erpTopoLatencyMs)} ms`;
  }

  toggleMode(mode: "psd" | "stft" | "topomap" | "erp" | "ersp"): void {
    this.analysisMode = this.analysisMode === mode ? "none" : mode;
    this.psdOpen = this.analysisMode === "psd";
    this.els.psdDrawer.style.display = this.analysisMode === "none" ? "none" : "flex";
    this.els.psdToggleBtn.style.borderColor = this.analysisMode === "psd" ? "#5aa9ff" : "#3c4250";
    this.els.stftToggleBtn.style.borderColor = this.analysisMode === "stft" ? "#5aa9ff" : "#3c4250";
    this.els.topoToggleBtn.style.borderColor = this.analysisMode === "topomap" ? "#5aa9ff" : "#3c4250";
    this.els.erpToggleBtn.style.borderColor = this.analysisMode === "erp" ? "#5aa9ff" : "#3c4250";
    this.els.erspToggleBtn.style.borderColor = this.analysisMode === "ersp" ? "#5aa9ff" : "#3c4250";
    this.els.psdChannelSelect.style.display = this.analysisMode === "topomap" ? "none" : "";
    this.els.topoBandSelect.style.display = this.analysisMode === "topomap" ? "" : "none";
    const isEventLocked = this.analysisMode === "erp" || this.analysisMode === "ersp";
    this.els.erpTrialSelect.style.display = isEventLocked ? "" : "none";
    this.els.erpCompareSelect.style.display = this.analysisMode === "erp" ? "" : "none";
    this.els.erpRejectSelect.style.display = isEventLocked ? "" : "none";
    this.syncErpTopoControlsVisibility();
    this.syncCsvButton();
    this.els.drawerTitleEl.textContent =
      this.analysisMode === "stft"
        ? "STFT Spectrogram"
        : this.analysisMode === "topomap"
          ? "10-20 Scalp Topomap"
          : this.analysisMode === "erp"
            ? "Event-Locked ERP"
            : this.analysisMode === "ersp"
              ? "Event-Locked ERSP (dB)"
              : "Welch PSD";
    if (isEventLocked) {
      this.refreshErpTrialOptions();
    }
    if (this.analysisMode !== "none") {
      this.host.rerenderWindow();
    } else {
      this.clearAllResults();
      this.syncCsvButton();
      this.host.publishState();
    }
  }

  refreshErpTrialOptions(): void {
    const labels = new Set<string>();
    const markerSource = this.host.getMarkerSource();
    if (markerSource === "bids" || markerSource === "both") {
      for (const ev of this.host.getBidsEvents()) {
        if (ev.label && !isBadEventLabel(ev.label)) labels.add(ev.label);
      }
    }
    if (markerSource === "file" || markerSource === "both") {
      for (const m of this.host.getRecording()?.markers ?? []) {
        if (m.label && !isBadEventLabel(m.label)) labels.add(m.label);
      }
    }
    const sorted = [...labels].sort();
    const prev = this.erpTrialType;
    this.els.erpTrialSelect.replaceChildren();
    this.els.erpTrialSelect.append(new Option("All events", ""));
    for (const lbl of sorted) {
      this.els.erpTrialSelect.append(new Option(lbl, lbl));
    }
    if (prev && sorted.includes(prev)) {
      this.els.erpTrialSelect.value = prev;
    } else {
      this.erpTrialType = "";
      this.els.erpTrialSelect.value = "";
    }

    const prevB = this.erpCompareTrialType;
    this.els.erpCompareSelect.replaceChildren();
    this.els.erpCompareSelect.append(new Option("Compare: None", ""));
    const compareEligible = Boolean(this.erpTrialType) && sorted.length >= 2;
    this.els.erpCompareSelect.disabled = !compareEligible;
    this.els.erpCompareSelect.title = compareEligible
      ? "Overlay a second trial type (B) and plot difference wave (A − B)"
      : "Select a specific Condition A trial type (not All events) to compare with Condition B";
    if (compareEligible) {
      for (const lbl of sorted) {
        if (lbl === this.erpTrialType) continue;
        this.els.erpCompareSelect.append(new Option(`vs ${lbl}`, lbl));
      }
      if (prevB && prevB !== this.erpTrialType && sorted.includes(prevB)) {
        this.els.erpCompareSelect.value = prevB;
      } else {
        this.erpCompareTrialType = "";
        this.els.erpCompareSelect.value = "";
      }
    } else {
      this.erpCompareTrialType = "";
      this.els.erpCompareSelect.value = "";
    }
  }

  updateDrawer(gen = this.host.getRenderGen()): void {
    if (this.analysisMode === "psd") {
      this.lastStft = undefined;
      this.lastTopomap = undefined;
      this.lastErp = undefined;
      this.lastErpB = undefined;
      this.lastErpDiff = undefined;
      this.updatePsd();
      return;
    }
    if (this.analysisMode === "stft") {
      this.lastPsd = undefined;
      this.lastTopomap = undefined;
      this.lastErp = undefined;
      this.lastErpB = undefined;
      this.lastErpDiff = undefined;
      this.updateStft();
      return;
    }
    if (this.analysisMode === "topomap") {
      this.lastPsd = undefined;
      this.lastStft = undefined;
      this.lastErp = undefined;
      this.lastErpB = undefined;
      this.lastErpDiff = undefined;
      this.updateTopomap();
      return;
    }
    if (this.analysisMode === "erp") {
      this.lastPsd = undefined;
      this.lastStft = undefined;
      this.lastTopomap = undefined;
      this.lastErsp = undefined;
      this.lastErspMeta = undefined;
      void this.updateErp(gen);
      return;
    }
    if (this.analysisMode === "ersp") {
      this.lastPsd = undefined;
      this.lastStft = undefined;
      this.lastTopomap = undefined;
      this.lastErp = undefined;
      this.lastErpB = undefined;
      this.lastErpDiff = undefined;
      this.lastErpMeta = undefined;
      void this.updateErsp(gen);
    }
  }

  drawCanvas(): void {
    if (this.analysisMode === "psd") this.drawPsd();
    else if (this.analysisMode === "stft") this.drawStft();
    else if (this.analysisMode === "topomap") this.drawTopomap();
    else if (this.analysisMode === "erp") this.drawErp();
    else if (this.analysisMode === "ersp") this.drawErsp();
  }

  syncCsvButton(): void {
    const isPsd = this.analysisMode === "psd";
    const isErp = this.analysisMode === "erp";
    const isErsp = this.analysisMode === "ersp";
    this.els.analysisCsvBtn.style.display = isPsd || isErp || isErsp ? "" : "none";
    if (isPsd) {
      this.els.analysisCsvBtn.textContent = "PSD CSV";
      this.els.analysisCsvBtn.disabled = !(this.lastPsd && !this.lastPsd.insufficientData && this.lastPsd.freqs.length > 0);
    } else if (isErp) {
      this.els.analysisCsvBtn.textContent = "ERP CSV";
      this.els.analysisCsvBtn.disabled = !(this.lastErp && this.lastErp.available && this.lastErp.timesMs.length > 0);
    } else if (isErsp) {
      this.els.analysisCsvBtn.textContent = "ERSP CSV";
      this.els.analysisCsvBtn.disabled = !(this.lastErsp && this.lastErsp.available && this.lastErsp.nCols > 0);
    } else {
      this.els.analysisCsvBtn.disabled = true;
    }
  }

  downloadCsv(): void {
    const payload = buildAnalysisCsvPayload({
      mode: this.analysisMode,
      lastPsd: this.lastPsd,
      lastPsdMeta: this.lastPsdMeta,
      lastErp: this.lastErp,
      lastErpB: this.lastErpB,
      lastErpDiff: this.lastErpDiff,
      lastErpMeta: this.lastErpMeta,
      lastErsp: this.lastErsp,
      lastErspMeta: this.lastErspMeta,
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

  rebuildErpTopomapSlice(): void {
    const jointA = this.lastJointErpA;
    if (!jointA) return;
    const res = buildErpTopomapSlice({
      jointA,
      jointB: this.lastJointErpB,
      erpA: this.lastErp,
      erpB: this.lastErpB,
      erpDiff: this.lastErpDiff,
      montage: this.host.getMontage(),
      trialTypeA: this.erpTrialType,
      trialTypeB: this.erpCompareTrialType,
      requestedSource: this.erpTopoSource,
      requestedLatencyMs: this.erpTopoLatencyMs,
      userPinnedLatency: this.erpTopoLatencyUserPinned,
    });
    this.erpTopoLatencyMs = res.snappedLatencyMs;
    if (res.minMs !== undefined && res.maxMs !== undefined) {
      this.els.erpTopoLatencyInput.min = String(res.minMs);
      this.els.erpTopoLatencyInput.max = String(res.maxMs);
      this.els.erpTopoLatencyInput.value = String(Math.round(res.snappedLatencyMs));
      this.els.erpTopoLatencyLabel.textContent = `${Math.round(res.snappedLatencyMs)} ms`;
    }
    this.lastErpTopomap = res.topomap;
  }

  exportAnalysisState() {
    const psdSummary =
      this.lastPsd && !this.lastPsd.insufficientData
        ? (() => {
            let peakIdx = 1;
            for (let i = 2; i < this.lastPsd!.psd.length; i++) {
              if (this.lastPsd!.psd[i] > this.lastPsd!.psd[peakIdx]) peakIdx = i;
            }
            let totalPower = 0;
            for (let i = 0; i < this.lastPsd!.psd.length; i++) {
              totalPower += this.lastPsd!.psd[i] * this.lastPsd!.df;
            }
            return {
              channelId: this.psdChannelId,
              df: this.lastPsd!.df,
              nperseg: this.lastPsd!.nperseg,
              segmentCount: this.lastPsd!.segmentCount,
              peakFreqHz: this.lastPsd!.freqs[peakIdx] ?? 0,
              peakDb: this.lastPsd!.db[peakIdx] ?? -240,
              integratedPowerUv2: totalPower,
            };
          })()
        : null;

    return {
      psdOpen: this.psdOpen,
      analysisMode: this.analysisMode,
      psd: psdSummary,
      stft:
        this.lastStft && !this.lastStft.insufficientData
          ? {
              nCols: this.lastStft.nCols,
              nFreqs: this.lastStft.nFreqs,
              nperseg: this.lastStft.nperseg,
              minDb: this.lastStft.minDb,
              maxDb: this.lastStft.maxDb,
            }
          : null,
      topomap: this.lastTopomap
        ? {
            available: this.lastTopomap.available,
            reason: this.lastTopomap.reason ?? null,
            sparseWarning: this.lastTopomap.sparseWarning ?? null,
            electrodeCount: this.lastTopomap.electrodes.length,
            band: this.lastTopomap.band.id,
          }
        : null,
      erp: this.lastErp
        ? {
            available: this.lastErp.available,
            reason: this.lastErp.reason ?? null,
            trialType: this.erpTrialType || "all",
            compareTrialType: this.erpCompareTrialType || null,
            rejectPeakToPeakUv: this.erpRejectUv,
            totalEvents: this.lastErp.totalEvents,
            acceptedEpochs: this.lastErp.acceptedEpochs,
            rejectedArtifact: this.lastErp.rejectedArtifact,
            rejectedBad: this.lastErp.rejectedBad,
            skippedBoundary: this.lastErp.skippedBoundary,
            truncated: this.lastErp.truncated,
            peakLatencyMs: this.lastErp.peakLatencyMs,
            peakAmplitudeUv: this.lastErp.peakAmplitudeUv,
            conditionB: this.lastErpB
              ? {
                  available: this.lastErpB.available,
                  reason: this.lastErpB.reason ?? null,
                  trialType: this.erpCompareTrialType,
                  totalEvents: this.lastErpB.totalEvents,
                  acceptedEpochs: this.lastErpB.acceptedEpochs,
                  rejectedArtifact: this.lastErpB.rejectedArtifact,
                  skippedBoundary: this.lastErpB.skippedBoundary,
                  truncated: this.lastErpB.truncated,
                  peakLatencyMs: this.lastErpB.peakLatencyMs,
                  peakAmplitudeUv: this.lastErpB.peakAmplitudeUv,
                }
              : null,
            difference: this.lastErpDiff
              ? {
                  available: this.lastErpDiff.available,
                  reason: this.lastErpDiff.reason ?? null,
                  peakLatencyMs: this.lastErpDiff.peakLatencyMs,
                  peakAmplitudeUv: this.lastErpDiff.peakAmplitudeUv,
                }
              : null,
          }
        : null,
      ersp: this.lastErsp
        ? {
            available: this.lastErsp.available,
            reason: this.lastErsp.reason ?? null,
            trialType: this.erpTrialType || "all",
            nCols: this.lastErsp.nCols,
            nFreqs: this.lastErsp.nFreqs,
            nperseg: this.lastErsp.nperseg,
            baselineFrameCount: this.lastErsp.baselineFrameCount,
            acceptedEpochs: this.lastErsp.acceptedEpochs,
            rejectedArtifact: this.lastErsp.rejectedArtifact,
            rejectedBad: this.lastErsp.rejectedBad,
            skippedBoundary: this.lastErsp.skippedBoundary,
            minDb: this.lastErsp.minDb,
            maxDb: this.lastErsp.maxDb,
          }
        : null,
      erpTopomap: this.lastErpTopomap
        ? {
            available: this.lastErpTopomap.available,
            reason: this.lastErpTopomap.reason ?? null,
            latencyMs: this.lastErpTopomap.latencyMs,
            maxAbsUv: this.lastErpTopomap.maxAbsUv,
            conditionLabel: this.lastErpTopomap.conditionLabel,
            acceptedEpochs: this.lastErpTopomap.acceptedEpochs,
            rejectedArtifact: this.lastErpTopomap.rejectedArtifact,
            skippedBoundary: this.lastErpTopomap.skippedBoundary,
            electrodeCount: this.lastErpTopomap.electrodes.length,
            electrodes: this.lastErpTopomap.electrodes.map((e) => ({
              label: e.label,
              canonical: e.canonical,
              amplitudeUv: e.amplitudeUv,
            })),
          }
        : null,
    };
  }

  private collectEvents(rec: EegRecording, trialType: string): { onsetSec: number; label: string }[] {
    return collectStimulusEvents(rec, this.host.getBidsEvents(), this.host.getMarkerSource(), trialType);
  }

  private async computeSingleConditionErp(
    gen: number,
    rec: EegRecording,
    deriv: ChannelDerivation,
    trialType: string,
    baseCacheKey: string,
  ): Promise<ErpResult | undefined> {
    const cacheKey = `${baseCacheKey}|${trialType}`;
    const cached = this.erpCache.get(cacheKey);
    if (cached) return cached;

    const erp = await computeConditionErpFromRecording({
      rec,
      deriv,
      allEvents: this.collectEvents(rec, trialType),
      filter: this.host.getFilter(),
      carPool: this.host.getMontage() === "car" ? this.host.computeCarPoolIndices(rec) : [],
      badIntervals: this.host.activeBadIntervals(),
      excludeBadSegments: this.host.getExcludeBadSegments(),
      rejectPeakToPeakUv: this.erpRejectUv,
      isCancelled: () => gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp",
    });
    if (!erp) return undefined;
    if (this.erpCache.size >= 16) {
      const oldest = this.erpCache.keys().next().value;
      if (oldest !== undefined) this.erpCache.delete(oldest);
    }
    this.erpCache.set(cacheKey, erp);
    return erp;
  }

  private async updateErp(gen: number): Promise<void> {
    const rec = this.host.getRecording();
    const deriv = this.host.getDerivations().find((d) => d.id === this.psdChannelId);
    this.refreshErpTrialOptions();
    if (!rec || !deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this.lastErp = undefined;
      this.lastErpB = undefined;
      this.lastErpDiff = undefined;
      this.lastErpMeta = undefined;
      this.els.psdMetaEl.textContent = "Select a voltage EEG channel to compute event-locked ERP.";
      this.drawErp();
      return;
    }

    const trialTypeA = this.erpTrialType;
    const filter = this.host.getFilter();
    const montage = this.host.getMontage();
    const baseCacheKey = [
      this.host.path,
      deriv.id,
      montage,
      filter.highPassHz,
      filter.lowPassHz,
      filter.notchHz,
      this.host.getMarkerSource(),
      this.erpRejectUv,
      this.host.getExcludeBadSegments() ? "nobad" : "withbad",
      this.host.getBidsEventsRev(),
      this.host.getChannelsRev(),
      rec.markers.length,
    ].join("|");

    const erpA = await this.computeSingleConditionErp(gen, rec, deriv, trialTypeA, baseCacheKey);
    if (!erpA || gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp") return;

    const compareB =
      trialTypeA && this.erpCompareTrialType && this.erpCompareTrialType !== trialTypeA
        ? this.erpCompareTrialType
        : "";
    let erpB: ErpResult | undefined;
    let erpDiff: ErpDifferenceResult | undefined;
    if (compareB) {
      erpB = await this.computeSingleConditionErp(gen, rec, deriv, compareB, baseCacheKey);
      if (!erpB || gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp") return;
      erpDiff = computeErpDifference(erpA, erpB);
    }

    this.lastErp = erpA;
    this.lastErpB = erpB;
    this.lastErpDiff = erpDiff;
    this.lastErpMeta = {
      channelLabel: deriv.label,
      conditionALabel: trialTypeA || "All events",
      conditionBLabel: compareB || undefined,
    };

    if (this.erpTopoEnabled) {
      await this.updateErpTopomap(gen, rec, compareB, baseCacheKey);
      if (gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp") return;
    } else {
      this.lastErpTopomap = undefined;
    }
    this.syncErpTopoControlsVisibility();
    this.syncCsvButton();

    if (compareB && erpB) {
      const aPart = erpA.available
        ? `A(${this.erpTrialType}): n=${erpA.acceptedEpochs}, ${erpA.peakAmplitudeUv.toFixed(1)}µV@${erpA.peakLatencyMs.toFixed(0)}ms`
        : `A(${this.erpTrialType}): 0 ep`;
      const bPart = erpB.available
        ? `B(${compareB}): n=${erpB.acceptedEpochs}, ${erpB.peakAmplitudeUv.toFixed(1)}µV@${erpB.peakLatencyMs.toFixed(0)}ms`
        : `B(${compareB}): 0 ep`;
      const dPart = erpDiff?.available
        ? `A−B: ${erpDiff.peakAmplitudeUv.toFixed(1)}µV@${erpDiff.peakLatencyMs.toFixed(0)}ms`
        : `A−B: n/a`;
      this.els.psdMetaEl.textContent = `${deriv.label} (${montage}) · ${aPart} · ${bPart} · ${dPart}`;
    } else if (!erpA.available) {
      this.els.psdMetaEl.textContent = `${deriv.label} · ${erpA.reason ?? "No ERP available."}`;
    } else {
      const truncNote = erpA.truncated ? ` (capped at ${MAX_ERP_EPOCHS})` : "";
      const badNote = erpA.rejectedBad > 0 ? `, ${erpA.rejectedBad} BAD` : "";
      this.els.psdMetaEl.textContent =
        `${deriv.label} (${montage}) · n=${erpA.acceptedEpochs} accepted, ${erpA.rejectedArtifact} rej${badNote}, ${erpA.skippedBoundary} bnd${truncNote} · Peak ${erpA.peakAmplitudeUv.toFixed(1)} µV @ ${erpA.peakLatencyMs.toFixed(0)} ms`;
    }
    this.host.publishState();
    this.drawErp();
  }

  private async computeJointErpForCondition(
    gen: number,
    rec: EegRecording,
    topoChannels: readonly MappedTopoChannel[],
    trialType: string,
    baseCacheKey: string,
  ): Promise<JointMultiChannelErpResult | undefined> {
    const cacheKey = `joint|${baseCacheKey}|${trialType}|${topoChannels.map((c) => c.index).join(",")}`;
    const cached = this.erpTopoCache.get(cacheKey);
    if (cached) return cached;

    const joint = await extractJointMultiChannelErp({
      rec,
      topoChannels,
      allEvents: this.collectEvents(rec, trialType),
      filter: this.host.getFilter(),
      carPool: this.host.getMontage() === "car" ? this.host.computeCarPoolIndices(rec) : [],
      badIntervals: this.host.activeBadIntervals(),
      excludeBadSegments: this.host.getExcludeBadSegments(),
      rejectPeakToPeakUv: this.erpRejectUv,
      isCancelled: () => gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp",
    });
    if (!joint) return undefined;
    if (this.erpTopoCache.size >= 8) {
      const oldest = this.erpTopoCache.keys().next().value;
      if (oldest !== undefined) this.erpTopoCache.delete(oldest);
    }
    this.erpTopoCache.set(cacheKey, joint);
    return joint;
  }

  private async updateErpTopomap(
    gen: number,
    rec: EegRecording,
    compareB: string,
    baseCacheKey: string,
  ): Promise<void> {
    const montage = this.host.getMontage();
    if (montage === "bipolar" || montage === "adjacent") {
      this.lastJointErpA = undefined;
      this.lastJointErpB = undefined;
      this.lastErpTopomap = computeErpTopomapGrid([], montage, {
        latencyMs: 0,
        conditionLabel: this.erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: 0,
        skippedBoundary: 0,
      });
      return;
    }

    const topoChannels = this.host.goodMappedTopoChannels(rec);
    if (topoChannels.length < 4) {
      this.lastJointErpA = undefined;
      this.lastJointErpB = undefined;
      this.lastErpTopomap = computeErpTopomapGrid([], montage, {
        latencyMs: 0,
        conditionLabel: this.erpTrialType || "all",
        acceptedEpochs: 0,
        rejectedArtifact: 0,
        skippedBoundary: 0,
      });
      return;
    }

    const jointA = await this.computeJointErpForCondition(gen, rec, topoChannels, this.erpTrialType, baseCacheKey);
    if (!jointA || gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp") return;
    let jointB: JointMultiChannelErpResult | undefined;
    if (compareB) {
      jointB = await this.computeJointErpForCondition(gen, rec, topoChannels, compareB, baseCacheKey);
      if (!jointB || gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "erp") return;
    }

    this.lastJointErpA = jointA;
    this.lastJointErpB = jointB;
    if (!compareB && this.erpTopoSource !== "a") {
      this.erpTopoSource = "a";
      this.els.erpTopoSourceSelect.value = "a";
    }
    this.rebuildErpTopomapSlice();
  }

  private async updateErsp(gen: number): Promise<void> {
    const rec = this.host.getRecording();
    const deriv = this.host.getDerivations().find((d) => d.id === this.psdChannelId);
    this.refreshErpTrialOptions();
    if (!rec || !deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this.lastErsp = undefined;
      this.lastErspMeta = undefined;
      this.els.psdMetaEl.textContent = "Select a voltage EEG channel to compute ERSP.";
      this.drawErsp();
      return;
    }

    const trialType = this.erpTrialType;
    const filter = this.host.getFilter();
    const montage = this.host.getMontage();
    const cacheKey = [
      this.host.path,
      deriv.id,
      montage,
      filter.highPassHz,
      filter.lowPassHz,
      filter.notchHz,
      this.host.getMarkerSource(),
      this.erpRejectUv,
      this.host.getExcludeBadSegments() ? "nobad" : "withbad",
      this.host.getBidsEventsRev(),
      this.host.getChannelsRev(),
      rec.markers.length,
      trialType,
    ].join("|");

    let ersp = this.erspCache.get(cacheKey);
    if (!ersp) {
      ersp = await computeConditionErspFromRecording({
        rec,
        deriv,
        allEvents: this.collectEvents(rec, trialType),
        filter,
        carPool: montage === "car" ? this.host.computeCarPoolIndices(rec) : [],
        badIntervals: this.host.activeBadIntervals(),
        excludeBadSegments: this.host.getExcludeBadSegments(),
        rejectPeakToPeakUv: this.erpRejectUv,
        isCancelled: () => gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "ersp",
      });
      if (!ersp) return;
      if (this.erspCache.size >= 12) {
        const oldest = this.erspCache.keys().next().value;
        if (oldest !== undefined) this.erspCache.delete(oldest);
      }
      this.erspCache.set(cacheKey, ersp);
    }

    if (gen !== this.host.getRenderGen() || this.host.isDisposed() || this.analysisMode !== "ersp") return;
    this.lastErsp = ersp;
    this.lastErspMeta = {
      channelLabel: deriv.label,
      conditionLabel: trialType || "All events",
    };
    this.syncCsvButton();

    if (!ersp.available) {
      this.els.psdMetaEl.textContent = `${deriv.label} · ${ersp.reason ?? "ERSP unavailable."}`;
    } else {
      const badNote = ersp.rejectedBad > 0 ? `, ${ersp.rejectedBad} BAD` : "";
      this.els.psdMetaEl.textContent =
        `${deriv.label} (${montage}, total power) · n=${ersp.acceptedEpochs} ep (${ersp.rejectedArtifact} rej${badNote}) · ` +
        `W=${(ersp.windowSec * 1000).toFixed(0)}ms (Δf=${ersp.dfHz.toFixed(1)}Hz, ≥${ersp.minReliableFreqHz.toFixed(1)}Hz) · ` +
        `base ${ersp.baselineFrameCount} fr · [${ersp.minDb.toFixed(1)}, ${ersp.maxDb.toFixed(1)}] dB`;
    }
    this.host.publishState();
    this.drawErsp();
  }

  private drawErsp(): void {
    this.syncCsvButton();
    renderErspCanvas(this.els.psdCanvas, this.lastErsp);
  }

  private drawErp(): void {
    this.syncCsvButton();
    renderErpCanvas(this.els.psdCanvas, {
      erpA: this.lastErp,
      erpB: this.lastErpB,
      erpDiff: this.lastErpDiff,
      trialTypeA: this.erpTrialType,
      trialTypeB: this.erpCompareTrialType,
      topoEnabled: this.erpTopoEnabled,
      topoLatencyMs: this.erpTopoLatencyMs,
      erpTopomap: this.lastErpTopomap,
    });
  }

  private updateStft(): void {
    const deriv = this.host.getDerivations().find((d) => d.id === this.psdChannelId);
    if (!deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this.lastStft = undefined;
      this.els.psdMetaEl.textContent = "Select a voltage EEG channel to compute STFT spectrogram.";
      this.drawStft();
      return;
    }
    const rawSegs = (this.host.getLastSegments().get(deriv.id) ?? []).map((s) => ({
      startSec: s.startSec,
      values: s.values,
    }));
    const badIntervals = this.host.activeBadIntervals(true);
    const masked =
      badIntervals.length > 0
        ? maskSegmentsWithBadIntervals(rawSegs, deriv.sampleRate, badIntervals)
        : { segments: rawSegs, maskedSamples: 0 };
    const startSec = this.host.getStartSec();
    const windowSec = this.host.getWindowSec();
    const stft = computeStftSpectrogram(masked.segments, deriv.sampleRate, startSec, startSec + windowSec);
    this.lastStft = stft;
    const badNote = masked.maskedSamples > 0 ? ` · ${masked.maskedSamples} BAD samples masked` : "";
    this.els.psdMetaEl.textContent = stft.insufficientData
      ? `${deriv.label} · ${stft.reason ?? "Insufficient data"}`
      : `${deriv.label} (${this.host.getMontage()}) · ${stft.nCols} frames × ${stft.nFreqs} bins · nperseg=${stft.nperseg} · [${stft.minDb.toFixed(1)}, ${stft.maxDb.toFixed(1)}] dB${badNote}`;
    this.host.publishState();
    this.drawStft();
  }

  private drawStft(): void {
    renderStftCanvas(this.els.psdCanvas, this.lastStft, this.host.getStartSec(), this.host.getWindowSec());
  }

  private updateTopomap(): void {
    const band = TOPOMAP_BANDS.find((b) => b.id === this.topoBandId) ?? TOPOMAP_BANDS[2];
    const samples: { label: string; psd: WelchPsdResult }[] = [];
    const rec = this.host.getRecording();
    const badIntervals = this.host.activeBadIntervals(true);
    const segments = this.host.getLastSegments();
    for (const d of this.host.getDerivations()) {
      if (!d.isVoltage || !d.isEegEligible) continue;
      if (rec && this.host.isChannelBad(rec.channels[d.posIdx]?.label)) continue;
      const segs = segments.get(d.id);
      if (!segs || !segs.length) continue;
      const unmaskedVals = segs.map((s) => s.values);
      const lockedNperseg = chooseWelchNperseg(unmaskedVals, d.sampleRate);
      const maskedSegs =
        badIntervals.length > 0
          ? maskSegmentsWithBadIntervals(
              segs.map((s) => ({ startSec: s.startSec, values: s.values })),
              d.sampleRate,
              badIntervals,
            ).segments
          : segs;
      const psd = computeWelchPsd(
        maskedSegs.map((s) => s.values),
        d.sampleRate,
        lockedNperseg || undefined,
      );
      if (!psd.insufficientData) samples.push({ label: d.label, psd });
    }
    const montage = this.host.getMontage();
    const topo = computeTopomapGrid(samples, montage, band, 56);
    this.lastTopomap = topo;
    if (!topo.available) {
      this.els.psdMetaEl.textContent = topo.reason ?? "Topomap unavailable.";
    } else {
      const warn = topo.sparseWarning ? ` · ⚠ ${topo.sparseWarning}` : "";
      this.els.psdMetaEl.textContent =
        `${band.label} · ${topo.electrodes.length} sites · montage=${montage} · [${topo.minDb.toFixed(1)}, ${topo.maxDb.toFixed(1)}] dB µV²${warn}`;
    }
    this.host.publishState();
    this.drawTopomap();
  }

  private drawTopomap(): void {
    renderBandTopomapCanvas(this.els.psdCanvas, this.lastTopomap);
  }

  private updatePsd(): void {
    const deriv = this.host.getDerivations().find((d) => d.id === this.psdChannelId);
    if (!deriv || !deriv.isVoltage || !deriv.isEegEligible) {
      this.lastPsd = undefined;
      this.lastPsdMeta = undefined;
      this.els.psdMetaEl.textContent = "Select a voltage EEG channel to compute PSD.";
      this.drawPsd();
      return;
    }
    const segs = this.host.getLastSegments().get(deriv.id) ?? [];
    const unmaskedVals = segs.map((s) => s.values);
    const lockedNperseg = chooseWelchNperseg(unmaskedVals, deriv.sampleRate);
    const badIntervals = this.host.activeBadIntervals(true);
    const masked =
      badIntervals.length > 0
        ? maskSegmentsWithBadIntervals(
            segs.map((s) => ({ startSec: s.startSec, values: s.values })),
            deriv.sampleRate,
            badIntervals,
          )
        : { segments: segs.map((s) => ({ startSec: s.startSec, values: s.values })), maskedSamples: 0 };
    const psd = computeWelchPsd(
      masked.segments.map((s) => s.values),
      deriv.sampleRate,
      lockedNperseg || undefined,
    );
    this.lastPsd = psd;
    this.lastPsdMeta = { channelLabel: deriv.label };
    const filter = this.host.getFilter();
    const filterNote =
      filter.highPassHz || filter.lowPassHz || filter.notchHz
        ? `filtered (HP ${filter.highPassHz || "off"}, LP ${filter.lowPassHz || "off"}, Notch ${filter.notchHz || "off"})`
        : "unfiltered";
    const badNote = masked.maskedSamples > 0 ? ` · ${masked.maskedSamples} BAD masked` : "";
    if (psd.insufficientData) {
      this.els.psdMetaEl.textContent = `${deriv.label} · ${psd.reason ?? "Insufficient data"}`;
    } else {
      let peakIdx = 1;
      for (let i = 2; i < psd.psd.length; i++) {
        if (psd.psd[i] > psd.psd[peakIdx]) peakIdx = i;
      }
      const peakHz = psd.freqs[peakIdx] ?? 0;
      this.els.psdMetaEl.textContent =
        `${deriv.label} (${this.host.getMontage()}, ${filterNote}) · Δf=${psd.df.toFixed(2)} Hz · ${psd.segmentCount} seg(s) · nperseg=${psd.nperseg} · peak ${peakHz.toFixed(1)} Hz${badNote}`;
    }
    this.host.publishState();
    this.drawPsd();
  }

  private drawPsd(): void {
    this.syncCsvButton();
    renderWelchPsdCanvas(this.els.psdCanvas, this.lastPsd);
  }
}
