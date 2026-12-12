/**
 * Zero-VM Multi-Subject BIDS EEG Cohort Spectral / Bandpower Workbench engine (Wave AH Track 1).
 *
 * Discovers `.edf`, `.bdf`, and BrainVision `.vhdr` recordings under a BIDS cohort root
 * (skipping `derivatives/`, hidden folders, symlinks, `code/`, and `sourcedata/`),
 * runs pure-TS Welch PSD + canonical bandpower (Delta 0.5–4, Theta 4–8, Alpha 8–13,
 * Beta 13–30, Gamma 30–45 Hz) + Peak Alpha Frequency, aggregates equal-weight per-subject
 * group summary stats (mean ± sample SD `ddof=1`, min/max, leave-one-out `|z| > 2.5`
 * outlier flags for `n >= 4`), and exports spreadsheet-safe long & wide TSV tables plus
 * a ready-to-run Python group statistics notebook.
 */
import type { NeurodeskBridge } from "./bridge.ts";
import {
  extractSession,
  extractSubject,
  normalizeRel,
  type CohortFsEntry,
} from "./cohort-types.ts";
import { openEegRecording } from "./eeg-parsers.ts";
import {
  computeEegBandPowerFromPsd,
  computeWelchPsd,
  EEG_CANONICAL_BANDS,
  type EegBandName,
} from "./eeg-spectral.ts";
import { escapeSpreadsheetTsvField } from "./qc-report.ts";

export const MAX_BATCH_EEG_SCANS = 200;
export const MAX_BATCH_EEG_CHANNELS = 64;
export const EEG_COHORT_OUTLIER_Z_THRESHOLD = 2.5;

export interface VoltageScaleInfo {
  scale: number;
  isVoltage: boolean;
  assumedUv: boolean;
  powerUnit: string;
}

