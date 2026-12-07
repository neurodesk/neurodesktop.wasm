import type { Workspace } from "../app/files.ts";

const MAX_SCAN_FILES = 500;
const MAX_SIDECAR_BYTES = 1 * 1024 * 1024;
export const MAX_DICOM_BIDS_COMMIT_BYTES = 512 * 1024 * 1024;
const BIDS_TOKEN_RE = /^[A-Za-z0-9]+$/;
const BIDS_RUN_RE = /^\d+$/;

export type BidsDatatype = "anat" | "func" | "dwi" | "fmap";

export const BIDS_SUFFIXES_BY_DATATYPE: Record<BidsDatatype, readonly string[]> = {
  anat: ["T1w", "T2w", "FLAIR", "PDw", "T2starw", "inplaneT1", "inplaneT2", "UNIT1"],
  func: ["bold", "sbref", "cbv"],
  dwi: ["dwi", "sbref"],
  fmap: ["epi", "phasediff", "magnitude1", "magnitude2", "fieldmap"],
};

export const BIDS_DATATYPES: readonly BidsDatatype[] = ["anat", "func", "dwi", "fmap"];

export interface ScannedDicomSeries {
  id: string;
  niftiPath: string;
  extension: ".nii.gz" | ".nii";
  jsonPath?: string;
  bvalPath?: string;
  bvecPath?: string;
  sizeBytes: number;
  /** Transient display label for the UI only — never written to BIDS filenames or exported metadata. */
  previewLabel: string;
  seriesNumber?: number;
  derivedOrScout: boolean;
  suggestedDatatype: BidsDatatype;
  suggestedSuffix: string;
  suggestedTask?: string;
  suggestedDir?: string;
  suggestedEcho?: string;
  suggestedPart?: string;
  sidecarError?: string;
}

export interface DicomBidsScanResult {
  series: ScannedDicomSeries[];
  truncated: boolean;
  scannedFileCount: number;
}

export interface DicomBidsSeriesOverride {
  id: string;
  include: boolean;
  datatype: BidsDatatype;
  suffix: string;
  task?: string;
  acq?: string;
  ce?: string;
  rec?: string;
  dir?: string;
  run?: string;
  echo?: string;
  part?: string;
}

export interface DicomBidsImportConfig {
  sourceDir: string;
  datasetDir: string;
  datasetName?: string;
  subject: string;
  session?: string;
  series: DicomBidsSeriesOverride[];
}

export interface PlannedBidsFileMove {
  seriesId: string;
  sourcePath: string;
  targetPath: string;
  kind: "nifti" | "json" | "bval" | "bvec";
  injectTaskName?: string;
}

export interface DicomBidsPlanIssue {
  severity: "error" | "warning";
  seriesId?: string;
  message: string;
}

export interface DicomBidsPlan {
  valid: boolean;
  datasetDir: string;
  subjectId: string;
  sessionId?: string;
  plannedFiles: PlannedBidsFileMove[];
  errors: DicomBidsPlanIssue[];
  warnings: DicomBidsPlanIssue[];
  includedSeriesCount: number;
  skippedSeriesCount: number;
}

export interface DicomBidsCommitResult {
  datasetDir: string;
  subjectId: string;
  sessionId?: string;
  writtenFiles: string[];
  createdDatasetDescription: boolean;
  updatedParticipantsTsv: boolean;
}

function normalizeRelPath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return undefined;
  const out: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    for (let i = 0; i < part.length; i++) {
      if (part.charCodeAt(i) < 0x20) return undefined;
    }
    out.push(part);
  }
  return out.length ? out.join("/") : undefined;
}

function stripEntityPrefix(raw: string, prefix: string): string {
  const trimmed = raw.trim();
  const re = new RegExp(`^${prefix}-`, "i");
  return trimmed.replace(re, "");
}

function splitNiftiStem(path: string): { stem: string; ext: ".nii.gz" | ".nii" } | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".nii.gz")) {
    return { stem: path.slice(0, -7), ext: ".nii.gz" };
  }
  if (lower.endsWith(".nii")) {
    return { stem: path.slice(0, -4), ext: ".nii" };
  }
  return undefined;
}

