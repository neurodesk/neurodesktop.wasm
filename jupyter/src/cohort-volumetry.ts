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
  /** Number of distinct participants contributing to this ROI. */
  subjectCount: number;
  /** Total number of scans (including repeated runs/sessions) contributing to this ROI. */
  scanCount: number;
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
  /** Number of distinct participants scanned. */
  scannedSubjects: number;
  /** Number of distinct participants with at least one successful scan. */
  succeededSubjects: number;
  /** Number of distinct participants where all scans failed. */
  failedSubjects: number;
  /** Total number of NIfTI scans processed (including repeated runs/sessions). */
  scannedScans: number;
  /** Total number of NIfTI scans that succeeded. */
  succeededScans: number;
  /** Total number of NIfTI scans that failed. */
  failedScans: number;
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

const NON_ATLAS_SCAN_SUFFIX_RE =
  /_(?:t1w|t2w|t2starw|t2star|flair|pd|pdw|t1map|t2map|t1rho|mtr|mtsat|unit1|bold|cbv|dwi|sbref|epi|asl|m0scan|mag|magnitude\d*|phase\d*|phasediff|fieldmap|angio|tof|inplanet1|inplanet2|defacemask|probseg)\.nii(?:\.gz)?$/i;
const ATLAS_BASENAME_TOKEN_RE =
  /(?:^|[_\-.+])(?:dseg|atlas|parcellation|parc|aseg|aparc|wmparc|labels?|seg)(?:[_\-.+]|\.nii)/i;

function isSubjectScopedPath(relPath: string): boolean {
  return /(?:^|\/)sub-[a-z0-9]+(?:\/|_)/i.test(relPath);
}

function isAtlasCandidatePath(relPath: string): boolean {
  if (!isNiftiPath(relPath)) return false;
  const base = (relPath.split("/").pop() ?? "").toLowerCase();
  if (!base || NON_ATLAS_SCAN_SUFFIX_RE.test(base)) return false;
  return ATLAS_BASENAME_TOKEN_RE.test(base);
}

/**
 * Discovers candidate cohort-level atlas/parcellation NIfTI files under `root` (bounded BFS).
 * Matches atlas tokens ONLY against the filename (never parent directory names) and excludes
 * standard anatomical/functional scan suffixes and subject-scoped (`sub-*`) files by default
 * so a cohort directory named `atlas-study/` or one participant's segmentation is never
 * silently selected as the cohort-wide atlas.
 */
