/**
 * Pure, zero-VM 6-DOF Head Motion & Power (2012) Framewise Displacement (FD) module (Wave N2).
 *
 * ZERO runtime relative imports so Node 24 tests, `src/niivue/`, and `jupyter/src/cohort-engine.ts`
 * (via `CohortRuntimeDeps`) can share the exact same implementation cleanly.
 *
 * Supported formats (selected explicitly by format/filename/header, never guessed from magnitudes):
 *  - FSL MCFLIRT `*.par`: 6 whitespace-separated columns `[rot_x, rot_y, rot_z, trans_x, trans_y, trans_z]`
 *    with rotations in radians and translations in mm.
 *  - fMRIPrep / BIDS `*_desc-confounds_timeseries.tsv` (and legacy `*_desc-confounds_regressors.tsv`):
 *    tab-separated with header columns `trans_x`, `trans_y`, `trans_z`, `rot_x`, `rot_y`, `rot_z`
 *    in any column order (translations in mm, rotations in radians; `n/a`/`nan`/empty -> NaN).
 *
 * Power et al. (2012) FD formula on a 50 mm radius sphere:
 *   FD[0] = 0
 *   FD[t] = |Δtx| + |Δty| + |Δtz| + R * (|Δrx| + |Δry| + |Δrz|),  t >= 1 (R = 50 mm)
 * If either row `t` or `t - 1` contains a non-finite parameter, `FD[t] = NaN` (gap preserved).
 * Summary metrics (`meanFdMm`, `maxFdMm`, `fdOver05Count`, `fdOver05Pct`) are computed over
 * finite `t >= 1` transitions (reporting `validTransitions` denominator explicitly).
 */

export const POWER_FD_RADIUS_MM = 50;
export const DEFAULT_FD_SCRUB_THRESHOLD_MM = 0.5;
export const STRICT_FD_THRESHOLD_MM = 0.2;
export const MAX_MOTION_SIDECAR_BYTES = 32 * 1024 * 1024;
export const MAX_MOTION_FRAMES = 100_000;
export const MAX_SCRUB_TSV_CELLS = 2_000_000;
const MAX_PARSE_ERRORS = 16;

export type MotionSidecarFormat = "mcflirt_par" | "fmriprep_confounds" | "spm_rp";

export interface MotionSidecarCandidate {
  path: string;
  format: MotionSidecarFormat;
}

export interface Motion6DofRow {
  rotX: number;
  rotY: number;
  rotZ: number;
  transX: number;
  transY: number;
  transZ: number;
}

export interface ParsedMotionSidecar {
  ok: boolean;
  format: MotionSidecarFormat;
  rows: Motion6DofRow[];
  errors: string[];
  warnings: string[];
}

export interface PowerFdResult {
  ok: boolean;
  format: MotionSidecarFormat;
  sourcePath?: string;
  frames: number;
  niftiFrames?: number;
  frameCountMismatch: boolean;
  radiusMm: number;
  scrubThresholdMm: number;
  strictThresholdMm: number;
  /** Length = `frames`. `fd[0] = 0`; `fd[t]` is `NaN` when row `t` or `t - 1` is non-finite. */
  fd: Float64Array;
  /** Count of finite transitions (`t >= 1`) included in summary statistics. */
  validTransitions: number;
  /** Frame indices (`t >= 1`) with non-finite FD due to missing/n/a motion parameters. */
  missingFdFrames: number[];
  /** Mean FD (mm) over finite `t >= 1` transitions (`NaN` if none). */
  meanFdMm: number;
  /** Max FD (mm) over finite `t >= 1` transitions (`NaN` if none). */
  maxFdMm: number;
  /** Count of finite `t >= 1` frames strictly exceeding `scrubThresholdMm` (default 0.5 mm). */
  fdOver05Count: number;
  /** Percentage (`0..100`) of `validTransitions` exceeding `scrubThresholdMm` (`NaN` if none). */
  fdOver05Pct: number;
  /** Count of finite `t >= 1` frames strictly exceeding `strictThresholdMm` (default 0.2 mm). */
  fdOver02Count: number;
  /** Sorted frame indices (`t >= 1`) where `fd[t] > scrubThresholdMm`. */
  scrubFrames: number[];
  errors: string[];
  warnings: string[];
  summaryText: string;
}

