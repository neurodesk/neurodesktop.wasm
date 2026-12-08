/**
 * Shared types, bounded caps, and path helpers for the BIDS Cohort & ROI Summary engine.
 */

import type { DwiInspectionResult } from "./dwi-core.ts";
import type { EegHeaderProbeFs, EegHeaderSummary } from "./eeg-parsers.ts";
import type { GlobalFmriQcResult } from "./fmri-qc-core.ts";
import type { MotionSidecarCandidate, MotionSidecarFormat, PowerFdResult } from "./motion-core.ts";
import type { NiftiRangeReader, OverlayRule, ParsedNiftiHeader } from "./nifti-slices.ts";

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

export const QC_TSV_SPREADSHEET_FORMAT = "spreadsheet-v1";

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

export interface ParsedQcRow {
  rating: "pass" | "warn" | "fail" | "unrated";
  note: string;
  ratedSize?: number;
  ratedMtimeMs?: number;
  ratedFingerprint?: string;
  ratedOverlayPath?: string;
  ratedOverlayFingerprint?: string;
}

export function normalizeRel(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "");
}

export function isNiftiPath(path: string): boolean {
  return /\.nii(?:\.gz)?$/i.test(path);
}

export function isMaskOrSegPath(path: string): boolean {
  return /_(?:mask|dseg|probseg)\.nii(?:\.gz)?$/i.test(path);
}

export function extractSubject(relPath: string): string {
  const m = /(?:^|\/)(sub-[A-Za-z0-9]+)(?:\/|_|$)/.exec(relPath);
  return m ? m[1] : "";
}

export function extractSession(relPath: string): string {
  const m = /(?:^|\/)(ses-[A-Za-z0-9]+)(?:\/|_|$)/.exec(relPath);
  return m ? m[1] : "";
}

export function extractBidsStem(path: string): string {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  return leaf.replace(/\.nii(?:\.gz)?$/i, "");
}

export function isCapError(err: unknown, msg: string): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "SIZE_CAP" || code === "SAMPLE_CAP") return true;
  return /\bexceed(?:s|ing)?\b/i.test(msg);
}

export function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
