/**
 * Pure table parsers, voxel-volume & quantile math, BIDS mask pairing, and
 * spreadsheet-safe TSV serialization for the BIDS Cohort & ROI Summary engine.
 */

import type { ParsedNiftiHeader } from "./nifti-slices.ts";
import {
  extractBidsStem,
  extractSession,
  extractSubject,
  normalizeRel,
  QC_TSV_SPREADSHEET_FORMAT,
  type CohortRuntimeDeps,
  type CohortSummaryResult,
  type ParsedQcRow,
} from "./cohort-types.ts";

/**
 * Parses a label lookup table from either:
 * - BIDS `*_dseg.tsv` (tab-separated header with `index` and `name`/`label`/`abbreviation`), or
 * - FreeSurfer / ITK-SNAP `.lut`/`.txt` (`#` comments, `<int> <name> [R G B A]`).
 * Only positive integer label IDs are returned.
 */
export function parseLabelLut(text: string): Map<number, string> {
  const map = new Map<number, string>();
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0 && !ln.startsWith("#"));
  if (!lines.length) return map;

  const firstTabCols = lines[0].split("\t").map((c) => c.trim().toLowerCase());
  const idxCol = firstTabCols.findIndex((c) => c === "index" || c === "label" || c === "id");
  const nameCol = firstTabCols.findIndex(
    (c, i) => i !== idxCol && (c === "name" || c === "label" || c === "region" || c === "abbreviation" || c === "description"),
  );

  if (idxCol >= 0 && nameCol >= 0) {
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split("\t");
      const rawId = (cols[idxCol] ?? "").trim();
      const rawName = (cols[nameCol] ?? "").trim();
      if (!/^\d+$/.test(rawId)) continue;
      const id = Number.parseInt(rawId, 10);
      if (id <= 0 || !rawName || rawName.toLowerCase() === "n/a") continue;
      if (!map.has(id)) map.set(id, rawName);
    }
    return map;
  }

  // FreeSurfer ColorLUT format: `<int_id> <name> [R G B A]`
  for (const ln of lines) {
    const m = /^(\d+)\s+(\S+)(?:\s+.*)?$/.exec(ln);
    if (!m) continue;
    const id = Number.parseInt(m[1], 10);
    const name = m[2].trim();
    if (id <= 0 || !name || name.toLowerCase() === "n/a") continue;
    if (!map.has(id)) map.set(id, name);
  }
  return map;
}

function spatialUnitScaleMm(units: number): number {
  const code = units & 0x07;
  if (code === 1) return 1000;
  if (code === 3) return 0.001;
  return 1;
}

export function headerVoxelVolumeMm3(hdr: ParsedNiftiHeader): number {
  const scale = spatialUnitScaleMm(hdr.spatialUnits);
  const scale3 = scale * scale * scale;
  const a = hdr.affine;
  if (a && a.length >= 3) {
    const det =
      a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
      a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
      a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
    if (Number.isFinite(det) && Math.abs(det) > 0) {
      return Math.abs(det) * scale3;
    }
  }
  const v = Math.abs(hdr.pixdim[0] * hdr.pixdim[1] * hdr.pixdim[2]);
  return Number.isFinite(v) && v > 0 ? v * scale3 : 0;
}

/**
 * Computes exact numpy-default `method="linear"` percentile on an already-sorted numeric array.
 */
export function numpyLinearQuantile(sorted: Float64Array | Float32Array | number[], p: number): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  if (n === 1) return sorted[0];
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/** Parses `<root>/participants.tsv` (BOM/CRLF safe, `n/a` treated as missing). */
export function parseParticipantsTsv(
  rawText: string,
): { columns: string[]; byId: Map<string, Record<string, string>>; warnings: string[] } {
  const warnings: string[] = [];
  const text = rawText.replace(/^\ufeff/, "");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) {
    return { columns: [], byId: new Map(), warnings };
  }
  const headers = lines[0].split("\t").map((h) => h.trim());
  const idIdx = headers.indexOf("participant_id");
  if (idIdx < 0) {
    warnings.push("participants.tsv is missing required 'participant_id' column — demographic columns skipped.");
    return { columns: [], byId: new Map(), warnings };
  }
  const extraCols = headers.filter((h, idx) => idx !== idIdx && h.length > 0);
  const byId = new Map<string, Record<string, string>>();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    const pid = (cols[idIdx] ?? "").trim();
    if (!pid || pid.toLowerCase() === "n/a") continue;
    if (byId.has(pid)) {
      warnings.push(`Duplicate participant_id "${pid}" in participants.tsv (later row used).`);
    }
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      if (c === idIdx || !headers[c]) continue;
      const val = (cols[c] ?? "").trim();
      rec[headers[c]] = val.toLowerCase() === "n/a" ? "" : val;
    }
    byId.set(pid, rec);
  }
  return { columns: extraCols, byId, warnings };
}

