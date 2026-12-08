/**
 * Zero-VM browser BIDS Cohort & ROI Summary engine (Wave K1).
 *
 * Joins:
 *  - discovered NIfTI scans under `/data/<root>` (excluding symlinks & hidden internal dirs),
 *  - `<root>/participants.tsv` demographics by exact `participant_id`,
 *  - committed `<root>/qc_ratings.tsv` (NEVER localStorage drafts) by canonical scan path,
 *    reusing QC Gallery's spreadsheet-v1 decoding and staleness/fingerprint semantics.
 *
 * Applies configured QC exclusions BEFORE reading voxel payloads, enforces strict geometry
 * equality (`checkOverlayGeometry`) for paired masks (never silently resampling), computes
 * population SD (`ddof=0`) and numpy-linear median/IQR, and exports spreadsheet-safe TSV
 * where numeric columns stay raw finite numbers (or `n/a`) and text columns are bijectively
 * escaped with `tsv_format = spreadsheet-v1`.
 */

import type {
  DwiInspectionResult,
} from "./dwi-core";
import type {
  EegHeaderProbeFs,
  EegHeaderSummary,
} from "./eeg-parsers";
import type {
  GlobalFmriQcResult,
} from "./fmri-qc-core";
import type {
  MotionSidecarCandidate,
  MotionSidecarFormat,
  PowerFdResult,
} from "./motion-core";
import type {
  NiftiRangeReader,
  OverlayRule,
  ParsedNiftiHeader,
} from "./nifti-slices";

export interface CohortRuntimeDeps {
  readBoundedFrame0: (
    bridge: NiftiRangeReader,
    path: string,
    fileSize: number,
    isCancelled: () => boolean,
  ) => Promise<{ header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array }>;
  streamNiftiFrames?: (
    bridge: NiftiRangeReader,
    path: string,
    fileSize: number,
    opts: { maxSamples?: number; validateOnly?: boolean; isCancelled: () => boolean },
    onFrame: (frameIndex: number, scaledVoxels: Float64Array, header: ParsedNiftiHeader) => void,
  ) => Promise<{ header: ParsedNiftiHeader; framesRead: number }>;
  computeFmriQcFromFrameStream?: (opts: {
    volumeId: string;
    nVox3D: number;
    frames: number;
    maxSamples?: number;
    shouldCancel?: () => boolean;
    streamPass: (onFrame: (frameIndex: number, scaledVoxels: Float64Array) => void) => Promise<number>;
  }) => Promise<GlobalFmriQcResult>;
  deriveDwiSidecarPaths?: (
    niftiPath: string,
  ) => { stem: string; bvalPath: string; bvecPath: string } | undefined;
  inspectDwiSidecars?: (input: {
    bvalText: string;
    bvecText?: string;
    bvalBytes?: number;
    bvecBytes?: number;
    niftiFrames?: number;
  }) => DwiInspectionResult;
  deriveMotionSidecarCandidates?: (niftiPath: string) => MotionSidecarCandidate[];
  inspectMotionSidecarText?: (
    text: string,
    opts?: {
      path?: string;
      format?: MotionSidecarFormat;
      byteLength?: number;
      niftiFrames?: number;
    },
  ) => PowerFdResult;
  probeEegHeaderSummary?: (
    fs: EegHeaderProbeFs,
    path: string,
    fileSize?: number,
  ) => Promise<EegHeaderSummary>;
  readVoxel: (dv: DataView, byteOffset: number, datatype: number, le: boolean) => number;
  computeContentFingerprint: (
    fileSize: number,
    headerBytes: Uint8Array,
    frameBytes: Uint8Array,
  ) => Promise<string>;
  checkOverlayGeometry: (
    base: ParsedNiftiHeader,
    overlay: ParsedNiftiHeader,
  ) => { ok: true } | { ok: false; reason: string };
  classifyOverlayRule: (path: string) => OverlayRule;
  escapeTsvField: (text: string) => string;
  unescapeTsvField: (text: string) => string;
  escapeSpreadsheetTsvField: (text: string) => string;
  unescapeSpreadsheetTsvField: (text: string) => string;
}

const QC_TSV_SPREADSHEET_FORMAT = "spreadsheet-v1";

export const MAX_COHORT_SCAN_FILES = 1000;
export const MAX_QUANTILE_VOXELS = 4_000_000;
export const MAX_COHORT_FILE_BYTES = 128 * 1024 * 1024;
export const MAX_COHORT_4D_FILE_BYTES = 512 * 1024 * 1024;
export const MAX_COHORT_DWI_SIDECAR_BYTES = 2 * 1024 * 1024;
export const MAX_COHORT_MOTION_SIDECAR_BYTES = 32 * 1024 * 1024;
export const MAX_COHORT_EEG_SIDECAR_BYTES = 8 * 1024 * 1024;
export const MAX_ALL_LABELS_PER_SCAN = 256;
export const MAX_COHORT_TOTAL_ROWS = 20_000;
export const LABEL_INT_TOLERANCE = 1e-3;

export type CohortMaskMode =
  | "nonzero_voxels"
  | "all_voxels"
  | "paired_mask"
  | "dseg_all_labels"
  | "fmri_dwi_4d_qc"
  | "eeg_bids_qc";
export type CohortQcStatus = "pass" | "warn" | "fail" | "unrated" | "stale";

export interface CohortFsEntry {
  name: string;
  path: string;
  dir: boolean;
  symlink?: boolean;
}

export interface CohortFsStat {
  dir: boolean;
  size: number;
  mtimeMs: number;
  symlink?: boolean;
}

export interface CohortFsLike extends NiftiRangeReader {
  list(path: string): Promise<CohortFsEntry[]>;
  stat(path: string): Promise<CohortFsStat>;
  read(path: string): Promise<Uint8Array>;
}

export interface CohortOptions {
  root: string;
  maskMode?: CohortMaskMode;
  /** Optional integer label for `_dseg` masks (`0` or omitted = all non-zero labels). */
  roiLabel?: number;
  excludeQcFail?: boolean;
  excludeQcWarn?: boolean;
  excludeQcStale?: boolean;
  excludeQcUnrated?: boolean;
  /** Optional suffix filter (e.g. `"T1w"`, `"bold"`). Empty = all non-mask NIfTI scans. */
  suffixFilter?: string;
  hasUnsavedQcDrafts?: boolean;
  isCancelled?: () => boolean;
  onProgress?: (done: number, total: number, currentPath: string) => void;
}

export interface CohortRow {
  participantId: string;
  sessionId: string;
  scanPath: string;
  maskPath: string;
  /** Integer parcellation label ID when running `dseg_all_labels` or explicit `roiLabel > 0`. */
  roiLabel?: number;
  /** Human-readable label name from BIDS `*_dseg.tsv` or FreeSurfer `.lut` when available. */
  roiName?: string;
  qcRating: "pass" | "warn" | "fail" | "unrated";
  qcStatus: CohortQcStatus;
  qcNote: string;
  included: boolean;
  excludedReason: string;
  voxelCount: number;
  finiteCount: number;
  volumeMm3: number;
  mean: number;
  std: number;
  median: number;
  q25: number;
  q75: number;
  iqr: number;
  min: number;
  max: number;
  /** Wave M4 4D fMRI/DWI Cohort QC fields (populated when `maskMode === "fmri_dwi_4d_qc"`). */
  scanKind?: "bold" | "dwi" | "other_4d" | "3d";
  frames4d?: number;
  meanTsnr?: number;
  medianTsnr?: number;
  dvarsMedian?: number;
  dvarsIqr?: number;
  dvarsSpikeCount?: number;
  dvarsSpikeFrames?: string;
  dwiShells?: string;
  dwiB0Count?: number;
  dwiOk?: boolean;
  dwiWarnings?: string;
  /** Wave N2 6-DOF Head Motion / Power FD fields (populated when paired `.par` or confounds TSV exists in `fmri_dwi_4d_qc`). */
  meanFdMm?: number;
  maxFdMm?: number;
  fdOver05Pct?: number;
  fdSpikeCount?: number;
  motionWarnings?: string;
  /** Wave N3 BIDS EEG Cohort QC fields (populated when `maskMode === "eeg_bids_qc"`). */
  eegFormat?: string;
  eegDiscontinuous?: boolean;
  eegChannelCount?: number;
  eegBadChannelCount?: number;
  eegSampleRateHz?: number;
  eegRecordedDurationSec?: number;
  eegTotalSpanSec?: number;
  eegEventCount?: number;
  eegBadSegments?: number;
  eegBadSegmentSec?: number;
  eegTrialTypes?: string;
  /** Full un-truncated list of non-BAD trial_type labels from *_events.tsv for Grand-Average ERP selection. */
  eegTrialTypeList?: string[];
  eegEventsPath?: string;
  eegWarnings?: string;
  participants: Record<string, string>;
}