const DERIVATIVE_ENTITY_PREFIXES = ["space-", "res-", "den-", "desc-", "part-"];

/**
 * Derives deterministic sibling motion sidecar candidates for a 4D NIfTI path
 * in strict priority order (never crossing runs via loose prefix matching).
 */
export function deriveMotionSidecarCandidates(niftiPath: string): MotionSidecarCandidate[] {
  const cleaned = niftiPath.trim();
  const m = /^(.*?)(\.nii(?:\.gz)?)$/i.exec(cleaned);
  if (!m || !m[1]) return [];
  const stem = m[1];
  const fullPath = m[0];
  const slash = stem.lastIndexOf("/");
  const dirPrefix = slash >= 0 ? stem.slice(0, slash + 1) : "";
  const baseStem = slash >= 0 ? stem.slice(slash + 1) : stem;

  const seen = new Set<string>();
  const out: MotionSidecarCandidate[] = [];
  const push = (path: string, format: MotionSidecarFormat) => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    out.push({ path, format });
  };

  // 1. FSL MCFLIRT output convention matching `fsl-mcflirt.json` (`<stem>.par`).
  push(`${stem}.par`, "mcflirt_par");
  // 2. FSL MCFLIRT / Nipype convention (`<filename>.nii.gz.par` or `.nii.par`).
  push(`${fullPath}.par`, "mcflirt_par");
  // 3. Raw BOLD paired with default MCFLIRT sibling (`<stem>_mcf.par`).
  if (!/_mcf$/i.test(baseStem)) {
    push(`${stem}_mcf.par`, "mcflirt_par");
  }

  // 4. fMRIPrep / BIDS confounds TSV: strip terminal modality suffix and derivative entities,
  // preserving acquisition entities (`sub`, `ses`, `task`, `acq`, `dir`, `run`, `echo`, ...).
  const modStripped = baseStem.replace(/_(bold|sbref|cbv|phase|mcf)$/i, "");
  const parts = modStripped.split("_").filter(Boolean);
  const acqParts = parts.filter(
    (p) => !DERIVATIVE_ENTITY_PREFIXES.some((prefix) => p.toLowerCase().startsWith(prefix)),
  );
  if (acqParts.length > 0) {
    const acqStem = acqParts.join("_");
    push(`${dirPrefix}${acqStem}_desc-confounds_timeseries.tsv`, "fmriprep_confounds");
    const noEchoParts = acqParts.filter((p) => !p.toLowerCase().startsWith("echo-"));
    if (noEchoParts.length > 0 && noEchoParts.length !== acqParts.length) {
      const noEchoStem = noEchoParts.join("_");
      push(`${dirPrefix}${noEchoStem}_desc-confounds_timeseries.tsv`, "fmriprep_confounds");
    }
    push(`${dirPrefix}${acqStem}_desc-confounds_regressors.tsv`, "fmriprep_confounds");
    if (noEchoParts.length > 0 && noEchoParts.length !== acqParts.length) {
      push(`${dirPrefix}${noEchoParts.join("_")}_desc-confounds_regressors.tsv`, "fmriprep_confounds");
    }
  }
  push(`${stem}_desc-confounds_timeseries.tsv`, "fmriprep_confounds");

  // 5. SPM realign `rp_*.txt` (translation-first `[tx, ty, tz, rx, ry, rz]`, strictly `.nii` inputs).
  if (/\.nii$/i.test(fullPath)) {
    push(`${dirPrefix}rp_${baseStem}.txt`, "spm_rp");
    push(`${dirPrefix}rp_a${baseStem}.txt`, "spm_rp");
    if (baseStem.length > 1 && baseStem[0] === "r") {
      push(`${dirPrefix}rp_${baseStem.slice(1)}.txt`, "spm_rp");
    }
  }

  return out;
}

function isNaToken(token: string): boolean {
  const lower = token.trim().toLowerCase();
  return lower === "" || lower === "n/a" || lower === "na" || lower === "nan";
}

function parseStrictFiniteNumber(token: string): number {
  const t = token.trim();
  if (!t) return Number.NaN;
  const n = Number(t);
  return Number.isFinite(n) ? n : Number.NaN;
}

/**
 * Parses FSL MCFLIRT `*.par` text (6 whitespace-separated columns per frame:
 * `rot_x rot_y rot_z trans_x trans_y trans_z`, rotations in radians, translations in mm).
 */
