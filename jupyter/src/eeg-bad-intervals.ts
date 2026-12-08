/**
 * BIDS/MNE BAD_* artifact interval extraction, duration accounting, and post-filter NaN masking.
 */

import type { ParsedBidsEvent } from "./eeg-bids-models.ts";
import type { StftSegmentInput } from "./eeg-spectral.ts";

// ---------------------------------------------------------------------------
// BIDS/MNE BAD_* Artifact Interval Masking (Wave O2)
// ---------------------------------------------------------------------------

export interface BadTimeInterval {
  startSec: number;
  endSec: number;
}

/**
 * Matches BIDS/MNE bad-segment annotations (`BAD`, `BAD_artifact`, `BAD_muscle`, etc., case-insensitive).
 */
export function isBadEventLabel(label: string): boolean {
  return /^bad/i.test(label.trim());
}

/**
 * Extracts and unions half-open `[onset, onset + duration)` bad intervals from events whose
 * label matches `isBadEventLabel` and whose duration is strictly positive (`durationSec > 0`).
 * Optionally clips to `[clipBounds.startSec, clipBounds.endSec]` and merges adjacent/overlapping
 * intervals within `1e-4 s`.
 */
export function extractBadIntervals(
  events: readonly Pick<ParsedBidsEvent, "onsetSec" | "durationSec" | "label">[],
  clipBounds?: { startSec: number; endSec: number },
): BadTimeInterval[] {
  const raw: BadTimeInterval[] = [];
  for (const ev of events) {
    if (!isBadEventLabel(ev.label)) continue;
    if (!Number.isFinite(ev.onsetSec) || !Number.isFinite(ev.durationSec) || ev.durationSec <= 0) continue;
    let s = ev.onsetSec;
    let e = ev.onsetSec + ev.durationSec;
    if (clipBounds) {
      s = Math.max(s, clipBounds.startSec);
      e = Math.min(e, clipBounds.endSec);
    }
    if (e > s) raw.push({ startSec: s, endSec: e });
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: BadTimeInterval[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    if (raw[i].startSec <= prev.endSec + 1e-4) {
      if (raw[i].endSec > prev.endSec) prev.endSec = raw[i].endSec;
    } else {
      merged.push({ ...raw[i] });
    }
  }
  return merged;
}

/** Total union duration (seconds) of merged `BadTimeInterval`s. */
export function computeBadIntervalsDurationSec(intervals: readonly BadTimeInterval[]): number {
  let total = 0;
  for (const iv of intervals) {
    if (Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec) {
      total += iv.endSec - iv.startSec;
    }
  }
  return total;
}

/**
 * MNE-aligned post-filter masking: clones contiguous filtered segments and sets any sample
 * whose timestamp `startSec + idx / fs` falls inside any half-open `[b.startSec, b.endSec)`
 * bad interval to `NaN`, preserving EDF+D gaps and sample indices.
 */
export function maskSegmentsWithBadIntervals(
  segments: readonly StftSegmentInput[],
  fs: number,
  badIntervals: readonly BadTimeInterval[],
): { segments: StftSegmentInput[]; maskedSamples: number } {
  if (!(fs > 0) || badIntervals.length === 0 || segments.length === 0) {
    return { segments: segments.map((s) => ({ startSec: s.startSec, values: s.values.slice() })), maskedSamples: 0 };
  }
  let maskedSamples = 0;
  const out: StftSegmentInput[] = segments.map((seg) => {
    const vals = seg.values.slice();
    const n = vals.length;
    if (n === 0) return { startSec: seg.startSec, values: vals };
    const segEnd = seg.startSec + n / fs;
    for (const bad of badIntervals) {
      if (bad.endSec <= seg.startSec || bad.startSec >= segEnd) continue;
      const i0 = Math.max(0, Math.floor((bad.startSec - seg.startSec) * fs - 1e-9));
      const i1 = Math.min(n, Math.ceil((bad.endSec - seg.startSec) * fs + 1e-9));
      for (let i = i0; i < i1; i++) {
        const t = seg.startSec + i / fs;
        if (t >= bad.startSec - 1e-9 && t < bad.endSec - 1e-12) {
          if (Number.isFinite(vals[i])) maskedSamples++;
          vals[i] = Number.NaN;
        }
      }
    }
    return { startSec: seg.startSec, values: vals };
  });
  return { segments: out, maskedSamples };
}

/** Returns true iff half-open epoch span `[startSec, endSec)` overlaps any `BAD_*` interval. */
export function intervalOverlapsBad(
  startSec: number,
  endSec: number,
  badIntervals: readonly BadTimeInterval[],
): boolean {
  if (!(endSec > startSec) || badIntervals.length === 0) return false;
  for (const b of badIntervals) {
    if (b.startSec < endSec - 1e-9 && b.endSec > startSec + 1e-9) return true;
  }
  return false;
}
