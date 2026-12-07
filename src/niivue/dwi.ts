/**
 * Pure, zero-VM BIDS Diffusion MRI (`.bval` / `.bvec`) sidecar parser and shell inspector.
 *
 * Conventions:
 * - Sidecar byte cap: 2 MiB (rejects oversized/corrupt text files).
 * - b=0 shell threshold: `b <= 50 s/mm²` (covers nominal b=0 and low b=5..50 acquisitions).
 * - Non-b0 shell clustering: sorts non-b0 values ascending and groups against the
 *   FIRST value of each group within `±50 s/mm²` (strictly non-chaining, deterministic).
 * - `.bvec` layout: standard BIDS `3 × N` (3 rows of N numbers) or unambiguous transposed `N × 3`.
 *   A `3 × 3` matrix is explicitly interpreted as standard BIDS `3 × N` (3 rows, 3 volumes).
 * - Gradient vector checks (zero-vector & unit-norm `|‖v‖ - 1| > 1e-2`) apply ONLY to
 *   diffusion-weighted (`b > 50`) volumes; zero vectors on `b <= 50` volumes are valid.
 */

export const MAX_DWI_SIDECAR_BYTES = 2 * 1024 * 1024;
export const MAX_DWI_PARSE_ERRORS = 16;
export const B0_MAX_THRESHOLD = 50;
export const SHELL_CLUSTER_TOLERANCE = 50;
export const UNIT_NORM_TOLERANCE = 1e-2;
const ZERO_NORM_EPS = 1e-6;

export interface DwiShellSummary {
  /** Nominal rounded b-value (s/mm²), 0 for the b=0 shell. */
  nominalB: number;
  isB0: boolean;
  count: number;
  meanB: number;
  minB: number;
  maxB: number;
  volumeIndices: number[];
}

export interface ParsedBval {
  values: number[];
  errors: string[];
}

export interface ParsedBvec {
  vectors: [number, number, number][];
  layout?: "3xN" | "Nx3";
  nonFiniteVolumes: number[];
  errors: string[];
}

export interface DwiInspectionResult {
  ok: boolean;
  volumeCount: number;
  niftiFrames?: number;
  b0Count: number;
  dwCount: number;
  shells: DwiShellSummary[];
  bvecLayout?: "3xN" | "Nx3";
  nonFiniteVectorVolumes: number[];
  zeroVectorVolumes: number[];
  nonUnitVectorVolumes: number[];
  errors: string[];
  warnings: string[];
  summaryText: string;
}

/**
 * Derives paired BIDS `.bval` and `.bvec` paths from a NIfTI path (`.nii` or `.nii.gz`).
 */
export function deriveDwiSidecarPaths(
  niftiPath: string,
): { stem: string; bvalPath: string; bvecPath: string } | undefined {
  const m = /^(.*?)(\.nii(?:\.gz)?)$/i.exec(niftiPath.trim());
  if (!m || !m[1]) return undefined;
  const stem = m[1];
  return {
    stem,
    bvalPath: `${stem}.bval`,
    bvecPath: `${stem}.bvec`,
  };
}

/** Parses whitespace-separated `.bval` text (supports CRLF, tabs, scientific notation). */
export function parseBvalText(
  text: string,
  opts: { byteLength?: number } = {},
): ParsedBval {
  const errors: string[] = [];
  const bytes = opts.byteLength ?? text.length;
  if (bytes > MAX_DWI_SIDECAR_BYTES) {
    return {
      values: [],
      errors: [`.bval exceeds maximum supported size (${MAX_DWI_SIDECAR_BYTES} bytes).`],
    };
  }
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { values: [], errors: [".bval file is empty."] };
  }
  const tokens = trimmed.split(/\s+/);
  const values: number[] = [];
  let suppressedErrors = 0;
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      if (errors.length < MAX_DWI_PARSE_ERRORS) {
        errors.push(`.bval entry #${i} is not a finite number ("${raw.slice(0, 24)}").`);
      } else {
        suppressedErrors++;
      }
      continue;
    }
    if (num < 0) {
      if (errors.length < MAX_DWI_PARSE_ERRORS) {
        errors.push(`.bval entry #${i} is negative (${num}).`);
      } else {
        suppressedErrors++;
      }
      continue;
    }
    values.push(num);
  }
  if (suppressedErrors > 0) {
    errors.push(`...and ${suppressedErrors.toLocaleString()} additional .bval error(s) omitted.`);
  }
  if (errors.length > 0) {
    return { values: [], errors };
  }
  return { values, errors: [] };
}

