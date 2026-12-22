import type { Workspace } from "../app/files.ts";
import {
  encodeValidatedS3Key,
  MAX_CONNECTOR_DOWNLOAD_BYTES,
  normalizePublicS3Target,
  safeRelativeWorkspacePath,
  streamDownloadToWorkspace,
} from "./connectors.ts";

export const DEFAULT_BIDS_SUBSET_BUDGET_BYTES = 256 * 1024 * 1024;
export const MAX_BIDS_SUBSET_BUDGET_BYTES = MAX_CONNECTOR_DOWNLOAD_BYTES; // 512 MiB
export const DEFAULT_BIDS_SUBSET_MAX_FILES = 250;
export const MAX_BIDS_SUBSET_FILES = 500;
export const DEFAULT_BIDS_SUBSET_CONCURRENCY = 3;

const OPENNEURO_S3 = "https://s3.amazonaws.com/openneuro.org";

const AUXILIARY_TOP_DIRS = new Set(["derivatives", "sourcedata", "code", "stimuli", ".git"]);
const BIDS_MODALITIES = new Set([
  "anat",
  "func",
  "dwi",
  "fmap",
  "perf",
  "eeg",
  "meg",
  "ieeg",
  "pet",
  "beh",
  "micr",
  "nirs",
]);

const ROOT_METADATA_NAMES = new Set([
  "dataset_description.json",
  "participants.tsv",
  "participants.json",
  "readme",
  "readme.md",
  "readme.txt",
  "readme.rst",
  "changes",
  "license",
  ".bidsignore",
]);

const PRIMARY_DATA_EXTENSIONS = new Set([
  ".nii.gz",
  ".nii",
  ".edf",
  ".bdf",
  ".vhdr",
  ".set",
  ".fif",
  ".fif.gz",
  ".snirf",
  ".nwb",
]);

const COMPOUND_EXTENSIONS = [
  ".nii.gz",
  ".tsv.gz",
  ".fif.gz",
  ".ome.tif",
  ".ome.tiff",
  ".ome.btf",
];

export interface BidsListingItem {
  relPath: string;
  remoteKey: string;
  size: number;
  subject?: string;
  modality?: string;
}

export interface ParsedBidsPath {
  relPath: string;
  dir: string;
  fileName: string;
  stem: string;
  extension: string;
  isAuxiliaryDir: boolean;
  subject?: string;
  session?: string;
  modality?: string;
  entities: Record<string, string>;
  suffix?: string;
  isDataFile: boolean;
}

export interface BidsSubsetFilter {
  subjects?: string[];
  modalities?: string[];
  suffixes?: string[];
  pathQuery?: string;
  includeDerivatives?: boolean;
  maxBudgetBytes?: number;
  maxFiles?: number;
}

export interface BidsSubsetPlanItem extends BidsListingItem {
  reason: "matched" | "root-metadata" | "inherited-sidecar" | "companion";
}

export interface BidsSubsetPlan {
  items: BidsSubsetPlanItem[];
  matchedCount: number;
  companionCount: number;
  totalBytes: number;
  budgetBytes: number;
  maxFiles: number;
  truncatedBlocked: boolean;
  blockReason?: string;
  exceedsBudget: boolean;
  exceedsMaxFiles: boolean;
  subjects: string[];
  modalities: string[];
  suffixes: string[];
}

export interface BidsSubsetProgress {
  completedFiles: number;
  totalFiles: number;
  downloadedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  receivedBytes: number;
  budgetBytes: number;
  currentFile?: string;
}

export interface BidsSubsetFileFailure {
  relPath: string;
  error: string;
}

export interface BidsSubsetDownloadRequest {
  source: "openneuro" | "s3";
  datasetId?: string;
  bucketUrl?: string;
  destRoot: string;
  files: BidsListingItem[];
  truncated: boolean;
  budgetBytes?: number;
  concurrency?: number;
}

export interface BidsSubsetDownloadResult {
  destRoot: string;
  downloaded: string[];
  skipped: string[];
  failed: BidsSubsetFileFailure[];
  cancelled: boolean;
  budgetExceeded: boolean;
  receivedBytes: number;
}