function inferDirectionFromSidecar(sidecar: Record<string, unknown>): string | undefined {
  const ped = typeof sidecar.PhaseEncodingDirection === "string" ? sidecar.PhaseEncodingDirection.trim() : "";
  switch (ped) {
    case "j-": return "AP";
    case "j": return "PA";
    case "i-": return "RL";
    case "i": return "LR";
    case "k-": return "IS";
    case "k": return "SI";
    default: return undefined;
  }
}

function tokenizeLabel(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isDerivedOrScout(sidecar: Record<string, unknown>, label: string): boolean {
  const imageType = Array.isArray(sidecar.ImageType)
    ? sidecar.ImageType.map((v) => String(v).toUpperCase())
    : [];
  if (imageType.some((t) => t === "DERIVED" || t === "LOCALIZER" || t === "SCOUT" || t === "MPR")) {
    return true;
  }
  const tokens = new Set(tokenizeLabel(label));
  for (const kw of ["localizer", "scout", "aahead", "aascout", "phoenix", "mpr", "derived", "survey"]) {
    if (tokens.has(kw)) return true;
  }
  return false;
}

function inferBidsSuggestion(
  sidecar: Record<string, unknown>,
  stemName: string,
  hasDiffusionVectors: boolean,
): {
  datatype: BidsDatatype;
  suffix: string;
  task?: string;
  dir?: string;
  echo?: string;
  part?: string;
  derivedOrScout: boolean;
} {
  const desc = [
    typeof sidecar.SeriesDescription === "string" ? sidecar.SeriesDescription : "",
    typeof sidecar.ProtocolName === "string" ? sidecar.ProtocolName : "",
    typeof sidecar.PulseSequenceName === "string" ? sidecar.PulseSequenceName : "",
    stemName,
  ].join(" ");
  const tokens = new Set(tokenizeLabel(desc));
  const hasAny = (...kws: string[]) => kws.some((k) => tokens.has(k));
  const derivedOrScout = isDerivedOrScout(sidecar, desc);

  let echo: string | undefined;
  if (typeof sidecar.EchoNumber === "number" && Number.isInteger(sidecar.EchoNumber) && sidecar.EchoNumber > 0) {
    echo = String(sidecar.EchoNumber);
  } else {
    const eMatch = /(?:^|_)e(\d+)(?:_|$)/i.exec(stemName);
    if (eMatch) echo = eMatch[1];
  }

  let part: string | undefined;
  const imageType = Array.isArray(sidecar.ImageType)
    ? sidecar.ImageType.map((v) => String(v).toUpperCase())
    : [];
  if (imageType.includes("PHASE") || /(?:^|_)ph(?:_|$)/i.test(stemName)) {
    part = "phase";
  } else if (imageType.includes("IMAGINARY")) {
    part = "imag";
  } else if (imageType.includes("REAL")) {
    part = "real";
  }

  const dir = inferDirectionFromSidecar(sidecar);

  if (hasDiffusionVectors || hasAny("dwi", "dti", "diff", "diffusion")) {
    return { datatype: "dwi", suffix: "dwi", dir, echo, part, derivedOrScout };
  }
  if (hasAny("fmap", "fieldmap", "topup", "gre") || /field[\s_-]?map|spin[\s_-]?echo|se[\s_-]?epi/i.test(desc)) {
    const suffix = part === "phase" || hasAny("phase", "phasediff")
      ? "phasediff"
      : hasAny("mag", "magnitude", "magnitude1")
        ? "magnitude1"
        : "epi";
    return { datatype: "fmap", suffix, dir: suffix === "epi" ? dir : undefined, echo, part, derivedOrScout };
  }
  if (hasAny("bold", "fmri", "func", "rsfmri", "rest", "task", "mbep2d", "ep2d")) {
    const isSbref = hasAny("sbref");
    const task = hasAny("rest", "rsfmri") ? "rest" : undefined;
    return { datatype: "func", suffix: isSbref ? "sbref" : "bold", task, dir, echo, part, derivedOrScout };
  }
  if (hasAny("flair")) {
    return { datatype: "anat", suffix: "FLAIR", echo, part, derivedOrScout };
  }
  if (hasAny("t2w", "t2", "tse", "space")) {
    return { datatype: "anat", suffix: "T2w", echo, part, derivedOrScout };
  }
  return { datatype: "anat", suffix: "T1w", echo, part, derivedOrScout };
}

/**
 * Scans a workspace folder containing converted NIfTI + dcm2niix JSON sidecars
 * and returns suggested BIDS entity mappings for each series.
 */
export async function scanDicomBidsSource(
  workspace: Workspace,
  sourceDir: string,
  maxFiles = MAX_SCAN_FILES,
): Promise<DicomBidsScanResult> {
  const cleanSrc = normalizeRelPath(sourceDir);
  if (!cleanSrc) throw new Error("Choose a converted NIfTI folder inside /data.");
  if (cleanSrc === ".neurodesk-niivue" || cleanSrc.startsWith(".neurodesk-niivue/")) {
    throw new Error("Refusing to scan internal NiiVue sidecar directory.");
  }
  const st = await workspace.stat(cleanSrc);
  if (st.type !== "dir" && !workspace.folders.has(cleanSrc)) {
    throw new Error(`/data/${cleanSrc} is not a directory.`);
  }

  const allFiles: { path: string; size: number }[] = [];
  let truncated = false;
  const walk = async (dir: string) => {
    for (const entry of await workspace.list(dir)) {
      if (entry.name.startsWith(".")) continue;
      if (entry.dir) {
        await walk(entry.path);
        if (truncated) return;
      } else if (!entry.symlink) {
        if (allFiles.length >= maxFiles) {
          truncated = true;
          return;
        }
        allFiles.push({ path: entry.path, size: entry.size ?? 0 });
      }
    }
  };
  await walk(cleanSrc);

  const fileSizeMap = new Map(allFiles.map((f) => [f.path, f.size]));
  const series: ScannedDicomSeries[] = [];

  for (const file of allFiles.sort((a, b) => a.path.localeCompare(b.path))) {
    const split = splitNiftiStem(file.path);
    if (!split) continue;
    const jsonPath = fileSizeMap.has(`${split.stem}.json`) ? `${split.stem}.json` : undefined;
    const bvalPath = fileSizeMap.has(`${split.stem}.bval`) ? `${split.stem}.bval` : undefined;
    const bvecPath = fileSizeMap.has(`${split.stem}.bvec`) ? `${split.stem}.bvec` : undefined;

    let sidecar: Record<string, unknown> = {};
    let sidecarError: string | undefined;
    if (jsonPath) {
      try {
        const jsonStat = await workspace.stat(jsonPath);
        if ((jsonStat.size ?? 0) > MAX_SIDECAR_BYTES) {
          sidecarError = "Sidecar JSON exceeds 1 MiB limit.";
        } else {
          const bytes = await workspace.readRange(jsonPath, 0, MAX_SIDECAR_BYTES + 1);
          if (bytes.byteLength > MAX_SIDECAR_BYTES) {
            sidecarError = "Sidecar JSON exceeds 1 MiB limit.";
          } else {
            const parsed = JSON.parse(new TextDecoder().decode(bytes));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              sidecar = parsed as Record<string, unknown>;
            } else {
              sidecarError = "Sidecar JSON is not an object.";
            }
          }
        }
      } catch (err) {
        sidecarError = `Invalid sidecar JSON: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const leafStem = split.stem.split("/").pop() || split.stem;
    const suggestion = inferBidsSuggestion(sidecar, leafStem, Boolean(bvalPath || bvecPath));
    const seriesNum =
      typeof sidecar.SeriesNumber === "number" && Number.isFinite(sidecar.SeriesNumber)
        ? sidecar.SeriesNumber
        : undefined;
    const rawDesc =
      (typeof sidecar.SeriesDescription === "string" && sidecar.SeriesDescription.trim()) ||
      (typeof sidecar.ProtocolName === "string" && sidecar.ProtocolName.trim()) ||
      leafStem;

    const companionBytes =
      (jsonPath ? (fileSizeMap.get(jsonPath) ?? 0) : 0) +
      (bvalPath ? (fileSizeMap.get(bvalPath) ?? 0) : 0) +
      (bvecPath ? (fileSizeMap.get(bvecPath) ?? 0) : 0);

    series.push({
      id: file.path,
      niftiPath: file.path,
      extension: split.ext,
      jsonPath,
      bvalPath,
      bvecPath,
      sizeBytes: file.size + companionBytes,
      previewLabel: seriesNum !== undefined ? `#${seriesNum} · ${rawDesc}` : rawDesc,
      seriesNumber: seriesNum,
      derivedOrScout: suggestion.derivedOrScout,
      suggestedDatatype: suggestion.datatype,
      suggestedSuffix: suggestion.suffix,
      suggestedTask: suggestion.task,
      suggestedDir: suggestion.dir,
      suggestedEcho: suggestion.echo,
      suggestedPart: suggestion.part,
      sidecarError,
    });
  }

  return { series, truncated, scannedFileCount: allFiles.length };
}