export interface CohortSummaryResult {
  root: string;
  maskMode: CohortMaskMode;
  roiLabel: number;
  rows: CohortRow[];
  participantsColumns: string[];
  /** Number of included output rows (equals `includedScans` in single-row-per-scan modes). */
  includedCount: number;
  /** Number of excluded output rows (equals `excludedScans` in single-row-per-scan modes). */
  excludedCount: number;
  /** Distinct scan-level counts (remains scan-level even when `dseg_all_labels` emits multiple ROI rows per scan). */
  totalScans: number;
  includedScans: number;
  excludedScans: number;
  truncated: boolean;
  cancelled: boolean;
  warnings: string[];
}

interface ParsedQcRow {
  rating: "pass" | "warn" | "fail" | "unrated";
  note: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
}

function normalizeRel(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

function isNiftiPath(path: string): boolean {
  return /\.nii(?:\.gz)?$/i.test(path);
}

function isBidsEegRecordingPath(path: string): boolean {
  return /_(?:i?eeg)\.(?:edf|bdf|vhdr)$/i.test(path);
}

function extractEegStem(path: string): string {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  return leaf.replace(/\.(?:edf|bdf|vhdr)$/i, "");
}

function isCapError(err: unknown, msg: string): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "SIZE_CAP" || code === "SAMPLE_CAP") return true;
  return /\bexceed(?:s|ing)?\b/i.test(msg);
}

function summarizeBidsChannelsTsv(
  text: string,
  headerLabels: readonly string[],
  auxiliaryLabels: readonly string[] = [],
): { badCount: number; warnings: string[] } {
  const warnings: string[] = [];
  const cleaned = text.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    warnings.push("*_channels.tsv has no channel rows");
    return { badCount: 0, warnings };
  }
  const cols = lines[0].split("\t").map((c) => c.trim().toLowerCase());
  const nameIdx = cols.indexOf("name");
  const statusIdx = cols.indexOf("status");
  if (nameIdx < 0) {
    warnings.push("*_channels.tsv missing required 'name' column");
    return { badCount: 0, warnings };
  }
  const sidecarNames = new Set<string>();
  let badCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split("\t");
    const name = (parts[nameIdx] ?? "").trim();
    if (!name) continue;
    sidecarNames.add(name);
    if (statusIdx >= 0 && (parts[statusIdx] ?? "").trim().toLowerCase() === "bad") {
      badCount++;
    }
  }
  const headerSet = new Set(headerLabels);
  const allowedSidecarSet = new Set([...headerLabels, ...auxiliaryLabels]);
  let missingInSidecar = 0;
  for (const h of headerSet) {
    if (!sidecarNames.has(h)) missingInSidecar++;
  }
  let extraInSidecar = 0;
  for (const s of sidecarNames) {
    if (!allowedSidecarSet.has(s)) extraInSidecar++;
  }
  if (missingInSidecar > 0) warnings.push(`${missingInSidecar} header ch missing from *_channels.tsv`);
  if (extraInSidecar > 0) warnings.push(`${extraInSidecar} extra ch in *_channels.tsv`);
  return { badCount, warnings };
}

export function summarizeBidsEventsTsv(
  text: string,
  totalSpanSec: number,
  discontinuous = false,
): {
  eventCount: number;
  trialTypes: string;
  trialTypeList: string[];
  badSegments: number;
  badSegmentSec: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cleaned = text.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { eventCount: 0, trialTypes: "", trialTypeList: [], badSegments: 0, badSegmentSec: 0, warnings };
  }
  const cols = lines[0].split("\t").map((c) => c.trim().toLowerCase());
  const onsetIdx = cols.indexOf("onset");
  if (onsetIdx < 0) {
    warnings.push("*_events.tsv missing required 'onset' column");
    return { eventCount: 0, trialTypes: "", trialTypeList: [], badSegments: 0, badSegmentSec: 0, warnings };
  }
  const durIdx = cols.indexOf("duration");
  const labelIdx =
    cols.indexOf("trial_type") >= 0
      ? cols.indexOf("trial_type")
      : cols.indexOf("value") >= 0
        ? cols.indexOf("value")
        : cols.indexOf("event_type") >= 0
          ? cols.indexOf("event_type")
          : cols.indexOf("description");

  let eventCount = 0;
  let naOnsets = 0;
  let outOfRange = 0;
  const types = new Set<string>();
  const badRaw: { s: number; e: number }[] = [];
  const hasSpan = Number.isFinite(totalSpanSec) && totalSpanSec > 0;
  const maxOnsetAllowed = hasSpan ? totalSpanSec + 1e-3 : Number.POSITIVE_INFINITY;

  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split("\t");
    const rawOnset = (parts[onsetIdx] ?? "").trim();
    if (!rawOnset || rawOnset.toLowerCase() === "n/a") {
      naOnsets++;
      continue;
    }
    const onset = Number(rawOnset);
    if (!Number.isFinite(onset)) {
      naOnsets++;
      continue;
    }
    eventCount++;
    if (onset < -1e-3 || onset > maxOnsetAllowed) {
      outOfRange++;
    }
    const lbl = labelIdx >= 0 ? (parts[labelIdx] ?? "").trim() : "";
    const isBad = Boolean(lbl && /^bad/i.test(lbl));
    if (isBad) {
      const rawDur = durIdx >= 0 ? (parts[durIdx] ?? "").trim() : "";
      const dur = rawDur && rawDur.toLowerCase() !== "n/a" ? Number(rawDur) : 0;
      if (Number.isFinite(dur) && dur > 0) {
        const s = Math.max(0, onset);
        const e = hasSpan ? Math.min(totalSpanSec, onset + dur) : onset + dur;
        if (e > s) badRaw.push({ s, e });
      }
    } else if (lbl && lbl.toLowerCase() !== "n/a") {
      types.add(lbl);
    }
  }

  // Merge overlapping/adjacent BAD_* intervals into their exact union duration.
  badRaw.sort((a, b) => a.s - b.s || a.e - b.e);
  const badMerged: { s: number; e: number }[] = [];
  for (const iv of badRaw) {
    const prev = badMerged[badMerged.length - 1];
    if (prev && iv.s <= prev.e + 1e-4) {
      if (iv.e > prev.e) prev.e = iv.e;
    } else {
      badMerged.push({ ...iv });
    }
  }
  let badSegmentSec = 0;
  for (const iv of badMerged) badSegmentSec += iv.e - iv.s;

  if (discontinuous && badMerged.length > 0) {
    warnings.push("BAD_* union seconds are computed in recording span time (EDF+D gaps not subtracted)");
  }
  if (naOnsets > 0) warnings.push(`${naOnsets} n/a event onset(s)`);
  if (outOfRange > 0) warnings.push(`${outOfRange} event(s) outside recording span`);
  const sortedTypes = [...types].sort();
  const trialTypes =
    sortedTypes.length <= 12
      ? sortedTypes.join(", ")
      : `${sortedTypes.slice(0, 12).join(", ")} (+${sortedTypes.length - 12})`;
  return {
    eventCount,
    trialTypes,
    trialTypeList: sortedTypes,
    badSegments: badMerged.length,
    badSegmentSec,
    warnings,
  };
}

