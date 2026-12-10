import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createNeurodeskAiTools,
  filterNeurodeskTools,
  makeAiJsonSchema,
  NEURODESK_AI_SKILL,
  sanitizeWorkspaceRelPath,
  walkWorkspaceEntries,
  WORKBENCH_COMMANDS,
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

  it("registers exactly 7 Neurodesk tools", () => {
    const { byName } = buildTools();
    assert.deepEqual([...byName.keys()], [
      "neurodesk_workspace_summary",
      "neurodesk_inspect_bids",
      "neurodesk_search_containers",
      "neurodesk_get_tool_descriptor",
      "neurodesk_open_in_niivue",
      "neurodesk_open_tool",
      "neurodesk_pin_container",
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

  it("neurodesk_inspect_bids bounds subjects/findings and flags read-only mounts", async () => {
    const { byName } = buildTools();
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

  it("neurodesk_get_tool_descriptor resolves by id or name and rejects unknown IDs", async () => {
    const { byName } = buildTools();
    const byId = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "fsl-bet" })) as Record<string, unknown>;
    assert.equal(byId.success, true);
    assert.equal(byId.commandLine, "bet [INFILE] [OUTFILE] [FRAC]");

    const byNameRes = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "FSL BET" })) as Record<string, unknown>;
    assert.equal(byNameRes.success, true);

    const miss = (await byName.get("neurodesk_get_tool_descriptor")!.execute({ id: "does-not-exist" })) as Record<string, unknown>;
    assert.equal(miss.success, false);
  });

  it("neurodesk_open_in_niivue opens with default-drive relative path and validates targets", async () => {
    const { byName, executed } = buildTools();
    const ok = (await byName.get("neurodesk_open_in_niivue")!.execute({
      path: "Neurodesk:sub-01/T1w.nii.gz",
    })) as Record<string, unknown>;
    assert.equal(ok.success, true);
    assert.deepEqual(executed[0], {
      id: "docmanager:open",
      args: { path: "sub-01/T1w.nii.gz", factory: "NiiVue" },
    });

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

  it("neurodesk_pin_container validates .ipynb, read-only mounts, pin fields, and clear mode", async () => {
    const { byName, executed } = buildTools();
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

  it("gates Neurodesk side-effect commands alongside default execution commands in overrides.json", () => {
    const overrides = JSON.parse(readFileSync(path.join(REPO_ROOT, "jupyter/overrides.json"), "utf8")) as Record<
      string,
      { commandsRequiringApproval?: string[] }
    >;
    const gated = overrides["@jupyter-ai/agent-lite:settings"]?.commandsRequiringApproval ?? [];
    for (const cmd of [
      "notebook:run-cell",
      "notebook:run-all-cells",
      "neurodesk:git-clone",
      "neurodesk:open-display",
      "neurodesk:open-in-gui-app",
      "neurodesk:export-workspace",
    ]) {
      assert.ok(gated.includes(cmd), `Expected ${cmd} in commandsRequiringApproval`);
    }
  });
});
