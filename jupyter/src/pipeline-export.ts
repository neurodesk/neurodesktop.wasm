/**
 * BIDS Derivatives provenance export and pinned reproducible `.ipynb` notebook
 * builder for the Neurodesk Visual Pipeline Builder.
 */

import type { BridgeToolDescriptor, NeurodeskBridge } from "./bridge.ts";
import { parseAndValidatePipelineDraft, serializePipelineDraft } from "./pipeline-schema.ts";
import {
  exportBidsProvenanceToWorkspace,
  provenanceMatchesContext,
  type ProvenanceBatchConfig,
  type ProvenanceRunSnapshot,
} from "./provenance.ts";
import { hasUnsavedQcDrafts } from "./qc-drafts.ts";
import { buildQcReportHtmlFromTsv, unescapeTsvField } from "./qc-report.ts";
import { shellQuote, type CompiledStep, type PipelineStep } from "./pipeline-compile.ts";

function makeCellId(prefix: string, idx: number): string {
  return `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
}

export async function exportPipelineProvenance(opts: {
  bridge: NeurodeskBridge;
  pipelineName: string;
  steps: readonly PipelineStep[];
  descriptors: readonly BridgeToolDescriptor[];
  byId: ReadonlyMap<string, BridgeToolDescriptor>;
  batchMode: boolean;
  batchConfig?: ProvenanceBatchConfig;
  lastRunProvenance?: ProvenanceRunSnapshot;
  includeQc: boolean;
}): Promise<{
  dirPath: string;
  fileCount: number;
  pinned: boolean;
  qcRoot?: string;
  qcNote: string;
}> {
  const { bridge, pipelineName, steps, descriptors, byId, batchMode, batchConfig, includeQc } = opts;
  const descById = new Map<string, BridgeToolDescriptor>(descriptors.map((d) => [d.id ?? d.name, d]));
  const currentDraft = parseAndValidatePipelineDraft(
    serializePipelineDraft(pipelineName, [...steps]),
    descById,
  );
  const currentContext = {
    draft: currentDraft,
    runMode: batchMode ? ("batch" as const) : ("single" as const),
    batchConfig: batchMode ? batchConfig : undefined,
  };
  let snapshot = opts.lastRunProvenance;
  if (snapshot && !provenanceMatchesContext(snapshot, currentContext)) {
    snapshot = undefined;
  }
  if (!snapshot) {
    const diag = await bridge.diagnostics().catch(() => undefined);
    const nowIso = new Date().toISOString();
    snapshot = {
      runId: `draft-${Date.now().toString(36)}`,
      name: currentDraft.name,
      startedAt: nowIso,
      finishedAt: nowIso,
      appVersion: diag?.appVersion ?? "1.0.0",
      cvmfs: diag?.cvmfs ?? { initialized: false, mode: "not-initialized", repository: "neurodesk.ardc.edu.au", laggingMirrors: [] },
      pipelineDraft: currentDraft,
      runMode: currentContext.runMode,
      batchConfig: currentContext.batchConfig,
      steps: [],
    };
  }

  let qcExtras: { qcRoot: string; ratingsTsv: string; reportHtml: string } | undefined;
  let qcNote = "";
  if (includeQc) {
    const candidateRoots: string[] = [];
    let singleRunPaths: Set<string> | undefined;
    if (currentContext.runMode === "batch" && currentContext.batchConfig) {
      const dRoot = currentContext.batchConfig.derivativesRoot.trim().replace(/^\/+|\/+$/g, "");
      const rRoot = currentContext.batchConfig.root.trim().replace(/^\/+|\/+$/g, "");
      if (dRoot) candidateRoots.push(dRoot);
      if (rRoot && !candidateRoots.includes(rRoot)) candidateRoots.push(rRoot);
    } else {
      // Single-run mode: resolve dataset root strictly from actual File inputs (never outputs
      // or unrelated string fields), require all inputs to agree unambiguously, AND require
      // positive evidence inside qc_ratings.tsv (at least one row matching an input or output
      // of this pipeline) before auto-attaching QC.
      const resolvedInputRoots = new Set<string>();
      singleRunPaths = new Set<string>();
      for (const step of steps) {
        const desc = byId.get(step.descriptorId);
        if (!desc) continue;
        for (const inp of desc.inputs) {
          if (inp.type !== "File" || inp.output) continue;
          if (step.bindings[inp.id]) continue;
          const rawVal = step.values[inp.id];
          if (typeof rawVal !== "string" || !rawVal.trim()) continue;
          const clean = rawVal.trim().replace(/^\/+/, "");
          const segs = clean.split("/").filter(Boolean);
          if (segs.length === 0) continue;
          singleRunPaths.add(clean);
          const subIdx = segs.findIndex((s) => /^sub-[A-Za-z0-9]+$/.test(s));
          if (subIdx >= 0) {
            resolvedInputRoots.add(segs.slice(0, subIdx).join("/"));
          } else {
            resolvedInputRoots.add(segs.slice(0, -1).join("/"));
          }
        }
      }
      for (const rec of snapshot.steps) {
        for (const out of rec.outputs) {
          const clean = out.trim().replace(/^\/+/, "");
          if (clean) singleRunPaths.add(clean);
        }
      }
      if (resolvedInputRoots.size === 1) {
        candidateRoots.push([...resolvedInputRoots][0]);
      } else if (resolvedInputRoots.size > 1) {
        qcNote = " (skipped QC auto-attach: single-run inputs span multiple folders)";
      }
    }

    const tsvMatchesSingleRun = (tsvText: string, expectedPaths: ReadonlySet<string>): boolean => {
      const lines = tsvText.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
      if (lines.length < 2) return false;
      const headers = lines[0].split("\t").map((h) => h.trim());
      const fileIdx = headers.indexOf("file");
      if (fileIdx < 0) return false;
      for (let i = 1; i < lines.length; i++) {
        const rawCell = unescapeTsvField(lines[i].split("\t")[fileIdx] ?? "").trim().replace(/^\/+/, "");
        if (rawCell && expectedPaths.has(rawCell)) return true;
      }
      return false;
    };

    for (const root of candidateRoots) {
      const tsvPath = root ? `${root}/qc_ratings.tsv` : "qc_ratings.tsv";
      try {
        const bytes = await bridge.read(tsvPath);
        const ratingsTsv = new TextDecoder("utf-8").decode(bytes);
        if (ratingsTsv.trim().length > 0) {
          if (singleRunPaths && !tsvMatchesSingleRun(ratingsTsv, singleRunPaths)) {
            qcNote = ` (skipped /data/${tsvPath}: no rows match this run's input/output files)`;
            continue;
          }
          qcExtras = {
            qcRoot: root,
            ratingsTsv,
            reportHtml: buildQcReportHtmlFromTsv(root, ratingsTsv),
          };
          if (hasUnsavedQcDrafts(root)) {
            qcNote = ` (warning: unsaved QC drafts in /data/${root || ""} were NOT included — export qc_ratings.tsv first)`;
          }
          break;
        }
      } catch {}
    }
  }

  const res = await exportBidsProvenanceToWorkspace(bridge, snapshot, qcExtras);
  return {
    dirPath: res.dirPath,
    fileCount: res.fileCount,
    pinned: res.pinned,
    qcRoot: qcExtras?.qcRoot,
    qcNote,
  };
}