/**
 * Parses `.bvec` text in standard BIDS `3 × N` or unambiguous transposed `N × 3` layout.
 * Preserves non-finite volume indices rather than silently dropping them.
 */
export function parseBvecText(
  text: string,
  opts: { byteLength?: number } = {},
): ParsedBvec {
  const bytes = opts.byteLength ?? text.length;
  if (bytes > MAX_DWI_SIDECAR_BYTES) {
    return {
      vectors: [],
      nonFiniteVolumes: [],
      errors: [`.bvec exceeds maximum supported size (${MAX_DWI_SIDECAR_BYTES} bytes).`],
    };
  }
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0);
  if (lines.length === 0) {
    return { vectors: [], nonFiniteVolumes: [], errors: [".bvec file is empty."] };
  }

  const rows = lines.map((ln) => ln.split(/\s+/));
  const rowLens = new Set(rows.map((r) => r.length));
  if (rowLens.size !== 1) {
    return {
      vectors: [],
      nonFiniteVolumes: [],
      errors: [".bvec rows have inconsistent column counts."],
    };
  }

  const nRows = rows.length;
  const nCols = rows[0].length;
  let layout: "3xN" | "Nx3";
  const vectors: [number, number, number][] = [];
  const nonFiniteVolumes: number[] = [];

  if (nRows === 3 && nCols >= 1) {
    // Standard BIDS 3xN (including 3x3, explicitly resolved as 3xN).
    layout = "3xN";
    for (let v = 0; v < nCols; v++) {
      const x = Number(rows[0][v]);
      const y = Number(rows[1][v]);
      const z = Number(rows[2][v]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        nonFiniteVolumes.push(v);
      }
      vectors.push([x, y, z]);
    }
  } else if (nCols === 3 && nRows >= 1) {
    layout = "Nx3";
    for (let v = 0; v < nRows; v++) {
      const x = Number(rows[v][0]);
      const y = Number(rows[v][1]);
      const z = Number(rows[v][2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        nonFiniteVolumes.push(v);
      }
      vectors.push([x, y, z]);
    }
  } else {
    return {
      vectors: [],
      nonFiniteVolumes: [],
      errors: [`.bvec must have shape 3×N or N×3 (found ${nRows}×${nCols}).`],
    };
  }

  return { vectors, layout, nonFiniteVolumes, errors: [] };
}

/**
 * Inspects DWI `.bval` (and optional `.bvec`) sidecars against optional 4D NIfTI frame count,
 * clustering shells deterministically and auditing gradient vector integrity on `b > 50` volumes.
 */