/** Normalizes declared EDF/BDF/BrainVision channel physical units into microvolts (µV). */
export function resolveVoltageScaleToUv(rawUnit: string | undefined): VoltageScaleInfo {
  const u = (rawUnit ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (u === "") {
    return { scale: 1, isVoltage: true, assumedUv: true, powerUnit: "uV^2" };
  }
  if (u === "uv" || u === "µv" || u === "μv" || u === "microvolt" || u === "microvolts") {
    return { scale: 1, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
  }
  if (u === "mv" || u === "millivolt" || u === "millivolts") {
    return { scale: 1e3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
  }
  if (u === "v" || u === "volt" || u === "volts") {
    return { scale: 1e6, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
  }
  if (u === "nv" || u === "nanovolt" || u === "nanovolts") {
    return { scale: 1e-3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
  }
  return { scale: 1, isVoltage: false, assumedUv: false, powerUnit: `(${rawUnit ?? "native"})^2` };
}

export function isEegRecordingPath(relPath: string): boolean {
  return /\.(?:edf|bdf|vhdr)$/i.test(relPath);
}

export interface CohortEegChannelRow {
  subject: string;
  session: string;
  path: string;
  status: "ok" | "error";
  error?: string;
  channel?: string;
  sampleRateHz?: number;
  unit?: string;
  unitNormalizedToUv?: boolean;
  totalPowerUv2?: number;
  peakAlphaHz?: number | null;
  deltaPowerUv2?: number;
  deltaRelPct?: number;
  thetaPowerUv2?: number;
  thetaRelPct?: number;
  alphaPowerUv2?: number;
  alphaRelPct?: number;
  betaPowerUv2?: number;
  betaRelPct?: number;
  gammaPowerUv2?: number;
  gammaRelPct?: number;
}

export interface CohortEegGroupBandSummary {
  band: EegBandName;
  loHz: number;
  hiHz: number;
  /** Number of distinct participants contributing to this band. */
  subjectCount: number;
  /** Number of distinct scans contributing to this band. */
  scanCount: number;
  meanRelPct: number;
  sdRelPct: number;
  minRelPct: number;
  maxRelPct: number;
  /** Mean absolute power (µV²) across voltage-normalized participants (`NaN` if none). */
  meanPowerUv2: number;
  /** Sample SD (`ddof=1`) of absolute power (µV²) across voltage-normalized participants (`NaN` if none). */
  sdPowerUv2: number;
  outlierSubjects: string[];
}

export interface CohortEegPeakAlphaSummary {
  subjectCount: number;
  scanCount: number;
  meanHz: number;
  sdHz: number;
  minHz: number;
  maxHz: number;
  outlierSubjects: string[];
}

export interface CohortEegBandpowerResult {
  root: string;
  generatedAt: string;
  windowStartSec: number;
  windowDurationSec: number;
  scannedRecordings: number;
  succeededRecordings: number;
  failedRecordings: number;
  truncated: boolean;
  rows: CohortEegChannelRow[];
  groupSummary: CohortEegGroupBandSummary[];
  peakAlphaSummary: CohortEegPeakAlphaSummary;
  warnings: string[];
}

export interface BatchEegBandpowerDeps {
  listDir: (dir: string) => Promise<CohortFsEntry[]>;
  fs?: NeurodeskBridge;
  /** Optional custom recording analyzer seam for deterministic unit testing. */
  analyzeRecording?: (opts: {
    path: string;
    startSec: number;
    durationSec: number;
    channels?: readonly string[];
    maxChannels: number;
  }) => Promise<{
    channels: Array<{
      channel: string;
      sampleRateHz: number;
      unit: string;
      unitNormalizedToUv: boolean;
      totalPowerUv2: number;
      peakAlphaHz: number | null;
      bands: Record<EegBandName, { powerUv2: number; relativePct: number }>;
    }>;
    warnings?: string[];
  }>;
}

export interface BatchEegBandpowerOptions {
  root: string;
  suffixFilter?: string;
  channels?: readonly string[];
  startSec?: number;
  durationSec?: number;
  maxChannels?: number;
  excludeDerivatives?: boolean;
  maxScans?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, currentPath: string) => void;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Batch cohort EEG bandpower cancelled.", "AbortError");
  }
}

async function defaultAnalyzeRecording(
  fs: NeurodeskBridge,
  opts: {
    path: string;
    startSec: number;
    durationSec: number;
    channels?: readonly string[];
    maxChannels: number;
  },
): Promise<{
  channels: Array<{
    channel: string;
    sampleRateHz: number;
    unit: string;
    unitNormalizedToUv: boolean;
    totalPowerUv2: number;
    peakAlphaHz: number | null;
    bands: Record<EegBandName, { powerUv2: number; relativePct: number }>;
  }>;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const rec = await openEegRecording(fs, opts.path);
  if (rec.channels.length === 0) {
    throw new Error(`No signal channels found in ${opts.path}.`);
  }

  let selectedChannels = rec.channels.filter((ch) => ch.isEegEligible);
  if (selectedChannels.length === 0) selectedChannels = [...rec.channels];
  if (opts.channels && opts.channels.length > 0) {
    const wanted = new Set(
      opts.channels
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .map((c) => c.trim().toLowerCase()),
    );
    if (wanted.size > 0) {
      selectedChannels = rec.channels.filter((ch) => wanted.has(ch.label.toLowerCase()));
      if (selectedChannels.length === 0) {
        throw new Error(
          `Requested channel(s) not found in ${opts.path}. Available: ${rec.channels.slice(0, 12).map((c) => c.label).join(", ")}`,
        );
      }
    }
  }
  selectedChannels = selectedChannels.slice(0, opts.maxChannels);

  const startSec = Math.min(opts.startSec, Math.max(0, rec.durationSec - 1));
  const durationSec = Math.min(opts.durationSec, Math.max(1, rec.durationSec - startSec));
  const win = await rec.readWindow(
    startSec,
    durationSec,
    selectedChannels.map((c) => c.index),
  );

  const out: Array<{
    channel: string;
    sampleRateHz: number;
    unit: string;
    unitNormalizedToUv: boolean;
    totalPowerUv2: number;
    peakAlphaHz: number | null;
    bands: Record<EegBandName, { powerUv2: number; relativePct: number }>;
  }> = [];

  for (const ch of selectedChannels) {
    const segs = win.segments.get(ch.index) ?? [];
    const declaredUnit = ch.rawUnit !== undefined ? ch.rawUnit : ch.unit;
    const unitInfo = resolveVoltageScaleToUv(declaredUnit);
    const scaledSegs =
      unitInfo.scale === 1
        ? segs.map((s) => s.values)
        : segs.map((s) => {
            const arr = new Float64Array(s.values.length);
            for (let i = 0; i < s.values.length; i++) {
              arr[i] = s.values[i] * unitInfo.scale;
            }
            return arr;
          });
    const psd = computeWelchPsd(scaledSegs, ch.sampleRate);
    if (psd.insufficientData) {
      warnings.push(`${opts.path} [${ch.label}]: ${psd.reason ?? "insufficient data for Welch PSD"}`);
      continue;
    }
    const bp = computeEegBandPowerFromPsd(psd);
    out.push({
      channel: ch.label,
      sampleRateHz: ch.sampleRate,
      unit: ch.unit || declaredUnit || "uV",
      unitNormalizedToUv: unitInfo.isVoltage,
      totalPowerUv2: bp.totalPowerUv2,
      peakAlphaHz: bp.peakAlphaHz,
      bands: {
        delta: { powerUv2: bp.bands.delta.powerUv2, relativePct: bp.bands.delta.relativePct },
        theta: { powerUv2: bp.bands.theta.powerUv2, relativePct: bp.bands.theta.relativePct },
        alpha: { powerUv2: bp.bands.alpha.powerUv2, relativePct: bp.bands.alpha.relativePct },
        beta: { powerUv2: bp.bands.beta.powerUv2, relativePct: bp.bands.beta.relativePct },
        gamma: { powerUv2: bp.bands.gamma.powerUv2, relativePct: bp.bands.gamma.relativePct },
      },
    });
  }

  return { channels: out, warnings };
}

function computeLeaveOneOutOutliers(
  items: ReadonlyArray<{ subjectKey: string; value: number }>,
): string[] {
  const n = items.length;
  if (n < 4) return [];
  let sum = 0;
  for (const it of items) sum += it.value;
  const outliers: string[] = [];
  for (let idx = 0; idx < n; idx++) {
    const it = items[idx];
    const otherN = n - 1;
    const otherMean = (sum - it.value) / otherN;
    let otherVarSum = 0;
    for (let j = 0; j < n; j++) {
      if (j === idx) continue;
      const d = items[j].value - otherMean;
      otherVarSum += d * d;
    }
    const otherSd = Math.sqrt(otherVarSum / (otherN - 1));
    const denom = otherSd > 0 ? otherSd : Math.abs(otherMean) * 0.05;
    if (denom > 0 && Math.abs(it.value - otherMean) / denom > EEG_COHORT_OUTLIER_Z_THRESHOLD) {
      outliers.push(it.subjectKey);
    }
  }
  return outliers;
}

/**
 * Runs Zero-VM multi-subject BIDS EEG Welch spectral / canonical bandpower analysis across
 * all matching `.edf`/`.bdf`/`.vhdr` recordings under `root`.
 */
export async function runBatchEegBandpower(
  deps: BatchEegBandpowerDeps,
  opts: BatchEegBandpowerOptions,
): Promise<CohortEegBandpowerResult> {
  checkAbort(opts.signal);
  if (!deps.analyzeRecording && !deps.fs) {
    throw new Error("Batch EEG bandpower requires either deps.fs or deps.analyzeRecording.");
  }
  const root = normalizeRel(opts.root);
  const suffixFilter = (opts.suffixFilter ?? "").trim().toLowerCase();
  const excludeDerivatives = opts.excludeDerivatives !== false;
  const maxScans = Math.max(1, Math.min(MAX_BATCH_EEG_SCANS, Math.trunc(opts.maxScans ?? MAX_BATCH_EEG_SCANS)));
  const maxChannels = Math.max(1, Math.min(MAX_BATCH_EEG_CHANNELS, Math.trunc(opts.maxChannels ?? 16)));
  const startSec =
    typeof opts.startSec === "number" && Number.isFinite(opts.startSec) && opts.startSec >= 0 ? opts.startSec : 0;
  const durationSec =
    typeof opts.durationSec === "number" && Number.isFinite(opts.durationSec)
      ? Math.max(1, Math.min(60, opts.durationSec))
      : 10;

  const scanPaths: string[] = [];
  let truncated = false;
  const warnings: string[] = [];

  // Deterministic BFS discovery of candidate EEG recordings
  const queue: string[] = [root];
  const visited = new Set<string>();
  while (queue.length > 0) {
    checkAbort(opts.signal);
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    let entries: CohortFsEntry[];
    try {
      entries = await deps.listDir(dir);
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.symlink || e.name.startsWith(".")) continue;
      const rel = normalizeRel(e.path || (dir ? `${dir}/${e.name}` : e.name));
      if (e.dir) {
        if (excludeDerivatives && e.name === "derivatives") continue;
        if (e.name === "code" || e.name === "sourcedata" || e.name === "node_modules") continue;
        queue.push(rel);
        continue;
      }
      if (!isEegRecordingPath(rel)) continue;
      if (suffixFilter) {
        const base = e.name.toLowerCase();
        if (!base.includes(`_${suffixFilter}.`) && !base.includes(suffixFilter)) continue;
      }
      if (scanPaths.length >= maxScans) {
        truncated = true;
        break;
      }
      scanPaths.push(rel);
    }
    if (truncated) break;
  }

  scanPaths.sort();
  if (truncated) {
    warnings.push(`EEG cohort scan cap reached (${maxScans} recordings); remaining files were skipped.`);
  }
  if (scanPaths.length === 0) {
    warnings.push(
      `No eligible EEG recordings (.edf/.bdf/.vhdr) found under /data/${root || ""}${suffixFilter ? ` matching "${suffixFilter}"` : ""}.`,
    );
  }

  const rows: CohortEegChannelRow[] = [];
  let succeededRecordings = 0;
  let failedRecordings = 0;

  for (let i = 0; i < scanPaths.length; i++) {
    checkAbort(opts.signal);
    const scanPath = scanPaths[i];
    const relFromRoot = root && scanPath.startsWith(`${root}/`) ? scanPath.slice(root.length + 1) : scanPath;
    // Collapse BIDS `sub-*` runs per participant; for non-BIDS layouts use full relFromRoot without extension.
    const subject =
      extractSubject(scanPath) ||
      relFromRoot.replace(/\.(?:edf|bdf|vhdr)$/i, "") ||
      `scan_${i + 1}`;
    const session = extractSession(scanPath) || "";
    opts.onProgress?.(i, scanPaths.length, scanPath);

    try {
      const analyzed = deps.analyzeRecording
        ? await deps.analyzeRecording({
            path: scanPath,
            startSec,
            durationSec,
            channels: opts.channels,
            maxChannels,
          })
        : await defaultAnalyzeRecording(deps.fs!, {
            path: scanPath,
            startSec,
            durationSec,
            channels: opts.channels,
            maxChannels,
          });
      checkAbort(opts.signal);
      if (analyzed.warnings && analyzed.warnings.length > 0) {
        warnings.push(...analyzed.warnings);
      }
      if (analyzed.channels.length === 0) {
        failedRecordings++;
        rows.push({
          subject,
          session,
          path: scanPath,
          status: "error",
          error: "No channels produced a valid Welch PSD window.",
        });
      } else {
        succeededRecordings++;
        for (const ch of analyzed.channels) {
          rows.push({
            subject,
            session,
            path: scanPath,
            status: "ok",
            channel: ch.channel,
            sampleRateHz: ch.sampleRateHz,
            unit: ch.unit,
            unitNormalizedToUv: ch.unitNormalizedToUv,
            totalPowerUv2: ch.totalPowerUv2,
            peakAlphaHz: ch.peakAlphaHz,
            deltaPowerUv2: ch.bands.delta.powerUv2,
            deltaRelPct: ch.bands.delta.relativePct,
            thetaPowerUv2: ch.bands.theta.powerUv2,
            thetaRelPct: ch.bands.theta.relativePct,
            alphaPowerUv2: ch.bands.alpha.powerUv2,
            alphaRelPct: ch.bands.alpha.relativePct,
            betaPowerUv2: ch.bands.beta.powerUv2,
            betaRelPct: ch.bands.beta.relativePct,
            gammaPowerUv2: ch.bands.gamma.powerUv2,
            gammaRelPct: ch.bands.gamma.relativePct,
          });
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      failedRecordings++;
      rows.push({
        subject,
        session,
        path: scanPath,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    opts.onProgress?.(i + 1, scanPaths.length, scanPath);
  }

  // Collapse per-scan (mean across analyzed channels within a scan), then per-subject
  // (mean across repeated runs/sessions per participant) so every distinct subject gets
  // 1 equal-weight observation in group means, sample SD (ddof=1), and leave-one-out outliers.
  type ScanAgg = {
    subject: string;
    relSum: Record<EegBandName, number>;
    relCount: Record<EegBandName, number>;
    uvSum: Record<EegBandName, number>;
    uvCount: Record<EegBandName, number>;
    pafSum: number;
    pafCount: number;
  };
  const byScan = new Map<string, ScanAgg>();
  for (const r of rows) {
    if (r.status !== "ok") continue;
    let agg = byScan.get(r.path);
    if (!agg) {
      agg = {
        subject: r.subject,
        relSum: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        relCount: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        uvSum: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        uvCount: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        pafSum: 0,
        pafCount: 0,
      };
      byScan.set(r.path, agg);
    }
    const bandPairs: Array<[EegBandName, number | undefined, number | undefined]> = [
      ["delta", r.deltaRelPct, r.deltaPowerUv2],
      ["theta", r.thetaRelPct, r.thetaPowerUv2],
      ["alpha", r.alphaRelPct, r.alphaPowerUv2],
      ["beta", r.betaRelPct, r.betaPowerUv2],
      ["gamma", r.gammaRelPct, r.gammaPowerUv2],
    ];
    for (const [b, rel, uv] of bandPairs) {
      if (typeof rel === "number" && Number.isFinite(rel)) {
        agg.relSum[b] += rel;
        agg.relCount[b] += 1;
      }
      if (r.unitNormalizedToUv !== false && typeof uv === "number" && Number.isFinite(uv)) {
        agg.uvSum[b] += uv;
        agg.uvCount[b] += 1;
      }
    }
    if (typeof r.peakAlphaHz === "number" && Number.isFinite(r.peakAlphaHz)) {
      agg.pafSum += r.peakAlphaHz;
      agg.pafCount += 1;
    }
  }

  const groupSummary: CohortEegGroupBandSummary[] = [];
  for (const bandSpec of EEG_CANONICAL_BANDS) {
    const b = bandSpec.name;
    let scanCount = 0;
    const bySub = new Map<string, { relSum: number; relN: number; uvSum: number; uvN: number }>();
    for (const agg of byScan.values()) {
      if (agg.relCount[b] === 0) continue;
      scanCount += 1;
      let sub = bySub.get(agg.subject);
      if (!sub) {
        sub = { relSum: 0, relN: 0, uvSum: 0, uvN: 0 };
        bySub.set(agg.subject, sub);
      }
      sub.relSum += agg.relSum[b] / agg.relCount[b];
      sub.relN += 1;
      if (agg.uvCount[b] > 0) {
        sub.uvSum += agg.uvSum[b] / agg.uvCount[b];
        sub.uvN += 1;
      }
    }
    const relItems = [...bySub.entries()]
      .sort((a, bEntry) => a[0].localeCompare(bEntry[0]))
      .map(([subjectKey, s]) => ({
        subjectKey,
        value: s.relSum / s.relN,
        uvValue: s.uvN > 0 ? s.uvSum / s.uvN : Number.NaN,
      }));
    const n = relItems.length;
    if (n === 0) continue;

    let sumRel = 0;
    let minRel = Number.POSITIVE_INFINITY;
    let maxRel = Number.NEGATIVE_INFINITY;
    const uvVals: number[] = [];
    for (const it of relItems) {
      sumRel += it.value;
      if (it.value < minRel) minRel = it.value;
      if (it.value > maxRel) maxRel = it.value;
      if (Number.isFinite(it.uvValue)) uvVals.push(it.uvValue);
    }
    const meanRelPct = sumRel / n;
    let varRel = 0;
    for (const it of relItems) {
      const d = it.value - meanRelPct;
      varRel += d * d;
    }
    const sdRelPct = n > 1 ? Math.sqrt(varRel / (n - 1)) : 0;

    let meanPowerUv2 = Number.NaN;
    let sdPowerUv2 = Number.NaN;
    if (uvVals.length > 0) {
      meanPowerUv2 = uvVals.reduce((acc, v) => acc + v, 0) / uvVals.length;
      if (uvVals.length > 1) {
        const varUv = uvVals.reduce((acc, v) => acc + (v - meanPowerUv2) ** 2, 0);
        sdPowerUv2 = Math.sqrt(varUv / (uvVals.length - 1));
      } else {
        sdPowerUv2 = 0;
      }
    }

    groupSummary.push({
      band: b,
      loHz: bandSpec.loHz,
      hiHz: bandSpec.hiHz,
      subjectCount: n,
      scanCount,
      meanRelPct,
      sdRelPct,
      minRelPct: minRel,
      maxRelPct: maxRel,
      meanPowerUv2,
      sdPowerUv2,
      outlierSubjects: computeLeaveOneOutOutliers(relItems),
    });
  }

  // Peak Alpha Frequency summary across distinct subjects
  let pafScanCount = 0;
  const pafBySub = new Map<string, { sum: number; n: number }>();
  for (const agg of byScan.values()) {
    if (agg.pafCount === 0) continue;
    pafScanCount += 1;
    let sub = pafBySub.get(agg.subject);
    if (!sub) {
      sub = { sum: 0, n: 0 };
      pafBySub.set(agg.subject, sub);
    }
    sub.sum += agg.pafSum / agg.pafCount;
    sub.n += 1;
  }
  const pafItems = [...pafBySub.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([subjectKey, s]) => ({ subjectKey, value: s.sum / s.n }));
  const pafN = pafItems.length;
  let peakAlphaSummary: CohortEegPeakAlphaSummary = {
    subjectCount: 0,
    scanCount: 0,
    meanHz: Number.NaN,
    sdHz: Number.NaN,
    minHz: Number.NaN,
    maxHz: Number.NaN,
    outlierSubjects: [],
  };
  if (pafN > 0) {
    let sumPaf = 0;
    let minPaf = Number.POSITIVE_INFINITY;
    let maxPaf = Number.NEGATIVE_INFINITY;
    for (const it of pafItems) {
      sumPaf += it.value;
      if (it.value < minPaf) minPaf = it.value;
      if (it.value > maxPaf) maxPaf = it.value;
    }
    const meanHz = sumPaf / pafN;
    const varPaf = pafItems.reduce((acc, it) => acc + (it.value - meanHz) ** 2, 0);
    const sdHz = pafN > 1 ? Math.sqrt(varPaf / (pafN - 1)) : 0;
    peakAlphaSummary = {
      subjectCount: pafN,
      scanCount: pafScanCount,
      meanHz,
      sdHz,
      minHz: minPaf,
      maxHz: maxPaf,
      outlierSubjects: computeLeaveOneOutOutliers(pafItems),
    };
  }

  return {
    root,
    generatedAt: new Date().toISOString(),
    windowStartSec: startSec,
    windowDurationSec: durationSec,
    scannedRecordings: scanPaths.length,
    succeededRecordings,
    failedRecordings,
    truncated,
    rows,
    groupSummary,
    peakAlphaSummary,
    warnings,
  };
}

function fmtNum(v: number | null | undefined, digits: number): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "n/a";
}

/** Formats tidy long-form TSV (one row per scan × channel, spreadsheet-safe escaped text). */
export function formatCohortEegLongTsv(res: CohortEegBandpowerResult): string {
  const header = [
    "subject",
    "session",
    "path",
    "channel",
    "sample_rate_hz",
    "unit",
    "unit_normalized_uv",
    "total_uv2",
    "peak_alpha_hz",
    "delta_uv2",
    "delta_rel_pct",
    "theta_uv2",
    "theta_rel_pct",
    "alpha_uv2",
    "alpha_rel_pct",
    "beta_uv2",
    "beta_rel_pct",
    "gamma_uv2",
    "gamma_rel_pct",
    "status",
    "error",
  ].join("\t");
  const lines = [header];
  for (const r of res.rows) {
    lines.push(
      [
        escapeSpreadsheetTsvField(r.subject),
        escapeSpreadsheetTsvField(r.session),
        escapeSpreadsheetTsvField(r.path),
        escapeSpreadsheetTsvField(r.channel ?? ""),
        fmtNum(r.sampleRateHz, 2),
        escapeSpreadsheetTsvField(r.unit ?? ""),
        r.unitNormalizedToUv === undefined ? "n/a" : r.unitNormalizedToUv ? "true" : "false",
        fmtNum(r.totalPowerUv2, 4),
        fmtNum(r.peakAlphaHz, 3),
        fmtNum(r.deltaPowerUv2, 4),
        fmtNum(r.deltaRelPct, 2),
        fmtNum(r.thetaPowerUv2, 4),
        fmtNum(r.thetaRelPct, 2),
        fmtNum(r.alphaPowerUv2, 4),
        fmtNum(r.alphaRelPct, 2),
        fmtNum(r.betaPowerUv2, 4),
        fmtNum(r.betaRelPct, 2),
        fmtNum(r.gammaPowerUv2, 4),
        fmtNum(r.gammaRelPct, 2),
        r.status,
        escapeSpreadsheetTsvField(r.error ?? ""),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Formats tidy wide-form TSV (one channel-averaged row per EEG recording). */
export function formatCohortEegWideTsv(res: CohortEegBandpowerResult): string {
  const header = [
    "subject",
    "session",
    "path",
    "status",
    "analyzed_channels",
    "peak_alpha_hz",
    "total_uv2",
    "delta_rel_pct",
    "delta_uv2",
    "theta_rel_pct",
    "theta_uv2",
    "alpha_rel_pct",
    "alpha_uv2",
    "beta_rel_pct",
    "beta_uv2",
    "gamma_rel_pct",
    "gamma_uv2",
    "error",
  ].join("\t");

  type WideEntry = {
    subject: string;
    session: string;
    path: string;
    status: "ok" | "error";
    error: string;
    channels: number;
    pafSum: number;
    pafN: number;
    totalUvSum: number;
    totalUvN: number;
    relSum: Record<EegBandName, number>;
    relN: Record<EegBandName, number>;
    uvSum: Record<EegBandName, number>;
    uvN: Record<EegBandName, number>;
  };
  const byScan = new Map<string, WideEntry>();
  for (const r of res.rows) {
    let entry = byScan.get(r.path);
    if (!entry) {
      entry = {
        subject: r.subject,
        session: r.session,
        path: r.path,
        status: r.status,
        error: r.error ?? "",
        channels: 0,
        pafSum: 0,
        pafN: 0,
        totalUvSum: 0,
        totalUvN: 0,
        relSum: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        relN: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        uvSum: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
        uvN: { delta: 0, theta: 0, alpha: 0, beta: 0, gamma: 0 },
      };
      byScan.set(r.path, entry);
    }
    if (r.status === "ok") {
      entry.channels += 1;
      if (typeof r.peakAlphaHz === "number" && Number.isFinite(r.peakAlphaHz)) {
        entry.pafSum += r.peakAlphaHz;
        entry.pafN += 1;
      }
      if (r.unitNormalizedToUv !== false && typeof r.totalPowerUv2 === "number" && Number.isFinite(r.totalPowerUv2)) {
        entry.totalUvSum += r.totalPowerUv2;
        entry.totalUvN += 1;
      }
      const pairs: Array<[EegBandName, number | undefined, number | undefined]> = [
        ["delta", r.deltaRelPct, r.deltaPowerUv2],
        ["theta", r.thetaRelPct, r.thetaPowerUv2],
        ["alpha", r.alphaRelPct, r.alphaPowerUv2],
        ["beta", r.betaRelPct, r.betaPowerUv2],
        ["gamma", r.gammaRelPct, r.gammaPowerUv2],
      ];
      for (const [b, rel, uv] of pairs) {
        if (typeof rel === "number" && Number.isFinite(rel)) {
          entry.relSum[b] += rel;
          entry.relN[b] += 1;
        }
        if (r.unitNormalizedToUv !== false && typeof uv === "number" && Number.isFinite(uv)) {
          entry.uvSum[b] += uv;
          entry.uvN[b] += 1;
        }
      }
    }
  }

  const avg = (sum: number, n: number) => (n > 0 ? sum / n : Number.NaN);
  const lines = [header];
  for (const entry of byScan.values()) {
    lines.push(
      [
        escapeSpreadsheetTsvField(entry.subject),
        escapeSpreadsheetTsvField(entry.session),
        escapeSpreadsheetTsvField(entry.path),
        entry.status,
        String(entry.channels),
        fmtNum(avg(entry.pafSum, entry.pafN), 3),
        fmtNum(avg(entry.totalUvSum, entry.totalUvN), 4),
        fmtNum(avg(entry.relSum.delta, entry.relN.delta), 2),
        fmtNum(avg(entry.uvSum.delta, entry.uvN.delta), 4),
        fmtNum(avg(entry.relSum.theta, entry.relN.theta), 2),
        fmtNum(avg(entry.uvSum.theta, entry.uvN.theta), 4),
        fmtNum(avg(entry.relSum.alpha, entry.relN.alpha), 2),
        fmtNum(avg(entry.uvSum.alpha, entry.uvN.alpha), 4),
        fmtNum(avg(entry.relSum.beta, entry.relN.beta), 2),
        fmtNum(avg(entry.uvSum.beta, entry.uvN.beta), 4),
        fmtNum(avg(entry.relSum.gamma, entry.relN.gamma), 2),
        fmtNum(avg(entry.uvSum.gamma, entry.uvN.gamma), 4),
        escapeSpreadsheetTsvField(entry.error),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Generates a reproducible Python group statistics notebook for the exported EEG bandpower TSVs. */
export function buildCohortEegNotebook(opts: {
  longTsvPath: string;
  wideTsvPath: string;
  root: string;
  scannedRecordings: number;
  succeededRecordings: number;
}): string {
  const safeLong = JSON.stringify(`/data/${opts.longTsvPath.replace(/^\/+/, "")}`);
  const safeWide = JSON.stringify(`/data/${opts.wideTsvPath.replace(/^\/+/, "")}`);
  const nb = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        display_name: "Python (Pyodide)",
        language: "python",
        name: "python",
      },
      language_info: { name: "python" },
    },
    cells: [
      {
        cell_type: "markdown",
        id: "eeg-coh-hdr",
        metadata: {},
        source: [
          "# BIDS EEG Cohort Spectral / Bandpower — Group Statistics\n",
          "\n",
          `- **Cohort root:** \`/data/${opts.root || ""}\`\n`,
          `- **Recordings analyzed:** ${opts.succeededRecordings}/${opts.scannedRecordings}\n`,
          `- **Long table (per channel):** \`/data/${opts.longTsvPath}\`\n`,
          `- **Wide table (per recording):** \`/data/${opts.wideTsvPath}\`\n`,
        ],
      },
      {
        cell_type: "code",
        id: "eeg-coh-load",
        metadata: {},
        execution_count: null,
        outputs: [],
        source: [
          "import csv, math, os, re\n",
          "from collections import defaultdict\n",
          "\n",
          `LONG_TSV = ${safeLong}\n`,
          `WIDE_TSV = ${safeWide}\n`,
          "\n",
          "def resolve_workspace_path(p):\n",
          "    if os.path.exists(p): return p\n",
          "    rel = p[6:] if p.startswith('/data/') else p.lstrip('/')\n",
          "    for base in ('/drive', '/data', '.'):\n",
          "        cand = os.path.join(base, rel)\n",
          "        if os.path.exists(cand): return cand\n",
          "    return p\n",
          "\n",
          "def unescape_spreadsheet_tsv(text):\n",
          "    if not text: return ''\n",
          "    if re.match(r\"^'+[=+\\-@]\", text):\n",
          "        text = text[1:]\n",
          "    return re.sub(r'\\\\([\\\\trn])', lambda m: {'t': '\\t', 'r': '\\r', 'n': '\\n', '\\\\': '\\\\'}[m.group(1)], text)\n",
          "\n",
          "with open(resolve_workspace_path(LONG_TSV), encoding='utf-8', newline='') as f:\n",
          "    rows = list(csv.DictReader(f, delimiter='\\t', quoting=csv.QUOTE_NONE))\n",
          "\n",
          "BANDS = ['delta', 'theta', 'alpha', 'beta', 'gamma']\n",
          "# Step 1: average channels per recording; Step 2: average repeated recordings per subject\n",
          "scan_sub = {}\n",
          "scan_band_rel = defaultdict(lambda: defaultdict(list))\n",
          "scan_paf = defaultdict(list)\n",
          "for r in rows:\n",
          "    if r.get('status') != 'ok':\n",
          "        continue\n",
          "    path = unescape_spreadsheet_tsv(r.get('path', ''))\n",
          "    sub = unescape_spreadsheet_tsv(r.get('subject', ''))\n",
          "    scan_sub[path] = sub\n",
          "    for b in BANDS:\n",
          "        val = r.get(f'{b}_rel_pct', '')\n",
          "        if val not in ('', 'n/a', None):\n",
          "            scan_band_rel[b][path].append(float(val))\n",
          "    paf = r.get('peak_alpha_hz', '')\n",
          "    if paf not in ('', 'n/a', None):\n",
          "        scan_paf[path].append(float(paf))\n",
          "\n",
          "def summarize_subject_metric(scan_map):\n",
          "    by_sub = defaultdict(list)\n",
          "    for path, vals in scan_map.items():\n",
          "        if vals:\n",
          "            by_sub[scan_sub[path]].append(sum(vals) / len(vals))\n",
          "    items = [(s, sum(vs) / len(vs)) for s, vs in sorted(by_sub.items())]\n",
          "    n = len(items)\n",
          "    if n == 0:\n",
          "        return 0, float('nan'), float('nan'), []\n",
          "    vals = [v for _, v in items]\n",
          "    mean = sum(vals) / n\n",
          "    sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / (n - 1)) if n > 1 else 0.0\n",
          "    outliers = []\n",
          "    if n >= 4:\n",
          "        for i, (s, v) in enumerate(items):\n",
          "            others = [ov for j, (_, ov) in enumerate(items) if j != i]\n",
          "            om = sum(others) / len(others)\n",
          "            osd = math.sqrt(sum((ov - om) ** 2 for ov in others) / (len(others) - 1))\n",
          "            denom = osd if osd > 0 else abs(om) * 0.05\n",
          "            if denom > 0 and abs(v - om) / denom > 2.5:\n",
          "                outliers.append(s)\n",
          "    return n, mean, sd, outliers\n",
          "\n",
          "print(f'Loaded {len(rows)} channel row(s) across {len(scan_sub)} EEG recording(s):')\n",
          "for b in BANDS:\n",
          "    n, mean, sd, outliers = summarize_subject_metric(scan_band_rel[b])\n",
          "    if n > 0:\n",
          "        print(f'  {b.capitalize():>5s} rel%: n_subjects={n}, mean={mean:.2f} ± {sd:.2f}%, outliers={outliers}')\n",
          "n_paf, m_paf, sd_paf, out_paf = summarize_subject_metric(scan_paf)\n",
          "if n_paf > 0:\n",
          "    print(f'  Peak Alpha Hz: n_subjects={n_paf}, mean={m_paf:.2f} ± {sd_paf:.2f} Hz, outliers={out_paf}')\n",
        ],
      },
    ],
  };
  return `${JSON.stringify(nb, null, 2)}\n`;
}
