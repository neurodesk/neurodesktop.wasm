import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  BLOCKED_META_COMMANDS,
  createNeurodeskAiTools,
  evaluateAgentCommandPolicy,
  filterNeurodeskTools,
  hasVerifiedToolCallApproval,
  isWrappedAgentTool,
  makeAiJsonSchema,
  NEURODESK_AI_SKILL,
  NIIVUE_SUPPORTED_EXTENSIONS,
  SAFE_AUTO_APPROVE_COMMANDS,
  sanitizeWorkspaceRelPath,
  walkWorkspaceEntries,
  WORKBENCH_COMMANDS,
  wrapDiscoverCommandsTool,
  wrapExecuteCommandTool,
} from "../../jupyter/src/ai-tools-core.ts";
import type {
  BridgeBidsInspection,
  BridgeToolDescriptor,
  CatalogTool,
  NeurodeskBridge,
  WorkspaceEntry,
} from "../../jupyter/src/bridge.ts";
import {
  CMD_OPEN_QC_GALLERY,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "../../jupyter/src/command-ids.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function makeMockBridge(overrides: Partial<NeurodeskBridge> = {}): NeurodeskBridge {
  const tree: Record<string, WorkspaceEntry[]> = {
    "": [
      { path: "notes.txt", name: "notes.txt", dir: false, size: 12, mtimeMs: 1 },
      { path: "sub-01", name: "sub-01", dir: true, size: 0, mtimeMs: 1 },
      { path: "local-bids", name: "local-bids", dir: true, size: 0, mtimeMs: 1, mounted: true, readOnly: true },
    ],
    "sub-01": [
      { path: "sub-01/T1w.nii.gz", name: "T1w.nii.gz", dir: false, size: 1024, mtimeMs: 1 },
      { path: "sub-01/analysis.ipynb", name: "analysis.ipynb", dir: false, size: 512, mtimeMs: 1 },
    ],
    "local-bids": [
      { path: "local-bids/dataset_description.json", name: "dataset_description.json", dir: false, size: 64, mtimeMs: 1, mounted: true, readOnly: true },
      { path: "local-bids/demo.ipynb", name: "demo.ipynb", dir: false, size: 128, mtimeMs: 1, mounted: true, readOnly: true },
    ],
  };

  const descriptors: BridgeToolDescriptor[] = [
    {
      id: "fsl-bet",
      name: "FSL BET",
      description: "Brain extraction tool",
      "tool-version": "6.0.7.16",
      "schema-version": "0.5",
      "command-line": "bet [INFILE] [OUTFILE] [FRAC]",
      "container-image": { type: "neurodesk", image: "fsl_6.0.7.16" },
      inputs: [
        { id: "infile", name: "Input", "value-key": "[INFILE]", type: "File", optional: false, description: "Input volume" },
        { id: "frac", name: "Fractional intensity", "value-key": "[FRAC]", type: "Number", "command-line-flag": "-f", optional: true, "default-value": 0.5 },
      ],
      "output-files": [],
    },
    {
      id: "niimath",
      name: "niimath",
      description: "Fast NIfTI image math",
      "tool-version": "1.0.0",
      "schema-version": "0.5",
      "command-line": "niimath [INFILE] [OUTFILE]",
      "container-image": { type: "neurodesk", image: "niimath_1.0.0" },
      inputs: [
        { id: "infile", name: "Input", "value-key": "[INFILE]", type: "File", optional: false },
      ],
      "output-files": [],
    },
  ];

  const catalogTools: CatalogTool[] = [
    {
      tool: "fsl",
      latestBuild: "fsl_arm64_6.0.7.16_20250101",
      latestVersion: "6.0.7.16",
      description: "FMRIB Software Library",
      categories: ["structural", "functional"],
      builds: [],
    },
    {
      tool: "ants",
      latestBuild: "ants_arm64_2.5.4_20250101",
      latestVersion: "2.5.4",
      description: "Advanced Normalization Tools",
      categories: ["registration"],
      builds: [],
    },
  ];

  const entriesByPath = new Map<string, WorkspaceEntry>();
  for (const list of Object.values(tree)) {
    for (const item of list) entriesByPath.set(item.path, item);
  }

  return {
    list: async (dir: string) => tree[dir] ?? [],
    stat: async (relPath: string) => {
      const hit = entriesByPath.get(relPath);
      if (!hit) throw new Error(`ENOENT: ${relPath}`);
      return hit;
    },
    listLocalMounts: () => [
      {
        name: "local-bids",
        label: "Local BIDS",
        access: "read",
        kind: "fsa",
        mountedAt: 1,
        restored: false,
      },
      {
        name: "scratch-rw",
        label: "Scratch RW",
        access: "readwrite",
        kind: "fsa",
        mountedAt: 2,
        restored: false,
      },
    ],
    isReadOnly: (relPath: string) => relPath === "local-bids" || relPath.startsWith("local-bids/"),
    outputPathFor: (relPath: string) =>
      relPath.startsWith("local-bids/")
        ? { path: `derivatives/${relPath}`, redirected: true, mountName: "local-bids" }
        : { path: relPath, redirected: false },
    storageInfo: async () => ({
      persistEnabled: true,
      opfsState: "synced",
      opfsSupported: true,
    }),
    selectedContainer: () => "niimath_arm64_1.0.0",
    inspectLocalBids: async (): Promise<BridgeBidsInspection> => ({
      root: "/data/local-bids",
      datasetName: "Demo BIDS",
      bidsVersion: "1.9.0",
      fileCount: 42,
      imagingCount: 18,
      eegCount: 4,
      subjects: Array.from({ length: 35 }, (_, i) => `sub-${String(i + 1).padStart(2, "0")}`),
      modalities: ["anat", "eeg"],
      partialWorkspace: false,
      absentNotes: [],
      findings: Array.from({ length: 30 }, (_, i) => ({
        severity: "warning" as const,
        code: `WARN_${i}`,
        path: `sub-01/file-${i}.nii.gz`,
        message: `Finding ${i}`,
      })),
    }),
    loadToolDescriptors: async () => descriptors,
    catalog: async () => catalogTools,
    ...overrides,
  } as unknown as NeurodeskBridge;
}

