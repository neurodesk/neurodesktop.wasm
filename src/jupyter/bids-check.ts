import type {
  BridgeBidsEegCandidate,
  BridgeBidsFinding,
  BridgeBidsImagingCandidate,
  BridgeBidsInspection,
} from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";

const MAX_WALK_FILES = 5000;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PARTICIPANTS_TSV_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_HEALTH_CANDIDATES = 200;
const IMAGING_EXT_RE = /\.(nii\.gz|nii)$/i;
const EEG_EXT_RE = /\.(edf|bdf|vhdr)$/i;
const BIDS_MODALITIES = new Set(["anat", "func", "dwi", "fmap", "perf", "meg", "eeg", "ieeg", "beh", "pet"]);
const BIDS_SKIP_TOP_DIRS = new Set(["derivatives", "sourcedata", "code", "stimuli"]);

interface WalkFile {
  relPath: string;
  wsPath: string;
  dir: string;
  name: string;
}

function normalizePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, "");
}

function joinPath(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return `${a}/${b}`;
}

function dirname(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx >= 0 ? relPath.slice(0, idx) : "";
}

function stripExt(name: string): { stem: string; ext: string } {
  if (name.toLowerCase().endsWith(".nii.gz")) {
    return { stem: name.slice(0, -7), ext: ".nii.gz" };
  }
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { stem: name, ext: "" };
}

interface BidsNameParts {
  entities: Map<string, string>;
  suffix: string;
}

function parseBidsFilename(stem: string): BidsNameParts {
  const tokens = stem.split("_").filter(Boolean);
  const entities = new Map<string, string>();
  if (tokens.length === 0) return { entities, suffix: "" };
  const suffix = tokens[tokens.length - 1];
  for (let i = 0; i < tokens.length - 1; i++) {
    const dash = tokens[i].indexOf("-");
    if (dash > 0) {
      entities.set(tokens[i].slice(0, dash), tokens[i].slice(dash + 1));
    }
  }
  return { entities, suffix };
}

function ancestorDirs(dir: string): string[] {
  const dirs = [""];
  if (!dir) return dirs;
  const parts = dir.split("/").filter(Boolean);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    dirs.push(cur);
  }
  return dirs;
}

/**
 * Matches a candidate sidecar file in an ancestor/same directory against a target imaging file
 * according to the BIDS Inheritance Principle:
 * - Same suffix (e.g. `bold`, `T1w`, `dwi`)
 * - Every `key-value` entity present in the candidate must match the target's entity value.
 */
function matchesInheritance(target: BidsNameParts, candidateStem: string): boolean {
  const cand = parseBidsFilename(candidateStem);
  if (!cand.suffix || cand.suffix !== target.suffix) return false;
  for (const [k, v] of cand.entities) {
    if (target.entities.get(k) !== v) return false;
  }
  return true;
}

interface WalkResult {
  files: WalkFile[];
  truncated: boolean;
  unreadableDirs: string[];
}

async function walkWorkspaceDir(workspace: Workspace, rootDir: string): Promise<WalkResult> {
  const cleanRoot = normalizePath(rootDir);
  const files: WalkFile[] = [];
  const unreadableDirs: string[] = [];
  let truncated = false;
  const queue: string[] = [""];

  while (queue.length > 0) {
    const relDir = queue.shift()!;
    const wsDir = joinPath(cleanRoot, relDir);
    let entries;
    try {
      entries = await workspace.list(wsDir);
    } catch {
      unreadableDirs.push(relDir || ".");
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (relDir === "" && entry.dir && BIDS_SKIP_TOP_DIRS.has(entry.name)) continue;
      const relPath = joinPath(relDir, entry.name);
      if (entry.dir) {
        queue.push(relPath);
      } else {
        if (files.length >= MAX_WALK_FILES) {
          truncated = true;
          break;
        }
        files.push({
          relPath,
          wsPath: joinPath(cleanRoot, relPath),
          dir: relDir,
          name: entry.name,
        });
      }
    }
    if (truncated) break;
  }
  return { files, truncated, unreadableDirs };
}

/**
 * Inspects a local workspace folder for BIDS metadata structure, JSON sidecar inheritance,
 * and modality-specific metadata fields while explicitly distinguishing items absent from
 * a partial local download vs actual errors/warnings.
 */