export function buildPipelineNotebook(opts: {
  pipelineName: string;
  compiled: readonly CompiledStep[];
  knownBuild: (image: string) => string | undefined;
}): { baseName: string; notebook: Record<string, unknown> } {
  const { pipelineName, compiled, knownBuild } = opts;
  const rawName = (pipelineName.trim() || "neurodesk_pipeline").replace(/[^A-Za-z0-9._-]+/g, "_");
  const baseName = rawName.endsWith(".ipynb") ? rawName : `${rawName}.ipynb`;

  // Resolve concrete dated build IDs from previous runs or an already-loaded CVMFS catalog
  // (without forcing a VM boot if the catalog is not yet loaded).
  // Exported notebooks replay via `module.load(...)`, so every step must have a concrete
  // dated build ID for `pinned: true` (WASM-only steps without a resolved build emit aliases).
  const resolvedBuilds = compiled.map((c) =>
    c.step.lastBuild ?? knownBuild(c.descriptor["container-image"].image),
  );
  const allPinned = resolvedBuilds.every((b) => Boolean(b));

  // Primary container pin: prefer the first container-backed step (or first step's image).
  const primaryIdx = Math.max(0, compiled.findIndex((c) => !c.step.lastViaWasm));
  const primaryStep = compiled[primaryIdx];
  const primaryBuild = resolvedBuilds[primaryIdx];
  const primaryPin: Record<string, string> = {
    tool: primaryStep.descriptor["container-image"].image,
  };
  if (primaryBuild) primaryPin.build = primaryBuild;

  const cells: object[] = [
    {
      id: makeCellId("md", 0),
      cell_type: "markdown",
      metadata: {},
      source: [
        `# ${rawName.replace(/\.ipynb$/, "")}\n\n`,
        `Generated by **Neurodesk Visual Pipeline Builder** (${compiled.length} steps, working directory \`/data\`).\n\n`,
        ...(allPinned
          ? []
          : ["> **Note:** One or more steps were exported before running or loading the CVMFS catalog, so they reference tool aliases rather than immutable dated build IDs. Run the pipeline once or load the CVMFS catalog before exporting to pin exact build IDs.\n\n"]),
        ...compiled.map((c, idx) => {
          const pinned = resolvedBuilds[idx];
          const backend = c.step.lastViaWasm
            ? `${c.descriptor["container-image"].image} *(WebAssembly)*`
            : pinned
              ? pinned
              : `${c.descriptor["container-image"].image} *(alias)*`;
          return `${idx + 1}. **${c.descriptor.name}** (\`${backend}\`) — \`${c.argv.map(shellQuote).join(" ")}\`\n`;
        }),
      ],
    },
  ];

  const niftiOutputs: string[] = [];
  for (let i = 0; i < compiled.length; i++) {
    const c = compiled[i];
    const target = resolvedBuilds[i] || c.descriptor["container-image"].image;
    cells.push({
      id: makeCellId("code", i + 1),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: [
        `# Step ${i + 1}: ${c.descriptor.name}\n`,
        "import os, subprocess\n",
        "import module\n",
        "os.chdir('/data')\n",
        `module.load(${JSON.stringify(target)})\n`,
        `subprocess.run(${JSON.stringify(c.argv)}, cwd='/data', check=True)\n`,
      ],
    });
    for (const out of c.outputs) {
      if (out.kind === "nifti" && out.path) niftiOutputs.push(out.path);
    }
  }

  if (niftiOutputs.length) {
    const last = niftiOutputs[niftiOutputs.length - 1];
    cells.push({
      id: makeCellId("code", compiled.length + 1),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: [
        "from ipyniivue import NiiVue\n",
        "nv = NiiVue(height=420)\n",
        `nv.load_volumes([{"path": ${JSON.stringify(`/data/${last}`)}}])\n`,
        "nv\n",
      ],
    });
  }

  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: "neurodesk-python",
        display_name: "Neurodesk Container (Python)",
        language: "python",
      },
      language_info: { name: "python" },
      neurodesk: primaryPin,
      neurodesk_pipeline: {
        version: 1,
        cwd: "/data",
        pinned: allPinned,
        steps: compiled.map((c, idx) => ({
          step: idx + 1,
          descriptorId: c.step.descriptorId,
          name: c.descriptor.name,
          image: c.descriptor["container-image"].image,
          build: resolvedBuilds[idx] ?? null,
          viaWasm: Boolean(c.step.lastViaWasm),
          argv: c.argv,
          outputs: c.outputs,
        })),
      },
    },
    cells,
  };

  return { baseName, notebook };
}
