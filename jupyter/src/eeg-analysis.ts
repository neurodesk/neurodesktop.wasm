/**
 * Pure & recording-backed EEG signal window helpers, CAR/topomap channel selection,
 * joint multi-channel ERP extraction, ERP scalp slice builder, and CSV export payload
 * construction extracted from EegViewerWidget.
 */

import type { ParsedBidsEvent } from "./eeg-bids-models.ts";
import {
  buildFilterChain,
  chooseErspNperseg,
  computeErpAverage,
  computeErpTopomapGrid,
  computeErsp,
  computeJointMultiChannelErp,
  ELECTRODE_2D_COORDS,
  extractBadIntervals,
  filterContiguousFiniteRuns,
  filterContextMarginSec,
  formatErpCsv,
  formatErspCsv,
  formatWelchPsdCsv,
  intervalOverlapsBad,
  isBadEventLabel,
  MAX_ERP_EPOCHS,
  parseElectrodeLabel,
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
  type WelchPsdResult,
} from "./eeg-dsp.ts";
import { extractChannelEpochs } from "./eeg-epochs.ts";
import type { EegRecording, EegSegment } from "./eeg-parsers.ts";
import type { DisplayMarker } from "./eeg-render.ts";
import type { AnalysisDrawerMode, MarkerSourceMode } from "./eeg-viewer-dom.ts";

/** Crops a segment's samples strictly to `[winStart, winEnd]` without losing sample timing. */
export function cropSegmentToWindow(seg: EegSegment, winStart: number, winEnd: number): EegSegment | undefined {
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
export function subtractSegments(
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
export function filterSortedBidsEvents(events: ParsedBidsEvent[], winStart: number, winEnd: number): DisplayMarker[] {
  if (!events.length) return [];
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].onsetSec <= winEnd) lo = mid + 1;
    else hi = mid;
  }
  const upper = lo;
  lo = 0;
  hi = upper;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].onsetSec < winStart - 600) lo = mid + 1;
    else hi = mid;
  }
  const startIdx = lo;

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

/**
 * Selects the exact voltage-compatible, sample-rate-aligned, GOOD EEG-eligible channel pool
 * for Common Average Reference (returns empty when fewer than 2 channels qualify).
 */
export function computeCarPoolIndices(
  rec: EegRecording,
  isChannelBad: (label: string | undefined) => boolean,
): number[] {
  const refCh = rec.channels.find((c) => c.isEegEligible && !isChannelBad(c.label));
  if (!refCh) return [];
  const refScale = voltageScaleToUv(refCh.unit);
  const refUnit = refCh.unit.trim().toLowerCase().replace(/μ/g, "µ");
  const refSr = refCh.sampleRate;
  const pool = rec.channels
    .filter((c) => {
      if (!c.isEegEligible || isChannelBad(c.label) || Math.abs(c.sampleRate - refSr) >= 1e-3) return false;
      if (refScale !== undefined) return voltageScaleToUv(c.unit) !== undefined;
      return c.unit.trim().toLowerCase().replace(/μ/g, "µ") === refUnit;
    })
    .map((c) => c.index);
  return pool.length >= 2 ? pool : [];
}

export interface MappedTopoChannel {
  index: number;
  label: string;
  sampleRate: number;
  unit: string;
}