async function runEegCohort(
  fs: CohortFsLike,
  deps: CohortRuntimeDeps,
  opts: {
    root: string;
    roiLabel: number;
    suffixFilter: string;
    excludeQcFail: boolean;
    excludeQcWarn: boolean;
    excludeQcStale: boolean;
    excludeQcUnrated: boolean;
    isCancelled: () => boolean;
    onProgress?: (done: number, total: number, currentPath: string) => void;
    warnings: string[];
  },
): Promise<CohortSummaryResult> {
  const {
    root,
    roiLabel,
    suffixFilter,
    excludeQcFail,
    excludeQcWarn,
    excludeQcStale,
    excludeQcUnrated,
    isCancelled,
    warnings,
  } = opts;
  const effSuffix = suffixFilter || "eeg";

  const eegFiles: string[] = [];
  let truncated = false;
  const walk = async (dir: string): Promise<void> => {
    if (isCancelled() || truncated) return;
    let items: CohortFsEntry[];
    try {
      items = await fs.list(dir);
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (isCancelled()) return;
      if (item.symlink || item.name.startsWith(".")) continue;
      if (item.dir) {
        await walk(normalizeRel(item.path));
      } else if (isBidsEegRecordingPath(item.name)) {
        if (eegFiles.length >= MAX_COHORT_SCAN_FILES) {
          truncated = true;
          return;
        }
        eegFiles.push(normalizeRel(item.path));
      }
    }
  };
  await walk(root);
  if (isCancelled()) {
    return {
      root,
      maskMode: "eeg_bids_qc",
      roiLabel,
      rows: [],
      participantsColumns: [],
      includedCount: 0,
      excludedCount: 0,
      totalScans: 0,
      includedScans: 0,
      excludedScans: 0,
      truncated,
      cancelled: true,
      warnings,
    };
  }
  if (truncated) {
    warnings.push(`EEG scan capped at ${MAX_COHORT_SCAN_FILES} recordings under /data/${root || "."}.`);
  }

  const joinRoot = (name: string) => (root ? `${root}/${name}` : name);
  let participantsColumns: string[] = [];
  let participantsById = new Map<string, Record<string, string>>();
  try {
    const pSt = await fs.stat(joinRoot("participants.tsv"));
    if (!pSt.dir && !pSt.symlink && pSt.size <= 8 * 1024 * 1024) {
      const pBytes = await fs.read(joinRoot("participants.tsv"));
      const parsed = parseParticipantsTsv(new TextDecoder().decode(pBytes));
      participantsColumns = parsed.columns;
      participantsById = parsed.byId;
      warnings.push(...parsed.warnings);
    }
  } catch {}

  let qcByPath = new Map<string, ParsedQcRow>();
  try {
    const qSt = await fs.stat(joinRoot("qc_ratings.tsv"));
    if (!qSt.dir && !qSt.symlink && qSt.size <= 8 * 1024 * 1024) {
      const qBytes = await fs.read(joinRoot("qc_ratings.tsv"));
      const parsed = parseCommittedQcTsv(new TextDecoder().decode(qBytes), deps);
      qcByPath = parsed.byPath;
      warnings.push(...parsed.warnings);
    }
  } catch {}

  const scanPaths = eegFiles.filter((p) => {
    const stem = extractEegStem(p).toLowerCase();
    return stem.endsWith(`_${effSuffix}`) || stem === effSuffix;
  });

  const rows: CohortRow[] = [];
  let cancelled = isCancelled();
  let includedScans = 0;
  let excludedScans = 0;

  for (let idx = 0; idx < scanPaths.length; idx++) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    const scanPath = scanPaths[idx];
    opts.onProgress?.(idx, scanPaths.length, scanPath);

    const participantId = extractSubject(scanPath);
    const sessionId = extractSession(scanPath);
    const demo = participantId ? (participantsById.get(participantId) ?? {}) : {};
    const rootRel = root && scanPath.startsWith(`${root}/`) ? scanPath.slice(root.length + 1) : scanPath;
    const qc = qcByPath.get(scanPath) ?? qcByPath.get(rootRel);
    const qcRating: CohortRow["qcRating"] = qc?.rating ?? "unrated";
    const qcNote = qc?.note ?? "";

    const makeRow = (patch: Partial<CohortRow>): CohortRow => ({
      participantId,
      sessionId,
      scanPath,
      maskPath: "",
      qcRating,
      qcStatus: qcRating,
      qcNote,
      included: false,
      excludedReason: "",
      voxelCount: 0,
      finiteCount: 0,
      volumeMm3: Number.NaN,
      mean: Number.NaN,
      std: Number.NaN,
      median: Number.NaN,
      q25: Number.NaN,
      q75: Number.NaN,
      iqr: Number.NaN,
      min: Number.NaN,
      max: Number.NaN,
      participants: demo,
      ...patch,
    });

    const pushExcluded = (patch: Partial<CohortRow>) => {
      excludedScans++;
      rows.push(makeRow({ included: false, ...patch }));
    };

    if (qcRating === "fail" && excludeQcFail) {
      pushExcluded({ qcStatus: "fail", excludedReason: "qc_fail" });
      await yieldTick();
      continue;
    }
    if (qcRating === "warn" && excludeQcWarn) {
      pushExcluded({ qcStatus: "warn", excludedReason: "qc_warn" });
      await yieldTick();
      continue;
    }
    if (qcRating === "unrated" && excludeQcUnrated) {
      pushExcluded({ qcStatus: "unrated", excludedReason: "qc_unrated" });
      await yieldTick();
      continue;
    }

    let st: CohortFsStat;
    try {
      st = await fs.stat(scanPath);
      if (st.dir || st.symlink) {
        pushExcluded({ excludedReason: "not_regular_file" });
        continue;
      }
    } catch {
      pushExcluded({ excludedReason: "stat_failed" });
      continue;
    }

    // Stale check via size/mtimeMs (NIfTI fingerprint does not apply to EEG files).
    let qcStatus: CohortQcStatus = qcRating;
    if (qc && qc.rating !== "unrated") {
      if (
        (qc.ratedSize !== undefined && qc.ratedSize !== st.size) ||
        (qc.ratedMtimeMs !== undefined && Math.abs(qc.ratedMtimeMs - st.mtimeMs) > 2000)
      ) {
        qcStatus = "stale";
      }
    }
    if (qcStatus === "stale" && excludeQcStale) {
      pushExcluded({ qcStatus: "stale", excludedReason: "qc_stale" });
      await yieldTick();
      continue;
    }

    if (!deps.probeEegHeaderSummary) {
      pushExcluded({ qcStatus, excludedReason: "read_error", eegWarnings: "EEG header probe unavailable" });
      await yieldTick();
      continue;
    }

    let summary: EegHeaderSummary;
    try {
      summary = await deps.probeEegHeaderSummary(fs, scanPath, st.size);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`EEG header probe failed for "${scanPath}": ${msg}`);
      pushExcluded({
        qcStatus,
        excludedReason: isCapError(err, msg) ? "file_too_large" : "read_error",
        eegWarnings: msg,
      });
      await yieldTick();
      continue;
    }

    const rowWarnings: string[] = [...summary.warnings];
    if (summary.mixedSampleRates) rowWarnings.push("mixed channel sample rates");

    const stemMatch = /^(.+)_(?:i?eeg)\.(?:edf|bdf|vhdr)$/i.exec(scanPath);
    const channelsPath = stemMatch ? `${stemMatch[1]}_channels.tsv` : undefined;
    const eventsPath = stemMatch ? `${stemMatch[1]}_events.tsv` : undefined;

    let eegBadChannelCount: number | undefined;
    if (channelsPath) {
      try {
        const chSt = await fs.stat(channelsPath);
        if (!chSt.dir && !chSt.symlink) {
          if (chSt.size > MAX_COHORT_EEG_SIDECAR_BYTES) {
            rowWarnings.push(`*_channels.tsv exceeds ${MAX_COHORT_EEG_SIDECAR_BYTES} byte cap`);
          } else {
            const chBytes = await fs.read(channelsPath);
            const chRes = summarizeBidsChannelsTsv(
              new TextDecoder("utf-8").decode(chBytes),
              summary.channelLabels,
              summary.auxiliaryLabels ?? [],
            );
            eegBadChannelCount = chRes.badCount;
            rowWarnings.push(...chRes.warnings);
          }
        }
      } catch {
        // Optional BIDS sidecar
      }
    }

    let eegEventCount: number | undefined;
    let eegBadSegments: number | undefined;
    let eegBadSegmentSec: number | undefined;
    let eegTrialTypes = "";
    let eegTrialTypeList: string[] | undefined;
    let resolvedEventsPath: string | undefined;
    if (eventsPath) {
      try {
        const evSt = await fs.stat(eventsPath);
        if (!evSt.dir && !evSt.symlink) {
          if (evSt.size > MAX_COHORT_EEG_SIDECAR_BYTES) {
            rowWarnings.push(`*_events.tsv exceeds ${MAX_COHORT_EEG_SIDECAR_BYTES} byte cap`);
          } else {
            const evBytes = await fs.read(eventsPath);
            const evRes = summarizeBidsEventsTsv(
              new TextDecoder("utf-8").decode(evBytes),
              summary.totalSpanSec,
              summary.discontinuous,
            );
            resolvedEventsPath = eventsPath;
            eegEventCount = evRes.eventCount;
            eegBadSegments = evRes.badSegments;
            eegBadSegmentSec = evRes.badSegmentSec;
            eegTrialTypes = evRes.trialTypes;
            eegTrialTypeList = evRes.trialTypeList;
            rowWarnings.push(...evRes.warnings);
          }
        }
      } catch {
        // Optional BIDS sidecar
      }
    }

    includedScans++;
    rows.push(makeRow({
      qcStatus,
      included: true,
      excludedReason: "",
      eegFormat: summary.format,
      eegDiscontinuous: summary.discontinuous,
      eegChannelCount: summary.channelCount,
      eegBadChannelCount,
      eegSampleRateHz: summary.sampleRateHz,
      eegRecordedDurationSec: summary.recordedDurationSec,
      eegTotalSpanSec: summary.totalSpanSec,
      eegEventCount,
      eegBadSegments,
      eegBadSegmentSec,
      eegTrialTypes,
      eegTrialTypeList,
      eegEventsPath: resolvedEventsPath,
      eegWarnings: rowWarnings.join("; "),
    }));
    await yieldTick();
  }

  if (isCancelled()) cancelled = true;
  opts.onProgress?.(scanPaths.length, scanPaths.length, "");
  const includedCount = rows.filter((r) => r.included).length;
  return {
    root,
    maskMode: "eeg_bids_qc",
    roiLabel,
    rows,
    participantsColumns,
    includedCount,
    excludedCount: rows.length - includedCount,
    totalScans: scanPaths.length,
    includedScans,
    excludedScans,
    truncated,
    cancelled,
    warnings,
  };
}