/** Parses committed `<root>/qc_ratings.tsv` reusing QC Gallery's escaping and metadata fields. */
export function parseCommittedQcTsv(
  rawText: string,
  tsv: Pick<CohortRuntimeDeps, "unescapeTsvField" | "unescapeSpreadsheetTsvField">,
): { byPath: Map<string, ParsedQcRow>; warnings: string[] } {
  const warnings: string[] = [];
  const byPath = new Map<string, ParsedQcRow>();
  const text = rawText.replace(/^\ufeff/, "");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { byPath, warnings };
  const headers = lines[0].split("\t").map((h) => h.trim());
  const fileIdx = headers.indexOf("file");
  const ratingIdx = headers.indexOf("rating");
  if (fileIdx < 0 || ratingIdx < 0) {
    warnings.push("qc_ratings.tsv is missing required 'file' or 'rating' columns.");
    return { byPath, warnings };
  }
  const noteIdx = headers.indexOf("note");
  const sizeIdx = headers.indexOf("size_bytes") >= 0 ? headers.indexOf("size_bytes") : headers.indexOf("file_size");
  const mtimeIdx = headers.indexOf("mtime_ms") >= 0 ? headers.indexOf("mtime_ms") : headers.indexOf("file_mtime_ms");
  const fpIdx = headers.indexOf("fingerprint");
  const ovPathIdx = headers.indexOf("overlay_path");
  const ovFpIdx = headers.indexOf("overlay_fingerprint");
  const fmtIdx = headers.indexOf("tsv_format");

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    const rawFile = tsv.unescapeTsvField(cols[fileIdx] ?? "").trim();
    const key = normalizeRel(rawFile);
    if (!key) continue;
    if (byPath.has(key)) {
      warnings.push(`Duplicate QC rating row for "${key}" in qc_ratings.tsv (later row used).`);
    }
    const r = (cols[ratingIdx] ?? "").trim().toLowerCase();
    const rating: ParsedQcRow["rating"] = r === "pass" || r === "warn" || r === "fail" ? r : "unrated";
    const isSpreadsheet = fmtIdx >= 0 && (cols[fmtIdx] ?? "").trim() === QC_TSV_SPREADSHEET_FORMAT;
    const note = noteIdx >= 0
      ? (isSpreadsheet ? tsv.unescapeSpreadsheetTsvField(cols[noteIdx] ?? "") : tsv.unescapeTsvField(cols[noteIdx] ?? ""))
      : "";
    const ratedSize = sizeIdx >= 0 && cols[sizeIdx]?.trim() ? Number(cols[sizeIdx]) : undefined;
    const ratedMtimeMs = mtimeIdx >= 0 && cols[mtimeIdx]?.trim() ? Number(cols[mtimeIdx]) : undefined;
    const ratedFingerprint = fpIdx >= 0 ? (cols[fpIdx]?.trim() || undefined) : undefined;
    const ratedOverlayPath = ovPathIdx >= 0 ? (normalizeRel(tsv.unescapeTsvField(cols[ovPathIdx] ?? "").trim()) || undefined) : undefined;
    const ratedOverlayFingerprint = ovFpIdx >= 0 ? (cols[ovFpIdx]?.trim() || undefined) : undefined;

    byPath.set(key, {
      rating,
      note,
      ratedSize: ratedSize !== undefined && Number.isFinite(ratedSize) ? ratedSize : undefined,
      ratedMtimeMs: ratedMtimeMs !== undefined && Number.isFinite(ratedMtimeMs) ? ratedMtimeMs : undefined,
      ratedFingerprint,
      ratedOverlayPath,
      ratedOverlayFingerprint,
    });
  }
  return { byPath, warnings };
}