export function collectGoodMappedTopoChannels(
  rec: EegRecording,
  derivations: readonly ChannelDerivation[],
  selectedChannelId: string,
  isChannelBad: (label: string | undefined) => boolean,
): MappedTopoChannel[] {
  const out: MappedTopoChannel[] = [];
  const seenCanonical = new Set<string>();
  const refSr =
    derivations.find((d) => d.id === selectedChannelId)?.sampleRate ??
    rec.channels.find((c) => c.isEegEligible && !isChannelBad(c.label))?.sampleRate;
  for (const c of rec.channels) {
    if (!c.isEegEligible || isChannelBad(c.label)) continue;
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

export function collectStimulusEvents(
  rec: EegRecording,
  bidsEvents: readonly ParsedBidsEvent[],
  markerSource: MarkerSourceMode,
  trialType: string,
): { onsetSec: number; label: string }[] {
  const allEvents: { onsetSec: number; label: string }[] = [];
  if (markerSource === "bids" || markerSource === "both") {
    for (const ev of bidsEvents) {
      if (isBadEventLabel(ev.label)) continue;
      if (!trialType || ev.label === trialType) {
        allEvents.push({ onsetSec: ev.onsetSec, label: ev.label });
      }
    }
  }
  if (markerSource === "file" || markerSource === "both") {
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

const EPOCH_EXTRACTION_DEPS = {
  voltageScaleToUv,
  buildFilterChain,
  filterContextMarginSec,
  filterContiguousFiniteRuns,
  intervalOverlapsBad,
};

export async function computeConditionErpFromRecording(opts: {
  rec: EegRecording;
  deriv: ChannelDerivation;
  allEvents: readonly { onsetSec: number; label: string }[];
  filter: EegFilterConfig;
  carPool: readonly number[];
  badIntervals: readonly BadTimeInterval[];
  excludeBadSegments: boolean;
  rejectPeakToPeakUv: number;
  isCancelled: () => boolean;
}): Promise<ErpResult | undefined> {
  const fs = opts.deriv.sampleRate;
  const preSec = 0.2;
  const postSec = 0.8;
  const ext = await extractChannelEpochs(
    opts.rec,
    opts.deriv,
    opts.allEvents,
    {
      preSec,
      postSec,
      filter: opts.filter,
      carPool: opts.carPool,
      badIntervals: opts.badIntervals,
      excludeEmbeddedBad: opts.excludeBadSegments,
      maxEpochs: MAX_ERP_EPOCHS,
      isCancelled: opts.isCancelled,
    },
    EPOCH_EXTRACTION_DEPS,
  );
  if (ext.cancelled || opts.isCancelled()) return undefined;
  return computeErpAverage(
    ext.epochs,
    { fs, preSec, postSec, rejectPeakToPeakUv: opts.rejectPeakToPeakUv },
    {
      totalEvents: ext.totalEvents,
      skippedBoundary: ext.skippedBoundary,
      rejectedBad: ext.rejectedBad,
      truncated: ext.truncated,
    },
  );
}

export async function computeConditionErspFromRecording(opts: {
  rec: EegRecording;
  deriv: ChannelDerivation;
  allEvents: readonly { onsetSec: number; label: string }[];
  filter: EegFilterConfig;
  carPool: readonly number[];
  badIntervals: readonly BadTimeInterval[];
  excludeBadSegments: boolean;
  rejectPeakToPeakUv: number;
  isCancelled: () => boolean;
}): Promise<ErspResult | undefined> {
  const fs = opts.deriv.sampleRate;
  const preSec = 0.6;
  const postSec = 1.0;
  const baseStartSec = -preSec;
  const baseEndSec = -0.05;
  const nperseg = chooseErspNperseg(fs, undefined, Math.max(0, baseEndSec - baseStartSec));
  const padSamples = nperseg >> 1;
  const ext = await extractChannelEpochs(
    opts.rec,
    opts.deriv,
    opts.allEvents,
    {
      preSec,
      postSec,
      padSamples,
      filter: opts.filter,
      carPool: opts.carPool,
      badIntervals: opts.badIntervals,
      excludeEmbeddedBad: opts.excludeBadSegments,
      maxEpochs: MAX_ERP_EPOCHS,
      isCancelled: opts.isCancelled,
    },
    EPOCH_EXTRACTION_DEPS,
  );
  if (ext.cancelled || opts.isCancelled()) return undefined;
  return computeErsp(
    ext.epochs,
    {
      fs,
      preSec,
      postSec,
      baselineStartSec: baseStartSec,
      baselineEndSec: baseEndSec,
      padSamples,
      nperseg,
      rejectPeakToPeakUv: opts.rejectPeakToPeakUv,
      maxFreqHz: 45,
    },
    {
      totalEvents: ext.totalEvents,
      skippedBoundary: ext.skippedBoundary,
      rejectedBad: ext.rejectedBad,
      truncated: ext.truncated,
    },
  );
}

export async function extractJointMultiChannelErp(opts: {
  rec: EegRecording;
  topoChannels: readonly MappedTopoChannel[];
  allEvents: readonly { onsetSec: number; label: string }[];
  filter: EegFilterConfig;
  carPool: readonly number[];
  badIntervals: readonly BadTimeInterval[];
  excludeBadSegments: boolean;
  rejectPeakToPeakUv: number;
  isCancelled: () => boolean;
}): Promise<JointMultiChannelErpResult | undefined> {
  const {
    rec,
    topoChannels,
    allEvents,
    filter,
    carPool,
    badIntervals,
    excludeBadSegments,
    rejectPeakToPeakUv,
    isCancelled,
  } = opts;
  const fs = topoChannels[0]?.sampleRate ?? 0;
  const preSec = 0.2;
  const postSec = 0.8;
  const nPre = Math.round(preSec * fs);
  const nPost = Math.round(postSec * fs);
  const nSamples = nPre + nPost + 1;

  const truncated = allEvents.length > MAX_ERP_EPOCHS;
  const candidateEvents = allEvents.slice(0, MAX_ERP_EPOCHS);
  const carPoolSet = new Set(carPool);
  const neededRaw = new Set<number>();
  for (const ch of topoChannels) neededRaw.add(ch.index);
  for (const ci of carPool) neededRaw.add(ci);
  const neededArr = [...neededRaw];

  const padSec = filterContextMarginSec(filter);
  const chain = buildFilterChain(filter, fs);
  const perChannelEpochs: (Float64Array | undefined)[][] = topoChannels.map(() => []);
  let skippedBoundary = 0;
  let rejectedBad = 0;

  for (const ev of candidateEvents) {
    if (isCancelled()) return undefined;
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
    if (isCancelled()) return undefined;

    if (excludeBadSegments && win.windowMarkers.length > 0) {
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

  if (isCancelled()) return undefined;
  return computeJointMultiChannelErp(
    topoChannels.map((ch, idx) => ({ label: ch.label, epochs: perChannelEpochs[idx] })),
    { fs, preSec, postSec, rejectPeakToPeakUv },
    { totalEvents: allEvents.length, skippedBoundary, rejectedBad, truncated },
  );
}

export function buildErpTopomapSlice(opts: {
  jointA: JointMultiChannelErpResult;
  jointB?: JointMultiChannelErpResult;
  erpA?: ErpResult;
  erpB?: ErpResult;
  erpDiff?: ErpDifferenceResult;
  montage: EegMontageMode;
  trialTypeA: string;
  trialTypeB: string;
  requestedSource: "a" | "b" | "diff";
  requestedLatencyMs: number;
  userPinnedLatency: boolean;
}): {
  snappedLatencyMs: number;
  minMs?: number;
  maxMs?: number;
  topomap: ErpTopomapGridResult;
} {
  const { jointA, jointB, erpA, erpB, erpDiff, montage, trialTypeA, trialTypeB } = opts;
  const source = jointB ? opts.requestedSource : "a";
  let targetLatencyMs = opts.requestedLatencyMs;
  if (!opts.userPinnedLatency) {
    targetLatencyMs =
      source === "diff" && erpDiff?.available
        ? erpDiff.peakLatencyMs
        : source === "b" && erpB?.available
          ? erpB.peakLatencyMs
          : erpA?.available
            ? erpA.peakLatencyMs
            : 0;
  }

  const times = jointA.timesMs;
  if (times.length < 2) {
    return {
      snappedLatencyMs: targetLatencyMs,
      topomap: computeErpTopomapGrid([], montage, {
        latencyMs: targetLatencyMs,
        conditionLabel: trialTypeA || "all",
        acceptedEpochs: 0,
        rejectedArtifact: jointA.rejectedArtifact,
        skippedBoundary: jointA.skippedBoundary,
      }),
    };
  }

  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < times.length; i++) {
    const d = Math.abs(times[i] - targetLatencyMs);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  const snappedMs = times[bestIdx];
  const samples: { label: string; amplitudeUv: number }[] = [];
  let topomap: ErpTopomapGridResult;

  if (source === "diff" && jointA.available && jointB?.available && jointB.timesMs.length === times.length) {
    for (const [label, meanA] of jointA.channelMeansUv.entries()) {
      const meanB = jointB.channelMeansUv.get(label);
      if (meanB) samples.push({ label, amplitudeUv: meanA[bestIdx] - meanB[bestIdx] });
    }
    topomap = computeErpTopomapGrid(samples, montage, {
      latencyMs: snappedMs,
      conditionLabel: `${trialTypeA} − ${trialTypeB}`,
      acceptedEpochs: Math.min(jointA.acceptedEpochs, jointB.acceptedEpochs),
      rejectedArtifact: jointA.rejectedArtifact + jointB.rejectedArtifact,
      skippedBoundary: jointA.skippedBoundary + jointB.skippedBoundary,
    }, 48);
  } else if (source === "b" && jointB?.available) {
    for (const [label, meanB] of jointB.channelMeansUv.entries()) {
      samples.push({ label, amplitudeUv: meanB[bestIdx] });
    }
    topomap = computeErpTopomapGrid(samples, montage, {
      latencyMs: snappedMs,
      conditionLabel: trialTypeB,
      acceptedEpochs: jointB.acceptedEpochs,
      rejectedArtifact: jointB.rejectedArtifact,
      skippedBoundary: jointB.skippedBoundary,
    }, 48);
  } else if (jointA.available) {
    for (const [label, meanA] of jointA.channelMeansUv.entries()) {
      samples.push({ label, amplitudeUv: meanA[bestIdx] });
    }
    topomap = computeErpTopomapGrid(samples, montage, {
      latencyMs: snappedMs,
      conditionLabel: trialTypeA || "all",
      acceptedEpochs: jointA.acceptedEpochs,
      rejectedArtifact: jointA.rejectedArtifact,
      skippedBoundary: jointA.skippedBoundary,
    }, 48);
  } else {
    topomap = {
      available: false,
      reason: jointA.reason ?? "No jointly accepted ERP epochs available for scalp topomap.",
      gridSize: 48,
      valuesUv: new Float64Array(0),
      maxAbsUv: 1,
      latencyMs: snappedMs,
      conditionLabel: trialTypeA || "all",
      acceptedEpochs: 0,
      rejectedArtifact: jointA.rejectedArtifact,
      skippedBoundary: jointA.skippedBoundary,
      electrodes: [],
      montage,
    };
  }

  return {
    snappedLatencyMs: snappedMs,
    minMs: Math.round(times[0]),
    maxMs: Math.round(times[times.length - 1]),
    topomap,
  };
}

export function buildAnalysisCsvPayload(opts: {
  mode: AnalysisDrawerMode;
  lastPsd?: WelchPsdResult;
  lastPsdMeta?: { channelLabel: string };
  lastErp?: ErpResult;
  lastErpB?: ErpResult;
  lastErpDiff?: ErpDifferenceResult;
  lastErpMeta?: { channelLabel: string; conditionALabel: string; conditionBLabel?: string };
  lastErsp?: ErspResult;
  lastErspMeta?: { channelLabel: string; conditionLabel: string };
}): { csv: string; filename: string } | undefined {
  if (opts.mode === "psd" && opts.lastPsd && !opts.lastPsd.insufficientData) {
    const chLabel = opts.lastPsdMeta?.channelLabel || "EEG";
    return {
      csv: formatWelchPsdCsv(opts.lastPsd, { channelLabel: chLabel }),
      filename: `psd_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`,
    };
  }
  if (opts.mode === "erp" && opts.lastErp && opts.lastErp.available) {
    const chLabel = opts.lastErpMeta?.channelLabel || "EEG";
    return {
      csv: formatErpCsv(opts.lastErp, {
        channelLabel: chLabel,
        conditionALabel: opts.lastErpMeta?.conditionALabel || "All events",
        erpB: opts.lastErpB,
        conditionBLabel: opts.lastErpMeta?.conditionBLabel,
        diff: opts.lastErpDiff,
      }),
      filename: `erp_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`,
    };
  }
  if (opts.mode === "ersp" && opts.lastErsp && opts.lastErsp.available) {
    const chLabel = opts.lastErspMeta?.channelLabel || "EEG";
    return {
      csv: formatErspCsv(opts.lastErsp, {
        channelLabel: chLabel,
        conditionLabel: opts.lastErspMeta?.conditionLabel || "All events",
      }),
      filename: `ersp_${chLabel.replace(/[^A-Za-z0-9._-]+/g, "_")}.csv`,
    };
  }
  return undefined;
}
