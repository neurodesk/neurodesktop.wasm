/**
 * Pure, zero-VM BIDS EEG Cohort Grand-Average ERP engine (Wave O2).
 *
 * ZERO runtime relative imports so Node 24 tests AND lazy `nd-cohort` extension chunks
 * share identical equal-subject-weighted aggregation, `ddof=0` SEM, strict sampling-rate /
 * sample-count parity (never silently resampling), SVG rendering, and RFC-4180 CSV export.
 */

import type {
  BadTimeInterval,
  ChannelDerivation,
  EegFilterConfig,
  ErpOptions,
  ErpResult,
  ParsedBidsEvent,
} from "./eeg-dsp.ts";
import type { EpochExtractionDeps, EpochExtractionOptions, EpochExtractionResult } from "./eeg-epochs.ts";
import type { EegRecording } from "./eeg-parsers.ts";

export const MAX_GRAND_AVG_SUBJECTS = 32;
export const MAX_GRAND_AVG_TOTAL_SAMPLES = 20_000_000;
export const MAX_GRAND_AVG_EVENTS_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MIN_EPOCHS_PER_SUBJECT = 2;

export interface GrandAverageSubjectInput {
  participantId: string;
  runs: {
    scanPath: string;
    eventsPath?: string;
  }[];
}

export interface GrandAverageSubjectRow {
  participantId: string;
  included: boolean;
  reason: string;
  runsUsed: number;
  acceptedEpochs: number;
  rejectedBad: number;
  rejectedArtifact: number;
  fs: number;
  /** Exact zero-time sample index (`nPre`) carried from extracted epochs so rounding never shifts t=0. */
  nPre?: number;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
  meanUv?: Float64Array;
}

export interface GrandAverageErpResult {
  available: boolean;
  reason?: string;
  eventLabel: string;
  channelLabel: string;
  fs: number;
  preSec: number;
  postSec: number;
  /** Explicitly `ddof = 0` (`sqrt(var_pop / N_subjects)`), matching Cohort & CPython. */
  semDdof: 0;
  timesMs: Float64Array;
  grandMeanUv: Float64Array;
  grandSemUv: Float64Array;
  peakLatencyMs: number;
  peakAmplitudeUv: number;
  includedSubjects: number;
  totalSubjects: number;
  totalAcceptedEpochs: number;
  subjects: GrandAverageSubjectRow[];
  warnings: string[];
}

export interface GrandAverageFs {
  read(path: string): Promise<Uint8Array>;
  stat(path: string): Promise<{ size: number }>;
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
}

export interface GrandAverageDeps extends EpochExtractionDeps {
  openRecording: (fs: GrandAverageFs, path: string, size: number) => Promise<EegRecording>;
  parseBidsEventsTsv: (text: string) => { events: ParsedBidsEvent[]; truncated: boolean };
  extractBadIntervals: (
    events: readonly Pick<ParsedBidsEvent, "onsetSec" | "durationSec" | "label">[],
    clipBounds?: { startSec: number; endSec: number },
  ) => BadTimeInterval[];
  isBadEventLabel: (label: string) => boolean;
  parseElectrodeLabel?: (label: string) => string | undefined;
  extractChannelEpochs: (
    rec: EegRecording,
    deriv: ChannelDerivation,
    events: readonly { onsetSec: number }[],
    opts: EpochExtractionOptions,
    deps: EpochExtractionDeps,
  ) => Promise<EpochExtractionResult>;
  computeErpAverage: (
    epochs: readonly Float64Array[],
    opts: ErpOptions,
    counts?: { totalEvents?: number; skippedBoundary?: number; rejectedBad?: number; truncated?: boolean },
  ) => ErpResult;
}

/**
 * Pure statistical aggregation of per-subject ERP waveforms:
 * - Requires identical `fs` and sample count across included subjects (never resamples).
 * - Equal subject weight regardless of trial count per subject.
 * - Across-subject SEM uses `ddof = 0`: `sqrt(var_pop / N_subjects)` (explicitly documented).
 */
