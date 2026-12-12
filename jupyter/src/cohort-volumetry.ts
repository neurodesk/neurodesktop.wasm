/**
 * Zero-VM Multi-Subject BIDS Batch Atlas Volumetry engine (Wave AG Track 1B).
 *
 * Runs pure-TS multi-label atlas volumetry across every matching NIfTI scan in a BIDS
 * cohort root (skipping `derivatives/`, hidden folders, symlinks, and mask/dseg files),
 * aggregates per-ROI group summary stats (mean ± SD volume mm³, min/max, |z| > 2.5
 * outlier flags), and exports spreadsheet-safe long & wide TSV tables plus a ready-to-run
 * group statistics Jupyter notebook.
 */
import {
  extractSession,
  extractSubject,
  isMaskOrSegPath,
  isNiftiPath,
  normalizeRel,
  type CohortFsEntry,
} from "./cohort-types.ts";
import { escapeSpreadsheetTsvField } from "./qc-report.ts";

export const MAX_BATCH_VOLUMETRY_SCANS = 200;
export const VOLUMETRY_OUTLIER_Z_THRESHOLD = 2.5;

export interface BatchVolumetryLabelRow {
  labelId: number;
  name: string;
  voxelCount: number;
  volumeMm3: number;
  volumeMl: number;
  mean: number;
  std: number;
  median: number;
  min: number;
  max: number;
}

export interface BatchVolumetryRunnerResult {
  volumePath: string;
  labelPath: string;
  lutPath?: string;
  result: {
    labelCount: number;
    totalLabeledVoxels: number;
    totalLabeledVolumeMm3?: number;
    totalLabeledVolumeMl: number;
    voxelVolumeMm3: number;
    gridMatched: boolean;
    usedWorldAffine: boolean;
    truncated: boolean;
    rows: BatchVolumetryLabelRow[];
  };
}

export interface CohortVolumetrySubjectRow {
  subject: string;
  session: string;
  path: string;
  status: "ok" | "error";
  error?: string;
  labelId?: number;
  labelName?: string;
  voxelCount?: number;
  volumeMm3?: number;
  volumeMl?: number;
  mean?: number;
  std?: number;
  median?: number;
}

export interface CohortVolumetryGroupRoiSummary {
  labelId: number;
  labelName: string;
  subjectCount: number;
  meanVolumeMm3: number;
  sdVolumeMm3: number;
  minVolumeMm3: number;
  maxVolumeMm3: number;
  meanIntensity: number;
  outlierSubjects: string[];
}

export interface CohortVolumetryResult {
  root: string;
  atlasPath: string;
  lutPath?: string;
  generatedAt: string;
  scannedSubjects: number;
  succeededSubjects: number;
  failedSubjects: number;
  truncated: boolean;
  rows: CohortVolumetrySubjectRow[];
  groupSummary: CohortVolumetryGroupRoiSummary[];
  warnings: string[];
}

export interface BatchAtlasVolumetryDeps {
  listDir: (dir: string) => Promise<CohortFsEntry[]>;
  runAtlasVolumetry: (opts: {
    volumePath: string;
    labelPath: string;
    lutPath?: string;
  }) => Promise<BatchVolumetryRunnerResult>;
}

export interface BatchAtlasVolumetryOptions {
  root: string;
  atlasPath: string;
  lutPath?: string;
  suffixFilter?: string;
  excludeDerivatives?: boolean;
  maxScans?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, currentPath: string) => void;
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Batch cohort volumetry cancelled.", "AbortError");
  }
}

function isAtlasCandidatePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (!isNiftiPath(lower)) return false;
  return /(?:_dseg|_atlas|atlas|parcellation|aseg|aparc)/.test(lower);
}