const DERIVATIVE_ONLY_ENTITIES = new Set([
  "desc",
  "label",
  "space",
  "res",
  "seg",
  "from",
  "to",
  "mode",
  "den",
]);

function parseAcquisitionEntities(stem: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const tok of stem.split("_")) {
    const dash = tok.indexOf("-");
    if (dash <= 0) continue;
    const key = tok.slice(0, dash).toLowerCase();
    const val = tok.slice(dash + 1);
    if (!val || DERIVATIVE_ONLY_ENTITIES.has(key)) continue;
    map.set(key, val);
  }
  return map;
}

function acquisitionEntitiesEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

export type MaskPairResult =
  | { status: "matched"; path: string }
  | { status: "missing" }
  | { status: "ambiguous"; candidates: string[] };

export function pairMaskForScan(scanPath: string, maskPaths: string[]): MaskPairResult {
  if (!maskPaths.length) return { status: "missing" };
  const sub = extractSubject(scanPath);
  const ses = extractSession(scanPath);
  const scanDir = scanPath.includes("/") ? scanPath.slice(0, scanPath.lastIndexOf("/")) : "";
  const scanFullStem = extractBidsStem(scanPath);
  const suffixMatch = /_([A-Za-z0-9]+)$/.exec(scanFullStem);
  const scanSuffix = suffixMatch ? suffixMatch[1].toLowerCase() : "";
  const scanEntityStem = suffixMatch ? scanFullStem.slice(0, -suffixMatch[0].length) : scanFullStem;
  const scanAcqEntities = parseAcquisitionEntities(scanEntityStem);

  const score = (m: string): number => {
    const mSub = extractSubject(m);
    const mSes = extractSession(m);
    if (sub && mSub !== sub) return -1;
    if (ses && mSes && mSes !== ses) return -1;
    if (!ses && mSes) return -1;

    const mStem = extractBidsStem(m);
    // Strip trailing _mask / _dseg / _probseg to inspect the mask's acquisition stem.
    const mBase = mStem.replace(/_(?:mask|dseg|probseg)$/i, "");
    const mAcqEntities = parseAcquisitionEntities(mBase);
    // Every acquisition entity (sub, ses, task, acq, run, echo, dir, ...) must match identically
    // so e.g. `sub-01_run-2_desc-brain_mask` can never pair with `sub-01_T1w`!
    if (!acquisitionEntitiesEqual(scanAcqEntities, mAcqEntities)) return -1;

    let s = -1;
    if (mBase === scanFullStem || mBase.startsWith(`${scanFullStem}_`)) {
      // Exact scan-acquisition stem match (e.g. sub-01_run-1_T1w_mask for sub-01_run-1_T1w).
      s = 40;
    } else if (scanEntityStem && (mBase === scanEntityStem || mBase.startsWith(`${scanEntityStem}_`))) {
      // Entity-prefix match (e.g. sub-01_desc-brain_mask or sub-01_space-orig_desc-brain_mask for sub-01_T1w) —
      // reject if mask carries ANY bare BIDS suffix token differing from scanSuffix (e.g. `sub-01_T2w_desc-brain_mask`
      // or `sub-01_T2w_mask` must never pair with `sub-01_T1w`!).
      const rest = mBase.slice(scanEntityStem.length).replace(/^_/, "");
      if (rest && scanSuffix) {
        for (const tok of rest.split("_")) {
          if (tok && !tok.includes("-") && tok.toLowerCase() !== scanSuffix) {
            return -1;
          }
        }
      }
      s = 20;
    } else {
      return -1;
    }

    const mDir = m.includes("/") ? m.slice(0, m.lastIndexOf("/")) : "";
    if (mDir === scanDir) s += 10;
    if (/_mask\.nii(?:\.gz)?$/i.test(m)) s += 3;
    else if (/_dseg\.nii(?:\.gz)?$/i.test(m)) s += 2;
    else if (/_probseg\.nii(?:\.gz)?$/i.test(m)) s += 1;
    return s;
  };

  let bestScore = -1;
  let tied: string[] = [];
  for (const m of maskPaths) {
    const sc = score(m);
    if (sc < 0) continue;
    if (sc > bestScore) {
      bestScore = sc;
      tied = [m];
    } else if (sc === bestScore) {
      tied.push(m);
    }
  }
  if (bestScore < 0 || tied.length === 0) return { status: "missing" };
  if (tied.length > 1) return { status: "ambiguous", candidates: tied };
  return { status: "matched", path: tied[0] };
}