function isMaskOrSegPath(path: string): boolean {
  return /_(?:mask|dseg|probseg)\.nii(?:\.gz)?$/i.test(path);
}

function extractSubject(relPath: string): string {
  const m = /(?:^|\/)(sub-[A-Za-z0-9]+)(?:\/|_|$)/.exec(relPath);
  return m ? m[1] : "";
}

function extractSession(relPath: string): string {
  const m = /(?:^|\/)(ses-[A-Za-z0-9]+)(?:\/|_|$)/.exec(relPath);
  return m ? m[1] : "";
}

function extractBidsStem(path: string): string {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  return leaf.replace(/\.nii(?:\.gz)?$/i, "");
}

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

type MaskPairResult =
  | { status: "matched"; path: string }
  | { status: "missing" }
  | { status: "ambiguous"; candidates: string[] };

function pairMaskForScan(scanPath: string, maskPaths: string[]): MaskPairResult {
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

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Runs a zero-VM BIDS Cohort & ROI Summary scan over `/data/<root>`.
 */
export async function runCohortSummary(
  fs: CohortFsLike,
  deps: CohortRuntimeDeps,
  opts: CohortOptions,
): Promise<CohortSummaryResult> {
  const root = normalizeRel(opts.root);
  const maskMode: CohortMaskMode = opts.maskMode ?? "nonzero_voxels";
  const roiLabel = Number.isInteger(opts.roiLabel) && (opts.roiLabel ?? 0) > 0 ? opts.roiLabel! : 0;
  const excludeQcFail = opts.excludeQcFail ?? true;
  const excludeQcWarn = opts.excludeQcWarn ?? false;
  const excludeQcStale = opts.excludeQcStale ?? false;
  const excludeQcUnrated = opts.excludeQcUnrated ?? false;
  const suffixFilter = (opts.suffixFilter ?? "").trim().toLowerCase();
  const isCancelled = opts.isCancelled ?? (() => false);
  const warnings: string[] = [];

  if (opts.hasUnsavedQcDrafts) {
    warnings.push(
      "Unsaved QC Gallery draft ratings exist in this browser; only committed qc_ratings.tsv is used here. Export/Save qc_ratings.tsv in QC Gallery first to include recent ratings.",
    );
  }

  if (maskMode === "eeg_bids_qc") {
    return runEegCohort(fs, deps, {
      root,
      roiLabel,
      suffixFilter,
      excludeQcFail,
      excludeQcWarn,
      excludeQcStale,
      excludeQcUnrated,
      isCancelled,
      onProgress: opts.onProgress,
      warnings,
    });
  }

  // 1. Discover NIfTI files under root (bounded, no symlinks, no hidden internal dirs).
  const allNiftis: string[] = [];
  let truncated = false;
  const walk = async (dir: string): Promise<void> => {
    if (isCancelled() || truncated) return;
    let items: CohortFsEntry[];
    try {
      items = await fs.list(dir);
    } catch {
      return;
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (isCancelled()) return;
      if (item.symlink || item.name.startsWith(".")) continue;
      if (item.dir) {
        await walk(normalizeRel(item.path));
      } else if (isNiftiPath(item.name)) {
        if (allNiftis.length >= MAX_COHORT_SCAN_FILES) {
          truncated = true;
          return;
        }
        allNiftis.push(normalizeRel(item.path));
      }
    }
  };
  await walk(root);
  if (isCancelled()) {
    return {
      root,
      maskMode,
      roiLabel,
      rows: [],
      participantsColumns: [],
      includedCount: 0,
      excludedCount: 0,
      totalScans: 0,
      includedScans: 0,
      excludedScans: 0,
      truncated,
      cancelled: true,
      warnings,
    };
  }

  if (truncated) {
    warnings.push(`Scan capped at ${MAX_COHORT_SCAN_FILES} NIfTI files under /data/${root || "."}.`);
  }

  // 2. Load participants.tsv and committed qc_ratings.tsv if present under root.
  const joinRoot = (name: string) => (root ? `${root}/${name}` : name);
  let participantsColumns: string[] = [];
  let participantsById = new Map<string, Record<string, string>>();
  try {
    const pSt = await fs.stat(joinRoot("participants.tsv"));
    if (!pSt.dir && !pSt.symlink && pSt.size <= 8 * 1024 * 1024) {
      const pBytes = await fs.read(joinRoot("participants.tsv"));
      const parsed = parseParticipantsTsv(new TextDecoder().decode(pBytes));
      participantsColumns = parsed.columns;
      participantsById = parsed.byId;
      warnings.push(...parsed.warnings);
    }
  } catch {
    // Optional in non-BIDS folders
  }

  let qcByPath = new Map<string, ParsedQcRow>();
  try {
    const qSt = await fs.stat(joinRoot("qc_ratings.tsv"));
    if (!qSt.dir && !qSt.symlink && qSt.size <= 8 * 1024 * 1024) {
      const qBytes = await fs.read(joinRoot("qc_ratings.tsv"));
      const parsed = parseCommittedQcTsv(new TextDecoder().decode(qBytes), deps);
      qcByPath = parsed.byPath;
      warnings.push(...parsed.warnings);
    }
  } catch {
    // Optional when no QC ratings have been committed yet
  }

  const maskPaths = allNiftis.filter((p) => isMaskOrSegPath(p));
  const dsegPaths = maskPaths.filter((p) => deps.classifyOverlayRule(p) === "dseg");
  const scanPaths = allNiftis.filter((p) => {
    if (isMaskOrSegPath(p)) return false;
    if (suffixFilter) {
      const stem = extractBidsStem(p).toLowerCase();
      if (!stem.endsWith(`_${suffixFilter}`) && stem !== suffixFilter) return false;
    }
    return true;
  });

  const rows: CohortRow[] = [];
  let cancelled = isCancelled();
  let includedScans = 0;
  let excludedScans = 0;
  let rowCapWarned = false;
  const lutCache = new Map<string, Map<number, string> | null>();

  const loadLutForMask = async (maskPath: string): Promise<Map<number, string>> => {
    const stemNoExt = maskPath.replace(/\.nii(?:\.gz)?$/i, "");
    const candidates = [
      `${stemNoExt}.tsv`,
      `${stemNoExt}.lut`,
      `${stemNoExt}.txt`,
      joinRoot("dseg.tsv"),
    ];
    for (const cand of candidates) {
      if (lutCache.has(cand)) {
        const hit = lutCache.get(cand);
        if (hit) return hit;
        continue;
      }
      try {
        const lst = await fs.stat(cand);
        if (!lst.dir && !lst.symlink && lst.size <= 2 * 1024 * 1024) {
          const bytes = await fs.read(cand);
          const parsed = parseLabelLut(new TextDecoder().decode(bytes));
          if (parsed.size > 0) {
            lutCache.set(cand, parsed);
            return parsed;
          }
        }
      } catch {}
      lutCache.set(cand, null);
    }
    return new Map();
  };

  for (let idx = 0; idx < scanPaths.length; idx++) {
    if (isCancelled()) {
      cancelled = true;
      break;
    }
    if (rows.length >= MAX_COHORT_TOTAL_ROWS) {
      truncated = true;
      if (!rowCapWarned) {
        rowCapWarned = true;
        warnings.push(`Cohort output capped at ${MAX_COHORT_TOTAL_ROWS.toLocaleString()} rows.`);
      }
      break;
    }
    const scanPath = scanPaths[idx];
    opts.onProgress?.(idx, scanPaths.length, scanPath);

    const participantId = extractSubject(scanPath);
    const sessionId = extractSession(scanPath);
    const demo = participantId ? (participantsById.get(participantId) ?? {}) : {};

    // Look up committed QC by full /data-relative path or root-relative path.
    const rootRel = root && scanPath.startsWith(`${root}/`) ? scanPath.slice(root.length + 1) : scanPath;
    const qc = qcByPath.get(scanPath) ?? qcByPath.get(rootRel);
    const qcRating: CohortRow["qcRating"] = qc?.rating ?? "unrated";
    const qcNote = qc?.note ?? "";

    const makeRow = (patch: Partial<CohortRow>): CohortRow => ({
      participantId,
      sessionId,
      scanPath,
      maskPath: "",
      qcRating,
      qcStatus: qcRating,
      qcNote,
      included: false,
      excludedReason: "",
      voxelCount: 0,
      finiteCount: 0,
      volumeMm3: Number.NaN,
      mean: Number.NaN,
      std: Number.NaN,
      median: Number.NaN,
      q25: Number.NaN,
      q75: Number.NaN,
      iqr: Number.NaN,
      min: Number.NaN,
      max: Number.NaN,
      participants: demo,
      ...patch,
    });

    const pushExcluded = (patch: Partial<CohortRow>) => {
      excludedScans++;
      rows.push(makeRow(patch));
    };

    let st: CohortFsStat;
    try {
      st = await fs.stat(scanPath);
    } catch {
      pushExcluded({ excludedReason: "read_error" });
      continue;
    }
    if (st.symlink || st.dir) {
      pushExcluded({ excludedReason: "read_error" });
      continue;
    }

    // Preliminary staleness check (size/mtime, matching QC Gallery's 1000 ms tolerance) before loading image bytes.
    let qcStatus: CohortQcStatus = qcRating;
    if (qc && qcRating !== "unrated") {
      if (qc.ratedSize !== undefined && qc.ratedSize !== st.size) {
        qcStatus = "stale";
      } else if (
        qc.ratedFingerprint === undefined &&
        qc.ratedMtimeMs !== undefined &&
        Math.abs(qc.ratedMtimeMs - st.mtimeMs) > 1000
      ) {
        qcStatus = "stale";
      }
    }

    const usesPairedMask = maskMode === "paired_mask" || maskMode === "dseg_all_labels";

    // Resolve paired mask early so overlay-path staleness can also be checked BEFORE loading voxels!
    // In `dseg_all_labels` mode, rank ONLY `_dseg` candidates so a sibling `_mask` never shadows a valid `_dseg`.
    let pairedMask: string | undefined;
    let nonDsegFallbackMask: string | undefined;
    if (usesPairedMask) {
      const candidates = maskMode === "dseg_all_labels" ? dsegPaths : maskPaths;
      const pair = pairMaskForScan(scanPath, candidates);
      if (pair.status === "ambiguous") {
        warnings.push(`Ambiguous mask pairing for "${scanPath}": ${pair.candidates.join(", ")}`);
        pushExcluded({ qcStatus, excludedReason: "mask_ambiguous" });
        continue;
      }
      if (pair.status === "matched") {
        pairedMask = pair.path;
      } else if (maskMode === "dseg_all_labels") {
        const anyPair = pairMaskForScan(scanPath, maskPaths);
        if (anyPair.status === "matched") {
          nonDsegFallbackMask = anyPair.path;
        }
      }
    }

    // Match QC Gallery staleness rule (qc-gallery.ts _isStale) ONLY when cohort is actually
    // evaluating a paired overlay mask (`paired_mask` or `dseg_all_labels`):
    // - A fingerprinted rating compares BOTH overlay paths including empty values (so adding a paired
    //   mask to a previously overlay-free fingerprinted rating marks it stale before loading voxels).
    // - Any rating with a recorded overlay_path that differs from the current paired mask is also stale.
    // - In maskless modes (`nonzero_voxels`, `all_voxels`), no mask is used so a sibling QC overlay_path
    //   must NOT falsely mark an unchanged scan stale.
    if (usesPairedMask && qc && qcRating !== "unrated") {
      const curOvPath = pairedMask ?? "";
      const curOvRel = curOvPath && root && curOvPath.startsWith(`${root}/`)
        ? curOvPath.slice(root.length + 1)
        : curOvPath;
      const ratedOvPath = qc.ratedOverlayPath ?? "";
      const overlayMatches =
        ratedOvPath === curOvPath || (Boolean(curOvRel) && ratedOvPath === curOvRel);
      if (qc.ratedFingerprint) {
        if (!overlayMatches) qcStatus = "stale";
      } else if (ratedOvPath && curOvPath && !overlayMatches) {
        qcStatus = "stale";
      }
    }

    // Apply configured exclusions BEFORE loading voxel payloads!
    if (excludeQcFail && qcRating === "fail") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_fail" });
      continue;
    }
    if (excludeQcWarn && qcRating === "warn") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_warn" });
      continue;
    }
    if (excludeQcUnrated && qcRating === "unrated") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_unrated" });
      continue;
    }
    if (excludeQcStale && qcStatus === "stale") {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_stale" });
      continue;
    }
    const fileLimit = maskMode === "fmri_dwi_4d_qc" ? MAX_COHORT_4D_FILE_BYTES : MAX_COHORT_FILE_BYTES;
    if (st.size > fileLimit) {
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "file_too_large" });
      continue;
    }
    if (maskMode === "dseg_all_labels" && !pairedMask) {
      if (nonDsegFallbackMask) {
        pushExcluded({ qcStatus, maskPath: nonDsegFallbackMask, excludedReason: "not_dseg_mask" });
      } else {
        pushExcluded({ qcStatus, excludedReason: "mask_missing" });
      }
      continue;
    }
    if (usesPairedMask && !pairedMask) {
      pushExcluded({ qcStatus, excludedReason: "mask_missing" });
      continue;
    }

    // Load scan frame 0 bounded.
    let scanData: { header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array };
    try {
      scanData = await deps.readBoundedFrame0(fs, scanPath, st.size, isCancelled);
    } catch (err) {
      if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
        cancelled = true;
        break;
      }
      pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "read_error" });
      continue;
    }

    // Verify content fingerprint staleness if QC recorded a fingerprint.
    if (qc?.ratedFingerprint && qcRating !== "unrated") {
      const fp = await deps.computeContentFingerprint(st.size, scanData.headerBytes, scanData.frameBytes);
      if (fp !== qc.ratedFingerprint) {
        qcStatus = "stale";
        if (excludeQcStale) {
          pushExcluded({ qcStatus, maskPath: pairedMask ?? "", excludedReason: "qc_stale" });
          continue;
        }
      }
    }

    // Load paired mask frame 0 and enforce strict geometry check (never resample).
    let maskData: { header: ParsedNiftiHeader; headerBytes: Uint8Array; frameBytes: Uint8Array } | undefined;
    let maskRule: "mask" | "dseg" | "probseg" = "mask";
    let maskSize = 0;
    if (pairedMask) {
      try {
        const mst = await fs.stat(pairedMask);
        if (mst.symlink || mst.dir || mst.size > MAX_COHORT_FILE_BYTES) {
          pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "read_error" });
          continue;
        }
        maskSize = mst.size;
        maskData = await deps.readBoundedFrame0(fs, pairedMask, maskSize, isCancelled);
        maskRule = deps.classifyOverlayRule(pairedMask);
      } catch (err) {
        if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
          cancelled = true;
          break;
        }
        pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "read_error" });
        continue;
      }

      const geom = deps.checkOverlayGeometry(scanData.header, maskData.header);
      if (!geom.ok) {
        pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "geometry_mismatch" });
        continue;
      }

      // Check overlay fingerprint staleness if QC recorded one for this overlay.
      if (qc?.ratedOverlayPath && qc.ratedOverlayFingerprint) {
        const maskRel = root && pairedMask.startsWith(`${root}/`) ? pairedMask.slice(root.length + 1) : pairedMask;
        if (qc.ratedOverlayPath === pairedMask || qc.ratedOverlayPath === maskRel) {
          const ovFp = await deps.computeContentFingerprint(maskSize, maskData.headerBytes, maskData.frameBytes);
          if (ovFp !== qc.ratedOverlayFingerprint) {
            qcStatus = "stale";
            if (excludeQcStale) {
              pushExcluded({ qcStatus, maskPath: pairedMask, excludedReason: "qc_stale" });
              continue;
            }
          }
        }
      }
    }

    // Aggregate voxels across frame 0.
    const hdr = scanData.header;
    const totalVox = hdr.nx * hdr.ny * hdr.nz;
    const scanDv = new DataView(
      scanData.frameBytes.buffer,
      scanData.frameBytes.byteOffset,
      scanData.frameBytes.byteLength,
    );
    const maskDv = maskData
      ? new DataView(maskData.frameBytes.buffer, maskData.frameBytes.byteOffset, maskData.frameBytes.byteLength)
      : undefined;
    const voxVol = headerVoxelVolumeMm3(hdr);

    if (maskMode === "fmri_dwi_4d_qc") {
      if (hdr.nt < 3) {
        pushExcluded({
          qcStatus,
          scanKind: "3d",
          frames4d: hdr.nt,
          excludedReason: "not_4d_scan",
        });
        await yieldTick();
        continue;
      }

      // Detect DWI by `_dwi` suffix OR presence of sibling `.bval` sidecar.
      const isDwiSuffix = /_dwi\.nii(?:\.gz)?$/i.test(scanPath);
      const sidecarPaths = deps.deriveDwiSidecarPaths?.(scanPath);
      let bvalText: string | undefined;
      let bvalBytes: number | undefined;
      let bvecText: string | undefined;
      let bvecBytes: number | undefined;
      let bvalOversized = false;

      if (sidecarPaths) {
        try {
          const bvSt = await fs.stat(sidecarPaths.bvalPath);
          if (!bvSt.dir && !bvSt.symlink) {
            bvalBytes = bvSt.size;
            if (bvSt.size <= MAX_COHORT_DWI_SIDECAR_BYTES) {
              const rawBv = await fs.read(sidecarPaths.bvalPath);
              bvalText = new TextDecoder("utf-8").decode(rawBv);
            } else {
              bvalOversized = true;
            }
          }
        } catch {}
      }

      if (isDwiSuffix || bvalText !== undefined || bvalOversized) {
        // Validate full 4D DWI payload integrity (uncompressed length & gzip stream) before including.
        if (deps.streamNiftiFrames) {
          try {
            const verifyRes = await deps.streamNiftiFrames(
              fs,
              scanPath,
              st.size,
              { validateOnly: true, isCancelled },
              () => {},
            );
            if (isCancelled()) {
              cancelled = true;
              break;
            }
            if (verifyRes.framesRead !== hdr.nt) {
              warnings.push(`4D DWI truncated "${scanPath}": expected ${hdr.nt} frames, read ${verifyRes.framesRead}.`);
              pushExcluded({
                qcStatus,
                scanKind: "dwi",
                frames4d: hdr.nt,
                excludedReason: "read_error",
              });
              await yieldTick();
              continue;
            }
          } catch (err) {
            if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
              cancelled = true;
              break;
            }
            const msg = err instanceof Error ? err.message : String(err);
            warnings.push(`4D DWI payload verification failed for "${scanPath}": ${msg}`);
            pushExcluded({
              qcStatus,
              scanKind: "dwi",
              frames4d: hdr.nt,
              excludedReason: isCapError(err, msg) ? "file_too_large" : "read_error",
            });
            await yieldTick();
            continue;
          }
        }

        if (sidecarPaths && bvalText !== undefined) {
          try {
            const bvcSt = await fs.stat(sidecarPaths.bvecPath);
            if (!bvcSt.dir && !bvcSt.symlink) {
              bvecBytes = bvcSt.size;
              if (bvcSt.size <= MAX_COHORT_DWI_SIDECAR_BYTES) {
                const rawBvc = await fs.read(sidecarPaths.bvecPath);
                bvecText = new TextDecoder("utf-8").decode(rawBvc);
              } else {
                bvecText = "";
              }
            }
          } catch {}
        }

        let dwiShells = "";
        let dwiB0Count: number | undefined;
        let dwiOk = false;
        let dwiWarnings = "";
        if (bvalOversized) {
          dwiWarnings = `.bval exceeds ${MAX_COHORT_DWI_SIDECAR_BYTES} byte cap`;
        } else if (bvalText === undefined) {
          dwiWarnings = "Missing sibling .bval sidecar (BIDS inheritance not checked)";
        } else if (deps.inspectDwiSidecars) {
          const dwi = deps.inspectDwiSidecars({
            bvalText,
            bvecText,
            bvalBytes,
            bvecBytes,
            niftiFrames: hdr.nt,
          });
          dwiOk = dwi.ok;
          dwiB0Count = dwi.b0Count;
          dwiShells = dwi.shells.map((s) => (s.isB0 ? `b=0(${s.count})` : `b=${s.nominalB}(${s.count})`)).join("; ");
          dwiWarnings = [...dwi.errors, ...dwi.warnings].join("; ");
        } else {
          dwiWarnings = "DWI inspector unavailable";
        }

        includedScans++;
        rows.push(makeRow({
          qcStatus,
          included: true,
          excludedReason: "",
          voxelCount: totalVox,
          finiteCount: totalVox,
          volumeMm3: totalVox * voxVol,
          scanKind: "dwi",
          frames4d: hdr.nt,
          dwiShells,
          dwiB0Count,
          dwiOk,
          dwiWarnings,
        }));
        await yieldTick();
        continue;
      }

      // 4D BOLD / non-DWI scan: stream two passes for global tSNR + DVARS without loading 4D into RAM.
      if (!deps.streamNiftiFrames || !deps.computeFmriQcFromFrameStream) {
        pushExcluded({ qcStatus, frames4d: hdr.nt, excludedReason: "read_error" });
        await yieldTick();
        continue;
      }

      const initialSize = st.size;
      const initialMtime = st.mtimeMs;
      let passNum = 0;
      let mutatedMidRun = false;
      try {
        const qc4d = await deps.computeFmriQcFromFrameStream({
          volumeId: scanPath,
          nVox3D: totalVox,
          frames: hdr.nt,
          shouldCancel: isCancelled,
          streamPass: async (onFrame) => {
            passNum++;
            if (passNum > 1) {
              const curSt = await fs.stat(scanPath);
              if (curSt.size !== initialSize || curSt.mtimeMs !== initialMtime) {
                mutatedMidRun = true;
                throw new Error("File changed between streaming passes");
              }
            }
            const res = await deps.streamNiftiFrames!(
              fs,
              scanPath,
              initialSize,
              { isCancelled },
              (frameIdx, scaled) => onFrame(frameIdx, scaled),
            );
            return res.framesRead;
          },
        });
        if (qc4d.cancelled || isCancelled()) {
          cancelled = true;
          break;
        }
        if (qc4d.error) {
          warnings.push(`4D QC skipped "${scanPath}": ${qc4d.error}`);
          pushExcluded({
            qcStatus,
            scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
            frames4d: hdr.nt,
            excludedReason: /\bexceed(?:s|ing)?\b/i.test(qc4d.error) ? "file_too_large" : "fmri_qc_error",
          });
          await yieldTick();
          continue;
        }
        // Wave N2: optional paired 6-DOF motion sidecar (.par or *_desc-confounds_timeseries.tsv) for Power FD.
        let meanFdMm: number | undefined;
        let maxFdMm: number | undefined;
        let fdOver05Pct: number | undefined;
        let fdSpikeCount: number | undefined;
        let motionWarnings = "";
        if (deps.deriveMotionSidecarCandidates && deps.inspectMotionSidecarText) {
          const candidates = deps.deriveMotionSidecarCandidates(scanPath);
          const matched: { cand: MotionSidecarCandidate; size: number }[] = [];
          for (const cand of candidates) {
            try {
              const mst = await fs.stat(cand.path);
              if (!mst.dir && !mst.symlink) {
                matched.push({ cand, size: mst.size });
              }
            } catch {}
          }
          if (matched.length > 0) {
            const win = matched[0];
            if (win.size > MAX_COHORT_MOTION_SIDECAR_BYTES) {
              motionWarnings = `Motion sidecar "${win.cand.path}" exceeds ${MAX_COHORT_MOTION_SIDECAR_BYTES} byte cap`;
            } else {
              try {
                const mBytes = await fs.read(win.cand.path);
                const fdRes = deps.inspectMotionSidecarText(new TextDecoder("utf-8").decode(mBytes), {
                  path: win.cand.path,
                  format: win.cand.format,
                  byteLength: mBytes.byteLength,
                  niftiFrames: qc4d.frames,
                });
                const mWarns = [...fdRes.errors, ...fdRes.warnings];
                if (matched.length > 1) {
                  mWarns.push(`multiple motion sidecars matched; used ${win.cand.path}`);
                }
                motionWarnings = mWarns.join("; ");
                if (fdRes.ok) {
                  meanFdMm = fdRes.meanFdMm;
                  maxFdMm = fdRes.maxFdMm;
                  fdOver05Pct = fdRes.fdOver05Pct;
                  fdSpikeCount = fdRes.fdOver05Count;
                }
              } catch (mErr) {
                motionWarnings = `Motion read error: ${mErr instanceof Error ? mErr.message : String(mErr)}`;
              }
            }
          }
        }
        includedScans++;
        rows.push(makeRow({
          qcStatus,
          included: true,
          excludedReason: "",
          voxelCount: qc4d.foregroundVoxels,
          finiteCount: qc4d.validTsnrVoxels,
          volumeMm3: qc4d.foregroundVoxels * voxVol,
          scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
          frames4d: qc4d.frames,
          meanTsnr: qc4d.meanTsnr,
          medianTsnr: qc4d.medianTsnr,
          dvarsMedian: qc4d.dvarsMedian,
          dvarsIqr: qc4d.dvarsIqr,
          dvarsSpikeCount: qc4d.spikeFrames.length,
          dvarsSpikeFrames: qc4d.spikeFrames.join(","),
          meanFdMm,
          maxFdMm,
          fdOver05Pct,
          fdSpikeCount,
          motionWarnings,
        }));
      } catch (err) {
        if (isCancelled() || (err instanceof Error && err.message === "Cancelled")) {
          cancelled = true;
          break;
        }
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`4D QC failed for "${scanPath}": ${msg}`);
        pushExcluded({
          qcStatus,
          scanKind: /_bold\.nii(?:\.gz)?$/i.test(scanPath) ? "bold" : "other_4d",
          frames4d: hdr.nt,
          excludedReason: mutatedMidRun
            ? "file_changed_during_qc"
            : isCapError(err, msg)
              ? "file_too_large"
              : "read_error",
        });
      }
      await yieldTick();
      continue;
    }

    if (maskMode === "dseg_all_labels" && maskData && maskDv && pairedMask) {
      const lut = await loadLutForMask(pairedMask);
      interface LabelAcc {
        voxelCount: number;
        finiteCount: number;
        mean: number;
        m2: number;
        min: number;
        max: number;
        finiteVals: number[];
      }
      const byLabel = new Map<number, LabelAcc>();
      let totalFiniteStored = 0;
      let quantileCapped = false;
      let labelCapHit = false;
      let nonIntCount = 0;

      for (let v = 0; v < totalVox; v++) {
        const mRaw = deps.readVoxel(
          maskDv,
          v * maskData.header.bytesPerVoxel,
          maskData.header.datatype,
          maskData.header.littleEndian,
        );
        const mVal = Number.isFinite(mRaw) ? mRaw * maskData.header.slope + maskData.header.inter : Number.NaN;
        if (!Number.isFinite(mVal) || mVal <= 0) continue;
        const rounded = Math.round(mVal);
        if (rounded <= 0 || Math.abs(mVal - rounded) > LABEL_INT_TOLERANCE) {
          nonIntCount++;
          continue;
        }
        let acc = byLabel.get(rounded);
        if (!acc) {
          if (byLabel.size >= MAX_ALL_LABELS_PER_SCAN) {
            labelCapHit = true;
            continue;
          }
          acc = {
            voxelCount: 0,
            finiteCount: 0,
            mean: 0,
            m2: 0,
            min: Number.POSITIVE_INFINITY,
            max: Number.NEGATIVE_INFINITY,
            finiteVals: [],
          };
          byLabel.set(rounded, acc);
        }
        acc.voxelCount++;
        const sRaw = deps.readVoxel(scanDv, v * hdr.bytesPerVoxel, hdr.datatype, hdr.littleEndian);
        const sVal = Number.isFinite(sRaw) ? sRaw * hdr.slope + hdr.inter : Number.NaN;
        if (!Number.isFinite(sVal)) continue;
        acc.finiteCount++;
        const delta = sVal - acc.mean;
        acc.mean += delta / acc.finiteCount;
        acc.m2 += delta * (sVal - acc.mean);
        if (sVal < acc.min) acc.min = sVal;
        if (sVal > acc.max) acc.max = sVal;
        if (totalFiniteStored < MAX_QUANTILE_VOXELS) {
          acc.finiteVals.push(sVal);
          totalFiniteStored++;
        } else {
          quantileCapped = true;
        }
      }

      if (nonIntCount > 0) {
        warnings.push(`Ignored ${nonIntCount.toLocaleString()} non-integer voxel(s) in _dseg mask "${pairedMask}".`);
      }
      if (labelCapHit) {
        warnings.push(`Label count for "${scanPath}" capped at first ${MAX_ALL_LABELS_PER_SCAN} distinct positive labels.`);
      }
      if (quantileCapped) {
        warnings.push(`Quantiles for "${scanPath}" capped at ${MAX_QUANTILE_VOXELS.toLocaleString()} shared finite voxels across labels.`);
      }

      const validLabels = [...byLabel.entries()]
        .filter(([, acc]) => acc.voxelCount > 0 && acc.finiteCount > 0)
        .sort((a, b) => a[0] - b[0]);

      if (validLabels.length === 0) {
        pushExcluded({
          qcStatus,
          maskPath: pairedMask,
          excludedReason: "empty_roi",
        });
        await yieldTick();
        continue;
      }

      includedScans++;
      for (const [labelId, acc] of validLabels) {
        if (rows.length >= MAX_COHORT_TOTAL_ROWS) {
          truncated = true;
          if (!rowCapWarned) {
            rowCapWarned = true;
            warnings.push(`Cohort output capped at ${MAX_COHORT_TOTAL_ROWS.toLocaleString()} rows.`);
          }
          break;
        }
        const sorted = new Float64Array(acc.finiteVals);
        sorted.sort();
        const q25 = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.25) : Number.NaN;
        const median = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.5) : Number.NaN;
        const q75 = sorted.length > 0 ? numpyLinearQuantile(sorted, 0.75) : Number.NaN;
        rows.push(makeRow({
          qcStatus,
          maskPath: pairedMask,
          roiLabel: labelId,
          roiName: lut.get(labelId) ?? "",
          included: true,
          excludedReason: "",
          voxelCount: acc.voxelCount,
          finiteCount: acc.finiteCount,
          volumeMm3: acc.voxelCount * voxVol,
          mean: acc.mean,
          std: Math.sqrt(acc.m2 / acc.finiteCount),
          median,
          q25,
          q75,
          iqr: q75 - q25,
          min: acc.min,
          max: acc.max,
        }));
      }

      await yieldTick();
      continue;
    }

    let voxelCount = 0;
    let finiteCount = 0;
    let mean = 0;
    let m2 = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    const finiteVals: number[] = [];
    let quantileCapped = false;

    for (let v = 0; v < totalVox; v++) {
      if (maskData && maskDv) {
        const mRaw = deps.readVoxel(
          maskDv,
          v * maskData.header.bytesPerVoxel,
          maskData.header.datatype,
          maskData.header.littleEndian,
        );
        const mVal = Number.isFinite(mRaw) ? mRaw * maskData.header.slope + maskData.header.inter : Number.NaN;
        if (!Number.isFinite(mVal)) continue;
        if (maskRule === "probseg") {
          if (mVal < 0.5) continue;
        } else if (maskRule === "dseg") {
          const rounded = Math.round(mVal);
          if (roiLabel > 0 ? rounded !== roiLabel : rounded <= 0) continue;
        } else {
          if (mVal <= 0) continue;
        }
      }

      const sRaw = deps.readVoxel(scanDv, v * hdr.bytesPerVoxel, hdr.datatype, hdr.littleEndian);
      const sVal = Number.isFinite(sRaw) ? sRaw * hdr.slope + hdr.inter : Number.NaN;
      if (!maskData && maskMode === "nonzero_voxels") {
        if (!Number.isFinite(sVal) || sVal === 0) continue;
      }

      voxelCount++;
      if (!Number.isFinite(sVal)) continue;
      finiteCount++;
      const delta = sVal - mean;
      mean += delta / finiteCount;
      m2 += delta * (sVal - mean);
      if (sVal < min) min = sVal;
      if (sVal > max) max = sVal;
      if (finiteVals.length < MAX_QUANTILE_VOXELS) {
        finiteVals.push(sVal);
      } else {
        quantileCapped = true;
      }
    }

    if (voxelCount === 0 || finiteCount === 0) {
      pushExcluded({
        qcStatus,
        maskPath: pairedMask ?? "",
        voxelCount,
        finiteCount,
        excludedReason: "empty_roi",
      });
      await yieldTick();
      continue;
    }

    if (quantileCapped) {
      warnings.push(`Quantiles for "${scanPath}" capped at first ${MAX_QUANTILE_VOXELS.toLocaleString()} finite voxels.`);
    }

    const sorted = new Float64Array(finiteVals);
    sorted.sort();
    const q25 = numpyLinearQuantile(sorted, 0.25);
    const median = numpyLinearQuantile(sorted, 0.5);
    const q75 = numpyLinearQuantile(sorted, 0.75);

    let singleRoiName: string | undefined;
    if (pairedMask && maskRule === "dseg" && roiLabel > 0) {
      const lut = await loadLutForMask(pairedMask);
      singleRoiName = lut.get(roiLabel) ?? "";
    }

    includedScans++;
    rows.push(makeRow({
      qcStatus,
      maskPath: pairedMask ?? "",
      ...(roiLabel > 0 ? { roiLabel, roiName: singleRoiName ?? "" } : {}),
      included: true,
      excludedReason: "",
      voxelCount,
      finiteCount,
      volumeMm3: voxelCount * voxVol,
      mean,
      std: Math.sqrt(m2 / finiteCount),
      median,
      q25,
      q75,
      iqr: q75 - q25,
      min,
      max,
    }));

    await yieldTick();
  }

  if (isCancelled()) cancelled = true;
  opts.onProgress?.(scanPaths.length, scanPaths.length, "");

  const includedCount = rows.filter((r) => r.included).length;
  return {
    root,
    maskMode,
    roiLabel,
    rows,
    participantsColumns,
    includedCount,
    excludedCount: rows.length - includedCount,
    totalScans: scanPaths.length,
    includedScans,
    excludedScans,
    truncated,
    cancelled,
    warnings,
  };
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
