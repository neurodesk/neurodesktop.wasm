import type { BridgeCvmfsDiagnostics, NeurodeskBridge } from "./bridge.ts";
import type { DraftPipelineStep, SerializedPipelineDraft } from "./pipeline-schema.ts";

export interface ProvenanceStepRecord {
  stepId: string;
  descriptorId: string;
  toolName: string;
  image: string;
  argv: string[];
  build?: string;
  source?: string;
  viaWasm?: boolean;
  exitCode: number;
  outputs: string[];
  startedAt: string;
  finishedAt: string;
  /** True only when a resumed run had to reconstruct a prior completed step without its original run snapshot. */
  reconstructed?: boolean;
}

export interface ProvenanceBatchOutcome {
  itemId: string;
  inputPath: string;
  status: "done" | "skipped" | "failed" | "cancelled";
  outputs: string[];
  error?: string;
}

export interface ProvenanceBatchConfig {
  root: string;
  glob: string;
  derivativesRoot: string;
  skipExisting: boolean;
}

export interface ProvenanceRunContext {
  draft: SerializedPipelineDraft;
  runMode: "single" | "batch";
  batchConfig?: ProvenanceBatchConfig;
}

export interface ProvenanceRunSnapshot {
  runId: string;
  name: string;
  startedAt: string;
  finishedAt: string;
  appVersion: string;
  cvmfs: BridgeCvmfsDiagnostics;
  pipelineDraft: SerializedPipelineDraft;
  runMode?: "single" | "batch";
  batchConfig?: ProvenanceBatchConfig;
  steps: ProvenanceStepRecord[];
  batchOutcomes?: ProvenanceBatchOutcome[];
}

/**
 * Returns true iff a recorded run snapshot still matches the builder's active draft,
 * run mode (`single` vs `batch`), and (in batch mode) dataset root, glob, derivatives
 * destination, and skip-existing setting.
 */
export function provenanceMatchesContext(
  snapshot: ProvenanceRunSnapshot,
  current: ProvenanceRunContext,
): boolean {
  if (JSON.stringify(snapshot.pipelineDraft) !== JSON.stringify(current.draft)) {
    return false;
  }
  const snapMode = snapshot.runMode ?? (snapshot.batchOutcomes ? "batch" : "single");
  if (snapMode !== current.runMode) return false;
  if (current.runMode === "batch") {
    const a = snapshot.batchConfig;
    const b = current.batchConfig;
    if (!a || !b) return false;
    return (
      a.root === b.root
      && a.glob === b.glob
      && a.derivativesRoot === b.derivativesRoot
      && a.skipExisting === b.skipExisting
    );
  }
  return true;
}

export interface ProvenanceQcExtras {
  qcRoot?: string;
  ratingsTsv?: string;
  reportHtml?: string;
}

export interface BidsProvenanceBundle {
  folderSlug: string;
  pinned: boolean;
  files: Record<string, string>;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "pipeline";
}

/**
 * Pure builder producing a BIDS Derivatives-compliant provenance file set:
 * - `dataset_description.json` (BIDS 1.10.0 `DatasetType: "derivative"`)
 * - `.neurodesk-pipeline.json` (exact importable Neurodesk pipeline draft)
 * - `neurodesk_run_manifest.json` (frozen execution-time records, CVMFS revision & root catalog hash)
 * - `.bidsignore` (excluding Neurodesk run manifest & optional QC files from strict BIDS validators)
 * - Optional `qc_ratings.tsv` and `qc_report.html`
 */
