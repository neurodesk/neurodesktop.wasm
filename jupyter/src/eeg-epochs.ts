/**
 * Pure, shared single-channel EEG epoch extraction module (Wave O2).
 *
 * ZERO runtime relative imports so Node 24 tests, `jupyter/src/eeg.ts` (ERP & ERSP),
 * and `jupyter/src/eeg-grand-avg.ts` (Cohort Grand-Average ERP) share a single
 * epoch-extraction pipeline with identical CAR, bipolar, filter-margin, BAD_* rejection,
 * and EDF+D segment-continuity semantics.
 */

import type {
  BadTimeInterval,
  BiquadCoeffs,
  ChannelDerivation,
  EegFilterConfig,
} from "./eeg-dsp.ts";
import type { EegRecording, EegSegment } from "./eeg-parsers.ts";

export interface EpochExtractionDeps {
  voltageScaleToUv: (unit: string) => number | undefined;
  buildFilterChain: (config: EegFilterConfig, fs: number) => BiquadCoeffs[];
  filterContextMarginSec: (config: EegFilterConfig) => number;
  filterContiguousFiniteRuns: (values: Float64Array, chain: BiquadCoeffs[]) => Float64Array;
  intervalOverlapsBad: (startSec: number, endSec: number, badIntervals: readonly BadTimeInterval[]) => boolean;
}

export interface EpochExtractionOptions {
  preSec: number;
  postSec: number;
  /** Optional symmetric extra padding samples (`halfWin` for ERSP) read on both sides of `[preSec, postSec]`. */
  padSamples?: number;
  filter: EegFilterConfig;
  /** Channel indices participating in Common Average Reference (empty if raw/bipolar). */
  carPool?: readonly number[];
  /** Merged half-open `BAD_*` intervals to reject against the full extracted epoch span. */
  badIntervals?: readonly BadTimeInterval[];
  /**
   * When true, also rejects any epoch overlapping positive-duration `BAD_*` annotations
   * embedded in `rec.markers` or in each epoch's decoded `win.windowMarkers` (EDF+C/EDF+D/BDF+/BrainVision),
   * completely independent of the viewer's current scroll viewport.
   */
  excludeEmbeddedBad?: boolean;
  /** Maximum candidate events to process (default 200). */
  maxEpochs?: number;
  /** Optional cap on total raw samples read across all epochs (for Cohort grand-average safety). */
  maxTotalReadSamples?: number;
  isCancelled?: () => boolean;
}

export interface EpochExtractionResult {
  epochs: Float64Array[];
  totalEvents: number;
  skippedBoundary: number;
  rejectedBad: number;
  truncated: boolean;
  sampleCapHit: boolean;
  samplesRead: number;
  cancelled: boolean;
}

function subtractDerivedSegments(
  posSegs: readonly EegSegment[],
  posScale: number,
  negSegs: readonly EegSegment[],
  negScale: number,
): EegSegment[] {
  const out: EegSegment[] = [];
  for (const ps of posSegs) {
    const match = negSegs.find(
      (ns) =>
        Math.abs(ns.startSec - ps.startSec) < 1e-4
        && Math.abs(ns.sampleRate - ps.sampleRate) < 1e-3
        && ns.values.length === ps.values.length,
    );
    if (!match) continue;
    const vals = new Float64Array(ps.values.length);
    for (let i = 0; i < ps.values.length; i++) {
      vals[i] = ps.values[i] * posScale - match.values[i] * negScale;
    }
    out.push({ startSec: ps.startSec, sampleRate: ps.sampleRate, values: vals });
  }
  return out;
}

/**
 * Extracts montage-derived, zero-phase filtered epochs for a single `ChannelDerivation`
 * around each event onset, rejecting epochs overlapping any `BAD_*` interval over their
 * full analysis span `[onset - preSec - padSamples/fs, onset + postSec + padSamples/fs]`.
 *
 * MNE-aligned filtering: zero-phase `filtfilt` runs on contiguous acquisition segments
 * including the filter context margin (`padSec`), and epochs overlapping `BAD_*` are
 * rejected before averaging (peak-to-peak rejection catches any residual edge ringing).
 */