/**
 * Pure BIDS entity planner & validator.
 *
 * Enforces canonical BIDS entity ordering (`sub`, `ses`, `task`, `acq`, `ce`, `rec`, `dir`, `run`, `echo`, `part`),
 * datatype-specific required entities (`bold` -> `task`, `epi` -> `dir`, `dwi` -> `.bval` & `.bvec`),
 * automatic `run-01`/`run-02` disambiguation for repeated series, and case-folded collision checks.
 */
export function planDicomBidsImport(
  scanned: readonly ScannedDicomSeries[],
  config: DicomBidsImportConfig,
  existingPaths: ReadonlySet<string> = new Set(),
  mountedTopFolders: ReadonlySet<string> = new Set(),
  options: { truncated?: boolean; maxCommitBytes?: number } = {},
): DicomBidsPlan {
  const errors: DicomBidsPlanIssue[] = [];
  const warnings: DicomBidsPlanIssue[] = [];

  if (options.truncated) {
    errors.push({
      severity: "error",
      message: `Source folder exceeds the ${MAX_SCAN_FILES}-file scan limit; split into one subject or session folder before importing.`,
    });
  }

  const cleanSource = normalizeRelPath(config.sourceDir) ?? "";
  const cleanDataset = normalizeRelPath(config.datasetDir) ?? "";
  if (!cleanDataset) {
    errors.push({ severity: "error", message: "Destination BIDS dataset folder is required (e.g. bids-study)." });
  } else {
    const topDir = cleanDataset.split("/")[0];
    if (topDir === ".neurodesk-niivue") {
      errors.push({ severity: "error", message: "Refusing to write BIDS dataset into .neurodesk-niivue." });
    }
    if (mountedTopFolders.has(topDir)) {
      errors.push({
        severity: "error",
        message: `Refusing to write into mounted host folder "/data/${topDir}". Choose an in-memory /data folder.`,
      });
    }
    if (cleanSource && (cleanDataset === cleanSource || cleanDataset.startsWith(`${cleanSource}/`))) {
      errors.push({
        severity: "error",
        message: "Destination BIDS dataset folder cannot be inside the converted source folder.",
      });
    }
  }

  const rawSub = stripEntityPrefix(config.subject ?? "", "sub");
  if (!rawSub || !BIDS_TOKEN_RE.test(rawSub)) {
    errors.push({
      severity: "error",
      message: "Subject label must be alphanumeric only (e.g. 01 or sub-01).",
    });
  }
  const subjectId = rawSub ? `sub-${rawSub}` : "";

  const rawSes = stripEntityPrefix(config.session ?? "", "ses");
  if (rawSes && !BIDS_TOKEN_RE.test(rawSes)) {
    errors.push({
      severity: "error",
      message: "Session label must be alphanumeric only (e.g. 01 or ses-01).",
    });
  }
  const sessionId = rawSes ? `ses-${rawSes}` : undefined;

  const byId = new Map(scanned.map((s) => [s.id, s]));
  const included: { src: ScannedDicomSeries; ov: DicomBidsSeriesOverride }[] = [];
  let skippedSeriesCount = 0;

  for (const ov of config.series) {
    const src = byId.get(ov.id);
    if (!src) continue;
    if (!ov.include) {
      skippedSeriesCount++;
      continue;
    }
    included.push({ src, ov });
  }

  if (included.length === 0) {
    errors.push({ severity: "error", message: "Include at least one scan series to import into BIDS." });
  }

  const validateOptToken = (
    raw: string | undefined,
    prefix: string,
    label: string,
    seriesId: string,
  ): string | undefined => {
    const stripped = stripEntityPrefix(raw ?? "", prefix);
    if (!stripped) return undefined;
    if (!BIDS_TOKEN_RE.test(stripped)) {
      errors.push({
        severity: "error",
        seriesId,
        message: `${label} ("${raw}") must contain alphanumeric characters only.`,
      });
      return undefined;
    }
    return stripped;
  };

  interface DraftSeries {
    src: ScannedDicomSeries;
    datatype: BidsDatatype;
    suffix: string;
    entities: {
      task?: string;
      acq?: string;
      ce?: string;
      rec?: string;
      dir?: string;
      run?: string;
      echo?: string;
      part?: string;
    };
  }

  const drafts: DraftSeries[] = [];
  for (const { src, ov } of included) {
    if (src.sidecarError) {
      errors.push({ severity: "error", seriesId: src.id, message: src.sidecarError });
    }
    if (!BIDS_DATATYPES.includes(ov.datatype)) {
      errors.push({ severity: "error", seriesId: src.id, message: `Unsupported BIDS datatype "${ov.datatype}".` });
      continue;
    }
    const suffix = (ov.suffix ?? "").trim();
    if (!suffix || !BIDS_TOKEN_RE.test(suffix)) {
      errors.push({ severity: "error", seriesId: src.id, message: `Invalid BIDS suffix "${ov.suffix}".` });
      continue;
    }

    const task = validateOptToken(ov.task, "task", "task", src.id);
    const acq = validateOptToken(ov.acq, "acq", "acq", src.id);
    const ce = validateOptToken(ov.ce, "ce", "ce", src.id);
    const rec = validateOptToken(ov.rec, "rec", "rec", src.id);
    const dir = validateOptToken(ov.dir, "dir", "dir", src.id);
    const rawRun = stripEntityPrefix(ov.run ?? "", "run");
    let run: string | undefined;
    if (rawRun) {
      if (!BIDS_RUN_RE.test(rawRun)) {
        errors.push({
          severity: "error",
          seriesId: src.id,
          message: `run ("${ov.run}") must be an integer index (e.g. 01, 02).`,
        });
      } else {
        run = rawRun;
      }
    }
    const echo = validateOptToken(ov.echo, "echo", "echo", src.id);
    const part = validateOptToken(ov.part, "part", "part", src.id);

    if (ov.datatype === "func" && (suffix === "bold" || suffix === "sbref" || suffix === "cbv") && !task) {
      errors.push({
        severity: "error",
        seriesId: src.id,
        message: `Functional ${suffix} scan requires a task label (e.g. rest or nback).`,
      });
    }
    if (ov.datatype === "fmap" && suffix === "epi" && !dir) {
      errors.push({
        severity: "error",
        seriesId: src.id,
        message: `Fieldmap epi scan requires a dir label (e.g. AP or PA).`,
      });
    }
    if (ov.datatype === "dwi" && suffix === "dwi" && (!src.bvalPath || !src.bvecPath)) {
      errors.push({
        severity: "error",
        seriesId: src.id,
        message: "Diffusion (dwi) scan is missing .bval and/or .bvec companion files.",
      });
    }
    if (!src.jsonPath) {
      warnings.push({
        severity: "warning",
        seriesId: src.id,
        message: "No JSON sidecar found for this scan (recommended for BIDS compliance).",
      });
    }

    drafts.push({
      src,
      datatype: ov.datatype,
      suffix,
      entities: { task, acq, ce, rec, dir, run, echo, part },
    });
  }

  // Auto-assign run-01, run-02, ... for repeated series sharing identical entities without an explicit run.
  const baseKeyOf = (d: DraftSeries) =>
    [
      d.datatype,
      d.entities.task ?? "",
      d.entities.acq ?? "",
      d.entities.ce ?? "",
      d.entities.rec ?? "",
      d.entities.dir ?? "",
      d.entities.echo ?? "",
      d.entities.part ?? "",
      d.suffix,
    ]
      .join("|")
      .toLowerCase();

  const groupCounts = new Map<string, DraftSeries[]>();
  for (const d of drafts) {
    if (d.entities.run) continue;
    const key = baseKeyOf(d);
    const arr = groupCounts.get(key);
    if (arr) arr.push(d);
    else groupCounts.set(key, [d]);
  }
  for (const group of groupCounts.values()) {
    if (group.length > 1) {
      group.forEach((d, idx) => {
        d.entities.run = String(idx + 1).padStart(2, "0");
      });
    }
  }

  const existingFolded = new Set<string>();
  for (const p of existingPaths) existingFolded.add(p.toLowerCase());
  const plannedFolded = new Set<string>();
  const plannedFiles: PlannedBidsFileMove[] = [];

  for (const d of drafts) {
    const tokens: string[] = [];
    if (subjectId) tokens.push(subjectId);
    if (sessionId) tokens.push(sessionId);
    if (d.entities.task) tokens.push(`task-${d.entities.task}`);
    if (d.entities.acq) tokens.push(`acq-${d.entities.acq}`);
    if (d.entities.ce) tokens.push(`ce-${d.entities.ce}`);
    if (d.entities.rec) tokens.push(`rec-${d.entities.rec}`);
    if (d.entities.dir) tokens.push(`dir-${d.entities.dir}`);
    if (d.entities.run) tokens.push(`run-${d.entities.run}`);
    if (d.entities.echo) tokens.push(`echo-${d.entities.echo}`);
    if (d.entities.part) tokens.push(`part-${d.entities.part}`);
    tokens.push(d.suffix);

    const stem = tokens.join("_");
    const subdirParts = [cleanDataset, subjectId, ...(sessionId ? [sessionId] : []), d.datatype].filter(Boolean);
    const baseTarget = `${subdirParts.join("/")}/${stem}`;

    const addFile = (
      sourcePath: string,
      ext: string,
      kind: PlannedBidsFileMove["kind"],
      injectTaskName?: string,
    ) => {
      const targetPath = `${baseTarget}${ext}`;
      const folded = targetPath.toLowerCase();
      if (plannedFolded.has(folded)) {
        errors.push({
          severity: "error",
          seriesId: d.src.id,
          message: `Duplicate BIDS target path (case-insensitive): ${targetPath}. Set a distinct run, acq, echo, or part entity.`,
        });
        return;
      }
      if (existingFolded.has(folded)) {
        errors.push({
          severity: "error",
          seriesId: d.src.id,
          message: `Target file already exists in /data: ${targetPath}. Choose another run/session or dataset folder.`,
        });
        return;
      }
      plannedFolded.add(folded);
      plannedFiles.push({ seriesId: d.src.id, sourcePath, targetPath, kind, injectTaskName });
    };

    addFile(d.src.niftiPath, d.src.extension, "nifti");
    if (d.src.jsonPath) {
      addFile(
        d.src.jsonPath,
        ".json",
        "json",
        d.datatype === "func" && d.entities.task ? d.entities.task : undefined,
      );
    }
    if (d.src.bvalPath) addFile(d.src.bvalPath, ".bval", "bval");
    if (d.src.bvecPath) addFile(d.src.bvecPath, ".bvec", "bvec");
  }

  const maxCommitBytes = options.maxCommitBytes ?? MAX_DICOM_BIDS_COMMIT_BYTES;
  let plannedTotalBytes = 0;
  for (const { src } of included) {
    plannedTotalBytes += Math.max(0, src.sizeBytes);
  }
  if (plannedTotalBytes > maxCommitBytes) {
    errors.push({
      severity: "error",
      message: `Selected series total ${(plannedTotalBytes / (1024 * 1024)).toFixed(1)} MiB, exceeding the ${Math.round(maxCommitBytes / (1024 * 1024))} MiB commit limit. Import fewer series at a time.`,
    });
  }

  return {
    valid: errors.length === 0 && plannedFiles.length > 0,
    datasetDir: cleanDataset,
    subjectId,
    sessionId,
    plannedFiles,
    errors,
    warnings,
    includedSeriesCount: included.length,
    skippedSeriesCount,
  };
}

