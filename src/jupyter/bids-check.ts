import type { BridgeBidsFinding, BridgeBidsInspection } from "../../jupyter/src/bridge.ts";
import type { Workspace } from "../app/files.ts";

const MAX_WALK_FILES = 5000;
const IMAGING_EXT_RE = /\.(nii\.gz|nii)$/i;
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
    } else if (lower.endsWith(".bval") || lower.endsWith(".bvec")) {
      const ext = lower.endsWith(".bval") ? ".bval" : ".bvec";
      const key = `${file.dir}\0${ext}`;
      const list = auxByDirExt.get(key) ?? [];
      list.push(file);
      auxByDirExt.set(key, list);
    }
  }

  // Parse all JSON files upfront so malformed sidecars are reported and valid ones cached.
  const parsedJson = new Map<string, Record<string, unknown>>();
  const decoder = new TextDecoder();
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".json")) continue;
    try {
      const bytes = await workspace.read(file.wsPath);
      const val = JSON.parse(decoder.decode(bytes)) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        findings.push({
          severity: "error",
          code: "INVALID_JSON_OBJECT",
          path: file.relPath,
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
        message: `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 1. dataset_description.json
  let datasetName: string | undefined;
  let bidsVersion: string | undefined;
  if (byRelPath.has("dataset_description.json")) {
    const desc = parsedJson.get("dataset_description.json");
    if (desc) {
      if (typeof desc.Name === "string" && desc.Name.trim()) {
        datasetName = desc.Name.trim();
      } else {
        findings.push({
          severity: "warning",
          code: "MISSING_DATASET_NAME",
          path: "dataset_description.json",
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
    try {
      const bytes = await workspace.read(byRelPath.get("participants.tsv")!.wsPath);
      const lines = decoder.decode(bytes).split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length === 0) {
        findings.push({
          severity: "warning",
          code: "EMPTY_PARTICIPANTS_TSV",
          path: "participants.tsv",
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
    } catch (err) {
      findings.push({
        severity: "error",
        code: "UNREADABLE_PARTICIPANTS_TSV",
        path: "participants.tsv",
        message: `Could not read participants.tsv: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    partialWorkspace = true;
    absentNotes.push("participants.tsv is absent from this local workspace.");
  }

  // 3. Per-imaging-file BIDS inheritance + modality checks
  const hasInheritedAux = (dir: string, targetParts: BidsNameParts, ext: ".bval" | ".bvec"): boolean => {
    for (const anc of ancestorDirs(dir)) {
      const candidates = auxByDirExt.get(`${anc}\0${ext}`) ?? [];
      for (const cand of candidates) {
        const { stem } = stripExt(cand.name);
        if (matchesInheritance(targetParts, stem)) return true;
      }
    }
    return false;
  };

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
        message: `File inside ${folderSub}/ does not start with "${folderSub}_".`,
      });
    }

    // Resolve JSON sidecar chain from dataset root -> file directory (BIDS Inheritance Principle).
    // Per BIDS, at most one applicable metadata file is permitted at each directory level.
    const merged: Record<string, unknown> = {};
    const sidecarSources: string[] = [];
    let ambiguousLevel = false;
    for (const anc of ancestorDirs(img.dir)) {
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
          path: img.relPath,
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

    const inheritedSources = sidecarSources.filter((src) => dirname(src) !== img.dir);
    const hasSidecar = sidecarSources.length > 0;

    if (!hasSidecar && !ambiguousLevel) {
      partialWorkspace = true;
      findings.push({
        severity: "info",
        code: "ABSENT_SIDECAR",
        path: img.relPath,
        message: "JSON sidecar is absent from this local workspace (normal if only the NIfTI volume was downloaded).",
      });
    } else if (inheritedSources.length > 0 && !ambiguousLevel) {
      findings.push({
        severity: "info",
        code: "INHERITED_SIDECAR",
        path: img.relPath,
        inheritedFrom: inheritedSources[inheritedSources.length - 1],
        message: `Resolved metadata via BIDS inheritance from ${inheritedSources.join(", ")}.`,
      });
    }

    // Modality-specific metadata checks
    if (parentMod === "func" && (parts.suffix === "bold" || parts.suffix === "sbref")) {
      if (hasSidecar && !ambiguousLevel) {
        const tr = merged.RepetitionTime;
        if (typeof tr !== "number" || !Number.isFinite(tr) || tr <= 0) {
          findings.push({
            severity: "warning",
            code: "MISSING_REPETITION_TIME",
            path: img.relPath,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'Functional sidecar is missing a positive numeric "RepetitionTime" (seconds).',
          });
        }
        if (parts.suffix === "bold" && (typeof merged.TaskName !== "string" || !merged.TaskName.trim())) {
          findings.push({
            severity: "warning",
            code: "MISSING_TASK_NAME",
            path: img.relPath,
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'BOLD sidecar is missing required string field "TaskName".',
          });
        }
      }
    } else if (parentMod === "dwi" && parts.suffix === "dwi") {
      const hasBval = hasInheritedAux(img.dir, parts, ".bval");
      const hasBvec = hasInheritedAux(img.dir, parts, ".bvec");
      if (!hasBval || !hasBvec) {
        const missing = [!hasBval ? ".bval" : "", !hasBvec ? ".bvec" : ""].filter(Boolean).join(" & ");
        findings.push({
          severity: partialWorkspace ? "info" : "warning",
          code: "MISSING_DWI_GRADIENTS",
          path: img.relPath,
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
            inheritedFrom: sidecarSources[sidecarSources.length - 1],
            message: 'Fieldmap EPI sidecar should specify "PhaseEncodingDirection".',
          });
        }
      }
    }
  }

  return {
    root,
    datasetName,
    bidsVersion,
    fileCount: files.length,
    imagingCount: imagingFiles.length,
    subjects: [...subjectsSet].sort(),
    modalities: [...modalitiesSet].sort(),
    partialWorkspace,
    absentNotes,
    findings,
  };
}