export async function inspectLocalBids(
  workspace: Workspace,
  dirPath: string,
): Promise<BridgeBidsInspection> {
  const root = normalizePath(dirPath);
  if (root) {
    const st = await workspace.stat(root);
    if (st.type !== "dir") {
      throw new Error(`"/data/${root}" is not a directory.`);
    }
  }

  const { files, truncated, unreadableDirs } = await walkWorkspaceDir(workspace, root);
  const findings: BridgeBidsFinding[] = [];
  const absentNotes: string[] = [];
  let partialWorkspace = false;

  if (truncated) {
    partialWorkspace = true;
    const msg = `Scan truncated after ${MAX_WALK_FILES} files; missing-file checks may be incomplete.`;
    absentNotes.push(msg);
    findings.push({
      severity: "warning",
      code: "SCAN_TRUNCATED",
      path: root || ".",
      message: msg,
    });
  }
  for (const dir of unreadableDirs) {
    partialWorkspace = true;
    const msg = `Directory "${dir}" could not be read during scan; findings may be incomplete.`;
    absentNotes.push(msg);
    findings.push({
      severity: "warning",
      code: "UNREADABLE_DIRECTORY",
      path: dir,
      message: msg,
    });
  }

  const byRelPath = new Map<string, WalkFile>();
  const jsonByDir = new Map<string, WalkFile[]>();
  const auxByDirExt = new Map<string, WalkFile[]>();
  const subjectsSet = new Set<string>();
  const modalitiesSet = new Set<string>();
  const imagingFiles: WalkFile[] = [];
  const eegFiles: WalkFile[] = [];

  for (const file of files) {
    byRelPath.set(file.relPath, file);
    const parts = file.relPath.split("/");
    for (const part of parts) {
      if (/^sub-[a-zA-Z0-9]+$/.test(part)) subjectsSet.add(part);
    }
    const parentName = parts.length >= 2 ? parts[parts.length - 2] : "";
    if (BIDS_MODALITIES.has(parentName)) modalitiesSet.add(parentName);

    const lower = file.name.toLowerCase();
    if (lower.endsWith(".json")) {
      const list = jsonByDir.get(file.dir) ?? [];
      list.push(file);
      jsonByDir.set(file.dir, list);
    } else if (IMAGING_EXT_RE.test(file.name)) {
      imagingFiles.push(file);
    } else if (EEG_EXT_RE.test(file.name)) {
      eegFiles.push(file);
    } else if (lower.endsWith(".bval") || lower.endsWith(".bvec")) {
      const ext = lower.endsWith(".bval") ? ".bval" : ".bvec";
      const key = `${file.dir}\0${ext}`;
      const list = auxByDirExt.get(key) ?? [];
      list.push(file);
      auxByDirExt.set(key, list);
    }
  }

  // Parse all JSON files upfront with strict per-file & total byte caps so oversized files cannot OOM.
  const parsedJson = new Map<string, Record<string, unknown>>();
  const decoder = new TextDecoder();
  let totalTextBytesRead = 0;
  let textCapHit = false;
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".json")) continue;
    if (textCapHit) continue;
    try {
      const st = await workspace.stat(file.wsPath);
      const sz = st.size ?? 0;
      if (sz > MAX_JSON_FILE_BYTES) {
        findings.push({
          severity: "warning",
          code: "JSON_SIZE_CAP",
          path: file.relPath,
          openPath: file.wsPath,
          message: `JSON sidecar exceeds ${Math.round(MAX_JSON_FILE_BYTES / (1024 * 1024))} MiB inspection cap (${sz} B); skipped.`,
        });
        continue;
      }
      if (totalTextBytesRead + sz > MAX_TOTAL_TEXT_BYTES) {
        textCapHit = true;
        findings.push({
          severity: "warning",
          code: "TEXT_BUDGET_EXCEEDED",
          path: file.relPath,
          openPath: file.wsPath,
          message: `Total BIDS text inspection budget (${Math.round(MAX_TOTAL_TEXT_BYTES / (1024 * 1024))} MiB) reached; remaining JSON files were not parsed.`,
        });
        continue;
      }
      const bytes = await workspace.read(file.wsPath);
      totalTextBytesRead += bytes.byteLength;
      const val = JSON.parse(decoder.decode(bytes)) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        findings.push({
          severity: "error",
          code: "INVALID_JSON_OBJECT",
          path: file.relPath,
          openPath: file.wsPath,
          message: "BIDS JSON file must contain a top-level JSON object.",
        });
      } else {
        parsedJson.set(file.relPath, val as Record<string, unknown>);
      }
    } catch (err) {
      findings.push({
        severity: "error",
        code: "INVALID_JSON",
        path: file.relPath,
        openPath: file.wsPath,
        message: `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 1. dataset_description.json
  let datasetName: string | undefined;
  let bidsVersion: string | undefined;
  if (byRelPath.has("dataset_description.json")) {
    const descWsPath = byRelPath.get("dataset_description.json")!.wsPath;
    const desc = parsedJson.get("dataset_description.json");
    if (desc) {
      if (typeof desc.Name === "string" && desc.Name.trim()) {
        datasetName = desc.Name.trim();
      } else {
        findings.push({
          severity: "warning",
          code: "MISSING_DATASET_NAME",
          path: "dataset_description.json",
          openPath: descWsPath,
          message: 'dataset_description.json is missing required string field "Name".',
        });
      }
      if (typeof desc.BIDSVersion === "string" && desc.BIDSVersion.trim()) {
        bidsVersion = desc.BIDSVersion.trim();
      } else {
        findings.push({
          severity: "warning",
          code: "MISSING_BIDS_VERSION",
          path: "dataset_description.json",
          openPath: descWsPath,
          message: 'dataset_description.json is missing required string field "BIDSVersion".',
        });
      }
    }
  } else {
    partialWorkspace = true;
    absentNotes.push(
      "dataset_description.json is absent from this local workspace (common for partial OpenNeuro downloads).",
    );
  }

  // 2. participants.tsv
  if (byRelPath.has("participants.tsv")) {
    const partFile = byRelPath.get("participants.tsv")!;
    try {
      const partStat = await workspace.stat(partFile.wsPath);
      if ((partStat.size ?? 0) > MAX_PARTICIPANTS_TSV_BYTES) {
        findings.push({
          severity: "warning",
          code: "PARTICIPANTS_TSV_SIZE_CAP",
          path: "participants.tsv",
          openPath: partFile.wsPath,
          message: `participants.tsv exceeds ${Math.round(MAX_PARTICIPANTS_TSV_BYTES / (1024 * 1024))} MiB inspection cap; skipped.`,
        });
      } else {
        const bytes = await workspace.read(partFile.wsPath);
        totalTextBytesRead += bytes.byteLength;
        const lines = decoder.decode(bytes).split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length === 0) {
          findings.push({
            severity: "warning",
            code: "EMPTY_PARTICIPANTS_TSV",
            path: "participants.tsv",
            openPath: partFile.wsPath,
            message: "participants.tsv is empty.",
          });
        } else {
          const headers = lines[0].split("\t").map((h) => h.trim());
          const idIdx = headers.indexOf("participant_id");
          if (idIdx < 0) {
            findings.push({
              severity: "error",
              code: "MISSING_PARTICIPANT_ID_COL",
              path: "participants.tsv",
              openPath: partFile.wsPath,
              message: 'participants.tsv must contain a "participant_id" column.',
            });
          } else {
            const tsvSubjects = new Set<string>();
            for (let i = 1; i < lines.length; i++) {
              const cols = lines[i].split("\t");
              const sid = (cols[idIdx] ?? "").trim();
              if (sid) tsvSubjects.add(sid);
            }
            for (const localSub of subjectsSet) {
              if (!tsvSubjects.has(localSub)) {
                findings.push({
                  severity: "warning",
                  code: "SUBJECT_NOT_IN_PARTICIPANTS",
                  path: localSub,
                  openPath: partFile.wsPath,
                  message: `Local subject folder "${localSub}" is not listed in participants.tsv.`,
                });
              }
            }
            let missingLocally = 0;
            for (const tsvSub of tsvSubjects) {
              if (!subjectsSet.has(tsvSub)) missingLocally++;
            }
            if (missingLocally > 0) {
              partialWorkspace = true;
              absentNotes.push(
                `${missingLocally} subject(s) listed in participants.tsv are absent from this local workspace (partial download).`,
              );
            }
          }
        }
      }
    } catch (err) {
      findings.push({
        severity: "error",
        code: "UNREADABLE_PARTICIPANTS_TSV",
        path: "participants.tsv",
        openPath: partFile.wsPath,
        message: `Could not read participants.tsv: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    partialWorkspace = true;
    absentNotes.push("participants.tsv is absent from this local workspace.");
  }

  // 3. Per-imaging-file BIDS inheritance + modality checks
  const resolveInheritedAux = (
    dir: string,
    targetStem: string,
    targetParts: BidsNameParts,
    ext: ".bval" | ".bvec",
  ): { file?: WalkFile; ambiguous?: WalkFile[] } => {
    let best: WalkFile | undefined;
    let ambiguous: WalkFile[] | undefined;
    for (const anc of ancestorDirs(dir)) {
      const candidates = auxByDirExt.get(`${anc}\0${ext}`) ?? [];
      const matching = candidates
        .filter((cand) => matchesInheritance(targetParts, stripExt(cand.name).stem))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (matching.length === 1) {
        best = matching[0];
        ambiguous = undefined;
      } else if (matching.length > 1) {
        // Prefer an exact same-level stem match when present; otherwise flag ambiguity rather than "missing".
        const exact = anc === dir ? matching.find((m) => stripExt(m.name).stem === targetStem) : undefined;
        if (exact) {
          best = exact;
          ambiguous = undefined;
        } else {
          best = undefined;
          ambiguous = matching;
        }
      }
    }
    return { file: best, ambiguous };
  };

  const resolveSidecarChain = (
    file: WalkFile,
    parts: BidsNameParts,
    absentMessage: string,
  ): { merged: Record<string, unknown>; sidecarSources: string[]; ambiguousLevel: boolean; hasSidecar: boolean } => {
    const merged: Record<string, unknown> = {};
    const sidecarSources: string[] = [];
    let ambiguousLevel = false;
    for (const anc of ancestorDirs(file.dir)) {
      const jsons = jsonByDir.get(anc) ?? [];
      const matching = jsons
        .filter((jf) => jf.relPath !== "dataset_description.json")
        .map((jf) => ({ jf, candStem: stripExt(jf.name).stem }))
        .filter(({ candStem }) => matchesInheritance(parts, candStem))
        .sort((a, b) => a.jf.name.localeCompare(b.jf.name));
      if (matching.length > 1) {
        ambiguousLevel = true;
        findings.push({
          severity: "error",
          code: "AMBIGUOUS_SIDECAR",
          path: file.relPath,
          openPath: file.wsPath,
          message: `Multiple applicable JSON sidecars at the same directory level (${matching.map((m) => m.jf.relPath).join(", ")}); BIDS permits at most one applicable metadata file per level.`,
        });
        continue;
      }
      if (matching.length === 1) {
        const { jf } = matching[0];
        const data = parsedJson.get(jf.relPath);
        if (data) {
          Object.assign(merged, data);
          sidecarSources.push(jf.relPath);
        }
      }
    }
    const inheritedSources = sidecarSources.filter((src) => dirname(src) !== file.dir);
    const hasSidecar = sidecarSources.length > 0;
    if (!hasSidecar && !ambiguousLevel) {
      partialWorkspace = true;
      findings.push({
        severity: "info",
        code: "ABSENT_SIDECAR",
        path: file.relPath,
        openPath: file.wsPath,
        message: absentMessage,
      });
    } else if (inheritedSources.length > 0 && !ambiguousLevel) {
      findings.push({
        severity: "info",
        code: "INHERITED_SIDECAR",
        path: file.relPath,
        openPath: byRelPath.get(inheritedSources[inheritedSources.length - 1])?.wsPath ?? file.wsPath,
        inheritedFrom: inheritedSources[inheritedSources.length - 1],
        message: `Resolved metadata via BIDS inheritance from ${inheritedSources.join(", ")}.`,
      });
    }
    return { merged, sidecarSources, ambiguousLevel, hasSidecar };
  };

  const imagingCandidates: BridgeBidsImagingCandidate[] = [];
  const eegCandidates: BridgeBidsEegCandidate[] = [];
  let candidatesTruncated = false;

  for (const img of imagingFiles) {
    const { stem } = stripExt(img.name);
    const parts = parseBidsFilename(stem);
    const pathSegs = img.relPath.split("/");
    const folderSub = pathSegs.find((s) => /^sub-[a-zA-Z0-9]+$/.test(s));
    const parentMod = pathSegs.length >= 2 ? pathSegs[pathSegs.length - 2] : "";

    if (folderSub && !img.name.startsWith(`${folderSub}_`)) {
      findings.push({
        severity: "warning",
        code: "SUBJECT_PREFIX_MISMATCH",
        path: img.relPath,
        openPath: img.wsPath,
        message: `File inside ${folderSub}/ does not start with "${folderSub}_".`,
      });
    }

    const { merged, sidecarSources, ambiguousLevel, hasSidecar } = resolveSidecarChain(
      img,
      parts,
      "JSON sidecar is absent from this local workspace (normal if only the NIfTI volume was downloaded).",
    );
    const latestSidecarWs = sidecarSources.length > 0
      ? (byRelPath.get(sidecarSources[sidecarSources.length - 1])?.wsPath ?? img.wsPath)
      : img.wsPath;

    let bvalFile: WalkFile | undefined;
    let bvecFile: WalkFile | undefined;
    if (parentMod === "func" && (parts.suffix === "bold" || parts.suffix === "sbref")) {
      if (hasSidecar && !ambiguousLevel) {
        const tr = merged.RepetitionTime;
        if (typeof tr !== "number" || !Number.isFinite(tr) || tr <= 0) {
          findings.push({
            severity: "warning",
            code: "MISSING_REPETITION_TIME",
            path: img.relPath,
            openPath: latestSidecarWs,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'Functional sidecar is missing a positive numeric "RepetitionTime" (seconds).',
          });
        }
        if (parts.suffix === "bold" && (typeof merged.TaskName !== "string" || !merged.TaskName.trim())) {
          findings.push({
            severity: "warning",
            code: "MISSING_TASK_NAME",
            path: img.relPath,
            openPath: latestSidecarWs,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'BOLD sidecar is missing required string field "TaskName".',
          });
        }
      }
    } else if (parentMod === "dwi" && parts.suffix === "dwi") {
      const bvalRes = resolveInheritedAux(img.dir, stem, parts, ".bval");
      const bvecRes = resolveInheritedAux(img.dir, stem, parts, ".bvec");
      bvalFile = bvalRes.file;
      bvecFile = bvecRes.file;
      if (bvalRes.ambiguous || bvecRes.ambiguous) {
        const ambFiles = [...(bvalRes.ambiguous ?? []), ...(bvecRes.ambiguous ?? [])].map((f) => f.relPath);
        findings.push({
          severity: "warning",
          code: "AMBIGUOUS_DWI_GRADIENTS",
          path: img.relPath,
          openPath: img.wsPath,
          message: `Multiple applicable DWI gradient tables at the same directory level (${ambFiles.join(", ")}); BIDS permits at most one applicable .bval/.bvec per level.`,
        });
      }
      const missingBval = !bvalFile && !bvalRes.ambiguous;
      const missingBvec = !bvecFile && !bvecRes.ambiguous;
      if (missingBval || missingBvec) {
        const missing = [missingBval ? ".bval" : "", missingBvec ? ".bvec" : ""].filter(Boolean).join(" & ");
        findings.push({
          severity: partialWorkspace ? "info" : "warning",
          code: "MISSING_DWI_GRADIENTS",
          path: img.relPath,
          openPath: img.wsPath,
          message: partialWorkspace
            ? `${missing} gradient table is absent from this local workspace (may be omitted from a partial download).`
            : `Missing ${missing} gradient table required for DWI analysis.`,
        });
      }
    } else if (parentMod === "fmap" && hasSidecar && !ambiguousLevel) {
      if (parts.suffix === "phasediff") {
        const te1 = merged.EchoTime1;
        const te2 = merged.EchoTime2;
        if (typeof te1 !== "number" || typeof te2 !== "number") {
          findings.push({
            severity: "warning",
            code: "MISSING_PHASEDIFF_ECHO_TIMES",
            path: img.relPath,
            openPath: latestSidecarWs,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'Fieldmap phasediff sidecar should specify numeric "EchoTime1" and "EchoTime2".',
          });
        }
      } else if (parts.suffix === "epi") {
        if (typeof merged.PhaseEncodingDirection !== "string" || !merged.PhaseEncodingDirection.trim()) {
          findings.push({
            severity: "warning",
            code: "MISSING_PHASE_ENCODING",
            path: img.relPath,
            openPath: latestSidecarWs,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'Fieldmap EPI sidecar should specify "PhaseEncodingDirection".',
          });
        }
      }
    }

    if (imagingCandidates.length + eegCandidates.length < MAX_HEALTH_CANDIDATES) {
      imagingCandidates.push({
        relPath: img.relPath,
        wsPath: img.wsPath,
        suffix: parts.suffix,
        modality: parentMod,
        bvalWsPath: bvalFile?.wsPath,
        bvecWsPath: bvecFile?.wsPath,
      });
    } else {
      candidatesTruncated = true;
    }
  }

  // 4. BIDS EEG files (*_eeg.edf / *_eeg.bdf / *_eeg.vhdr)
  for (const eeg of eegFiles) {
    const { stem } = stripExt(eeg.name);
    const parts = parseBidsFilename(stem);
    const pathSegs = eeg.relPath.split("/");
    const folderSub = pathSegs.find((s) => /^sub-[a-zA-Z0-9]+$/.test(s));
    if (folderSub && !eeg.name.startsWith(`${folderSub}_`)) {
      findings.push({
        severity: "warning",
        code: "SUBJECT_PREFIX_MISMATCH",
        path: eeg.relPath,
        openPath: eeg.wsPath,
        message: `EEG file inside ${folderSub}/ does not start with "${folderSub}_".`,
      });
    }

    const { merged, sidecarSources, ambiguousLevel, hasSidecar } = resolveSidecarChain(
      eeg,
      parts,
      "EEG JSON sidecar is absent from this local workspace (normal for standalone recordings).",
    );
    const latestSidecarWs = sidecarSources.length > 0
      ? (byRelPath.get(sidecarSources[sidecarSources.length - 1])?.wsPath ?? eeg.wsPath)
      : eeg.wsPath;
    if (hasSidecar && !ambiguousLevel && parts.suffix === "eeg") {
      const sf = merged.SamplingFrequency;
      if (typeof sf !== "number" || !Number.isFinite(sf) || sf <= 0) {
        findings.push({
          severity: "warning",
          code: "MISSING_EEG_SAMPLING_FREQ",
          path: eeg.relPath,
          openPath: latestSidecarWs,
          inheritedFrom: sidecarSources[sidecarSources.length - 1],
          message: 'EEG sidecar is missing a positive numeric "SamplingFrequency" (Hz).',
        });
      }
      const plf = merged.PowerLineFrequency;
      const validPlf = (typeof plf === "number" && Number.isFinite(plf) && plf > 0) || plf === "n/a";
      if (!validPlf) {
        findings.push({
          severity: "warning",
          code: "MISSING_EEG_POWERLINE_FREQ",
          path: eeg.relPath,
          openPath: latestSidecarWs,
          inheritedFrom: sidecarSources[sidecarSources.length - 1],
          message: 'EEG sidecar should specify "PowerLineFrequency" (Hz or "n/a").',
        });
      }
      if (typeof merged.EEGReference !== "string" || !merged.EEGReference.trim()) {
        findings.push({
          severity: "warning",
          code: "MISSING_EEG_REFERENCE",
          path: eeg.relPath,
          openPath: latestSidecarWs,
          inheritedFrom: sidecarSources[sidecarSources.length - 1],
          message: 'EEG sidecar is missing required string field "EEGReference".',
        });
      }
      if (typeof merged.TaskName !== "string" || !merged.TaskName.trim()) {
        findings.push({
          severity: "warning",
          code: "MISSING_TASK_NAME",
          path: eeg.relPath,
          openPath: latestSidecarWs,
          inheritedFrom: sidecarSources[sidecarSources.length - 1],
          message: 'EEG sidecar is missing required string field "TaskName".',
        });
      }
    }

    const basePrefix = stem.replace(/_eeg$/i, "");
    const channelsRel = joinPath(eeg.dir, `${basePrefix}_channels.tsv`);
    const eventsRel = joinPath(eeg.dir, `${basePrefix}_events.tsv`);
    const channelsFile = byRelPath.get(channelsRel);
    const eventsFile = byRelPath.get(eventsRel);

    if (imagingCandidates.length + eegCandidates.length < MAX_HEALTH_CANDIDATES) {
      eegCandidates.push({
        relPath: eeg.relPath,
        wsPath: eeg.wsPath,
        channelsWsPath: channelsFile?.wsPath,
        eventsWsPath: eventsFile?.wsPath,
      });
    } else {
      candidatesTruncated = true;
    }
  }

  return {
    root,
    datasetName,
    bidsVersion,
    fileCount: files.length,
    imagingCount: imagingFiles.length,
    eegCount: eegFiles.length,
    subjects: [...subjectsSet].sort(),
    modalities: [...modalitiesSet].sort(),
    partialWorkspace,
    absentNotes,
    findings,
    candidates: {
      imaging: imagingCandidates,
      eeg: eegCandidates,
      truncated: candidatesTruncated || undefined,
    },
  };
}