function splitExtension(fileName: string): { stem: string; extension: string } {
  const lower = fileName.toLowerCase();
  for (const ext of COMPOUND_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return {
        stem: fileName.slice(0, fileName.length - ext.length),
        extension: lower.slice(lower.length - ext.length),
      };
    }
  }
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) return { stem: fileName, extension: "" };
  return {
    stem: fileName.slice(0, dot),
    extension: lower.slice(dot),
  };
}

export function parseBidsPath(rawRelPath: string): ParsedBidsPath {
  const relPath = rawRelPath.replace(/^\/+/, "");
  const parts = relPath.split("/").filter(Boolean);
  const fileName = parts[parts.length - 1] ?? "";
  const dir = parts.slice(0, -1).join("/");
  const { stem, extension } = splitExtension(fileName);

  const first = parts[0]?.toLowerCase() ?? "";
  const isAuxiliaryDir = AUXILIARY_TOP_DIRS.has(first);

  let subject: string | undefined;
  let session: string | undefined;
  let modality: string | undefined;
  if (!isAuxiliaryDir) {
    if (parts[0] && /^sub-[A-Za-z0-9]+$/.test(parts[0])) {
      subject = parts[0];
      if (parts[1] && /^ses-[A-Za-z0-9]+$/.test(parts[1])) {
        session = parts[1];
        if (parts[2] && BIDS_MODALITIES.has(parts[2])) modality = parts[2];
      } else if (parts[1] && BIDS_MODALITIES.has(parts[1])) {
        modality = parts[1];
      }
    } else if (parts[0] && BIDS_MODALITIES.has(parts[0])) {
      modality = parts[0];
    }
  }

  const entities: Record<string, string> = {};
  let suffix: string | undefined;
  if (stem) {
    const tokens = stem.split("_").filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const dash = tok.indexOf("-");
      if (dash > 0 && dash < tok.length - 1 && /^[a-zA-Z]+$/.test(tok.slice(0, dash))) {
        entities[tok.slice(0, dash)] = tok.slice(dash + 1);
      } else if (i === tokens.length - 1) {
        suffix = tok;
      }
    }
  }

  const isDataFile =
    PRIMARY_DATA_EXTENSIONS.has(extension) ||
    ((extension === ".tsv" || extension === ".tsv.gz") &&
      (suffix === "beh" || suffix === "physio" || suffix === "stim"));

  return {
    relPath,
    dir,
    fileName,
    stem,
    extension,
    isAuxiliaryDir,
    subject,
    session,
    modality,
    entities,
    suffix,
    isDataFile,
  };
}

function ancestorDirs(dir: string): string[] {
  if (!dir) return [""];
  const parts = dir.split("/").filter(Boolean);
  const out = [""];
  for (let i = 0; i < parts.length; i++) {
    out.push(parts.slice(0, i + 1).join("/"));
  }
  return out;
}

/** True when every BIDS entity on `candidate` matches the corresponding entity on `target`. */
function isEntitySubset(
  candidate: Record<string, string>,
  target: Record<string, string>,
): boolean {
  for (const [k, v] of Object.entries(candidate)) {
    if (target[k] !== v) return false;
  }
  return true;
}

function companionSuffixesFor(target: ParsedBidsPath): Set<string> {
  const out = new Set<string>();
  if (target.suffix) out.add(target.suffix);
  if (target.modality === "func" || target.suffix === "bold") {
    out.add("events");
    out.add("sbref");
    out.add("physio");
    out.add("stim");
  }
  if (target.modality === "eeg" || target.modality === "meg" || target.modality === "ieeg") {
    out.add("events");
    out.add("channels");
    out.add("electrodes");
    out.add("coordsystem");
  }
  if (target.modality === "beh") {
    out.add("events");
    out.add("physio");
    out.add("stim");
  }
  return out;
}

/**
 * Extracts all unique BIDS suffixes available in a listing (for UI dropdown population).
 */
