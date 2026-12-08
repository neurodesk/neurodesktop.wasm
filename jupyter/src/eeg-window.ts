/**
 * Pure, DOM-free EEG window loader & signal pipeline: selects required raw channels
 * (including off-page PSD/STFT/topomap channels and full CAR pool), fetches context
 * margins for zero-phase `filtfilt`, computes CAR / bipolar / raw derivations,
 * filters contiguous finite runs, crops strictly to `[winStart, winEnd]`, and collects
 * visible file + BIDS markers.
 */

import {
  buildFilterChain,
  ELECTRODE_2D_COORDS,
  filterContextMarginSec,
  filterContiguousFiniteRuns,
  parseElectrodeLabel,
  voltageScaleToUv,
  type ChannelDerivation,
  type EegFilterConfig,
  type EegMontageMode,
  type ParsedBidsEvent,
} from "./eeg-dsp.ts";
import type { EegMarker, EegRecording, EegSegment } from "./eeg-parsers.ts";
import { cropSegmentToWindow, filterSortedBidsEvents, subtractSegments } from "./eeg-analysis.ts";
import type { DisplayMarker } from "./eeg-render.ts";
import type { AnalysisDrawerMode, MarkerSourceMode } from "./eeg-viewer-dom.ts";

export interface RenderedChannelStats {
  id: string;
  label: string;
  min: number;
  max: number;
  samples: number;
  fs: number;
}

export interface LoadEegWindowOptions {
  recording: EegRecording;
  allDerivations: readonly ChannelDerivation[];
  visibleDerivations: readonly ChannelDerivation[];
  analysisMode: AnalysisDrawerMode;
  psdChannelId: string;
  montage: EegMontageMode;
  carPoolIndices: readonly number[];
  filter: EegFilterConfig;
  demean: boolean;
  startSec: number;
  windowSec: number;
  markerSource: MarkerSourceMode;
  bidsEvents: ParsedBidsEvent[];
}

export interface LoadEegWindowResult {
  segments: Map<string, EegSegment[]>;
  carPoolSize: number;
  stats: RenderedChannelStats[];
  windowMarkers: EegMarker[];
  markers: DisplayMarker[];
}

export async function loadEegWindow(opts: LoadEegWindowOptions): Promise<LoadEegWindowResult> {
  const {
    recording: rec,
    allDerivations,
    visibleDerivations: visible,
    analysisMode,
    psdChannelId,
    montage,
    filter,
    demean,
    startSec: winStart,
    windowSec,
    markerSource,
    bidsEvents,
  } = opts;

  // Include off-page selected PSD/STFT channel or all 10-20 mapped electrodes when Topomap is open.
  const activeMap = new Map<string, ChannelDerivation>();
  for (const d of visible) activeMap.set(d.id, d);
  if ((analysisMode === "psd" || analysisMode === "stft") && psdChannelId) {
    const sel = allDerivations.find((d) => d.id === psdChannelId);
    if (sel) activeMap.set(sel.id, sel);
  } else if (analysisMode === "topomap") {
    let added = 0;
    for (const d of allDerivations) {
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
  const carPool = montage === "car" && activeDerivs.length > 0 ? opts.carPoolIndices : [];
  for (const ci of carPool) neededRaw.add(ci);

  // Read bounded context margins on both sides of the viewport when filters are active so
  // zero-phase `filtfilt` traces remain invariant while panning/scrolling!
  const marginSec = filterContextMarginSec(filter);
  const winEnd = winStart + windowSec;
  const readStart = Math.max(0, winStart - marginSec);
  const readEnd = Math.min(rec.durationSec || winEnd + marginSec, winEnd + marginSec);
  const readDur = Math.max(windowSec, readEnd - readStart);

  const win = await rec.readWindow(readStart, readDur, [...neededRaw]);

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
  const applyDemean = demean && filter.highPassHz === 0;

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
    const chain = deriv.isVoltage && deriv.isEegEligible ? buildFilterChain(filter, deriv.sampleRate) : [];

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

  // 3. Collect markers according to explicit Marker Source toggle (`file`, `bids`, `both`).
  const windowMarkers = win.windowMarkers.slice();
  const markers: DisplayMarker[] = [];
  if (markerSource === "file" || markerSource === "both") {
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
  if (markerSource === "bids" || markerSource === "both") {
    markers.push(...filterSortedBidsEvents(bidsEvents, winStart, winEnd));
  }
  markers.sort((a, b) => a.onsetSec - b.onsetSec);

  return {
    segments: processed,
    carPoolSize: carPool.length,
    stats,
    windowMarkers,
    markers,
  };
}