export function parseMcflirtParText(
  text: string,
  opts: { byteLength?: number } = {},
): ParsedMotionSidecar {
  const bytes = opts.byteLength ?? text.length;
  if (bytes > MAX_MOTION_SIDECAR_BYTES) {
    return {
      ok: false,
      format: "mcflirt_par",
      rows: [],
      errors: [`Motion file exceeds maximum supported size (${MAX_MOTION_SIDECAR_BYTES} bytes).`],
      warnings: [],
    };
  }
  const clean = text.replace(/^\uFEFF/, "");
  const rawLines = clean.split(/\r?\n/);
  const rows: Motion6DofRow[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let suppressed = 0;

  const pushErr = (msg: string) => {
    if (errors.length < MAX_PARSE_ERRORS) errors.push(msg);
    else suppressed++;
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const trimmed = rawLines[lineIdx].trim();
    if (!trimmed) continue;
    if (rows.length >= MAX_MOTION_FRAMES) {
      pushErr(`MCFLIRT .par exceeds maximum frame cap (${MAX_MOTION_FRAMES}).`);
      break;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length !== 6) {
      pushErr(`Line ${lineIdx + 1}: expected 6 whitespace-separated columns, found ${cols.length}.`);
      rows.push({
        rotX: Number.NaN,
        rotY: Number.NaN,
        rotZ: Number.NaN,
        transX: Number.NaN,
        transY: Number.NaN,
        transZ: Number.NaN,
      });
      continue;
    }
    const vals = cols.map(parseStrictFiniteNumber);
    if (vals.some((v) => !Number.isFinite(v))) {
      pushErr(`Line ${lineIdx + 1}: non-finite numeric value in MCFLIRT .par row.`);
    }
    rows.push({
      rotX: vals[0],
      rotY: vals[1],
      rotZ: vals[2],
      transX: vals[3],
      transY: vals[4],
      transZ: vals[5],
    });
  }

  if (suppressed > 0) errors.push(`…and ${suppressed} more .par parse error(s).`);
  if (rows.length === 0 && errors.length === 0) {
    errors.push("MCFLIRT .par file contains no motion rows.");
  }

  return {
    ok: errors.length === 0 && rows.length > 0,
    format: "mcflirt_par",
    rows,
    errors,
    warnings,
  };
}

const REQUIRED_CONFOUNDS_COLS = ["trans_x", "trans_y", "trans_z", "rot_x", "rot_y", "rot_z"] as const;

/**
 * Parses fMRIPrep / BIDS `*_desc-confounds_timeseries.tsv` (or `*_desc-confounds_regressors.tsv`).
 * Locates `trans_x`, `trans_y`, `trans_z` (mm) and `rot_x`, `rot_y`, `rot_z` (rad) by exact
 * header name in any column order; treats `n/a`, `nan`, and empty cells as `NaN` gaps.
 */
export function parseBidsConfoundsTsv(
  text: string,
  opts: { byteLength?: number } = {},
): ParsedMotionSidecar {
  const bytes = opts.byteLength ?? text.length;
  if (bytes > MAX_MOTION_SIDECAR_BYTES) {
    return {
      ok: false,
      format: "fmriprep_confounds",
      rows: [],
      errors: [`Confounds TSV exceeds maximum supported size (${MAX_MOTION_SIDECAR_BYTES} bytes).`],
      warnings: [],
    };
  }
  const clean = text.replace(/^\uFEFF/, "");
  const rawLines = clean.split(/\r?\n/);

  let headerIdx = -1;
  for (let i = 0; i < rawLines.length; i++) {
    if (rawLines[i].trim().length > 0) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) {
    return {
      ok: false,
      format: "fmriprep_confounds",
      rows: [],
      errors: ["Confounds TSV file is empty."],
      warnings: [],
    };
  }

  const headers = rawLines[headerIdx].split("\t").map((h) => h.trim());
  const colIndex = new Map<string, number>();
  for (let i = 0; i < headers.length; i++) {
    if (headers[i] && !colIndex.has(headers[i])) {
      colIndex.set(headers[i], i);
    }
  }

  const missingCols = REQUIRED_CONFOUNDS_COLS.filter((c) => !colIndex.has(c));
  if (missingCols.length > 0) {
    return {
      ok: false,
      format: "fmriprep_confounds",
      rows: [],
      errors: [`Confounds TSV missing required 6-DOF column(s): ${missingCols.join(", ")}.`],
      warnings: [],
    };
  }

  const ixTx = colIndex.get("trans_x")!;
  const ixTy = colIndex.get("trans_y")!;
  const ixTz = colIndex.get("trans_z")!;
  const ixRx = colIndex.get("rot_x")!;
  const ixRy = colIndex.get("rot_y")!;
  const ixRz = colIndex.get("rot_z")!;

  const rows: Motion6DofRow[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let suppressed = 0;
  const pushErr = (msg: string) => {
    if (errors.length < MAX_PARSE_ERRORS) errors.push(msg);
    else suppressed++;
  };

  const parseCell = (cols: string[], idx: number, lineNum: number, colName: string): number => {
    const raw = idx < cols.length ? cols[idx] : "";
    if (isNaToken(raw)) return Number.NaN;
    const n = parseStrictFiniteNumber(raw);
    if (!Number.isFinite(n)) {
      pushErr(`Line ${lineNum}, column "${colName}": invalid numeric value "${raw.trim().slice(0, 24)}".`);
      return Number.NaN;
    }
    return n;
  };

  for (let i = headerIdx + 1; i < rawLines.length; i++) {
    if (rawLines[i].trim().length === 0) continue;
    if (rows.length >= MAX_MOTION_FRAMES) {
      pushErr(`Confounds TSV exceeds maximum frame cap (${MAX_MOTION_FRAMES}).`);
      break;
    }
    const cols = rawLines[i].split("\t");
    const lineNum = i + 1;
    rows.push({
      transX: parseCell(cols, ixTx, lineNum, "trans_x"),
      transY: parseCell(cols, ixTy, lineNum, "trans_y"),
      transZ: parseCell(cols, ixTz, lineNum, "trans_z"),
      rotX: parseCell(cols, ixRx, lineNum, "rot_x"),
      rotY: parseCell(cols, ixRy, lineNum, "rot_y"),
      rotZ: parseCell(cols, ixRz, lineNum, "rot_z"),
    });
  }

  if (suppressed > 0) errors.push(`…and ${suppressed} more confounds TSV parse error(s).`);
  if (rows.length === 0 && errors.length === 0) {
    errors.push("Confounds TSV contains a header but no data rows.");
  }

  return {
    ok: errors.length === 0 && rows.length > 0,
    format: "fmriprep_confounds",
    rows,
    errors,
    warnings,
  };
}

/**
 * Parses SPM Realign `rp_*.txt` text (6 whitespace-separated columns per frame in
 * SPM's documented translation-first order: `trans_x trans_y trans_z rot_x rot_y rot_z`,
 * translations in mm, rotations in radians).
 */
export function parseSpmRpText(
  text: string,
  opts: { byteLength?: number } = {},
): ParsedMotionSidecar {
  const bytes = opts.byteLength ?? text.length;
  if (bytes > MAX_MOTION_SIDECAR_BYTES) {
    return {
      ok: false,
      format: "spm_rp",
      rows: [],
      errors: [`Motion file exceeds maximum supported size (${MAX_MOTION_SIDECAR_BYTES} bytes).`],
      warnings: [],
    };
  }
  const clean = text.replace(/^\uFEFF/, "");
  const rawLines = clean.split(/\r?\n/);
  const rows: Motion6DofRow[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let suppressed = 0;

  const pushErr = (msg: string) => {
    if (errors.length < MAX_PARSE_ERRORS) errors.push(msg);
    else suppressed++;
  };

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const trimmed = rawLines[lineIdx].trim();
    if (!trimmed) continue;
    if (rows.length >= MAX_MOTION_FRAMES) {
      pushErr(`SPM rp_*.txt exceeds maximum frame cap (${MAX_MOTION_FRAMES}).`);
      break;
    }
    const cols = trimmed.split(/\s+/);
    if (cols.length !== 6) {
      pushErr(`Line ${lineIdx + 1}: expected 6 whitespace-separated columns, found ${cols.length}.`);
      rows.push({
        transX: Number.NaN,
        transY: Number.NaN,
        transZ: Number.NaN,
        rotX: Number.NaN,
        rotY: Number.NaN,
        rotZ: Number.NaN,
      });
      continue;
    }
    const vals = cols.map(parseStrictFiniteNumber);
    if (vals.some((v) => !Number.isFinite(v))) {
      pushErr(`Line ${lineIdx + 1}: non-finite numeric value in SPM rp_*.txt row.`);
    }
    // SPM column order: translations (mm) FIRST, rotations (radians) SECOND.
    rows.push({
      transX: vals[0],
      transY: vals[1],
      transZ: vals[2],
      rotX: vals[3],
      rotY: vals[4],
      rotZ: vals[5],
    });
  }

  if (suppressed > 0) errors.push(`…and ${suppressed} more SPM rp_*.txt parse error(s).`);
  if (rows.length === 0 && errors.length === 0) {
    errors.push("SPM rp_*.txt file contains no motion rows.");
  }

  return {
    ok: errors.length === 0 && rows.length > 0,
    format: "spm_rp",
    rows,
    errors,
    warnings,
  };
}

/**
 * Parses a motion sidecar string using explicit format or filename/header rules
 * (NEVER guessed from numeric magnitudes).
 */
export function parseMotionSidecarText(
  text: string,
  opts: { path?: string; format?: MotionSidecarFormat; byteLength?: number } = {},
): ParsedMotionSidecar {
  const pathLower = (opts.path ?? "").trim().toLowerCase();
  const baseName = pathLower.includes("/") ? pathLower.slice(pathLower.lastIndexOf("/") + 1) : pathLower;

  let fmt = opts.format;
  if (!fmt) {
    if (/^rp_.*\.txt$/i.test(baseName)) {
      fmt = "spm_rp";
    } else if (pathLower.endsWith(".tsv")) {
      fmt = "fmriprep_confounds";
    } else if (pathLower.endsWith(".par")) {
      fmt = "mcflirt_par";
    } else {
      const firstNonEmpty = text.replace(/^\uFEFF/, "").split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
      const hasTab = firstNonEmpty.includes("\t");
      const hasNonNumericHeader = firstNonEmpty
        .split("\t")
        .some((tok) => tok.trim().length > 0 && !Number.isFinite(Number(tok.trim())));
      fmt = hasTab && hasNonNumericHeader ? "fmriprep_confounds" : "mcflirt_par";
    }
  }

  switch (fmt) {
    case "fmriprep_confounds":
      return parseBidsConfoundsTsv(text, { byteLength: opts.byteLength });
    case "mcflirt_par":
      return parseMcflirtParText(text, { byteLength: opts.byteLength });
    case "spm_rp":
      return parseSpmRpText(text, { byteLength: opts.byteLength });
    default: {
      const _exhaustive: never = fmt;
      throw new Error(`Unsupported motion sidecar format: ${String(_exhaustive)}`);
    }
  }
}

function rowIsFinite(r: Motion6DofRow): boolean {
  return (
    Number.isFinite(r.rotX) &&
    Number.isFinite(r.rotY) &&
    Number.isFinite(r.rotZ) &&
    Number.isFinite(r.transX) &&
    Number.isFinite(r.transY) &&
    Number.isFinite(r.transZ)
  );
}

/**
 * Computes Power (2012) Framewise Displacement on a 50 mm radius sphere from 6-DOF motion rows.
 */
export function computePowerFd(
  rows: readonly Motion6DofRow[],
  opts: {
    radiusMm?: number;
    scrubThresholdMm?: number;
    strictThresholdMm?: number;
    niftiFrames?: number;
    format?: MotionSidecarFormat;
    sourcePath?: string;
    parseErrors?: readonly string[];
    parseWarnings?: readonly string[];
  } = {},
): PowerFdResult {
  const radiusMm = Number.isFinite(opts.radiusMm) && opts.radiusMm! > 0 ? opts.radiusMm! : POWER_FD_RADIUS_MM;
  const scrubThresholdMm =
    Number.isFinite(opts.scrubThresholdMm) && opts.scrubThresholdMm! > 0
      ? opts.scrubThresholdMm!
      : DEFAULT_FD_SCRUB_THRESHOLD_MM;
  const strictThresholdMm =
    Number.isFinite(opts.strictThresholdMm) && opts.strictThresholdMm! > 0
      ? opts.strictThresholdMm!
      : STRICT_FD_THRESHOLD_MM;
  const format: MotionSidecarFormat = opts.format ?? "mcflirt_par";
  const errors = [...(opts.parseErrors ?? [])];
  const warnings = [...(opts.parseWarnings ?? [])];

  const n = rows.length;
  const fd = new Float64Array(n);
  const missingFdFrames: number[] = [];
  const scrubFrames: number[] = [];

  if (n > 0) {
    fd[0] = 0;
  }

  let validTransitions = 0;
  let meanAcc = 0;
  let maxFdMm = Number.NaN;
  let fdOver05Count = 0;
  let fdOver02Count = 0;

  for (let t = 1; t < n; t++) {
    const prev = rows[t - 1];
    const cur = rows[t];
    if (!rowIsFinite(prev) || !rowIsFinite(cur)) {
      fd[t] = Number.NaN;
      missingFdFrames.push(t);
      continue;
    }
    const dTrans =
      Math.abs(cur.transX - prev.transX) +
      Math.abs(cur.transY - prev.transY) +
      Math.abs(cur.transZ - prev.transZ);
    const dRot =
      Math.abs(cur.rotX - prev.rotX) +
      Math.abs(cur.rotY - prev.rotY) +
      Math.abs(cur.rotZ - prev.rotZ);
    const val = dTrans + radiusMm * dRot;
    if (!Number.isFinite(val)) {
      fd[t] = Number.NaN;
      missingFdFrames.push(t);
      continue;
    }
    fd[t] = val;
    validTransitions++;
    // Incremental Welford mean avoids sum overflow on huge finite values.
    meanAcc += (val - meanAcc) / validTransitions;
    if (!Number.isFinite(maxFdMm) || val > maxFdMm) maxFdMm = val;
    if (val > scrubThresholdMm) {
      fdOver05Count++;
      scrubFrames.push(t);
    }
    if (val > strictThresholdMm) {
      fdOver02Count++;
    }
  }

  const meanFdMm = validTransitions > 0 && Number.isFinite(meanAcc) ? meanAcc : Number.NaN;
  const fdOver05Pct = validTransitions > 0 ? (fdOver05Count / validTransitions) * 100 : Number.NaN;

  const frameCountMismatch =
    opts.niftiFrames !== undefined && Number.isFinite(opts.niftiFrames) && opts.niftiFrames !== n;
  if (frameCountMismatch) {
    warnings.push(`Motion file has ${n} row(s), but NIfTI header declares ${opts.niftiFrames} frame(s).`);
  }
  if (missingFdFrames.length > 0) {
    warnings.push(`${missingFdFrames.length} FD transition(s) missing due to non-finite/n/a motion rows.`);
  }

  const ok = errors.length === 0 && n > 0;
  let fmtLabel: string;
  switch (format) {
    case "fmriprep_confounds":
      fmtLabel = "confounds TSV";
      break;
    case "mcflirt_par":
      fmtLabel = "MCFLIRT .par";
      break;
    case "spm_rp":
      fmtLabel = "SPM rp_.txt";
      break;
    default: {
      const _exhaustive: never = format;
      fmtLabel = String(_exhaustive);
      break;
    }
  }
  let summaryText: string;
  if (!ok) {
    summaryText = `Motion QC (${fmtLabel}): ${errors[0] ?? "no motion rows"}`;
  } else if (validTransitions === 0) {
    summaryText = `Power FD (${fmtLabel}): ${n} frame(s), no finite transitions`;
  } else {
    const mismatchTag = frameCountMismatch ? ` · frame mismatch (${n} vs ${opts.niftiFrames})` : "";
    summaryText =
      `Power FD (${fmtLabel}) · mean ${meanFdMm.toFixed(2)} mm · max ${maxFdMm.toFixed(2)} mm · ` +
      `${fdOver05Count}/${validTransitions} > ${scrubThresholdMm} mm (${fdOver05Pct.toFixed(1)}%)${mismatchTag}`;
  }

  return {
    ok,
    format,
    sourcePath: opts.sourcePath,
    frames: n,
    niftiFrames: opts.niftiFrames,
    frameCountMismatch,
    radiusMm,
    scrubThresholdMm,
    strictThresholdMm,
    fd,
    validTransitions,
    missingFdFrames,
    meanFdMm,
    maxFdMm,
    fdOver05Count,
    fdOver05Pct,
    fdOver02Count,
    scrubFrames,
    errors,
    warnings,
    summaryText,
  };
}

/** Convenience wrapper: parse motion sidecar text and immediately compute Power (2012) FD. */
export function inspectMotionSidecarText(
  text: string,
  opts: {
    path?: string;
    format?: MotionSidecarFormat;
    byteLength?: number;
    niftiFrames?: number;
    radiusMm?: number;
    scrubThresholdMm?: number;
    strictThresholdMm?: number;
  } = {},
): PowerFdResult {
  const parsed = parseMotionSidecarText(text, {
    path: opts.path,
    format: opts.format,
    byteLength: opts.byteLength,
  });
  return computePowerFd(parsed.rows, {
    radiusMm: opts.radiusMm,
    scrubThresholdMm: opts.scrubThresholdMm,
    strictThresholdMm: opts.strictThresholdMm,
    niftiFrames: opts.niftiFrames,
    format: parsed.format,
    sourcePath: opts.path,
    parseErrors: parsed.errors,
    parseWarnings: parsed.warnings,
  });
}

export interface MotionScrubTsvResult {
  tsv: string;
  frames: number;
  outlierFrames: number[];
  missingFlaggedCount: number;
  thresholdMm: number;
}

/**
 * Formats a BIDS/fMRIPrep/nilearn-compatible motion-scrubbing confounds TSV:
 * - First column: `framewise_displacement` (`n/a` at row 0 and non-finite transitions, finite mm elsewhere).
 * - One binary indicator column (`motion_outlier00`, `motion_outlier01`, …) per scrubbed frame
 *   (`fd[t] > thresholdMm`, AND non-finite `t >= 1` transitions which are conservatively scrubbed).
 *
 * Refuses export on frame-count mismatch or if `frames * (1 + outliers)` exceeds `MAX_SCRUB_TSV_CELLS`.
 */
export function formatMotionScrubConfoundsTsv(
  result: PowerFdResult,
  opts: { thresholdMm?: number; flagMissingAsOutlier?: boolean } = {},
): MotionScrubTsvResult {
  if (!result.ok || result.frames <= 0) {
    throw new Error("Cannot export scrub confounds TSV from an invalid or empty motion QC result.");
  }
  if (result.frameCountMismatch) {
    throw new Error(
      `Cannot export scrub confounds TSV: motion file (${result.frames} rows) disagrees with NIfTI frames (${result.niftiFrames}).`,
    );
  }
  const thresholdMm =
    opts.thresholdMm !== undefined && Number.isFinite(opts.thresholdMm) && opts.thresholdMm > 0
      ? opts.thresholdMm
      : result.scrubThresholdMm;
  const flagMissing = opts.flagMissingAsOutlier ?? true;

  const outlierFrames: number[] = [];
  let missingFlaggedCount = 0;
  for (let t = 1; t < result.frames; t++) {
    const val = result.fd[t];
    if (!Number.isFinite(val)) {
      if (flagMissing) {
        outlierFrames.push(t);
        missingFlaggedCount++;
      }
    } else if (val > thresholdMm) {
      outlierFrames.push(t);
    }
  }

  const totalCells = result.frames * (1 + outlierFrames.length);
  if (totalCells > MAX_SCRUB_TSV_CELLS) {
    throw new Error(
      `Scrub confounds matrix (${result.frames}×${1 + outlierFrames.length} = ${totalCells} cells) exceeds cap (${MAX_SCRUB_TSV_CELLS}).`,
    );
  }

  const padWidth = Math.max(2, String(Math.max(0, outlierFrames.length - 1)).length);
  const headers = ["framewise_displacement"];
  for (let k = 0; k < outlierFrames.length; k++) {
    headers.push(`motion_outlier${String(k).padStart(padWidth, "0")}`);
  }

  const lines: string[] = [headers.join("\t")];
  for (let t = 0; t < result.frames; t++) {
    const fdStr = t === 0 || !Number.isFinite(result.fd[t]) ? "n/a" : result.fd[t].toFixed(6);
    if (outlierFrames.length === 0) {
      lines.push(fdStr);
      continue;
    }
    const row = new Array<string>(1 + outlierFrames.length);
    row[0] = fdStr;
    for (let k = 0; k < outlierFrames.length; k++) {
      row[k + 1] = outlierFrames[k] === t ? "1" : "0";
    }
    lines.push(row.join("\t"));
  }

  return {
    tsv: lines.join("\n") + "\n",
    frames: result.frames,
    outlierFrames,
    missingFlaggedCount,
    thresholdMm,
  };
}