export function aggregateSubjectErps(
  subjects: readonly GrandAverageSubjectRow[],
  meta: { eventLabel: string; channelLabel: string; preSec: number; postSec: number },
): GrandAverageErpResult {
  const warnings: string[] = [];
  const candidates = subjects.filter((s) => s.included && s.meanUv && s.meanUv.length > 0 && s.fs > 0);
  if (candidates.length === 0) {
    return {
      available: false,
      reason: "No subjects met channel, sampling-rate, and minimum-epoch requirements for grand-average ERP.",
      eventLabel: meta.eventLabel,
      channelLabel: meta.channelLabel,
      fs: 0,
      preSec: meta.preSec,
      postSec: meta.postSec,
      semDdof: 0,
      timesMs: new Float64Array(0),
      grandMeanUv: new Float64Array(0),
      grandSemUv: new Float64Array(0),
      peakLatencyMs: 0,
      peakAmplitudeUv: 0,
      includedSubjects: 0,
      totalSubjects: subjects.length,
      totalAcceptedEpochs: 0,
      subjects: subjects.map((s) => ({ ...s })),
      warnings,
    };
  }

  // Pick modal (most common) (fs, length, nPre) grid across valid subjects so outliers don't hijack the grid.
  const resolveRowNPre = (row: GrandAverageSubjectRow): number =>
    row.nPre !== undefined && Number.isInteger(row.nPre) && row.nPre >= 0
      ? row.nPre
      : Math.max(0, Math.round(meta.preSec * row.fs));
  const gridCounts = new Map<string, { fs: number; len: number; nPre: number; count: number }>();
  for (const c of candidates) {
    const cNPre = resolveRowNPre(c);
    const key = `${c.fs.toFixed(4)}:${c.meanUv!.length}:${cNPre}`;
    const cur = gridCounts.get(key) ?? { fs: c.fs, len: c.meanUv!.length, nPre: cNPre, count: 0 };
    cur.count++;
    gridCounts.set(key, cur);
  }
  const bestGrid = [...gridCounts.values()].sort(
    (a, b) => b.count - a.count || b.fs - a.fs || a.len - b.len || a.nPre - b.nPre,
  )[0];
  const refFs = bestGrid.fs;
  const nSamples = bestGrid.len;
  const nPre = bestGrid.nPre;

  const updatedRows: GrandAverageSubjectRow[] = subjects.map((s) => ({ ...s }));
  const matched: GrandAverageSubjectRow[] = [];
  for (const row of updatedRows) {
    if (!row.included || !row.meanUv) continue;
    const rowNPre = resolveRowNPre(row);
    if (Math.abs(row.fs - refFs) > 1e-3 || row.meanUv.length !== nSamples || rowNPre !== nPre) {
      row.included = false;
      row.reason = `Excluded: sampling grid (${row.fs} Hz, ${row.meanUv.length} samples, nPre=${rowNPre}) disagrees with cohort modal grid (${refFs} Hz, ${nSamples} samples, nPre=${nPre}); resampling disabled.`;
      warnings.push(`${row.participantId}: ${row.reason}`);
      continue;
    }
    matched.push(row);
  }

  const nSub = matched.length;
  const timesMs = new Float64Array(nSamples);
  const grandMeanUv = new Float64Array(nSamples);
  const grandSemUv = new Float64Array(nSamples);

  for (let k = 0; k < nSamples; k++) {
    timesMs[k] = ((k - nPre) / refFs) * 1000;
    let sum = 0;
    for (const s of matched) sum += s.meanUv![k];
    const mean = sum / nSub;
    grandMeanUv[k] = mean;
    let sq = 0;
    for (const s of matched) {
      const d = s.meanUv![k] - mean;
      sq += d * d;
    }
    grandSemUv[k] = nSub > 1 ? Math.sqrt((sq / nSub) / nSub) : 0;
  }

  let peakIdx = Math.min(nPre, nSamples - 1);
  let peakAbs = -1;
  for (let k = Math.min(nPre, nSamples - 1); k < nSamples; k++) {
    const a = Math.abs(grandMeanUv[k]);
    if (a > peakAbs) {
      peakAbs = a;
      peakIdx = k;
    }
  }

  let totalAcceptedEpochs = 0;
  for (const s of matched) totalAcceptedEpochs += s.acceptedEpochs;

  return {
    available: true,
    eventLabel: meta.eventLabel,
    channelLabel: meta.channelLabel,
    fs: refFs,
    preSec: meta.preSec,
    postSec: meta.postSec,
    semDdof: 0,
    timesMs,
    grandMeanUv,
    grandSemUv,
    peakLatencyMs: timesMs[peakIdx] ?? 0,
    peakAmplitudeUv: grandMeanUv[peakIdx] ?? 0,
    includedSubjects: nSub,
    totalSubjects: updatedRows.length,
    totalAcceptedEpochs,
    subjects: updatedRows,
    warnings,
  };
}