export async function extractChannelEpochs(
  rec: EegRecording,
  deriv: ChannelDerivation,
  events: readonly { onsetSec: number }[],
  opts: EpochExtractionOptions,
  deps: EpochExtractionDeps,
): Promise<EpochExtractionResult> {
  const fs = deriv.sampleRate;
  const maxEpochs = Math.max(1, opts.maxEpochs ?? 200);
  const padSamples = Math.max(0, Math.floor(opts.padSamples ?? 0));
  const nPre = Math.max(0, Math.round(opts.preSec * fs));
  const nPost = Math.max(0, Math.round(opts.postSec * fs));
  const nSamples = nPre + nPost + 1 + 2 * padSamples;
  const padExtraSec = fs > 0 ? padSamples / fs : 0;
  const fullPreSec = opts.preSec + padExtraSec;
  const fullPostSec = opts.postSec + padExtraSec;

  const sorted = [...events].sort((a, b) => a.onsetSec - b.onsetSec);
  const truncated = sorted.length > maxEpochs;
  const candidates = sorted.slice(0, maxEpochs);

  const carPool = opts.carPool ?? [];
  const isBadLabel = (label: string): boolean => /^bad/i.test(label.trim());
  const badIntervals: BadTimeInterval[] = [...(opts.badIntervals ?? [])];
  if (opts.excludeEmbeddedBad && rec.markers.length > 0) {
    for (const m of rec.markers) {
      const dur = Math.max(0, m.durationSec ?? 0);
      if (dur > 0 && isBadLabel(m.label)) {
        badIntervals.push({ startSec: m.onsetSec, endSec: m.onsetSec + dur });
      }
    }
  }
  const neededRaw = new Set<number>([deriv.posIdx]);
  if (deriv.negIdx !== undefined) neededRaw.add(deriv.negIdx);
  for (const ci of carPool) neededRaw.add(ci);
  const neededArr = [...neededRaw];

  const padSec = deps.filterContextMarginSec(opts.filter);
  const chain = deps.buildFilterChain(opts.filter, fs);
  const posScale = deps.voltageScaleToUv(rec.channels[deriv.posIdx]?.unit ?? "uV") ?? 1;
  const negScale = deriv.negIdx !== undefined
    ? (deps.voltageScaleToUv(rec.channels[deriv.negIdx]?.unit ?? "uV") ?? 1)
    : 1;

  const epochs: Float64Array[] = [];
  let skippedBoundary = 0;
  let rejectedBad = 0;
  let samplesRead = 0;
  let sampleCapHit = false;

  for (const ev of candidates) {
    if (opts.isCancelled?.()) {
      return {
        epochs,
        totalEvents: sorted.length,
        skippedBoundary,
        rejectedBad,
        truncated,
        sampleCapHit,
        samplesRead,
        cancelled: true,
      };
    }

    const epStart = ev.onsetSec - fullPreSec;
    const epEnd = ev.onsetSec + fullPostSec;
    if (epStart < -1e-6 || (rec.durationSec > 0 && epEnd > rec.durationSec + 1e-6)) {
      skippedBoundary++;
      continue;
    }
    // Include the final retained sample at `epStart + (nSamples - 1) / fs` by checking the
    // half-open sample span `[epStart, epStart + nSamples / fs)`.
    const epSampleSpanEnd = fs > 0 ? epStart + nSamples / fs : epEnd;
    if (badIntervals.length > 0 && deps.intervalOverlapsBad(epStart, epSampleSpanEnd, badIntervals)) {
      rejectedBad++;
      continue;
    }

    const rStart = Math.max(0, epStart - padSec);
    const rEnd = Math.min(rec.durationSec || epEnd + padSec, epEnd + padSec);
    const rDur = Math.max(fullPreSec + fullPostSec + 2 / Math.max(1, fs), rEnd - rStart);
    const estRead = Math.ceil(rDur * fs) * neededArr.length;
    if (opts.maxTotalReadSamples !== undefined && samplesRead + estRead > opts.maxTotalReadSamples) {
      sampleCapHit = true;
      break;
    }

    let win;
    try {
      win = await rec.readWindow(rStart, rDur, neededArr);
    } catch {
      skippedBoundary++;
      continue;
    }
    samplesRead += estRead;

    if (opts.isCancelled?.()) {
      return {
        epochs,
        totalEvents: sorted.length,
        skippedBoundary,
        rejectedBad,
        truncated,
        sampleCapHit,
        samplesRead,
        cancelled: true,
      };
    }

    if (opts.excludeEmbeddedBad && win.windowMarkers.length > 0) {
      const winBad: BadTimeInterval[] = [];
      for (const m of win.windowMarkers) {
        const dur = Math.max(0, m.durationSec ?? 0);
        if (dur > 0 && isBadLabel(m.label)) {
          winBad.push({ startSec: m.onsetSec, endSec: m.onsetSec + dur });
        }
      }
      if (winBad.length > 0 && deps.intervalOverlapsBad(epStart, epSampleSpanEnd, winBad)) {
        rejectedBad++;
        continue;
      }
    }

    const carSegsByKey = new Map<string, { sum: Float64Array; count: number }>();
    if (carPool.length >= 2 && deriv.negIdx === undefined) {
      for (const ci of carPool) {
        const sc = deps.voltageScaleToUv(rec.channels[ci]?.unit ?? "uV") ?? 1;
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

    const posSegs = win.segments.get(deriv.posIdx) ?? [];
    let rawDerived: EegSegment[];
    if (deriv.negIdx !== undefined) {
      rawDerived = subtractDerivedSegments(posSegs, posScale, win.segments.get(deriv.negIdx) ?? [], negScale);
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

    let matchedEpoch: Float64Array | undefined;
    for (const seg of rawDerived) {
      if (Math.abs(seg.sampleRate - fs) > 1e-3 || seg.values.length < nSamples) continue;
      const filtered = chain.length > 0 ? deps.filterContiguousFiniteRuns(seg.values, chain) : seg.values;
      const off = Math.round((epStart - seg.startSec) * fs);
      if (off >= 0 && off + nSamples <= filtered.length) {
        matchedEpoch = filtered.subarray(off, off + nSamples).slice();
        break;
      }
    }
    if (!matchedEpoch) {
      skippedBoundary++;
      continue;
    }
    epochs.push(matchedEpoch);
  }

  return {
    epochs,
    totalEvents: sorted.length,
    skippedBoundary,
    rejectedBad,
    truncated: truncated || sampleCapHit,
    sampleCapHit,
    samplesRead,
    cancelled: false,
  };
}