export function extractBidsListingFacets(
  items: readonly BidsListingItem[],
  includeDerivatives = false,
): { subjects: string[]; modalities: string[]; suffixes: string[] } {
  const subjects = new Set<string>();
  const modalities = new Set<string>();
  const suffixes = new Set<string>();

  for (const item of items) {
    const p = parseBidsPath(item.relPath);
    if (!includeDerivatives && p.isAuxiliaryDir) continue;
    const sub = p.subject ?? item.subject;
    const mod = p.modality ?? item.modality;
    if (sub) subjects.add(sub);
    if (mod) modalities.add(mod);
    if (p.isDataFile && p.suffix) suffixes.add(p.suffix);
  }

  return {
    subjects: [...subjects].sort(),
    modalities: [...modalities].sort(),
    suffixes: [...suffixes].sort(),
  };
}

/**
 * Pure BIDS-subset planner.
 *
 * - Blocks complete-subset download whenever `truncated === true` so users never
 *   silently download an incomplete dataset slice missing later subjects/sidecars.
 * - Automatically attaches dataset root metadata, subject/session scans & sessions tables,
 *   exact stem companions (`.json`, `.bval`, `.bvec`, BrainVision `.vmrk`/`.eeg`, EEGLAB `.fdt`),
 *   modality sibling companions (`_events.tsv`, `_channels.tsv`, `_electrodes.tsv`, `_coordsystem.json`,
 *   `_sbref`), and BIDS Inheritance Principle sidecars across ancestor directories.
 */