/** Discovers candidate atlas/parcellation NIfTI files under `root` (bounded BFS). */
export async function discoverAtlasCandidates(
  listDir: (dir: string) => Promise<CohortFsEntry[]>,
  root: string,
  maxDepth = 3,
): Promise<string[]> {
  const cleanRoot = normalizeRel(root);
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: cleanRoot, depth: 0 }];
  const visited = new Set<string>();
  while (queue.length > 0 && found.length < 25) {
    const { dir, depth } = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    let entries: CohortFsEntry[];
    try {
      entries = await listDir(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.symlink || e.name.startsWith(".")) continue;
      const rel = normalizeRel(e.path || (dir ? `${dir}/${e.name}` : e.name));
      if (e.dir) {
        if (depth < maxDepth && e.name !== "node_modules" && e.name !== ".git") {
          queue.push({ dir: rel, depth: depth + 1 });
        }
      } else if (isAtlasCandidatePath(rel)) {
        found.push(rel);
      }
    }
  }
  return found.sort();
}

/**
 * Runs Zero-VM multi-subject BIDS atlas volumetry across all matching NIfTI scans in `root`.
 */
export async function runBatchAtlasVolumetry(
  deps: BatchAtlasVolumetryDeps,
  opts: BatchAtlasVolumetryOptions,
): Promise<CohortVolumetryResult> {
  checkAbort(opts.signal);
  const root = normalizeRel(opts.root);
  const atlasPath = normalizeRel(opts.atlasPath);
  if (!atlasPath || !isNiftiPath(atlasPath)) {
    throw new Error("Atlas path must be a valid .nii or .nii.gz file inside /data.");
  }
  const lutPath = opts.lutPath?.trim() ? normalizeRel(opts.lutPath) : undefined;
  const suffixFilter = (opts.suffixFilter ?? "").trim().toLowerCase();
  const excludeDerivatives = opts.excludeDerivatives !== false;
  const maxScans = Math.max(1, Math.min(MAX_BATCH_VOLUMETRY_SCANS, Math.trunc(opts.maxScans ?? MAX_BATCH_VOLUMETRY_SCANS)));

  const scanPaths: string[] = [];
  let truncated = false;
  const warnings: string[] = [];

  // Deterministic BFS discovery of candidate subject NIfTI scans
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
      if (!isNiftiPath(rel)) continue;
      if (rel === atlasPath) continue;
      if (isMaskOrSegPath(rel)) continue;
      if (suffixFilter) {
        const base = e.name.toLowerCase();
        if (!base.includes(`_${suffixFilter}.nii`) && !base.includes(suffixFilter)) continue;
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
    warnings.push(`Cohort scan cap reached (${maxScans} scans); remaining volumes were skipped.`);
  }
  if (scanPaths.length === 0) {
    warnings.push(
      `No eligible NIfTI scans found under /data/${root || ""}${suffixFilter ? ` matching "${suffixFilter}"` : ""}.`,
    );
  }

  const rows: CohortVolumetrySubjectRow[] = [];
  let succeededSubjects = 0;
  let failedSubjects = 0;
  let resolvedLutPath = lutPath;

  for (let i = 0; i < scanPaths.length; i++) {
    checkAbort(opts.signal);
    const scanPath = scanPaths[i];
    const subject = extractSubject(scanPath) || scanPath.split("/").pop()?.replace(/\.nii(\.gz)?$/i, "") || `scan_${i + 1}`;
    const session = extractSession(scanPath) || "";
    opts.onProgress?.(i, scanPaths.length, scanPath);

    try {
      const res = await deps.runAtlasVolumetry({
        volumePath: scanPath,
        labelPath: atlasPath,
        lutPath,
      });
      checkAbort(opts.signal);
      if (!resolvedLutPath && res.lutPath) resolvedLutPath = res.lutPath;
      if (res.result.rows.length === 0) {
        failedSubjects++;
        rows.push({
          subject,
          session,
          path: scanPath,
          status: "error",
          error: "No overlapping non-zero atlas labels found.",
        });
      } else {
        succeededSubjects++;
        for (const r of res.result.rows) {
          rows.push({
            subject,
            session,
            path: scanPath,
            status: "ok",
            labelId: r.labelId,
            labelName: r.name,
            voxelCount: r.voxelCount,
            volumeMm3: r.volumeMm3,
            volumeMl: r.volumeMl,
            mean: r.mean,
            std: r.std,
            median: r.median,
          });
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      failedSubjects++;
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

  // Group summary per labelId with population SD (ddof=0) & |z| > 2.5 outlier detection
  const byLabel = new Map<
    number,
    { labelName: string; items: Array<{ subjectKey: string; volumeMm3: number; mean: number }> }
  >();
  for (const r of rows) {
    if (r.status !== "ok" || r.labelId === undefined || r.volumeMm3 === undefined) continue;
    let bucket = byLabel.get(r.labelId);
    if (!bucket) {
      bucket = { labelName: r.labelName || `Label_${r.labelId}`, items: [] };
      byLabel.set(r.labelId, bucket);
    }
    const subjectKey = r.session ? `${r.subject}_${r.session}` : r.subject;
    bucket.items.push({
      subjectKey,
      volumeMm3: r.volumeMm3,
      mean: r.mean ?? Number.NaN,
    });
  }

  const groupSummary: CohortVolumetryGroupRoiSummary[] = [];
  for (const [labelId, bucket] of [...byLabel.entries()].sort((a, b) => a[0] - b[0])) {
    const n = bucket.items.length;
    if (n === 0) continue;
    let sumVol = 0;
    let minVol = Number.POSITIVE_INFINITY;
    let maxVol = Number.NEGATIVE_INFINITY;
    let sumInt = 0;
    let intCount = 0;
    for (const it of bucket.items) {
      sumVol += it.volumeMm3;
      if (it.volumeMm3 < minVol) minVol = it.volumeMm3;
      if (it.volumeMm3 > maxVol) maxVol = it.volumeMm3;
      if (Number.isFinite(it.mean)) {
        sumInt += it.mean;
        intCount++;
      }
    }
    const meanVol = sumVol / n;
    let varSum = 0;
    for (const it of bucket.items) {
      const d = it.volumeMm3 - meanVol;
      varSum += d * d;
    }
    const sdVol = Math.sqrt(varSum / n);
    const outlierSubjects: string[] = [];
    if (n >= 3 && sdVol > 0) {
      for (const it of bucket.items) {
        if (Math.abs(it.volumeMm3 - meanVol) / sdVol > VOLUMETRY_OUTLIER_Z_THRESHOLD) {
          outlierSubjects.push(it.subjectKey);
        }
      }
    }
    groupSummary.push({
      labelId,
      labelName: bucket.labelName,
      subjectCount: n,
      meanVolumeMm3: meanVol,
      sdVolumeMm3: sdVol,
      minVolumeMm3: minVol,
      maxVolumeMm3: maxVol,
      meanIntensity: intCount > 0 ? sumInt / intCount : Number.NaN,
      outlierSubjects,
    });
  }

  return {
    root,
    atlasPath,
    lutPath: resolvedLutPath,
    generatedAt: new Date().toISOString(),
    scannedSubjects: scanPaths.length,
    succeededSubjects,
    failedSubjects,
    truncated,
    rows,
    groupSummary,
    warnings,
  };
}

function fmtNum(v: number | undefined, digits: number): string {
  return typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "n/a";
}

/** Formats tidy long-form TSV (one row per subject × ROI, spreadsheet-safe escaped text). */
export function formatCohortVolumetryLongTsv(res: CohortVolumetryResult): string {
  const header = [
    "subject",
    "session",
    "path",
    "label_id",
    "label_name",
    "voxel_count",
    "volume_mm3",
    "volume_ml",
    "mean",
    "std",
    "median",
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
        r.labelId !== undefined ? String(r.labelId) : "n/a",
        escapeSpreadsheetTsvField(r.labelName ?? ""),
        r.voxelCount !== undefined ? String(r.voxelCount) : "n/a",
        fmtNum(r.volumeMm3, 3),
        fmtNum(r.volumeMl, 6),
        fmtNum(r.mean, 6),
        fmtNum(r.std, 6),
        fmtNum(r.median, 6),
        r.status,
        escapeSpreadsheetTsvField(r.error ?? ""),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

function sanitizeWideCol(labelId: number, labelName: string): string {
  const slug = labelName.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return slug ? `roi${labelId}_${slug}` : `roi${labelId}`;
}

/** Formats tidy wide-form TSV (one row per subject scan, columns per ROI volume_mm3 & mean). */
export function formatCohortVolumetryWideTsv(res: CohortVolumetryResult): string {
  const labels = res.groupSummary.map((g) => ({
    labelId: g.labelId,
    colBase: sanitizeWideCol(g.labelId, g.labelName),
  }));
  const header = [
    "subject",
    "session",
    "path",
    "status",
    ...labels.flatMap((l) => [`${l.colBase}_mm3`, `${l.colBase}_mean`]),
    "error",
  ].join("\t");

  const byScan = new Map<
    string,
    {
      subject: string;
      session: string;
      path: string;
      status: "ok" | "error";
      error: string;
      metrics: Map<number, { volumeMm3?: number; mean?: number }>;
    }
  >();
  for (const r of res.rows) {
    let entry = byScan.get(r.path);
    if (!entry) {
      entry = {
        subject: r.subject,
        session: r.session,
        path: r.path,
        status: r.status,
        error: r.error ?? "",
        metrics: new Map(),
      };
      byScan.set(r.path, entry);
    }
    if (r.status === "ok" && r.labelId !== undefined) {
      entry.metrics.set(r.labelId, { volumeMm3: r.volumeMm3, mean: r.mean });
    }
  }

  const lines = [header];
  for (const entry of byScan.values()) {
    lines.push(
      [
        escapeSpreadsheetTsvField(entry.subject),
        escapeSpreadsheetTsvField(entry.session),
        escapeSpreadsheetTsvField(entry.path),
        entry.status,
        ...labels.flatMap((l) => {
          const m = entry.metrics.get(l.labelId);
          return [fmtNum(m?.volumeMm3, 3), fmtNum(m?.mean, 6)];
        }),
        escapeSpreadsheetTsvField(entry.error),
      ].join("\t"),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Generates a reproducible Python group statistics notebook for the exported cohort volumetry TSV. */
export function buildCohortVolumetryNotebook(opts: {
  longTsvPath: string;
  wideTsvPath: string;
  atlasPath: string;
  scannedSubjects: number;
  roiCount: number;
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
        id: "vol-hdr",
        metadata: {},
        source: [
          "# BIDS Cohort Atlas Volumetry — Group Statistics\n",
          "\n",
          `- **Atlas:** \`${opts.atlasPath}\`\n`,
          `- **Subjects scanned:** ${opts.scannedSubjects} (${opts.roiCount} ROI label(s))\n`,
          `- **Long table:** \`/data/${opts.longTsvPath}\`\n`,
          `- **Wide table:** \`/data/${opts.wideTsvPath}\`\n`,
        ],
      },
      {
        cell_type: "code",
        id: "vol-load",
        metadata: {},
        execution_count: null,
        outputs: [],
        source: [
          "import csv, math, os\n",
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
          "with open(resolve_workspace_path(LONG_TSV), encoding='utf-8') as f:\n",
          "    rows = list(csv.DictReader(f, delimiter='\\t'))\n",
          "\n",
          "by_roi = defaultdict(list)\n",
          "for r in rows:\n",
          "    if r.get('status') == 'ok' and r.get('volume_mm3') not in ('', 'n/a', None):\n",
          "        by_roi[(int(r['label_id']), r['label_name'])].append((r['subject'], float(r['volume_mm3'])))\n",
          "\n",
          "print(f'Loaded {len(rows)} row(s) across {len(by_roi)} ROI(s):')\n",
          "for (lid, lname), vals in sorted(by_roi.items()):\n",
          "    vols = [v for _, v in vals]\n",
          "    mean = sum(vols) / len(vols)\n",
          "    sd = math.sqrt(sum((v - mean) ** 2 for v in vols) / len(vols))\n",
          "    outliers = [s for s, v in vals if sd > 0 and abs(v - mean) / sd > 2.5]\n",
          "    print(f'  ROI {lid:>3d} ({lname}): n={len(vols)}, mean={mean:.1f} ± {sd:.1f} mm³, outliers={outliers}')\n",
        ],
      },
    ],
  };
  return `${JSON.stringify(nb, null, 2)}\n`;
}