export async function discoverAtlasCandidates(
  listDir: (dir: string) => Promise<CohortFsEntry[]>,
  root: string,
  maxDepth = 3,
  opts?: { includeSubjectScoped?: boolean },
): Promise<string[]> {
  const cleanRoot = normalizeRel(root);
  const includeSubjectScoped = Boolean(opts?.includeSubjectScoped);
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
      } else if (isAtlasCandidatePath(rel) && (includeSubjectScoped || !isSubjectScopedPath(rel))) {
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
      if (isMaskOrSegPath(rel) || isAtlasCandidatePath(rel)) continue;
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
  let succeededScans = 0;
  let failedScans = 0;
  const allSubjectSet = new Set<string>();
  const okSubjectSet = new Set<string>();
  let resolvedLutPath = lutPath;

  for (let i = 0; i < scanPaths.length; i++) {
    checkAbort(opts.signal);
    const scanPath = scanPaths[i];
    const relFromRoot = root && scanPath.startsWith(`${root}/`) ? scanPath.slice(root.length + 1) : scanPath;
    const subject =
      extractSubject(scanPath) ||
      relFromRoot.replace(/\.nii(?:\.gz)?$/i, "") ||
      `scan_${i + 1}`;
    const session = extractSession(scanPath) || "";
    allSubjectSet.add(subject);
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
        failedScans++;
        rows.push({
          subject,
          session,
          path: scanPath,
          status: "error",
          error: "No overlapping non-zero atlas labels found.",
        });
      } else {
        succeededScans++;
        okSubjectSet.add(subject);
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
      failedScans++;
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

  // Group summary per labelId: collapse repeated runs/sessions per participant first so each
  // distinct subject contributes 1 equal-weight observation to group mean, sample SD (ddof=1),
  // and leave-one-out |z| > 2.5 outlier flags (which remain sensitive on small cohorts n >= 4).
  const byLabel = new Map<
    number,
    {
      labelName: string;
      scanCount: number;
      bySubject: Map<string, { volSum: number; volCount: number; intSum: number; intCount: number }>;
    }
  >();
  for (const r of rows) {
    if (r.status !== "ok" || r.labelId === undefined || r.volumeMm3 === undefined) continue;
    let bucket = byLabel.get(r.labelId);
    if (!bucket) {
      bucket = { labelName: r.labelName || `Label_${r.labelId}`, scanCount: 0, bySubject: new Map() };
      byLabel.set(r.labelId, bucket);
    }
    bucket.scanCount += 1;
    let subAgg = bucket.bySubject.get(r.subject);
    if (!subAgg) {
      subAgg = { volSum: 0, volCount: 0, intSum: 0, intCount: 0 };
      bucket.bySubject.set(r.subject, subAgg);
    }
    subAgg.volSum += r.volumeMm3;
    subAgg.volCount += 1;
    if (r.mean !== undefined && Number.isFinite(r.mean)) {
      subAgg.intSum += r.mean;
      subAgg.intCount += 1;
    }
  }

  const groupSummary: CohortVolumetryGroupRoiSummary[] = [];
  for (const [labelId, bucket] of [...byLabel.entries()].sort((a, b) => a[0] - b[0])) {
    const subjectItems = [...bucket.bySubject.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([subjectKey, agg]) => ({
        subjectKey,
        volumeMm3: agg.volSum / agg.volCount,
        mean: agg.intCount > 0 ? agg.intSum / agg.intCount : Number.NaN,
      }));
    const n = subjectItems.length;
    if (n === 0) continue;
    let sumVol = 0;
    let minVol = Number.POSITIVE_INFINITY;
    let maxVol = Number.NEGATIVE_INFINITY;
    let sumInt = 0;
    let intCount = 0;
    for (const it of subjectItems) {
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
    for (const it of subjectItems) {
      const d = it.volumeMm3 - meanVol;
      varSum += d * d;
    }
    // Sample standard deviation (ddof=1) across distinct subjects
    const sdVol = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
    const outlierSubjects: string[] = [];
    // Leave-one-out z-score requires n >= 4 (so the remaining n - 1 >= 3 subjects form a baseline).
    if (n >= 4) {
      for (let idx = 0; idx < n; idx++) {
        const it = subjectItems[idx];
        const otherN = n - 1;
        const otherMean = (sumVol - it.volumeMm3) / otherN;
        let otherVarSum = 0;
        for (let j = 0; j < n; j++) {
          if (j === idx) continue;
          const d = subjectItems[j].volumeMm3 - otherMean;
          otherVarSum += d * d;
        }
        const otherSd = Math.sqrt(otherVarSum / (otherN - 1));
        const denom = otherSd > 0 ? otherSd : Math.abs(otherMean) * 0.05;
        if (denom > 0 && Math.abs(it.volumeMm3 - otherMean) / denom > VOLUMETRY_OUTLIER_Z_THRESHOLD) {
          outlierSubjects.push(it.subjectKey);
        }
      }
    }
    groupSummary.push({
      labelId,
      labelName: bucket.labelName,
      subjectCount: n,
      scanCount: bucket.scanCount,
      meanVolumeMm3: meanVol,
      sdVolumeMm3: sdVol,
      minVolumeMm3: minVol,
      maxVolumeMm3: maxVol,
      meanIntensity: intCount > 0 ? sumInt / intCount : Number.NaN,
      outlierSubjects,
    });
  }

  const scannedSubjects = allSubjectSet.size;
  const succeededSubjects = okSubjectSet.size;
  const failedSubjects = Math.max(0, scannedSubjects - succeededSubjects);

  return {
    root,
    atlasPath,
    lutPath: resolvedLutPath,
    generatedAt: new Date().toISOString(),
    scannedSubjects,
    succeededSubjects,
    failedSubjects,
    scannedScans: scanPaths.length,
    succeededScans,
    failedScans,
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
          "# Average repeated runs/sessions per participant before group statistics\n",
          "by_roi_sub = defaultdict(lambda: defaultdict(list))\n",
          "roi_names = {}\n",
          "for r in rows:\n",
          "    if r.get('status') == 'ok' and r.get('volume_mm3') not in ('', 'n/a', None):\n",
          "        lid = int(r['label_id'])\n",
          "        roi_names.setdefault(lid, unescape_spreadsheet_tsv(r.get('label_name', '')))\n",
          "        sub = unescape_spreadsheet_tsv(r.get('subject', ''))\n",
          "        by_roi_sub[lid][sub].append(float(r['volume_mm3']))\n",
          "\n",
          "print(f'Loaded {len(rows)} row(s) across {len(by_roi_sub)} ROI(s):')\n",
          "for lid, sub_map in sorted(by_roi_sub.items()):\n",
          "    lname = roi_names.get(lid, f'Label_{lid}')\n",
          "    items = [(s, sum(vs) / len(vs)) for s, vs in sorted(sub_map.items())]\n",
          "    vols = [v for _, v in items]\n",
          "    n = len(vols)\n",
          "    mean = sum(vols) / n\n",
          "    sd = math.sqrt(sum((v - mean) ** 2 for v in vols) / (n - 1)) if n > 1 else 0.0\n",
          "    outliers = []\n",
          "    if n >= 4:\n",
          "        for i, (s, v) in enumerate(items):\n",
          "            others = [ov for j, (_, ov) in enumerate(items) if j != i]\n",
          "            om = sum(others) / len(others)\n",
          "            osd = math.sqrt(sum((ov - om) ** 2 for ov in others) / (len(others) - 1))\n",
          "            denom = osd if osd > 0 else abs(om) * 0.05\n",
          "            if denom > 0 and abs(v - om) / denom > 2.5:\n",
          "                outliers.append(s)\n",
          "    print(f'  ROI {lid:>3d} ({lname}): n_subjects={n}, mean={mean:.1f} ± {sd:.1f} mm³, outliers={outliers}')\n",
        ],
      },
    ],
  };
  return `${JSON.stringify(nb, null, 2)}\n`;
}