function fmtNum(v: number, digits = 6): string {
  return Number.isFinite(v) ? Number(v.toFixed(digits)).toString() : "n/a";
}

/**
 * Serializes a `CohortSummaryResult` to BIDS-friendly `group_summary.tsv`.
 *
 * Security & spreadsheet invariants:
 * - Numeric columns (`included`, `voxel_count`, `finite_count`, `volume_mm3`, `mean`, `std`,
 *   `median`, `iqr`, `min`, `max`) are written as raw finite numbers (or `n/a`) — NEVER quoted
 *   with a leading `'` so signed values like `-0.53` remain numeric in Excel/pandas!
 * - Text and path columns (`participant_id`, `session_id`, `scan_path`, `mask_path`, `qc_note`,
 *   joined `participants.tsv` text values) are bijectively escaped with `escapeSpreadsheetTsvField`
 *   (`tsv_format = spreadsheet-v1`).
 */
export function serializeCohortSummaryTsv(
  result: CohortSummaryResult,
  tsv: Pick<CohortRuntimeDeps, "escapeTsvField" | "escapeSpreadsheetTsvField">,
): string {
  const includeRoiCols =
    result.maskMode === "dseg_all_labels" ||
    result.roiLabel > 0 ||
    result.rows.some((r) => r.roiLabel !== undefined);
  const include4dCols =
    result.maskMode === "fmri_dwi_4d_qc" ||
    result.rows.some((r) => r.frames4d !== undefined);
  const includeEegCols =
    result.maskMode === "eeg_bids_qc" ||
    result.rows.some((r) => r.eegFormat !== undefined);
  const baseHeaders = [
    "participant_id",
    "session_id",
    "scan_path",
    "mask_path",
    ...(includeRoiCols ? ["roi_label", "roi_name"] : []),
    ...(include4dCols
      ? [
          "scan_kind",
          "frames_4d",
          "mean_tsnr",
          "median_tsnr",
          "dvars_median",
          "dvars_iqr",
          "dvars_spike_count",
          "dvars_spike_frames",
          "mean_fd_mm",
          "max_fd_mm",
          "fd_over_0_5mm_pct",
          "fd_spike_count",
          "motion_warnings",
          "dwi_shells",
          "dwi_b0_count",
          "dwi_ok",
          "dwi_warnings",
        ]
      : []),
    ...(includeEegCols
      ? [
          "eeg_format",
          "eeg_discontinuous",
          "eeg_channels",
          "eeg_bad_channels",
          "eeg_sample_rate_hz",
          "eeg_recorded_duration_s",
          "eeg_total_span_s",
          "eeg_events",
          "eeg_bad_segments",
          "eeg_bad_segment_s",
          "eeg_trial_types",
          "eeg_warnings",
        ]
      : []),
    "qc_rating",
    "qc_status",
    "included",
    "excluded_reason",
    "voxel_count",
    "finite_count",
    "volume_mm3",
    "mean",
    "std",
    "median",
    "iqr",
    "min",
    "max",
    "qc_note",
    "tsv_format",
  ];
  const extraHeaders = result.participantsColumns.map((c) => `p_${c}`);
  const lines = [[...baseHeaders, ...extraHeaders].join("\t")];

  const isPlainNumber = (s: string) => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s);

  for (const r of result.rows) {
    const baseCols = [
      tsv.escapeSpreadsheetTsvField(r.participantId || "n/a"),
      tsv.escapeSpreadsheetTsvField(r.sessionId || "n/a"),
      tsv.escapeSpreadsheetTsvField(r.scanPath),
      tsv.escapeSpreadsheetTsvField(r.maskPath || "n/a"),
      ...(includeRoiCols
        ? [
            r.roiLabel !== undefined && Number.isFinite(r.roiLabel) ? String(r.roiLabel) : "n/a",
            tsv.escapeSpreadsheetTsvField(r.roiName || "n/a"),
          ]
        : []),
      ...(include4dCols
        ? [
            tsv.escapeTsvField(r.scanKind || "n/a"),
            r.frames4d !== undefined && Number.isFinite(r.frames4d) ? String(r.frames4d) : "n/a",
            r.meanTsnr !== undefined ? fmtNum(r.meanTsnr, 4) : "n/a",
            r.medianTsnr !== undefined ? fmtNum(r.medianTsnr, 4) : "n/a",
            r.dvarsMedian !== undefined ? fmtNum(r.dvarsMedian, 4) : "n/a",
            r.dvarsIqr !== undefined ? fmtNum(r.dvarsIqr, 4) : "n/a",
            r.dvarsSpikeCount !== undefined && Number.isFinite(r.dvarsSpikeCount) ? String(r.dvarsSpikeCount) : "n/a",
            tsv.escapeSpreadsheetTsvField(r.dvarsSpikeFrames || "n/a"),
            r.meanFdMm !== undefined ? fmtNum(r.meanFdMm, 4) : "n/a",
            r.maxFdMm !== undefined ? fmtNum(r.maxFdMm, 4) : "n/a",
            r.fdOver05Pct !== undefined ? fmtNum(r.fdOver05Pct, 2) : "n/a",
            r.fdSpikeCount !== undefined && Number.isFinite(r.fdSpikeCount) ? String(r.fdSpikeCount) : "n/a",
            tsv.escapeSpreadsheetTsvField(r.motionWarnings || "n/a"),
            tsv.escapeSpreadsheetTsvField(r.dwiShells || "n/a"),
            r.dwiB0Count !== undefined && Number.isFinite(r.dwiB0Count) ? String(r.dwiB0Count) : "n/a",
            r.dwiOk !== undefined ? (r.dwiOk ? "1" : "0") : "n/a",
            tsv.escapeSpreadsheetTsvField(r.dwiWarnings || "n/a"),
          ]
        : []),
      ...(includeEegCols
        ? [
            tsv.escapeTsvField(r.eegFormat || "n/a"),
            r.eegDiscontinuous !== undefined ? (r.eegDiscontinuous ? "1" : "0") : "n/a",
            r.eegChannelCount !== undefined && Number.isFinite(r.eegChannelCount) ? String(r.eegChannelCount) : "n/a",
            r.eegBadChannelCount !== undefined && Number.isFinite(r.eegBadChannelCount) ? String(r.eegBadChannelCount) : "n/a",
            r.eegSampleRateHz !== undefined ? fmtNum(r.eegSampleRateHz, 3) : "n/a",
            r.eegRecordedDurationSec !== undefined ? fmtNum(r.eegRecordedDurationSec, 3) : "n/a",
            r.eegTotalSpanSec !== undefined ? fmtNum(r.eegTotalSpanSec, 3) : "n/a",
            r.eegEventCount !== undefined && Number.isFinite(r.eegEventCount) ? String(r.eegEventCount) : "n/a",
            r.eegBadSegments !== undefined && Number.isFinite(r.eegBadSegments) ? String(r.eegBadSegments) : "n/a",
            r.eegBadSegmentSec !== undefined ? fmtNum(r.eegBadSegmentSec, 3) : "n/a",
            tsv.escapeSpreadsheetTsvField(r.eegTrialTypes || "n/a"),
            tsv.escapeSpreadsheetTsvField(r.eegWarnings || "n/a"),
          ]
        : []),
      r.qcRating,
      r.qcStatus,
      r.included ? "1" : "0",
      tsv.escapeTsvField(r.excludedReason || "n/a"),
      String(r.voxelCount),
      String(r.finiteCount),
      fmtNum(r.volumeMm3, 4),
      fmtNum(r.mean, 6),
      fmtNum(r.std, 6),
      fmtNum(r.median, 6),
      fmtNum(r.iqr, 6),
      fmtNum(r.min, 6),
      fmtNum(r.max, 6),
      tsv.escapeSpreadsheetTsvField(r.qcNote),
      QC_TSV_SPREADSHEET_FORMAT,
    ];
    const extraCols = result.participantsColumns.map((c) => {
      const raw = (r.participants[c] ?? "").trim();
      if (!raw) return "n/a";
      // Keep pure signed/unsigned numbers unquoted (and safe in spreadsheets since only bare numbers pass),
      // while escaping arbitrary text (including `=CMD()`, `+foo`, `@bar`, `-foo`).
      if (isPlainNumber(raw) && !raw.startsWith("+")) return raw;
      return tsv.escapeSpreadsheetTsvField(raw);
    });
    lines.push([...baseCols, ...extraCols].join("\t"));
  }
  return `${lines.join("\n")}\n`;
}