/**
 * Prepares `dataset_description.json`: preserves valid existing file verbatim (never overwrites),
 * rejects malformed existing JSON, or creates a BIDS 1.10.0 raw descriptor when absent.
 */
export function prepareDatasetDescription(
  existingText: string | undefined,
  datasetName: string,
): { write: boolean; content?: string } {
  if (existingText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText);
    } catch {
      throw new Error("Existing dataset_description.json is invalid JSON; fix it before importing.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Existing dataset_description.json must be a JSON object.");
    }
    return { write: false };
  }
  const cleanName = datasetName.trim() || "Neurodesk BIDS Dataset";
  return {
    write: true,
    content: `${JSON.stringify({ Name: cleanName, BIDSVersion: "1.10.0", DatasetType: "raw" }, null, 2)}\n`,
  };
}

/**
 * Pure `participants.tsv` merger that preserves UTF-8 BOM, CRLF/LF line endings,
 * existing column order, extra columns, and existing rows. Refuses malformed files
 * missing the `participant_id` column.
 */
export function mergeParticipantsTsv(
  existingText: string | undefined,
  subjectId: string,
): { content: string; changed: boolean } {
  if (!/^sub-[A-Za-z0-9]+$/.test(subjectId)) {
    throw new Error(`Invalid BIDS participant_id: ${subjectId}`);
  }
  if (existingText === undefined) {
    return { content: `participant_id\n${subjectId}\n`, changed: true };
  }

  const hasBom = existingText.startsWith("\uFEFF");
  const body = hasBom ? existingText.slice(1) : existingText;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingEol = body.endsWith("\n") || body.endsWith("\r\n");
  const rawLines = body.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty element produced by a final newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0 || !rawLines[0].trim()) {
    throw new Error("Existing participants.tsv is empty or missing a header row.");
  }

  const headerCols = rawLines[0].split("\t");
  const pidIdx = headerCols.indexOf("participant_id");
  if (pidIdx < 0) {
    throw new Error("Existing participants.tsv is missing the required 'participant_id' column.");
  }

  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const cols = line.split("\t");
    if (cols.length !== headerCols.length) {
      throw new Error(
        `Existing participants.tsv row ${i + 1} has ${cols.length} column(s), expected ${headerCols.length}.`,
      );
    }
    if (cols[pidIdx] === subjectId) {
      return { content: existingText, changed: false };
    }
  }

  const newRow = headerCols.map((_, idx) => (idx === pidIdx ? subjectId : "n/a")).join("\t");
  rawLines.push(newRow);
  const joined = rawLines.join(eol) + (hadTrailingEol ? eol : "");
  return { content: `${hasBom ? "\uFEFF" : ""}${joined}`, changed: true };
}