export function planBidsSubset(
  items: readonly BidsListingItem[],
  truncated: boolean,
  filter: BidsSubsetFilter = {},
): BidsSubsetPlan {
  const includeDerivatives = Boolean(filter.includeDerivatives);
  const budgetBytes = Math.min(
    Math.max(1024, Math.floor(filter.maxBudgetBytes ?? DEFAULT_BIDS_SUBSET_BUDGET_BYTES)),
    MAX_BIDS_SUBSET_BUDGET_BYTES,
  );
  const maxFiles = Math.min(
    Math.max(1, Math.floor(filter.maxFiles ?? DEFAULT_BIDS_SUBSET_MAX_FILES)),
    MAX_BIDS_SUBSET_FILES,
  );

  const subSet = new Set((filter.subjects ?? []).filter(Boolean));
  const modSet = new Set((filter.modalities ?? []).filter(Boolean));
  const sufSet = new Set((filter.suffixes ?? []).filter(Boolean));
  const query = (filter.pathQuery ?? "").trim().toLowerCase();
  const hasNarrowingFilter = subSet.size > 0 || modSet.size > 0 || sufSet.size > 0 || query.length > 0;

  const parsed = items.map((item) => ({ item, p: parseBidsPath(item.relPath) }));
  const facets = extractBidsListingFacets(items, includeDerivatives);

  const selected = new Map<string, BidsSubsetPlanItem>();
  const addSelected = (item: BidsListingItem, reason: BidsSubsetPlanItem["reason"]) => {
    const existing = selected.get(item.relPath);
    if (!existing) {
      selected.set(item.relPath, { ...item, reason });
    } else if (reason === "matched") {
      existing.reason = "matched";
    }
  };

  // 1. Primary matches.
  const matchedParsed: { item: BidsListingItem; p: ParsedBidsPath }[] = [];
  for (const entry of parsed) {
    const { item, p } = entry;
    if (!includeDerivatives && p.isAuxiliaryDir) continue;
    const sub = p.subject ?? item.subject;
    const mod = p.modality ?? item.modality;

    if (subSet.size > 0 && (!sub || !subSet.has(sub))) continue;
    if (modSet.size > 0 && (!mod || !modSet.has(mod))) continue;
    if (sufSet.size > 0 && (!p.suffix || !sufSet.has(p.suffix) || !p.isDataFile)) continue;
    if (query && !item.relPath.toLowerCase().includes(query)) continue;

    // When filtering by modality or subject without a raw path query, match data files first
    // (companions & sidecars are pulled cleanly in steps 2-4 so companion counts stay accurate).
    if (hasNarrowingFilter && !query && sufSet.size === 0 && (modSet.size > 0 || subSet.size > 0)) {
      if (!p.isDataFile) continue;
    }

    matchedParsed.push(entry);
    addSelected(item, "matched");
  }

  // 2. Dataset root metadata (only if at least one file matched).
  if (matchedParsed.length > 0) {
    for (const { item, p } of parsed) {
      if (p.dir === "" && ROOT_METADATA_NAMES.has(p.fileName.toLowerCase())) {
        addSelected(item, "root-metadata");
      }
    }
  }

  // 3. Index by directory for fast companion & inheritance lookup.
  const byDir = new Map<string, { item: BidsListingItem; p: ParsedBidsPath }[]>();
  for (const entry of parsed) {
    if (!includeDerivatives && entry.p.isAuxiliaryDir) continue;
    const list = byDir.get(entry.p.dir);
    if (list) list.push(entry);
    else byDir.set(entry.p.dir, [entry]);
  }

  // 4. For each matched file, attach subject/session metadata, exact companions, and inherited sidecars.
  const matchedSubjects = new Set<string>();
  const matchedSessions = new Set<string>();
  for (const { p } of matchedParsed) {
    if (p.subject) matchedSubjects.add(p.subject);
    if (p.subject && p.session) matchedSessions.add(`${p.subject}/${p.session}`);

    // Exact stem companions in the same directory (.json, .bval, .bvec, BrainVision .vmrk/.eeg, EEGLAB .fdt).
    const siblings = byDir.get(p.dir) ?? [];
    for (const sib of siblings) {
      if (sib.item.relPath === p.relPath) continue;
      if (sib.p.stem === p.stem) {
        const ext = sib.p.extension;
        if (
          ext === ".json" ||
          ext === ".bval" ||
          ext === ".bvec" ||
          ext === ".vmrk" ||
          ext === ".eeg" ||
          ext === ".vhdr" ||
          ext === ".fdt" ||
          ext === ".set" ||
          ext === ".tsv" ||
          ext === ".tsv.gz"
        ) {
          addSelected(sib.item, "companion");
        }
      }
    }

    // Inherited sidecars & companion tables/sbrefs across ancestor directories.
    const allowedSuffixes = companionSuffixesFor(p);
    for (const anc of ancestorDirs(p.dir)) {
      const ancEntries = byDir.get(anc) ?? [];
      for (const cand of ancEntries) {
        if (cand.item.relPath === p.relPath) continue;
        if (!cand.p.suffix || !allowedSuffixes.has(cand.p.suffix)) continue;
        const ext = cand.p.extension;
        const isSidecarOrTable =
          ext === ".json" ||
          ext === ".tsv" ||
          ext === ".tsv.gz" ||
          (cand.p.suffix === "sbref" && (ext === ".nii.gz" || ext === ".nii"));
        if (!isSidecarOrTable) continue;
        if (!isEntitySubset(cand.p.entities, p.entities)) continue;

        const isExactSidecar = cand.p.dir === p.dir && cand.p.stem === p.stem;
        addSelected(
          cand.item,
          isExactSidecar || cand.p.suffix !== p.suffix ? "companion" : "inherited-sidecar",
        );
      }
    }
  }

  // Subject-level & session-level scans/sessions tables.
  for (const sub of matchedSubjects) {
    for (const entry of byDir.get(sub) ?? []) {
      if (
        (entry.p.suffix === "sessions" || entry.p.suffix === "scans") &&
        (entry.p.extension === ".tsv" || entry.p.extension === ".json")
      ) {
        addSelected(entry.item, "companion");
      }
    }
  }
  for (const subSes of matchedSessions) {
    for (const entry of byDir.get(subSes) ?? []) {
      if (entry.p.suffix === "scans" && (entry.p.extension === ".tsv" || entry.p.extension === ".json")) {
        addSelected(entry.item, "companion");
      }
    }
  }

  const ordered = [...selected.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  let matchedCount = 0;
  let companionCount = 0;
  let totalBytes = 0;
  for (const item of ordered) {
    if (item.reason === "matched") matchedCount++;
    else companionCount++;
    totalBytes += Math.max(0, Number.isFinite(item.size) ? item.size : 0);
  }

  const blockReason = truncated
    ? "Remote listing is truncated — narrow the S3 prefix or subject filter so a complete BIDS listing is loaded before downloading a subset."
    : undefined;

  return {
    items: ordered,
    matchedCount,
    companionCount,
    totalBytes,
    budgetBytes,
    maxFiles,
    truncatedBlocked: truncated,
    blockReason,
    exceedsBudget: totalBytes > budgetBytes,
    exceedsMaxFiles: ordered.length > maxFiles,
    subjects: facets.subjects,
    modalities: facets.modalities,
    suffixes: facets.suffixes,
  };
}

function buildRemoteTarget(request: BidsSubsetDownloadRequest): {
  allowedHosts: string[];
  urlFor: (remoteKey: string) => string;
} {
  if (request.source === "openneuro") {
    const id = (request.datasetId ?? "").trim().toLowerCase();
    if (!/^ds\d{6}$/.test(id)) {
      throw new Error(`Invalid OpenNeuro dataset ID "${request.datasetId ?? ""}".`);
    }
    return {
      allowedHosts: ["s3.amazonaws.com"],
      urlFor: (remoteKey: string) => {
        const encoded = `${encodeURIComponent(id)}/${encodeValidatedS3Key(remoteKey)}`;
        return `${OPENNEURO_S3}/${encoded}`;
      },
    };
  }
  const target = normalizePublicS3Target(request.bucketUrl ?? "");
  return {
    allowedHosts: [target.host],
    urlFor: (remoteKey: string) => {
      const encoded = encodeValidatedS3Key(remoteKey);
      return `${target.endpointUrl}/${encoded}`;
    },
  };
}

/**
 * Host-side bounded batch downloader for BIDS subsets.
 *
 * - Refuses truncated listings (`request.truncated === true`).
 * - Re-validates destination root, every file path, and every remote host.
 * - Enforces ONE shared `receivedBytes` budget across all concurrent workers.
 * - Skips existing files in `/data` ONLY when local byte length matches listing `size`.
 * - Isolates per-file HTTP errors (e.g. a single 403/404 does not abort remaining files).
 * - Supports clean cooperative cancellation while keeping completed files intact.
 */
export async function downloadBidsSubset(
  workspace: Workspace,
  request: BidsSubsetDownloadRequest,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: BidsSubsetProgress) => void;
    fetcher?: typeof fetch;
  } = {},
): Promise<BidsSubsetDownloadResult> {
  if (request.truncated) {
    throw new Error(
      "Refusing to download BIDS subset from a truncated listing. Narrow the prefix or subject filter first.",
    );
  }
  const safeRoot = safeRelativeWorkspacePath(request.destRoot);
  if (!safeRoot) {
    throw new Error(`Invalid destination folder: ${request.destRoot}`);
  }
  const topDir = safeRoot.split("/")[0];
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to write remote BIDS subset into mounted host folder "/data/${topDir}".`);
  }

  const budgetBytes = Math.min(
    Math.max(1024, Math.floor(request.budgetBytes ?? DEFAULT_BIDS_SUBSET_BUDGET_BYTES)),
    MAX_BIDS_SUBSET_BUDGET_BYTES,
  );
  const concurrency = Math.min(
    Math.max(1, Math.floor(request.concurrency ?? DEFAULT_BIDS_SUBSET_CONCURRENCY)),
    4,
  );

  const remote = buildRemoteTarget(request);
  const uniqueFiles: BidsListingItem[] = [];
  const seen = new Set<string>();
  for (const file of request.files) {
    const safeRel = safeRelativeWorkspacePath(file.relPath);
    if (!safeRel) throw new Error(`Invalid BIDS relative path: ${file.relPath}`);
    if (seen.has(safeRel)) continue;
    seen.add(safeRel);
    uniqueFiles.push({ ...file, relPath: safeRel });
  }
  if (uniqueFiles.length > MAX_BIDS_SUBSET_FILES) {
    throw new Error(`BIDS subset exceeds maximum file count (${MAX_BIDS_SUBSET_FILES} files).`);
  }

  const batchCtl = new AbortController();
  let userCancelled = false;
  let budgetExceeded = false;
  const onCallerAbort = () => {
    userCancelled = true;
    batchCtl.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      return {
        destRoot: safeRoot,
        downloaded: [],
        skipped: [],
        failed: [],
        cancelled: true,
        budgetExceeded: false,
        receivedBytes: 0,
      };
    }
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const downloaded: string[] = [];
  const skipped: string[] = [];
  const failed: BidsSubsetFileFailure[] = [];
  let completedFiles = 0;
  // Monotonic shared byte counter charged BEFORE buffering each chunk; charges for failed
  // or cancelled files are never refunded so total bytes received can never exceed budgetBytes.
  let totalReceivedBytes = 0;
  let lastProgressEmit = -Infinity;

  const emitProgress = (currentFile?: string, force = false) => {
    const now = performance.now();
    if (!force && now - lastProgressEmit < 100) return;
    lastProgressEmit = now;
    options.onProgress?.({
      completedFiles,
      totalFiles: uniqueFiles.length,
      downloadedFiles: downloaded.length,
      skippedFiles: skipped.length,
      failedFiles: failed.length,
      receivedBytes: totalReceivedBytes,
      budgetBytes,
      currentFile,
    });
  };

  let cursor = 0;

  const worker = async () => {
    for (;;) {
      if (batchCtl.signal.aborted) return;
      const idx = cursor++;
      if (idx >= uniqueFiles.length) return;
      const file = uniqueFiles[idx];
      const fullDest = `${safeRoot}/${file.relPath}`;

      // Resume / skip-existing check: skip only when local file exists AND matches expected size.
      const existing = workspace.memory.stat(`/${fullDest}`);
      if (
        existing?.type === "file" &&
        Number.isFinite(file.size) &&
        file.size >= 0 &&
        existing.size === file.size
      ) {
        skipped.push(fullDest);
        completedFiles++;
        emitProgress(file.relPath, true);
        continue;
      }

      const remainingBudget = budgetBytes - totalReceivedBytes;
      if (remainingBudget <= 0) {
        budgetExceeded = true;
        batchCtl.abort();
        return;
      }

      emitProgress(file.relPath, true);

      try {
        const url = remote.urlFor(file.remoteKey);
        const savedPath = await streamDownloadToWorkspace(workspace, url, fullDest, {
          allowedHosts: remote.allowedHosts,
          maxBytes: remainingBudget,
          signal: batchCtl.signal,
          fetcher: options.fetcher,
          onChunk: (chunkBytes) => {
            totalReceivedBytes += chunkBytes;
            if (totalReceivedBytes > budgetBytes) {
              budgetExceeded = true;
              batchCtl.abort();
              throw new Error(`Batch download exceeded shared size budget (${Math.round(budgetBytes / (1024 * 1024))} MB).`);
            }
            emitProgress(file.relPath, false);
          },
          onProgress: () => {
            emitProgress(file.relPath, false);
          },
        });
        downloaded.push(savedPath);
        completedFiles++;
        emitProgress(file.relPath, true);
      } catch (err) {
        if (userCancelled || budgetExceeded) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("maximum") && msg.includes("size")) {
          budgetExceeded = true;
          batchCtl.abort();
          return;
        }
        failed.push({ relPath: file.relPath, error: msg });
        completedFiles++;
        emitProgress(file.relPath, true);
      }
    }
  };

  try {
    emitProgress(undefined, true);
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, uniqueFiles.length)) }, () =>
      worker(),
    );
    await Promise.all(workers);
  } finally {
    options.signal?.removeEventListener("abort", onCallerAbort);
  }

  return {
    destRoot: safeRoot,
    downloaded,
    skipped,
    failed,
    cancelled: userCancelled,
    budgetExceeded,
    receivedBytes: totalReceivedBytes,
  };
}