describe("Wave AB — Jupyter AI Lite core helpers", () => {
  it("makeAiJsonSchema marks schemas with Symbol.for('vercel.ai.schema'), jsonSchema, and validate key", () => {
    const raw = { type: "object", properties: { query: { type: "string" } } };
    const schema = makeAiJsonSchema(raw);
    assert.equal((schema as unknown as Record<symbol, unknown>)[Symbol.for("vercel.ai.schema")], true);
    assert.deepEqual(schema.jsonSchema, raw);
    assert.equal("validate" in schema, true);
    assert.equal(schema.validate, undefined);
  });

  it("sanitizeWorkspaceRelPath normalizes /data and drive prefixes and blocks traversal", () => {
    assert.equal(sanitizeWorkspaceRelPath("sub-01/T1w.nii.gz"), "sub-01/T1w.nii.gz");
    assert.equal(sanitizeWorkspaceRelPath("/data/sub-01/T1w.nii.gz"), "sub-01/T1w.nii.gz");
    assert.equal(sanitizeWorkspaceRelPath("Neurodesk:sub-01/T1w.nii.gz"), "sub-01/T1w.nii.gz");
    assert.equal(sanitizeWorkspaceRelPath("neurodesk:/data/sub-01/T1w.nii.gz/"), "sub-01/T1w.nii.gz");
    assert.equal(sanitizeWorkspaceRelPath("", { allowRoot: true }), "");
    assert.equal(sanitizeWorkspaceRelPath("/data", { allowRoot: true }), "");
    assert.equal(sanitizeWorkspaceRelPath(".", { allowRoot: true }), "");
    assert.equal(sanitizeWorkspaceRelPath("", { allowRoot: false }), null);
    assert.equal(sanitizeWorkspaceRelPath("/data", { allowRoot: false }), null);
    assert.equal(sanitizeWorkspaceRelPath("../etc/passwd"), null);
    assert.equal(sanitizeWorkspaceRelPath("sub-01/../../secret"), null);
    assert.equal(sanitizeWorkspaceRelPath("/etc/passwd"), null);
    assert.equal(sanitizeWorkspaceRelPath("foo\\bar.nii"), null);
    assert.equal(sanitizeWorkspaceRelPath("foo\0bar.nii"), null);
    assert.equal(sanitizeWorkspaceRelPath(123), null);
  });

  it("walkWorkspaceEntries enforces maxDepth and maxEntries truncation", async () => {
    const bridge = makeMockBridge();
    const shallow = await walkWorkspaceEntries((d) => bridge.list(d), "", 1, 50);
    assert.equal(shallow.truncated, false);
    assert.deepEqual(
      shallow.entries.map((e) => e.path),
      ["notes.txt", "sub-01", "local-bids"],
    );

    const capped = await walkWorkspaceEntries((d) => bridge.list(d), "", 3, 4);
    assert.equal(capped.truncated, true);
    assert.equal(capped.entries.length, 4);
  });

  it("filterNeurodeskTools filters descriptors and catalog entries with limit", async () => {
    const bridge = makeMockBridge();
    const descriptors = await bridge.loadToolDescriptors();
    const catalog = await bridge.catalog();
    const res = filterNeurodeskTools(descriptors, catalog, "fsl", 10);
    assert.deepEqual(res.boutiquesTools.map((t) => t.id), ["fsl-bet"]);
    assert.deepEqual(res.catalogContainers?.map((c) => c.tool), ["fsl"]);
  });

  it("NEURODESK_AI_SKILL has required registration fields and workspace rules", () => {
    assert.equal(NEURODESK_AI_SKILL.name, "neurodesk-neuroimaging");
    assert.ok(NEURODESK_AI_SKILL.description.length > 20);
    assert.deepEqual(NEURODESK_AI_SKILL.resources, []);
    assert.match(NEURODESK_AI_SKILL.instructions, /\/data/);
    assert.match(NEURODESK_AI_SKILL.instructions, /derivatives\/<mount-name>\//);
    assert.match(NEURODESK_AI_SKILL.instructions, /Neurodesk Container \(Python\)/);
  });
});

describe("Wave AB — Neurodesk AI tools execution", () => {
  function buildTools(overrides: Partial<NeurodeskBridge> = {}) {
    const bridge = makeMockBridge(overrides);
    const executed: Array<{ id: string; args?: Record<string, string | number | boolean | null> }> = [];
    const registeredCommands = new Set<string>([
      "docmanager:open",
      CMD_PIN_NOTEBOOK_CONTAINER,
      ...Object.values(WORKBENCH_COMMANDS).map((v) => v.command),
    ]);
    const list = createNeurodeskAiTools({
      getBridge: () => bridge,
      executeCommand: async (id, args) => {
        executed.push({ id, args });
        return { ok: true, id, args };
      },
      hasCommand: (id) => registeredCommands.has(id),
    });
    const byName = new Map(list.map((entry) => [entry.name, entry.tool]));
    return { byName, executed, registeredCommands };
  }

  it("registers all 22 Neurodesk tools", () => {
    const { byName } = buildTools();
    assert.deepEqual([...byName.keys()], [
      "neurodesk_workspace_summary",
      "neurodesk_inspect_bids",
      "neurodesk_search_containers",
      "neurodesk_get_tool_descriptor",
      "neurodesk_open_in_niivue",
      "neurodesk_open_in_eeg",
      "neurodesk_compare_volumes",
      "neurodesk_run_brain_mask",
      "neurodesk_offline_status",
      "neurodesk_open_tool",
      "neurodesk_pin_container",
      "neurodesk_inspect_nifti_header",
      "neurodesk_inspect_eeg_header",
      "neurodesk_create_pipeline",
      "neurodesk_run_boutiques_tool",
      "neurodesk_atlas_volumetry",
      "neurodesk_volume_math",
      "neurodesk_fmri_qc",
      "neurodesk_dwi_inspect",
      "neurodesk_eeg_bandpower",
      "neurodesk_cohort_volumetry",
      "neurodesk_cohort_eeg_bandpower",
    ]);
  });

  it("neurodesk_workspace_summary returns bounded entries, mounts, redirect hints, and storage info", async () => {
    const { byName } = buildTools();
    const res = (await byName.get("neurodesk_workspace_summary")!.execute({ maxDepth: 2, maxEntries: 50 })) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal(res.root, "/data");
    assert.equal(res.selectedContainer, "niimath_arm64_1.0.0");
    assert.equal(res.opfsPersistEnabled, true);
    assert.equal(res.opfsState, "synced");
    const mounts = res.mounts as Array<Record<string, unknown>>;
    assert.equal(mounts[0].outputRedirectPrefix, "derivatives/local-bids/");
    assert.equal(mounts[1].outputRedirectPrefix, undefined);

    const bad = (await byName.get("neurodesk_workspace_summary")!.execute({ path: "../etc" })) as Record<string, unknown>;
    assert.equal(bad.success, false);
  });

  it("neurodesk_inspect_bids requires explicit path, bounds subjects/findings, and flags read-only mounts", async () => {
    const { byName } = buildTools();
    const missing = (await byName.get("neurodesk_inspect_bids")!.execute({})) as Record<string, unknown>;
    assert.equal(missing.success, false);
    const empty = (await byName.get("neurodesk_inspect_bids")!.execute({ path: "   " })) as Record<string, unknown>;
    assert.equal(empty.success, false);

    const explicitRoot = (await byName.get("neurodesk_inspect_bids")!.execute({ path: "/data" })) as Record<string, unknown>;
    assert.equal(explicitRoot.success, true);
    assert.equal(explicitRoot.path, "/data");

    const res = (await byName.get("neurodesk_inspect_bids")!.execute({ path: "/data/local-bids" })) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal(res.readOnly, true);
    assert.equal(res.subjectCount, 35);
    assert.equal((res.subjects as string[]).length, 30);
    assert.equal(res.subjectsTruncated, true);
    assert.equal((res.findings as unknown[]).length, 25);
    assert.equal(res.findingsTruncated, true);
  });

  it("neurodesk_search_containers supports curated search and degrades gracefully on catalog errors", async () => {
    const { byName } = buildTools({
      catalog: async () => {
        throw new Error("offline");
      },
    });
    const res = (await byName.get("neurodesk_search_containers")!.execute({
      query: "bet",
      includeCatalog: true,
    })) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal((res.boutiquesTools as Array<{ id: string }>)[0].id, "fsl-bet");
    assert.equal(res.catalogError, "offline");
  });

  it("neurodesk_get_tool_descriptor preserves full Boutiques CLI constraints and output files", async () => {
    const fslmerge = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/fsl-fslmerge.json"), "utf8"),
    ) as BridgeToolDescriptor;
    const fslcluster = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/fsl-cluster.json"), "utf8"),
    ) as BridgeToolDescriptor;
    const fslroi = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/fsl-fslroi.json"), "utf8"),
    ) as BridgeToolDescriptor;
    const { byName } = buildTools({
      loadToolDescriptors: async () => [
        fslmerge,
        fslcluster,
        fslroi,
        ...(await makeMockBridge().loadToolDescriptors()),
      ],
    });
    const merge = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "fsl-fslmerge" })) as {
      success: boolean;
      toolVersion: string;
      inputs: Array<Record<string, unknown>>;
      outputFiles: Array<Record<string, unknown>>;
    };
    assert.equal(merge.success, true);
    assert.equal(merge.toolVersion, fslmerge["tool-version"]);
    const filesInput = merge.inputs.find((i) => i.id === "inputs");
    assert.ok(filesInput, "Expected inputs in fsl-fslmerge");
    assert.equal(filesInput.valueKey, "[INPUTS]");
    assert.equal(filesInput.list, true);
    assert.equal(filesInput.minListEntries, 2);
    assert.equal(filesInput.maxListEntries, 64);
    assert.deepEqual(filesInput.accept, [".nii", ".nii.gz"]);
    const axisInput = merge.inputs.find((i) => i.id === "axis");
    assert.deepEqual(axisInput?.choices, ["-t", "-x", "-y", "-z", "-a"]);
    const outInput = merge.inputs.find((i) => i.id === "output");
    assert.equal(outInput?.output, true);
    assert.ok(merge.outputFiles.length > 0);
    assert.equal(merge.outputFiles[0].pathTemplate, "[OUTPUT:strip_nii].nii.gz");

    const cluster = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "fsl-cluster" })) as {
      success: boolean;
      inputs: Array<Record<string, unknown>>;
    };
    assert.equal(cluster.success, true);
    assert.ok(
      cluster.inputs.some((i) => i.flagSeparator === "="),
      "Expected flagSeparator '=' preserved in fsl-cluster",
    );

    const roi = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "fsl-fslroi" })) as {
      success: boolean;
      inputs: Array<Record<string, unknown>>;
    };
    assert.equal(roi.success, true);
    const tmin = roi.inputs.find((i) => i.id === "tmin");
    const tsize = roi.inputs.find((i) => i.id === "tsize");
    assert.equal(tmin?.integer, true);
    assert.equal(tsize?.integer, true);
    assert.equal(tmin?.minimum, 0);

    const byNameRes = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "FSL BET" })) as Record<string, unknown>;
    assert.equal(byNameRes.success, true);

    const miss = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "does-not-exist" })) as Record<string, unknown>;
    assert.equal(miss.success, false);
  });

  it("neurodesk_open_in_niivue opens supported volumes with relative path and rejects unsupported extensions", async () => {
    const { byName, executed } = buildTools();
    const ok = (await byName.get("neurodesk_open_in_niivue")!.execute({
      path: "Neurodesk:sub-01/T1w.nii.gz",
    })) as Record<string, unknown>;
    assert.equal(ok.success, true);
    assert.deepEqual(executed[0], {
      id: "docmanager:open",
      args: { path: "sub-01/T1w.nii.gz", factory: "NiiVue" },
    });

    const unsupported = (await byName.get("neurodesk_open_in_niivue")!.execute({ path: "notes.txt" })) as Record<string, unknown>;
    assert.equal(unsupported.success, false);
    assert.match(String(unsupported.error), /Unsupported file type/);
    assert.equal(executed.length, 1);

    const missing = (await byName.get("neurodesk_open_in_niivue")!.execute({ path: "nope.nii.gz" })) as Record<string, unknown>;
    assert.equal(missing.success, false);

    const dirTarget = (await byName.get("neurodesk_open_in_niivue")!.execute({ path: "sub-01" })) as Record<string, unknown>;
    assert.equal(dirTarget.success, false);

    const traversal = (await byName.get("neurodesk_open_in_niivue")!.execute({ path: "../T1w.nii.gz" })) as Record<string, unknown>;
    assert.equal(traversal.success, false);
  });

  it("neurodesk_open_tool enforces strict own-property allowlist and blocks display/prototype keys", async () => {
    const { byName, executed, registeredCommands } = buildTools();
    const ok = (await byName.get("neurodesk_open_tool")!.execute({ tool: "qc-gallery" })) as Record<string, unknown>;
    assert.equal(ok.success, true);
    assert.equal(executed[0].id, CMD_OPEN_QC_GALLERY);

    for (const badKey of ["display", "toString", "constructor", "__proto__", ""]) {
      const res = (await byName.get("neurodesk_open_tool")!.execute({ tool: badKey })) as Record<string, unknown>;
      assert.equal(res.success, false, `Expected ${badKey} to be rejected`);
    }

    registeredCommands.delete(CMD_OPEN_QC_GALLERY);
    const missingCmd = (await byName.get("neurodesk_open_tool")!.execute({ tool: "qc-gallery" })) as Record<string, unknown>;
    assert.equal(missingCmd.success, false);
  });

  it("neurodesk_pin_container requires approval and validates .ipynb, read-only mounts, pin fields, and clear mode", async () => {
    const { byName, executed } = buildTools();
    assert.equal(byName.get("neurodesk_pin_container")!.needsApproval, true);
    const pinned = (await byName.get("neurodesk_pin_container")!.execute({
      path: "/data/sub-01/analysis.ipynb",
      tool: "fsl",
      version: "6.0.7.16",
    })) as Record<string, unknown>;
    assert.equal(pinned.success, true);
    assert.deepEqual(executed[0], {
      id: CMD_PIN_NOTEBOOK_CONTAINER,
      args: { path: "sub-01/analysis.ipynb", tool: "fsl", version: "6.0.7.16" },
    });

    const cleared = (await byName.get("neurodesk_pin_container")!.execute({
      path: "sub-01/analysis.ipynb",
      tool: "ignored-when-clear",
      clear: true,
    })) as Record<string, unknown>;
    assert.equal(cleared.success, true);
    assert.deepEqual(executed[1], {
      id: CMD_PIN_NOTEBOOK_CONTAINER,
      args: { path: "sub-01/analysis.ipynb", clear: true },
    });

    const ro = (await byName.get("neurodesk_pin_container")!.execute({
      path: "local-bids/demo.ipynb",
      tool: "fsl",
    })) as Record<string, unknown>;
    assert.equal(ro.success, false);
    assert.match(String(ro.error), /derivatives\/local-bids\/demo\.ipynb/);

    const nonNb = (await byName.get("neurodesk_pin_container")!.execute({
      path: "notes.txt",
      tool: "fsl",
    })) as Record<string, unknown>;
    assert.equal(nonNb.success, false);

    const missingSpec = (await byName.get("neurodesk_pin_container")!.execute({
      path: "sub-01/analysis.ipynb",
    })) as Record<string, unknown>;
    assert.equal(missingSpec.success, false);
  });
});