export function inspectDwiSidecars(input: {
  bvalText: string;
  bvecText?: string;
  bvalBytes?: number;
  bvecBytes?: number;
  niftiFrames?: number;
}): DwiInspectionResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const parsedBval = parseBvalText(input.bvalText, { byteLength: input.bvalBytes });
  for (const err of parsedBval.errors) errors.push(err);
  const bvals = parsedBval.values;
  const volumeCount = bvals.length;

  let parsedBvec: ParsedBvec | undefined;
  if (input.bvecText !== undefined) {
    parsedBvec = parseBvecText(input.bvecText, { byteLength: input.bvecBytes });
    for (const err of parsedBvec.errors) errors.push(err);
  }

  if (
    typeof input.niftiFrames === "number" &&
    Number.isFinite(input.niftiFrames) &&
    input.niftiFrames > 0 &&
    volumeCount > 0 &&
    volumeCount !== input.niftiFrames
  ) {
    errors.push(
      `Volume count mismatch: .bval has ${volumeCount} entries but NIfTI has ${input.niftiFrames} 4D frames.`,
    );
  }

  if (parsedBvec && parsedBvec.errors.length === 0 && volumeCount > 0 && parsedBvec.vectors.length !== volumeCount) {
    errors.push(
      `Sidecar count mismatch: .bval has ${volumeCount} volumes but .bvec has ${parsedBvec.vectors.length} vectors.`,
    );
  }

  // Partition b=0 (<= 50) vs diffusion-weighted (> 50) volumes.
  const b0Items: { idx: number; b: number }[] = [];
  const dwItems: { idx: number; b: number }[] = [];
  for (let i = 0; i < bvals.length; i++) {
    const b = bvals[i];
    if (b <= B0_MAX_THRESHOLD) b0Items.push({ idx: i, b });
    else dwItems.push({ idx: i, b });
  }

  const shells: DwiShellSummary[] = [];
  if (b0Items.length > 0) {
    let sum = 0;
    let minB = Number.POSITIVE_INFINITY;
    let maxB = Number.NEGATIVE_INFINITY;
    const volumeIndices: number[] = new Array(b0Items.length);
    for (let j = 0; j < b0Items.length; j++) {
      const it = b0Items[j];
      sum += it.b;
      if (it.b < minB) minB = it.b;
      if (it.b > maxB) maxB = it.b;
      volumeIndices[j] = it.idx;
    }
    shells.push({
      nominalB: 0,
      isB0: true,
      count: b0Items.length,
      meanB: sum / b0Items.length,
      minB,
      maxB,
      volumeIndices,
    });
  }

  // Deterministic non-chaining clustering: sort ascending by b-value and anchor each group
  // to its FIRST element (`b - anchor <= SHELL_CLUSTER_TOLERANCE`).
  const sortedDw = [...dwItems].sort((a, b) => a.b - b.b || a.idx - b.idx);
  let i = 0;
  while (i < sortedDw.length) {
    const anchor = sortedDw[i].b;
    const group: { idx: number; b: number }[] = [sortedDw[i]];
    i++;
    while (i < sortedDw.length && sortedDw[i].b - anchor <= SHELL_CLUSTER_TOLERANCE) {
      group.push(sortedDw[i]);
      i++;
    }
    const sum = group.reduce((acc, it) => acc + it.b, 0);
    const meanB = sum / group.length;
    shells.push({
      nominalB: Math.round(meanB),
      isB0: false,
      count: group.length,
      meanB,
      minB: group[0].b,
      maxB: group[group.length - 1].b,
      volumeIndices: group.map((it) => it.idx).sort((a, b) => a - b),
    });
  }

  const nonFiniteVectorVolumes: number[] = [];
  const zeroVectorVolumes: number[] = [];
  const nonUnitVectorVolumes: number[] = [];

  if (parsedBvec && parsedBvec.errors.length === 0) {
    for (const v of parsedBvec.nonFiniteVolumes) nonFiniteVectorVolumes.push(v);
    if (parsedBvec.nonFiniteVolumes.length > 0) {
      errors.push(
        `.bvec contains non-finite values at volume(s): ${parsedBvec.nonFiniteVolumes.slice(0, 8).join(", ")}${parsedBvec.nonFiniteVolumes.length > 8 ? "…" : ""}.`,
      );
    }
    const checkCount = Math.min(bvals.length, parsedBvec.vectors.length);
    for (let v = 0; v < checkCount; v++) {
      if (bvals[v] <= B0_MAX_THRESHOLD) continue;
      const [x, y, z] = parsedBvec.vectors[v];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const norm = Math.hypot(x, y, z);
      if (norm < ZERO_NORM_EPS) {
        zeroVectorVolumes.push(v);
      } else if (Math.abs(norm - 1) > UNIT_NORM_TOLERANCE) {
        nonUnitVectorVolumes.push(v);
      }
    }
    if (zeroVectorVolumes.length > 0) {
      warnings.push(
        `${zeroVectorVolumes.length} diffusion-weighted (b>${B0_MAX_THRESHOLD}) volume(s) have zero gradient vector (e.g. #${zeroVectorVolumes[0]}).`,
      );
    }
    if (nonUnitVectorVolumes.length > 0) {
      warnings.push(
        `${nonUnitVectorVolumes.length} diffusion-weighted volume(s) deviate from unit norm > ${UNIT_NORM_TOLERANCE} (e.g. #${nonUnitVectorVolumes[0]}).`,
      );
    }
  }

  if (b0Items.length === 0 && volumeCount > 0) {
    warnings.push(`No b=0 reference volumes found (b <= ${B0_MAX_THRESHOLD} s/mm²).`);
  }

  const shellDesc = shells
    .map((s) => (s.isB0 ? `b=0 (${s.count})` : `b=${s.nominalB} (${s.count})`))
    .join(" · ");
  const ok = errors.length === 0;
  const summaryText = ok
    ? `DWI ${volumeCount} vols: ${shellDesc || "no shells"}${warnings.length ? ` · ⚠ ${warnings.length} warning(s)` : ""}`
    : `DWI sidecar error: ${errors[0]}`;

  return {
    ok,
    volumeCount,
    niftiFrames: input.niftiFrames,
    b0Count: b0Items.length,
    dwCount: dwItems.length,
    shells,
    bvecLayout: parsedBvec?.layout,
    nonFiniteVectorVolumes,
    zeroVectorVolumes,
    nonUnitVectorVolumes,
    errors,
    warnings,
    summaryText,
  };
}