export function buildBidsProvenanceBundle(
  snapshot: ProvenanceRunSnapshot,
  qc?: ProvenanceQcExtras,
): BidsProvenanceBundle {
  const seenGenerators = new Set<string>();
  const generatedBy: Record<string, unknown>[] = [
    {
      Name: "Neurodesk Web",
      Version: snapshot.appVersion || "1.0.0",
      CodeURL: "https://github.com/neurodesk/neurodesktop.wasm",
      Description: snapshot.cvmfs.initialized
        ? `CVMFS ${snapshot.cvmfs.repository} r${snapshot.cvmfs.revision ?? "unknown"} (${snapshot.cvmfs.mode})`
        : "Browser-native execution (CVMFS idle / WebAssembly)",
    },
  ];

  let allExecutedPinned = snapshot.steps.length > 0;
  for (const step of snapshot.steps) {
    const key = `${step.image}|${step.build ?? ""}|${step.viaWasm ? "wasm" : "container"}`;
    if (seenGenerators.has(key)) continue;
    seenGenerators.add(key);

    if (step.viaWasm) {
      generatedBy.push({
        Name: step.toolName || step.descriptorId,
        Version: step.build ?? "wasm",
        Description: `Executed via WebAssembly fast path (${step.descriptorId})`,
      });
    } else if (step.build) {
      generatedBy.push({
        Name: step.toolName || step.descriptorId,
        Version: step.build,
        Container: {
          Type: "apptainer",
          Tag: step.build,
        },
      });
    } else {
      allExecutedPinned = false;
      generatedBy.push({
        Name: step.toolName || step.descriptorId,
        Version: "unpinned",
        Description: `Unpinned container execution (${step.image})`,
      });
    }
  }

  if (snapshot.steps.length === 0) {
    allExecutedPinned = false;
    for (const step of snapshot.pipelineDraft.steps as DraftPipelineStep[]) {
      const key = `draft|${step.descriptorId}`;
      if (seenGenerators.has(key)) continue;
      seenGenerators.add(key);
      generatedBy.push({
        Name: step.descriptorId,
        Version: "unpinned",
        Description: "Planned pipeline step (exported before execution)",
      });
    }
  }

  const datasetDescription: Record<string, unknown> = {
    Name: `Neurodesk Derivatives — ${snapshot.name}`,
    BIDSVersion: "1.10.0",
    DatasetType: "derivative",
    GeneratedBy: generatedBy,
  };

  const runManifest = {
    schemaVersion: 1,
    runId: snapshot.runId,
    name: snapshot.name,
    pinned: allExecutedPinned,
    startedAt: snapshot.startedAt,
    finishedAt: snapshot.finishedAt,
    appVersion: snapshot.appVersion,
    cvmfs: {
      initialized: snapshot.cvmfs.initialized,
      mode: snapshot.cvmfs.mode,
      repository: snapshot.cvmfs.repository,
      revision: snapshot.cvmfs.revision ?? null,
      rootCatalog: snapshot.cvmfs.rootCatalog ?? null,
      mirror: snapshot.cvmfs.mirror ?? null,
      laggingMirrors: snapshot.cvmfs.laggingMirrors,
    },
    steps: snapshot.steps,
    ...(snapshot.batchOutcomes ? { batchOutcomes: snapshot.batchOutcomes } : {}),
    ...(qc?.ratingsTsv ? { qcRoot: qc.qcRoot ?? "" } : {}),
  };

  const bidsIgnoreLines = ["neurodesk_run_manifest.json", ".neurodesk-pipeline.json"];
  const files: Record<string, string> = {
    "dataset_description.json": `${JSON.stringify(datasetDescription, null, 2)}\n`,
    ".neurodesk-pipeline.json": `${JSON.stringify(snapshot.pipelineDraft, null, 2)}\n`,
    "neurodesk_run_manifest.json": `${JSON.stringify(runManifest, null, 2)}\n`,
  };

  if (qc?.ratingsTsv) {
    files["qc_ratings.tsv"] = qc.ratingsTsv;
    bidsIgnoreLines.push("qc_ratings.tsv");
  }
  if (qc?.reportHtml) {
    files["qc_report.html"] = qc.reportHtml;
    bidsIgnoreLines.push("qc_report.html");
  }
  files[".bidsignore"] = `${bidsIgnoreLines.join("\n")}\n`;

  return {
    folderSlug: `neurodesk-${sanitizeSlug(snapshot.name)}`,
    pinned: allExecutedPinned,
    files,
  };
}

/**
 * Atomically writes a BIDS Derivatives provenance bundle to a fresh collision-free folder
 * under `derivatives/neurodesk-<slug>` in in-memory `/data` (refusing mounted host folders).
 */
export async function exportBidsProvenanceToWorkspace(
  bridge: NeurodeskBridge,
  snapshot: ProvenanceRunSnapshot,
  qc?: ProvenanceQcExtras,
): Promise<{ dirPath: string; fileCount: number; pinned: boolean }> {
  const bundle = buildBidsProvenanceBundle(snapshot, qc);
  const res = await bridge.writeMemoryBundleDir("derivatives", bundle.folderSlug, bundle.files);
  return { dirPath: res.dirPath, fileCount: res.fileCount, pinned: bundle.pinned };
}