describe("Wave AB — Packaging and approval-gate config invariants", () => {
  it("pins jupyter-ai-lite==0.22.0 and shares @jupyter-ai/agent-lite as a non-bundled singleton", () => {
    const reqs = readFileSync(path.join(REPO_ROOT, "jupyter/requirements.txt"), "utf8");
    assert.match(reqs, /^jupyter-ai-lite==0\.22\.0$/m);

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "jupyter/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      jupyterlab?: { sharedPackages?: Record<string, { bundled?: boolean; singleton?: boolean }> };
    };
    assert.equal(pkg.dependencies?.["@jupyter-ai/agent-lite"], "0.22.0");
    assert.deepEqual(pkg.jupyterlab?.sharedPackages?.["@jupyter-ai/agent-lite"], {
      bundled: false,
      singleton: true,
    });
  });

  it("gates all expected execution, deletion, and Neurodesk side-effect commands in overrides.json", () => {
    const overrides = JSON.parse(readFileSync(path.join(REPO_ROOT, "jupyter/overrides.json"), "utf8")) as Record<
      string,
      { commandsRequiringApproval?: string[] }
    >;
    const gated = overrides["@jupyter-ai/agent-lite:settings"]?.commandsRequiringApproval ?? [];

    const requiredCommands = [
      // Upstream @jupyter-ai/agent-lite 0.22.0 defaults (repo-owned assertion so root `npm test`
      // runs cleanly without requiring `jupyter/node_modules`; `build-jupyter.mjs` also enforces
      // parity against the installed schema during JupyterLite builds).
      "notebook:restart-run-all",
      "notebook:run-cell",
      "notebook:run-cell-and-select-next",
      "notebook:run-cell-and-insert-below",
      "notebook:run-all-cells",
      "notebook:run-all-above",
      "notebook:run-all-below",
      "console:execute",
      "console:execute-forced",
      "console:inject",
      "fileeditor:run-code",
      "fileeditor:run-all",
      "kernelmenu:run",
      "kernelmenu:restart-and-run-all",
      "runmenu:run-all",
      "jupyterlab-ai-commands:run-cell",
      // Additional execution, mutation & destructive workspace commands
      "jupyterlab-ai-commands:execute-in-kernel",
      "jupyterlab-ai-commands:add-cell",
      "jupyterlab-ai-commands:set-cell-content",
      "jupyterlab-ai-commands:delete-cell",
      "jupyterlab-ai-commands:save-notebook",
      "jupyterlab-ai-commands:create-file",
      "jupyterlab-ai-commands:create-notebook",
      "jupyterlab-ai-commands:copy-file",
      "jupyterlab-ai-commands:rename-file",
      "jupyterlab-ai-commands:set-file-content",
      "jupyterlab-ai-commands:delete-file",
      "jupyterlab-ai-commands:start-kernel",
      "jupyterlab-ai-commands:shutdown-kernel",
      "jupyterlab-ai-commands:open-file",
      "docmanager:open",
      "docmanager:delete-file",
      // Neurodesk side-effect commands
      "neurodesk:git-clone",
      "neurodesk:load-sample-mni152",
      "neurodesk:export-workspace",
      "neurodesk:convert-dicom-local",
      "neurodesk:convert-dicom-workspace",
      "neurodesk:open-display",
      "neurodesk:open-in-gui-app",
      "neurodesk:pin-notebook-container",
      "neurodesk:export-session-bundle",
      "neurodesk:import-session-bundle",
    ];
    for (const cmd of requiredCommands) {
      assert.ok(gated.includes(cmd), `Expected ${cmd} in commandsRequiringApproval`);
    }

    const schemaPath = path.join(REPO_ROOT, "jupyter/node_modules/@jupyter-ai/agent-lite/schema/settings.json");
    if (existsSync(schemaPath)) {
      const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
        properties?: { commandsRequiringApproval?: { default?: string[] } };
      };
      const upstreamDefaults = schema.properties?.commandsRequiringApproval?.default ?? [];
      assert.ok(upstreamDefaults.length > 0, "Expected upstream commandsRequiringApproval defaults");
      for (const cmd of upstreamDefaults) {
        assert.ok(gated.includes(cmd), `Expected installed upstream default ${cmd} in commandsRequiringApproval`);
      }
    }
  });

  it("keeps NIIVUE_SUPPORTED_EXTENSIONS synchronized with jupyter/src/niivue.ts FILE_TYPES", () => {
    const niivueSrc = readFileSync(path.join(REPO_ROOT, "jupyter/src/niivue.ts"), "utf8");
    const blockMatch = /const FILE_TYPES:[\s\S]*?^\];/m.exec(niivueSrc);
    assert.ok(blockMatch, "Expected FILE_TYPES array in jupyter/src/niivue.ts");
    const registeredExts = new Set<string>();
    for (const m of blockMatch[0].matchAll(/extensions:\s*\[([^\]]+)\]/g)) {
      for (const extMatch of m[1].matchAll(/"([^"]+)"/g)) {
        registeredExts.add(extMatch[1].toLowerCase());
      }
    }
    assert.deepEqual(new Set(NIIVUE_SUPPORTED_EXTENSIONS), registeredExts);
  });

  it("enforces default-deny command policy, unique toolCallId + input approval binding, and meta-dispatcher blocks", async () => {
    const approvedOpts = (
      toolCallId: string,
      input: Record<string, unknown>,
      approvalId = "appr-1",
      toolName = "execute_command",
    ) => ({
      toolCallId,
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId, toolName, input },
            { type: "tool-approval-request", approvalId, toolCallId },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool-approval-response", approvalId, approved: true }],
        },
      ],
    });

    // Meta-dispatchers are blocked even if manually placed in commandsRequiringApproval AND approved.
    for (const meta of BLOCKED_META_COMMANDS) {
      const metaInput = { commandId: meta };
      const res = evaluateAgentCommandPolicy(meta, [meta], {
        requireApprovalProof: true,
        callOptions: approvedOpts("call-meta", metaInput),
        toolName: "execute_command",
        callInput: metaInput,
      });
      assert.equal(res.allowed, false, `Expected meta-dispatcher ${meta} to stay blocked`);
    }

    // Safe allowlisted commands are strictly read-only/navigation; no mutating/execution command is auto-approved.
    assert.equal(evaluateAgentCommandPolicy("jupyterlab-ai-commands:list-directory", []).allowed, true);
    for (const forbidden of [
      "console:inject",
      "fileeditor:run-all",
      "docmanager:delete-file",
      "jupyterlab-ai-commands:add-cell",
      "jupyterlab-ai-commands:set-cell-content",
      "jupyterlab-ai-commands:delete-cell",
      "jupyterlab-ai-commands:save-notebook",
      "jupyterlab-ai-commands:create-file",
      "jupyterlab-ai-commands:create-notebook",
      "jupyterlab-ai-commands:copy-file",
      "jupyterlab-ai-commands:rename-file",
      "jupyterlab-ai-commands:set-file-content",
      "jupyterlab-ai-commands:delete-file",
      "jupyterlab-ai-commands:start-kernel",
      "jupyterlab-ai-commands:shutdown-kernel",
      "jupyterlab-ai-commands:open-file",
      "docmanager:open",
      "jupyterlab-ai-commands:execute-in-kernel",
    ]) {
      assert.equal(SAFE_AUTO_APPROVE_COMMANDS.has(forbidden), false, `${forbidden} must not be auto-approved`);
    }

    // Headless inspection commands are auto-approved only when createWidget is omitted/falsy.
    for (const inspectCmd of [
      "jupyterlab-ai-commands:get-file-info",
      "jupyterlab-ai-commands:get-notebook-info",
      "jupyterlab-ai-commands:get-notebook-content",
      "jupyterlab-ai-commands:get-cell-info",
    ]) {
      assert.equal(
        evaluateAgentCommandPolicy(inspectCmd, [], { callInput: { commandId: inspectCmd, args: { notebookPath: "a.ipynb" } } }).allowed,
        true,
        `${inspectCmd} headless call should be allowed`,
      );
      assert.equal(
        evaluateAgentCommandPolicy(inspectCmd, [], {
          callInput: { commandId: inspectCmd, args: { notebookPath: "a.ipynb", createWidget: false } },
        }).allowed,
        true,
        `${inspectCmd} with createWidget: false should be allowed`,
      );
      const widgetInput = { commandId: inspectCmd, args: { notebookPath: "a.ipynb", createWidget: true } };
      assert.equal(
        evaluateAgentCommandPolicy(inspectCmd, [], { callInput: widgetInput }).allowed,
        false,
        `${inspectCmd} with createWidget: true must be blocked when ungated`,
      );
      assert.equal(
        evaluateAgentCommandPolicy(inspectCmd, [inspectCmd], {
          requireApprovalProof: true,
          callOptions: { toolCallId: "call-unapproved", messages: [] },
          callInput: widgetInput,
        }).allowed,
        false,
        `${inspectCmd} with createWidget: true must require verified approval when gated`,
      );
      assert.equal(
        evaluateAgentCommandPolicy(inspectCmd, [inspectCmd], {
          requireApprovalProof: true,
          callOptions: approvedOpts("call-inspect-ok", widgetInput, "appr-inspect"),
          callInput: widgetInput,
        }).allowed,
        true,
        `${inspectCmd} with createWidget: true should succeed when gated AND verified-approved`,
      );
    }

    // Unlisted commands and padded command IDs fail closed unless explicitly gated.
    assert.equal(evaluateAgentCommandPolicy("console:inject", []).allowed, false);
    assert.equal(evaluateAgentCommandPolicy("console:inject", ["console:inject"]).allowed, true);
    assert.equal(evaluateAgentCommandPolicy(" console:inject ", ["console:inject"]).allowed, false);
    assert.equal(evaluateAgentCommandPolicy("application:clear-browser-data", []).allowed, false);

    // hasVerifiedToolCallApproval checks unique toolCallId, exact toolName + input, and trailing approval.
    const deleteInput = { commandId: "docmanager:delete-file", args: { path: "a.txt" } };
    const reorderedDeleteInput = { args: { path: "a.txt" }, commandId: "docmanager:delete-file" };
    assert.equal(
      hasVerifiedToolCallApproval(approvedOpts("call-ok", deleteInput, "appr-ok"), "execute_command", reorderedDeleteInput),
      true,
    );
    assert.equal(hasVerifiedToolCallApproval({ toolCallId: "call-ok", messages: [] }, "execute_command", deleteInput), false);

    // Reject duplicate provider-supplied toolCallIds (approval of call 1 must NEVER authorize call 2).
    const dupIdOpts = {
      toolCallId: "dup-id",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "dup-id", toolName: "execute_command", input: { commandId: "docmanager:open" } },
            { type: "tool-approval-request", approvalId: "appr-1", toolCallId: "dup-id" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "dup-id", toolName: "execute_command", input: deleteInput },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool-approval-response", approvalId: "appr-1", approved: true }],
        },
      ],
    };
    assert.equal(hasVerifiedToolCallApproval(dupIdOpts, "execute_command", deleteInput), false);

    // Reject mismatched input or toolName.
    assert.equal(
      hasVerifiedToolCallApproval(
        approvedOpts("call-ok", { commandId: "docmanager:delete-file", args: { path: "other.txt" } }, "appr-ok"),
        "execute_command",
        deleteInput,
      ),
      false,
    );
    assert.equal(
      hasVerifiedToolCallApproval(approvedOpts("call-ok", deleteInput, "appr-ok", "other_tool"), "execute_command", deleteInput),
      false,
    );

    // Reject denied, non-trailing, or already-consumed approvals.
    assert.equal(
      hasVerifiedToolCallApproval(
        {
          toolCallId: "call-ok",
          messages: [
            {
              role: "assistant",
              content: [
                { type: "tool-call", toolCallId: "call-ok", toolName: "execute_command", input: deleteInput },
                { type: "tool-approval-request", approvalId: "appr-1", toolCallId: "call-ok" },
              ],
            },
            { role: "tool", content: [{ type: "tool-approval-response", approvalId: "appr-1", approved: false }] },
          ],
        },
        "execute_command",
        deleteInput,
      ),
      false,
    );
    assert.equal(
      hasVerifiedToolCallApproval(
        {
          toolCallId: "call-ok",
          messages: [
            ...approvedOpts("call-ok", deleteInput, "appr-1").messages,
            { role: "user", content: "follow-up" },
          ],
        },
        "execute_command",
        deleteInput,
      ),
      false,
    );
    assert.equal(
      hasVerifiedToolCallApproval(
        {
          toolCallId: "call-ok",
          messages: [
            approvedOpts("call-ok", deleteInput, "appr-1").messages[0],
            {
              role: "tool",
              content: [
                { type: "tool-approval-response", approvalId: "appr-1", approved: true },
                { type: "tool-result", toolCallId: "call-ok", toolName: "execute_command", output: {} },
              ],
            },
          ],
        },
        "execute_command",
        deleteInput,
      ),
      false,
    );

    // Wrapped execute_command refuses blocked commands AND unapproved gated calls (eliminating TOCTOU races).
    const calls: string[] = [];
    const rawExec = {
      inputSchema: makeAiJsonSchema({ type: "object", properties: { commandId: { type: "string" } } }),
      execute: async (input: { commandId: string }, _options?: unknown) => {
        calls.push(input.commandId);
        return { success: true, commandId: input.commandId };
      },
    };
    const wrappedExec = wrapExecuteCommandTool(rawExec, () => ["docmanager:delete-file"]);
    assert.equal(isWrappedAgentTool(wrappedExec), true);

    const metaInput = { commandId: "apputils:run-first-enabled" };
    const blockedMeta = (await wrappedExec.execute!(
      metaInput,
      approvedOpts("call-meta", metaInput),
    )) as { success: boolean; error?: string };
    assert.equal(blockedMeta.success, false);
    assert.match(String(blockedMeta.error), /meta-command dispatcher/);

    const blockedUnlisted = (await wrappedExec.execute!({ commandId: "filebrowser:delete" })) as { success: boolean };
    assert.equal(blockedUnlisted.success, false);

    // TOCTOU regression guard: even when `docmanager:delete-file` is in commandsRequiringApproval,
    // calling execute without a verified approval proof for this toolCallId MUST fail closed!
    const blockedUnapproved = (await wrappedExec.execute!(
      deleteInput,
      { toolCallId: "call-race", messages: [{ role: "user", content: "hi" }] },
    )) as { success: boolean; error?: string };
    assert.equal(blockedUnapproved.success, false);
    assert.match(String(blockedUnapproved.error), /verified user approval/);
    assert.deepEqual(calls, []);

    // With verified per-toolCallId + input approval proof, the gated command executes cleanly.
    const allowedGated = (await wrappedExec.execute!(
      deleteInput,
      approvedOpts("call-approved", deleteInput, "appr-99"),
    )) as { success: boolean };
    assert.equal(allowedGated.success, true);
    assert.deepEqual(calls, ["docmanager:delete-file"]);

    // Wrapped discover_commands filters out blocked dispatchers and unlisted commands.
    const rawDiscover = {
      inputSchema: makeAiJsonSchema({ type: "object", properties: {} }),
      execute: async (_input?: unknown) => ({
        success: true,
        commandCount: 4,
        commands: [
          { id: "jupyterlab-ai-commands:list-directory" },
          { id: "docmanager:delete-file" },
          { id: "apputils:run-first-enabled" },
          { id: "application:clear-browser-data" },
        ],
      }),
    };
    const wrappedDiscover = wrapDiscoverCommandsTool(rawDiscover, async () => ["docmanager:delete-file"]);
    const discovered = (await wrappedDiscover.execute!({})) as {
      commandCount: number;
      commands: Array<{ id: string }>;
    };
    assert.equal(discovered.commandCount, 2);
    assert.deepEqual(
      discovered.commands.map((c) => c.id),
      ["jupyterlab-ai-commands:list-directory", "docmanager:delete-file"],
    );
  });
});