function matchChannelIndex(
  rec: EegRecording,
  targetLabel: string,
  parseElectrodeLabel?: (label: string) => string | undefined,
): number {
  const norm = targetLabel.trim().toLowerCase();
  const canonicalTarget = parseElectrodeLabel?.(targetLabel)?.toLowerCase();
  // 1. Exact case-insensitive match
  for (let i = 0; i < rec.channels.length; i++) {
    if (rec.channels[i].label.trim().toLowerCase() === norm) return i;
  }
  // 2. Canonical 10-20 alias match (e.g. T3 <-> T7)
  if (canonicalTarget) {
    for (let i = 0; i < rec.channels.length; i++) {
      const c = parseElectrodeLabel?.(rec.channels[i].label)?.toLowerCase();
      if (c && c === canonicalTarget) return i;
    }
  }
  return -1;
}

/**
 * Computes an on-demand BIDS EEG Grand-Average ERP across included Cohort subjects.
 * Averages runs within each subject first, then weights subjects equally.
 */
export async function runCohortGrandAverageErp(
  subjectInputs: readonly GrandAverageSubjectInput[],
  fs: GrandAverageFs,
  deps: GrandAverageDeps,
  opts: {
    eventLabel: string;
    channelLabel: string;
    preSec?: number;
    postSec?: number;
    rejectPeakToPeakUv?: number;
    filter?: EegFilterConfig;
    minEpochsPerSubject?: number;
    maxSubjects?: number;
    maxTotalReadSamples?: number;
    isCancelled?: () => boolean;
    onProgress?: (done: number, total: number, participantId: string) => void;
  },
): Promise<GrandAverageErpResult> {
  const preSec = opts.preSec ?? 0.2;
  const postSec = opts.postSec ?? 0.8;
  const rejectUv = opts.rejectPeakToPeakUv ?? 150;
  const filter: EegFilterConfig = opts.filter ?? { highPassHz: 0.1, lowPassHz: 30, notchHz: 0 };
  const minEpochs = Math.max(1, opts.minEpochsPerSubject ?? DEFAULT_MIN_EPOCHS_PER_SUBJECT);
  const maxSubjects = Math.max(1, Math.min(MAX_GRAND_AVG_SUBJECTS, opts.maxSubjects ?? MAX_GRAND_AVG_SUBJECTS));
  const maxTotalSamples = Math.max(100_000, opts.maxTotalReadSamples ?? MAX_GRAND_AVG_TOTAL_SAMPLES);
  const decoder = new TextDecoder("utf-8");

  const warnings: string[] = [];
  const bounded = subjectInputs.slice(0, maxSubjects);
  if (subjectInputs.length > maxSubjects) {
    warnings.push(`Grand-average ERP capped at ${maxSubjects} subjects (${subjectInputs.length} available).`);
  }

  let totalSamplesRead = 0;
  const rows: GrandAverageSubjectRow[] = [];

  for (let idx = 0; idx < bounded.length; idx++) {
    if (opts.isCancelled?.()) break;
    const sub = bounded[idx];
    opts.onProgress?.(idx + 1, bounded.length, sub.participantId);

    interface RunErpOutcome {
      fs: number;
      len: number;
      nPre: number;
      acceptedEpochs: number;
      rejectedBad: number;
      rejectedArtifact: number;
      erp?: ErpResult;
    }
    const runOutcomes: RunErpOutcome[] = [];
    let lastReason = "No matching channel or events found.";

    for (const run of sub.runs) {
      if (opts.isCancelled?.()) break;
      const remainingSamples = maxTotalSamples - totalSamplesRead;
      if (remainingSamples <= 0) {
        warnings.push(`Grand-average sample cap (${maxTotalSamples} samples) reached at ${sub.participantId}.`);
        lastReason = "Sample budget cap reached.";
        break;
      }

      try {
        const st = await fs.stat(run.scanPath);
        const rec = await deps.openRecording(fs, run.scanPath, st.size);
        const chIdx = matchChannelIndex(rec, opts.channelLabel, deps.parseElectrodeLabel);
        if (chIdx < 0) {
          lastReason = `Channel "${opts.channelLabel}" not found.`;
          continue;
        }
        const ch = rec.channels[chIdx];
        const rawUnit = ch.rawUnit !== undefined ? ch.rawUnit : ch.unit;
        const isVoltage = Boolean(rawUnit.trim()) && deps.voltageScaleToUv(rawUnit) !== undefined;
        if (!isVoltage) {
          lastReason = `Channel "${ch.label}" has non-voltage/unknown unit "${rawUnit || "blank"}".`;
          continue;
        }
        let parsedEvents: ParsedBidsEvent[] = [];
        if (run.eventsPath) {
          try {
            const evBytes = await fs.readRange(run.eventsPath, 0, MAX_GRAND_AVG_EVENTS_BYTES + 1);
            if (evBytes.byteLength > MAX_GRAND_AVG_EVENTS_BYTES) {
              warnings.push(`Skipped oversized events.tsv (> ${Math.round(MAX_GRAND_AVG_EVENTS_BYTES / (1024 * 1024))} MiB): ${run.eventsPath}`);
              lastReason = "events.tsv exceeds 8 MiB safety cap.";
              continue;
            }
            parsedEvents = deps.parseBidsEventsTsv(decoder.decode(evBytes)).events;
          } catch {
            parsedEvents = [];
          }
        }
        // Merge BIDS events.tsv BAD_* intervals with recording-wide embedded markers (EDF+D/BrainVision),
        // and enable per-epoch window BAD_* inspection for EDF+C/BDF+ window annotations.
        const badSources: { onsetSec: number; durationSec: number; label: string }[] = [
          ...parsedEvents,
          ...rec.markers.map((m) => ({ onsetSec: m.onsetSec, durationSec: Math.max(0, m.durationSec ?? 0), label: m.label })),
        ];
        const badIntervals = deps.extractBadIntervals(badSources);
        const targetEvents = parsedEvents.filter(
          (e) => !deps.isBadEventLabel(e.label) && (!opts.eventLabel || e.label === opts.eventLabel),
        );
        if (targetEvents.length === 0) {
          lastReason = `No "${opts.eventLabel}" events found in events.tsv.`;
          continue;
        }

        const deriv: ChannelDerivation = {
          id: `ch-${chIdx}`,
          label: ch.label,
          posIdx: chIdx,
          unit: rawUnit,
          sampleRate: ch.sampleRate,
          isVoltage: true,
          isEegEligible: true,
        };
        const ext = await deps.extractChannelEpochs(
          rec,
          deriv,
          targetEvents,
          {
            preSec,
            postSec,
            filter,
            badIntervals,
            excludeEmbeddedBad: true,
            maxTotalReadSamples: remainingSamples,
            isCancelled: opts.isCancelled,
          },
          deps,
        );
        totalSamplesRead += ext.samplesRead;
        if (ext.cancelled) break;

        const erp = deps.computeErpAverage(
          ext.epochs,
          { fs: ch.sampleRate, preSec, postSec, rejectPeakToPeakUv: rejectUv },
          {
            totalEvents: ext.totalEvents,
            skippedBoundary: ext.skippedBoundary,
            rejectedBad: ext.rejectedBad,
            truncated: ext.truncated,
          },
        );
        const expectedNPre = Math.max(0, Math.round(preSec * ch.sampleRate));
        const expectedLen = expectedNPre + Math.max(0, Math.round(postSec * ch.sampleRate)) + 1;
        runOutcomes.push({
          fs: ch.sampleRate,
          len: erp.available && erp.meanUv.length > 0 ? erp.meanUv.length : expectedLen,
          nPre: erp.available ? erp.nPre : expectedNPre,
          acceptedEpochs: erp.available ? erp.acceptedEpochs : 0,
          rejectedBad: erp.rejectedBad,
          rejectedArtifact: erp.rejectedArtifact,
          erp: erp.available && erp.acceptedEpochs > 0 ? erp : undefined,
        });
        if (!erp.available || erp.acceptedEpochs === 0) {
          lastReason = erp.reason ?? "0 accepted epochs.";
        }
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err);
      }
    }

    // Group ALL processed runs by canonical (fs, epoch length) grid so run ordering NEVER
    // changes eligibility and same-grid runs with 100% BAD/artifact rejections still contribute
    // to reported rejectedBad / rejectedArtifact counts.
    if (runOutcomes.length === 0) {
      rows.push({
        participantId: sub.participantId,
        included: false,
        reason: lastReason,
        runsUsed: 0,
        acceptedEpochs: 0,
        rejectedBad: 0,
        rejectedArtifact: 0,
        fs: 0,
        peakLatencyMs: 0,
        peakAmplitudeUv: 0,
      });
      continue;
    }

    const groups = new Map<string, { fs: number; len: number; nPre: number; runs: RunErpOutcome[] }>();
    for (const r of runOutcomes) {
      const roundedFsMilli = Math.round(r.fs * 1000);
      const canonicalFs = roundedFsMilli / 1000;
      const key = `${roundedFsMilli}:${r.len}:${r.nPre}`;
      let g = groups.get(key);
      if (!g) {
        g = { fs: canonicalFs, len: r.len, nPre: r.nPre, runs: [] };
        groups.set(key, g);
      }
      g.runs.push(r);
    }

    // Deterministic order-invariant winner: most accepted epochs, then most runs with accepted epochs, then lowest fs.
    const rankedGroups = [...groups.values()].sort((a, b) => {
      const accA = a.runs.reduce((s, r) => s + r.acceptedEpochs, 0);
      const accB = b.runs.reduce((s, r) => s + r.acceptedEpochs, 0);
      if (accB !== accA) return accB - accA;
      const usedA = a.runs.filter((r) => r.erp).length;
      const usedB = b.runs.filter((r) => r.erp).length;
      if (usedB !== usedA) return usedB - usedA;
      if (a.fs !== b.fs) return a.fs - b.fs;
      if (a.len !== b.len) return a.len - b.len;
      return a.nPre - b.nPre;
    });

    const winner = rankedGroups[0];
    const validRuns = winner.runs.filter((r): r is RunErpOutcome & { erp: ErpResult } => Boolean(r.erp));
    const compatibleAccepted = winner.runs.reduce((acc, r) => acc + r.acceptedEpochs, 0);
    const compatibleRejectedBad = winner.runs.reduce((acc, r) => acc + r.rejectedBad, 0);
    const compatibleRejectedArt = winner.runs.reduce((acc, r) => acc + r.rejectedArtifact, 0);
    const droppedIncompatible = runOutcomes.length - winner.runs.length;
    if (droppedIncompatible > 0) {
      warnings.push(
        `${sub.participantId}: skipped ${droppedIncompatible} run(s) whose sampling rate/epoch length disagreed with ${winner.fs} Hz.`,
      );
    }

    if (validRuns.length === 0 || compatibleAccepted < minEpochs) {
      rows.push({
        participantId: sub.participantId,
        included: false,
        reason: compatibleAccepted > 0
          ? `Only ${compatibleAccepted} accepted epoch(s) across compatible runs (< minimum ${minEpochs}).`
          : lastReason,
        runsUsed: validRuns.length,
        acceptedEpochs: compatibleAccepted,
        rejectedBad: compatibleRejectedBad,
        rejectedArtifact: compatibleRejectedArt,
        fs: winner.fs,
        peakLatencyMs: 0,
        peakAmplitudeUv: 0,
      });
      continue;
    }

    const baseFs = winner.fs;
    const baseLen = winner.len;
    const subMean = new Float64Array(baseLen);
    for (const r of validRuns) {
      for (let k = 0; k < baseLen; k++) subMean[k] += r.erp.meanUv[k];
    }
    for (let k = 0; k < baseLen; k++) subMean[k] /= validRuns.length;

    const nPre = winner.nPre;
    let peakIdx = Math.min(nPre, baseLen - 1);
    let peakAbs = -1;
    for (let k = Math.min(nPre, baseLen - 1); k < baseLen; k++) {
      const a = Math.abs(subMean[k]);
      if (a > peakAbs) {
        peakAbs = a;
        peakIdx = k;
      }
    }
    const peakLatMs = ((peakIdx - nPre) / baseFs) * 1000;

    rows.push({
      participantId: sub.participantId,
      included: true,
      reason: "Included",
      runsUsed: validRuns.length,
      acceptedEpochs: compatibleAccepted,
      rejectedBad: compatibleRejectedBad,
      rejectedArtifact: compatibleRejectedArt,
      fs: baseFs,
      nPre,
      peakLatencyMs: peakLatMs,
      peakAmplitudeUv: subMean[peakIdx] ?? 0,
      meanUv: subMean,
    });
  }

  const agg = aggregateSubjectErps(rows, {
    eventLabel: opts.eventLabel,
    channelLabel: opts.channelLabel,
    preSec,
    postSec,
  });
  agg.warnings.unshift(...warnings);
  return agg;
}