function collectMemoryPaths(workspace: Workspace, relRoot: string): Set<string> {
  const out = new Set<string>();
  const rootMem = `/${relRoot}`;
  const st = workspace.memory.stat(rootMem);
  if (!st || st.type !== "dir") return out;
  const walk = (memDir: string, relPrefix: string) => {
    for (const entry of workspace.memory.readdir(memDir)) {
      if (entry.name === "." || entry.name === "..") continue;
      const childMem = `${memDir}/${entry.name}`;
      const childRel = `${relPrefix}/${entry.name}`;
      if (entry.type === "dir") walk(childMem, childRel);
      else if (entry.type === "file") out.add(childRel);
    }
  };
  walk(rootMem, relRoot);
  return out;
}

/**
 * Executes a validated BIDS import atomically into in-memory `/data/<datasetDir>`.
 * Reads all source files first, then re-validates mounts, collisions, `dataset_description.json`,
 * and `participants.tsv` synchronously with zero `await` before committing.
 */
export async function commitDicomBidsImport(
  workspace: Workspace,
  config: DicomBidsImportConfig,
  options: { maxScanFiles?: number; maxCommitBytes?: number } = {},
): Promise<DicomBidsCommitResult> {
  const maxCommitBytes = options.maxCommitBytes ?? MAX_DICOM_BIDS_COMMIT_BYTES;
  const scanRes = await scanDicomBidsSource(workspace, config.sourceDir, options.maxScanFiles);
  const existingBefore = collectMemoryPaths(workspace, normalizeRelPath(config.datasetDir) ?? "");
  const prePlan = planDicomBidsImport(scanRes.series, config, existingBefore, new Set(workspace.folders.keys()), {
    truncated: scanRes.truncated,
    maxCommitBytes,
  });
  if (!prePlan.valid) {
    throw new Error(prePlan.errors.map((e) => e.message).join(" "));
  }

  // Read all required source files with strict bounded-byte enforcement before entering the synchronous commit window.
  const sourceBytes = new Map<string, Uint8Array>();
  let totalReadBytes = 0;
  for (const move of prePlan.plannedFiles) {
    if (sourceBytes.has(move.sourcePath)) continue;
    const remaining = maxCommitBytes - totalReadBytes;
    if (remaining <= 0) {
      throw new Error(`BIDS import exceeds ${Math.round(maxCommitBytes / (1024 * 1024))} MiB commit limit.`);
    }
    const bytes = await workspace.readRange(move.sourcePath, 0, remaining + 1);
    if (bytes.byteLength > remaining) {
      throw new Error(`BIDS import exceeds ${Math.round(maxCommitBytes / (1024 * 1024))} MiB commit limit.`);
    }
    totalReadBytes += bytes.byteLength;
    sourceBytes.set(move.sourcePath, bytes);
  }

  // --- Synchronous atomic commit boundary (zero await from here until commit completes) ---
  const liveExisting = collectMemoryPaths(workspace, prePlan.datasetDir);
  const finalPlan = planDicomBidsImport(scanRes.series, config, liveExisting, new Set(workspace.folders.keys()), {
    truncated: scanRes.truncated,
    maxCommitBytes,
  });
  if (!finalPlan.valid) {
    throw new Error(finalPlan.errors.map((e) => e.message).join(" "));
  }

  const topDir = finalPlan.datasetDir.split("/")[0];
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to write into mounted host folder "/data/${topDir}".`);
  }

  const staged = new Map<string, Uint8Array>();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const bomPreservingDec = new TextDecoder("utf-8", { ignoreBOM: true });

  const descRel = `${finalPlan.datasetDir}/dataset_description.json`;
  const descMem = workspace.memory.stat(`/${descRel}`);
  const existingDescText = descMem?.type === "file" ? workspace.memory.readText(`/${descRel}`) : undefined;
  const descPrep = prepareDatasetDescription(
    existingDescText,
    config.datasetName || finalPlan.datasetDir.split("/").pop() || "Neurodesk BIDS Dataset",
  );
  if (descPrep.write && descPrep.content !== undefined) {
    staged.set(descRel, enc.encode(descPrep.content));
  }

  const partRel = `${finalPlan.datasetDir}/participants.tsv`;
  const partMem = workspace.memory.stat(`/${partRel}`);
  const existingPartText =
    partMem?.type === "file"
      ? bomPreservingDec.decode(workspace.memory.readFile(`/${partRel}`))
      : undefined;
  const partMerge = mergeParticipantsTsv(existingPartText, finalPlan.subjectId);
  if (partMerge.changed) {
    staged.set(partRel, enc.encode(partMerge.content));
  }

  for (const move of finalPlan.plannedFiles) {
    const raw = sourceBytes.get(move.sourcePath);
    if (!raw) throw new Error(`Missing source file bytes for ${move.sourcePath}`);
    if (move.kind === "json" && move.injectTaskName) {
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(dec.decode(raw));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`Sidecar ${move.sourcePath} is not a JSON object.`);
        }
        obj = { ...(parsed as Record<string, unknown>) };
      } catch (err) {
        throw new Error(`Invalid sidecar JSON ${move.sourcePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (typeof obj.TaskName !== "string" || !obj.TaskName.trim()) {
        obj.TaskName = move.injectTaskName;
      }
      staged.set(move.targetPath, enc.encode(`${JSON.stringify(obj, null, 2)}\n`));
    } else {
      staged.set(move.targetPath, raw);
    }
  }

  const writtenFiles = workspace.commitStagedMemoryFiles(staged);
  return {
    datasetDir: finalPlan.datasetDir,
    subjectId: finalPlan.subjectId,
    sessionId: finalPlan.sessionId,
    writtenFiles,
    createdDatasetDescription: descPrep.write,
    updatedParticipantsTsv: partMerge.changed,
  };
}