function escapeXmlText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Renders an inline CSP-safe SVG string of the Cohort Grand-Average ERP
 * (thin per-subject waveforms + shaded ±SEM band + bold grand-average mean + t=0 line).
 */
export function renderGrandAverageErpSvgString(res: GrandAverageErpResult, width = 560, height = 210): string {
  if (!res.available || res.timesMs.length < 2) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"><text x="16" y="32" fill="#888" font-size="12">${escapeXmlText(res.reason ?? "Grand-average ERP unavailable")}</text></svg>`;
  }
  const padL = 48;
  const padR = 16;
  const padT = 22;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const tMin = res.timesMs[0];
  const tMax = res.timesMs[res.timesMs.length - 1];
  const tSpan = Math.max(1e-6, tMax - tMin);

  let yMin = Infinity;
  let yMax = -Infinity;
  for (let i = 0; i < res.grandMeanUv.length; i++) {
    const lo = res.grandMeanUv[i] - res.grandSemUv[i];
    const hi = res.grandMeanUv[i] + res.grandSemUv[i];
    if (lo < yMin) yMin = lo;
    if (hi > yMax) yMax = hi;
  }
  for (const s of res.subjects) {
    if (!s.included || !s.meanUv) continue;
    for (let i = 0; i < s.meanUv.length; i++) {
      if (s.meanUv[i] < yMin) yMin = s.meanUv[i];
      if (s.meanUv[i] > yMax) yMax = s.meanUv[i];
    }
  }
  const yAbs = Math.max(1, Math.max(Math.abs(yMin), Math.abs(yMax)) * 1.12);
  const toX = (ms: number) => padL + ((ms - tMin) / tSpan) * plotW;
  const toY = (uv: number) => padT + ((yAbs - uv) / (2 * yAbs)) * plotH;

  const x0 = toX(0);
  const y0 = toY(0);

  const subPaths: string[] = [];
  for (const s of res.subjects) {
    if (!s.included || !s.meanUv) continue;
    const pts: string[] = [];
    for (let i = 0; i < s.meanUv.length; i++) {
      pts.push(`${toX(res.timesMs[i]).toFixed(1)},${toY(s.meanUv[i]).toFixed(1)}`);
    }
    subPaths.push(`<polyline fill="none" stroke="rgba(148,163,184,0.38)" stroke-width="1" points="${pts.join(" ")}" />`);
  }

  const upper: string[] = [];
  const lower: string[] = [];
  const meanPts: string[] = [];
  for (let i = 0; i < res.timesMs.length; i++) {
    const x = toX(res.timesMs[i]).toFixed(1);
    upper.push(`${x},${toY(res.grandMeanUv[i] + res.grandSemUv[i]).toFixed(1)}`);
    lower.unshift(`${x},${toY(res.grandMeanUv[i] - res.grandSemUv[i]).toFixed(1)}`);
    meanPts.push(`${x},${toY(res.grandMeanUv[i]).toFixed(1)}`);
  }

  const title = `Grand-Average ERP · ${res.channelLabel} · "${res.eventLabel}" · N=${res.includedSubjects} subj (${res.totalAcceptedEpochs} epochs) · Peak ${res.peakAmplitudeUv.toFixed(2)} µV @ ${res.peakLatencyMs.toFixed(0)} ms`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" data-testid="nd-cohort-grand-avg-svg" style="background:#0f172a;border-radius:6px;display:block;">`,
    `<text x="${padL}" y="15" fill="#e2e8f0" font-size="11" font-family="system-ui,sans-serif">${escapeXmlText(title)}</text>`,
    `<line x1="${padL}" y1="${y0.toFixed(1)}" x2="${width - padR}" y2="${y0.toFixed(1)}" stroke="#334155" stroke-width="1" />`,
    `<line x1="${x0.toFixed(1)}" y1="${padT}" x2="${x0.toFixed(1)}" y2="${height - padB}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="3,3" />`,
    ...subPaths,
    `<polygon fill="rgba(56,189,248,0.22)" points="${upper.join(" ")} ${lower.join(" ")}" />`,
    `<polyline fill="none" stroke="#38bdf8" stroke-width="2" points="${meanPts.join(" ")}" />`,
    `<text x="6" y="${padT + 8}" fill="#94a3b8" font-size="10" font-family="monospace">+${yAbs.toFixed(1)}µV</text>`,
    `<text x="6" y="${height - padB}" fill="#94a3b8" font-size="10" font-family="monospace">-${yAbs.toFixed(1)}µV</text>`,
    `<text x="${padL}" y="${height - 8}" fill="#94a3b8" font-size="10" font-family="monospace">${tMin.toFixed(0)} ms</text>`,
    `<text x="${x0.toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="#f59e0b" font-size="10" font-family="monospace">0 ms</text>`,
    `<text x="${width - padR}" y="${height - 8}" text-anchor="end" fill="#94a3b8" font-size="10" font-family="monospace">+${tMax.toFixed(0)} ms</text>`,
    `</svg>`,
  ].join("");
}

function escapeCsvField(raw: string): string {
  const trimmed = raw.replace(/^[\x00-\x20]+/, "");
  const safe = /^[=+\-@\t\r]/.test(trimmed) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Formats the Grand-Average ERP time-series as RFC-4180 CRLF CSV. */
export function formatGrandAverageErpCsv(res: GrandAverageErpResult): string {
  const ch = escapeCsvField(res.channelLabel);
  const ev = escapeCsvField(res.eventLabel);
  const lines = ["channel,event_label,included_subjects,sem_ddof,latency_ms,grand_mean_uv,grand_sem_uv"];
  for (let i = 0; i < res.timesMs.length; i++) {
    const t = Number.isFinite(res.timesMs[i]) ? res.timesMs[i].toFixed(3) : "";
    const m = Number.isFinite(res.grandMeanUv[i]) ? res.grandMeanUv[i].toPrecision(7) : "";
    const s = Number.isFinite(res.grandSemUv[i]) ? res.grandSemUv[i].toPrecision(7) : "";
    lines.push([ch, ev, String(res.includedSubjects), "0", t, m, s].join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
