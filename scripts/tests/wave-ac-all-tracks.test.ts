import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  BROWSER_LOCAL_MODELS,
  BROWSER_LOCAL_PROVIDER_ID,
  createBrowserLocalLanguageModel,
  createTransformersLocalRunner,
  extractPromptMessages,
  resolveTransformersVendorUrls,
  type TransformersModuleLike,
} from "../../jupyter/src/ai-local-provider.ts";
import { createNeurodeskAiTools, extractNiftiTrSec } from "../../jupyter/src/ai-tools-core.ts";
import type { BridgeToolDescriptor, NeurodeskBridge } from "../../jupyter/src/bridge.ts";
import { compilePipelineSteps } from "../../jupyter/src/pipeline-compile.ts";
import { parseAndValidatePipelineDraft } from "../../jupyter/src/pipeline-schema.ts";
import {
  classifySessionArtifact,
  crc32,
  createBridgeSessionWorkspace,
  decodeZip,
  encodeZip,
  exportSessionBundleZip,
  importSessionBundleZip,
  previewSessionBundleImport,
  sanitizeSessionEntryPath,
  SESSION_MANIFEST_FILENAME,
  type SessionBundleWorkspaceLike,
} from "../../jupyter/src/session-bundle.ts";
import { Workspace } from "../../src/app/files.ts";
import { buildArgv, resolveOutputs, type Descriptor } from "../../src/container/descriptor.ts";
import { createDesktopMountableRuntime } from "../../src/desktop-data-panel.ts";
import { DirMtimeCache } from "../../src/jupyter/dir-mtimes.ts";
import { createWorkspaceBridge } from "../../src/jupyter/workspace-bridge.ts";
import { tutorialNotebook } from "../../src/jupyter/tutorials-data.ts";
import { installTutorialNotebook, TUTORIALS } from "../../src/jupyter/tutorials.ts";
import {
  FIBER_COLOR_MODES,
  MESH_SHADERS,
  parseAndValidateSceneBookmark,
  serializeSceneBookmark,
} from "../../src/niivue/atlas.ts";
import { isTractFile } from "../../src/niivue/formats.ts";
import { buildSceneBookmarkSnapshot } from "../../src/niivue/view-bookmarks.ts";
import { createSceneSection } from "../../src/niivue/view-scene.ts";
import type { NiivueViewState } from "../../src/niivue/view-context.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

const REPO_ROOT = process.cwd();

function makeSyntheticNifti1Bytes(opts?: {
  nx?: number;
  ny?: number;
  nz?: number;
  nt?: number;
  tr?: number;
  xyztUnits?: number;
  sformCode?: number;
}): Uint8Array {
  const nx = opts?.nx ?? 8;
  const ny = opts?.ny ?? 8;
  const nz = opts?.nz ?? 6;
  const nt = opts?.nt ?? 3;
  const tr = opts?.tr ?? 2.0;
  const sformCode = opts?.sformCode ?? 4;
  const totalVoxels = nx * ny * nz * nt;
  const buf = new Uint8Array(352 + totalVoxels * 4);
  const dv = new DataView(buf.buffer);
  dv.setInt32(0, 348, true);
  dv.setInt16(40, nt > 1 ? 4 : 3, true);
  dv.setInt16(42, nx, true);
  dv.setInt16(44, ny, true);
  dv.setInt16(46, nz, true);
  dv.setInt16(48, nt, true);
  dv.setInt16(70, 16, true); // FLOAT32
  dv.setInt16(72, 32, true);
  dv.setFloat32(76, 1, true);
  dv.setFloat32(80, 2.0, true);
  dv.setFloat32(84, 2.0, true);
  dv.setFloat32(88, 2.5, true);
  dv.setFloat32(92, tr, true);
  dv.setFloat32(108, 352, true);
  dv.setFloat32(112, 1, true);
  buf[123] = opts?.xyztUnits ?? (2 | 8); // mm + sec by default
  dv.setInt16(254, sformCode, true);
  dv.setFloat32(280, 2.0, true);
  dv.setFloat32(292, -8.0, true);
  dv.setFloat32(300, 2.0, true);
  dv.setFloat32(308, -8.0, true);
  dv.setFloat32(320, 2.5, true);
  dv.setFloat32(324, -7.5, true);
  buf[344] = 0x6e; // n
  buf[345] = 0x2b; // +
  buf[346] = 0x31; // 1
  return buf;
}

function makeSyntheticEdfBytes(channels = ["Fp1", "Oz"], fs = 100, numRecords = 2): Uint8Array {
  const nCh = channels.length;
  const headerBytes = 256 + nCh * 256;
  const totalBytes = headerBytes + numRecords * nCh * fs * 2;
  const out = new Uint8Array(totalBytes);
  const enc = new TextEncoder();
  let off = 0;
  const put = (text: string, width: number) => {
    const padded = text.slice(0, width).padEnd(width, " ");
    out.set(enc.encode(padded), off);
    off += width;
  };
  put("0", 8);
  put("sub-01", 80);
  put("Startdate 01-JAN-2026 neurodesk", 80);
  put("01.01.26", 8);
  put("00.00.00", 8);
  put(String(headerBytes), 8);
  put("", 44);
  put(String(numRecords), 8);
  put("1", 8);
  put(String(nCh), 4);
  const fields: Array<[string[], number]> = [
    [channels, 16],
    [channels.map(() => "EEG"), 80],
    [channels.map(() => "uV"), 8],
    [channels.map(() => "-100"), 8],
    [channels.map(() => "100"), 8],
    [channels.map(() => "-32768"), 8],
    [channels.map(() => "32767"), 8],
    [channels.map(() => "HP:0.1Hz"), 80],
    [channels.map(() => String(fs)), 8],
    [channels.map(() => ""), 32],
  ];
  for (const [vals, w] of fields) {
    for (const v of vals) put(v, w);
  }
  return out;
}

function makeMemorySessionWorkspace(
  files: Record<string, Uint8Array | string>,
  mountedRoots: string[] = [],
): { ws: SessionBundleWorkspaceLike; store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  const enc = new TextEncoder();
  for (const [k, v] of Object.entries(files)) {
    store.set(k, typeof v === "string" ? enc.encode(v) : v);
  }
  const mounts = new Set(mountedRoots);
  const ws: SessionBundleWorkspaceLike = {
    async find(pattern) {
      return [...store.keys()].filter((k) => pattern.test(k)).sort();
    },
    async read(p) {
      const b = store.get(p);
      if (!b) throw new Error(`ENOENT: ${p}`);
      return b;
    },
    async write(p, data) {
      store.set(p, new Uint8Array(data));
    },
    async stat(p) {
      const b = store.get(p);
      if (!b) return undefined;
      return { type: "file", size: b.byteLength, mtime: Date.now() };
    },
    mountedRootFor(p) {
      const root = p.split("/")[0] ?? "";
      return mounts.has(root) ? root : undefined;
    },
  };
  return { ws, store };
}

describe("Wave AC Track 1 — Zero-egress Browser-Local LLM provider + 4 new AI tools + Tutorial 12", () => {
  it("conforms to Vercel AI SDK v4 (doGenerate, doStream, AbortSignal, prompt flattening, vendor URLs)", async () => {
    const tokens = ["Zero-", "egress ", "reply!"];
    const seenPrompts: unknown[] = [];
    const model = createBrowserLocalLanguageModel(BROWSER_LOCAL_MODELS[0], {
      generate: async (req) => {
        seenPrompts.push(req.messages);
        for (const tok of tokens) {
          req.onToken?.(tok);
        }
        return { text: tokens.join(""), device: "mock" };
      },
    });

    assert.equal(model.specificationVersion, "v4");
    assert.equal(model.provider, BROWSER_LOCAL_PROVIDER_ID);

    const gen = await model.doGenerate({
      prompt: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: [{ type: "text", text: "Check TR" }] },
      ],
    });
    assert.deepEqual(gen.content[0], { type: "text", text: "Zero-egress reply!" });
    assert.equal(gen.finishReason.unified, "stop");
    assert.ok(gen.usage.inputTokens.total > 0);
    assert.ok(gen.usage.outputTokens.total > 0);
    assert.deepEqual(seenPrompts[0], [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Check TR" },
    ]);

    // Streaming contract: stream-start -> text-start -> text-delta* -> text-end -> finish
    const streamed = await model.doStream({
      prompt: [{ role: "user", content: "Stream test" }],
    });
    const reader = streamed.stream.getReader();
    const parts: Array<{ type: string; delta?: string; finishReason?: { unified: string } }> = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    assert.equal(parts[0].type, "stream-start");
    assert.equal(parts[1].type, "text-start");
    const deltas = parts.filter((p) => p.type === "text-delta").map((p) => p.delta);
    assert.deepEqual(deltas, tokens);
    assert.equal(parts[parts.length - 2].type, "text-end");
    assert.equal(parts[parts.length - 1].type, "finish");
    assert.equal(parts[parts.length - 1].finishReason?.unified, "stop");

    // Pre-aborted signal rejects cleanly
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => model.doGenerate({ prompt: [{ role: "user", content: "x" }], abortSignal: ac.signal }), {
      name: "AbortError",
    });

    // Prompt flattening & vendor URL resolution on root and subpath deploys
    assert.deepEqual(
      extractPromptMessages([
        { role: "tool", content: [{ type: "tool-result", output: { ok: true } }] },
      ]),
      [{ role: "user", content: '{"ok":true}' }],
    );
    assert.equal(
      resolveTransformersVendorUrls("https://neurodesk.github.io/neurodesktop.wasm/jupyter/lab/index.html").moduleUrl,
      "https://neurodesk.github.io/neurodesktop.wasm/jupyter/vendor/transformers/transformers.min.js",
    );
    assert.equal(
      resolveTransformersVendorUrls("http://127.0.0.1:4173/jupyter/lab/index.html").wasmDir,
      "http://127.0.0.1:4173/jupyter/vendor/transformers/",
    );

    // Packaging check: @jupyter-ai/jupyternaut-lite shared as non-bundled singleton
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "jupyter/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      jupyterlab?: { sharedPackages?: Record<string, { bundled?: boolean; singleton?: boolean }> };
    };
    assert.equal(pkg.dependencies?.["@jupyter-ai/jupyternaut-lite"], "0.22.0");
    assert.deepEqual(pkg.jupyterlab?.sharedPackages?.["@jupyter-ai/jupyternaut-lite"], {
      bundled: false,
      singleton: true,
    });
    assert.ok(!BROWSER_LOCAL_MODELS.includes("onnx-community/Llama-3.2-1B-Instruct-q4f16" as never));
  });

  it("serializes ONNX local inference, propagates AbortSignal/stream cancel to stopping_criteria, and disposes evicted pipelines", async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const disposedModels: string[] = [];
    const interruptedFlags: boolean[] = [];

    class FakeStoppingCriteria {
      interrupted = false;
      interrupt() {
        this.interrupted = true;
      }
    }
    class FakeTextStreamer {
      cb?: (t: string) => void;
      constructor(_tok: unknown, opts?: { callback_function?: (t: string) => void }) {
        this.cb = opts?.callback_function;
      }
    }

    const fakeTransformers: TransformersModuleLike = {
      env: { allowLocalModels: false, useBrowserCache: true },
      InterruptableStoppingCriteria: FakeStoppingCriteria,
      TextStreamer: FakeTextStreamer,
      async pipeline(_task, modelId) {
        const pipe = Object.assign(
          async (_msgs: unknown, opts?: Record<string, unknown>) => {
            activeCalls++;
            maxConcurrent = Math.max(maxConcurrent, activeCalls);
            const streamer = opts?.streamer as FakeTextStreamer | undefined;
            const criteria = (opts?.stopping_criteria as FakeStoppingCriteria[] | undefined)?.[0];
            try {
              for (let i = 0; i < 6; i++) {
                await new Promise((r) => setTimeout(r, 8));
                if (criteria?.interrupted) {
                  interruptedFlags.push(true);
                  break;
                }
                streamer?.cb?.(`tok${i} `);
              }
              return [{ generated_text: `done-${modelId}` }];
            } finally {
              activeCalls--;
            }
          },
          {
            tokenizer: {},
            async dispose() {
              disposedModels.push(modelId);
            },
          },
        );
        return pipe;
      },
    };

    const runner = createTransformersLocalRunner({
      loadTransformers: async () => fakeTransformers,
      hasWebGpu: async () => false,
    });

    // 1. Concurrent calls serialize (maxConcurrent === 1)
    const [r1, r2] = await Promise.all([
      runner({ modelId: BROWSER_LOCAL_MODELS[0], messages: [{ role: "user", content: "a" }] }),
      runner({ modelId: BROWSER_LOCAL_MODELS[0], messages: [{ role: "user", content: "b" }] }),
    ]);
    assert.equal(maxConcurrent, 1);
    assert.equal(r1.device, "wasm");
    assert.equal(r2.device, "wasm");

    // 2. Mid-stream reader.cancel() triggers AbortSignal -> InterruptableStoppingCriteria.interrupt()
    const streamModel = createBrowserLocalLanguageModel(BROWSER_LOCAL_MODELS[0], { generate: runner });
    const streamed = await streamModel.doStream({ prompt: [{ role: "user", content: "cancel me" }] });
    const reader = streamed.stream.getReader();
    await reader.read(); // stream-start
    await reader.read(); // text-start
    await reader.read(); // first token
    await reader.cancel();
    // Wait for pipe iteration to notice interrupt
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(interruptedFlags.length >= 1, "Expected stream cancel to interrupt stopping_criteria");

    // 3. Switching models disposes the evicted pipeline
    await runner({ modelId: BROWSER_LOCAL_MODELS[1], messages: [{ role: "user", content: "switch" }] });
    assert.deepEqual(disposedModels, [BROWSER_LOCAL_MODELS[0]]);
  });

  it("executes neurodesk_inspect_nifti_header, neurodesk_inspect_eeg_header, neurodesk_create_pipeline, and neurodesk_run_boutiques_tool with safety guards", async () => {
    const files = new Map<string, Uint8Array>();
    const enc = new TextEncoder();
    const niiGz = new Uint8Array(gzipSync(makeSyntheticNifti1Bytes({ nx: 8, ny: 8, nz: 6, nt: 3, tr: 2.5, sformCode: 4 })));
    files.set("sub-01/dwi/sub-01_dwi.nii.gz", niiGz);
    files.set("sub-01/dwi/sub-01_dwi.json", enc.encode(JSON.stringify({ RepetitionTime: 2.5, EchoTime: 0.08 })));
    files.set("sub-01/dwi/sub-01_dwi.bval", enc.encode("0 1000 1000\n"));
    files.set("sub-01/dwi/sub-01_dwi.bvec", enc.encode("0 1 0\n0 0 1\n0 0 0\n"));

    files.set("sub-01/eeg/sub-01_task-rest_eeg.edf", makeSyntheticEdfBytes(["Fp1", "Oz"], 100, 2));
    files.set(
      "sub-01/eeg/sub-01_task-rest_channels.tsv",
      enc.encode("name\ttype\tunits\tstatus\nFp1\tEEG\tuV\tgood\nOz\tEEG\tuV\tbad\n"),
    );
    files.set(
      "sub-01/eeg/sub-01_task-rest_events.tsv",
      enc.encode("onset\tduration\ttrial_type\n0.5\t0.2\tstim_A\n1.0\t0.2\tstim_B\n"),
    );
    files.set("sub-01/eeg/sub-01_task-rest_eeg.json", enc.encode(JSON.stringify({ SamplingFrequency: 100, PowerLineFrequency: 50 })));

    const niimathDesc: BridgeToolDescriptor = {
      id: "niimath",
      name: "niimath",
      description: "Smooth a NIfTI volume",
      "tool-version": "1.0.0",
      "schema-version": "0.5",
      "command-line": "niimath [INPUT] -s [SIGMA] [OUTPUT]",
      "container-image": { type: "neurodesk", image: "niimath_1.0.0" },
      inputs: [
        { id: "input", name: "Input", type: "File", "value-key": "[INPUT]" },
        { id: "sigma", name: "Sigma", type: "Number", "value-key": "[SIGMA]", optional: true },
        { id: "output", name: "Output", type: "File", "value-key": "[OUTPUT]", output: true },
      ],
      "output-files": [{ id: "out_vol", name: "Output", "path-template": "[OUTPUT]" }],
    };

    let lastRun: { id: string; values: Record<string, unknown> } | undefined;
    const mockBridge = {
      async stat(p: string) {
        const b = files.get(p);
        if (!b) return undefined;
        return { dir: false, size: b.byteLength, mtimeMs: 1000, readOnly: p.startsWith("ro_mount/") };
      },
      async read(p: string) {
        const b = files.get(p);
        if (!b) throw new Error(`ENOENT ${p}`);
        return b;
      },
      async readRange(p: string, off: number, len: number) {
        const b = files.get(p);
        if (!b) throw new Error(`ENOENT ${p}`);
        return b.subarray(off, off + len);
      },
      async write(p: string, data: Uint8Array) {
        files.set(p, new Uint8Array(data));
      },
      isReadOnly(p: string) {
        return p === "ro_mount" || p.startsWith("ro_mount/");
      },
      outputPathFor(p: string) {
        return { path: `derivatives/${p}`, redirected: p.startsWith("ro_mount/") };
      },
      async loadToolDescriptors() {
        return [niimathDesc];
      },
      buildToolArgv(_id: string, vals: Record<string, unknown>) {
        if (!vals.input || !vals.output) throw new Error("Missing required input/output");
        return ["niimath", String(vals.input), "-s", String(vals.sigma ?? 2), String(vals.output)];
      },
      resolveToolOutputs(_id: string, vals: Record<string, unknown>) {
        return [{ id: "out_vol", name: "Output", path: String(vals.output ?? "") }];
      },
      async runToolDescriptor(id: string, vals: Record<string, unknown>, onOut?: (t: string) => void) {
        lastRun = { id, values: vals };
        onOut?.("niimath smoothed ok\n");
        return {
          exitCode: 0,
          argv: ["niimath", String(vals.input), String(vals.output)],
          outputs: [String(vals.output)],
          resolvedOutputs: [{ id: "out_vol", name: "Output", path: String(vals.output) }],
          viaWasm: true,
        };
      },
    } as unknown as NeurodeskBridge;

    const tools = new Map(
      createNeurodeskAiTools({
        getBridge: () => mockBridge,
        executeCommand: async () => undefined,
      }).map((t) => [t.name, t.tool]),
    );

    // 1. NIfTI header + BIDS JSON + DWI sidecars
    const niiRes = (await tools.get("neurodesk_inspect_nifti_header")!.execute({
      path: "/data/sub-01/dwi/sub-01_dwi.nii.gz",
    })) as Record<string, unknown>;
    assert.equal(niiRes.success, true);
    assert.deepEqual(niiRes.dims, [8, 8, 6, 3]);
    assert.equal(niiRes.tr, 2.5);
    assert.equal(niiRes.coordinateSpace, "MNI-152");
    assert.equal((niiRes.bidsSidecar as Record<string, unknown>).EchoTime, 0.08);
    assert.equal((niiRes.dwi as Record<string, unknown>).b0Count, 1);
    assert.equal((niiRes.dwi as Record<string, unknown>).volumeCount, 3);
    const badNii = (await tools.get("neurodesk_inspect_nifti_header")!.execute({ path: "../secret.nii.gz" })) as Record<string, unknown>;
    assert.equal(badNii.success, false);

    // 2. EEG header + channels/events/json sidecars
    const eegRes = (await tools.get("neurodesk_inspect_eeg_header")!.execute({
      path: "sub-01/eeg/sub-01_task-rest_eeg.edf",
    })) as Record<string, unknown>;
    assert.equal(eegRes.success, true);
    assert.equal(eegRes.format, "EDF");
    assert.equal(eegRes.channelCount, 2);
    assert.equal(eegRes.sampleRateHz, 100);
    assert.deepEqual((eegRes.bidsChannels as { badChannels: string[] }).badChannels, ["Oz"]);
    assert.equal((eegRes.bidsEvents as { eventCount: number }).eventCount, 2);
    assert.equal((eegRes.bidsSidecar as Record<string, unknown>).PowerLineFrequency, 50);

    // 3. Create pipeline (needsApproval: true + validates descriptor & RO mounts)
    const pipeTool = tools.get("neurodesk_create_pipeline")!;
    assert.equal(pipeTool.needsApproval, true);
    const roPipe = (await pipeTool.execute({
      name: "ro_test",
      outputPath: "ro_mount/test.neurodesk-pipeline.json",
      steps: [{ descriptorId: "niimath", values: { input: "a.nii.gz", output: "b.nii.gz" } }],
    })) as Record<string, unknown>;
    assert.equal(roPipe.success, false);
    const okPipe = (await pipeTool.execute({
      name: "smooth_pipe",
      outputPath: "pipelines/smooth.neurodesk-pipeline.json",
      steps: [{ descriptorId: "niimath", values: { input: "sub-01/dwi/sub-01_dwi.nii.gz", sigma: 2, output: "derivatives/smooth.nii.gz" } }],
    })) as Record<string, unknown>;
    assert.equal(okPipe.success, true);
    assert.equal(okPipe.path, "/data/pipelines/smooth.neurodesk-pipeline.json");
    assert.ok(files.has("pipelines/smooth.neurodesk-pipeline.json"));

    // 4. Run Boutiques tool (needsApproval: true + blocks RO output + executes WASM fast path)
    const runTool = tools.get("neurodesk_run_boutiques_tool")!;
    assert.equal(runTool.needsApproval, true);
    const roRun = (await runTool.execute({
      descriptorId: "niimath",
      values: { input: "sub-01/dwi/sub-01_dwi.nii.gz", output: "ro_mount/out.nii.gz" },
    })) as Record<string, unknown>;
    assert.equal(roRun.success, false);
    const okRun = (await runTool.execute({
      descriptorId: "niimath",
      values: { input: "sub-01/dwi/sub-01_dwi.nii.gz", sigma: 2, output: "derivatives/out.nii.gz" },
    })) as Record<string, unknown>;
    assert.equal(okRun.success, true);
    assert.equal(okRun.viaWasm, true);
    assert.equal(lastRun?.id, "niimath");

    // 5. NIfTI xyzt_units temporal unit scaling (sec=8, msec=16, usec=24, unknown=0 omitted)
    assert.equal(extractNiftiTrSec(makeSyntheticNifti1Bytes({ nt: 4, tr: 2.5, xyztUnits: 2 | 8 }), 1, true, 4), 2.5);
    assert.equal(extractNiftiTrSec(makeSyntheticNifti1Bytes({ nt: 4, tr: 2000, xyztUnits: 2 | 16 }), 1, true, 4), 2.0);
    assert.equal(extractNiftiTrSec(makeSyntheticNifti1Bytes({ nt: 4, tr: 1_500_000, xyztUnits: 2 | 24 }), 1, true, 4), 1.5);
    assert.equal(extractNiftiTrSec(makeSyntheticNifti1Bytes({ nt: 4, tr: 2000, xyztUnits: 2 }), 1, true, 4), undefined);
  });

  it("blocks String-typed Boutiques outputs and dcm2niix implicit RO outputs, and forwards abortSignal to runToolDescriptor cancel()", async () => {
    const realNiimath = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/niimath.json"), "utf8"),
    ) as BridgeToolDescriptor;
    const realDcm2niix = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/dcm2niix.json"), "utf8"),
    ) as BridgeToolDescriptor;

    let cancelInvoked = false;
    const mockBridge = {
      async write() {},
      isReadOnly(p: string) {
        return p === "ro_mount" || p.startsWith("ro_mount/");
      },
      outputPathFor(p: string) {
        return { path: `derivatives/${p}`, redirected: p.startsWith("ro_mount/") };
      },
      async loadToolDescriptors() {
        return [realNiimath, realDcm2niix];
      },
      buildToolArgv(_id: string, _vals: Record<string, unknown>) {
        return ["tool"];
      },
      resolveToolOutputs(id: string, vals: Record<string, unknown>) {
        if (id === "niimath") {
          return [{ id: "result", name: "Result", path: String(vals.output ?? ""), kind: "nifti" }];
        }
        return vals.outdir
          ? [{ id: "outdir", name: "Output directory", path: String(vals.outdir), kind: "dir" }]
          : [];
      },
      async runToolDescriptor(
        _id: string,
        _vals: Record<string, unknown>,
        _onOut?: (t: string) => void,
        registerCancel?: (fn: () => void) => void,
      ) {
        return await new Promise((resolve) => {
          registerCancel?.(() => {
            cancelInvoked = true;
            resolve({ exitCode: 130, argv: ["niimath"], outputs: [], resolvedOutputs: [], viaWasm: true });
          });
        });
      },
    } as unknown as NeurodeskBridge;

    const tools = new Map(
      createNeurodeskAiTools({
        getBridge: () => mockBridge,
        executeCommand: async () => undefined,
      }).map((t) => [t.name, t.tool]),
    );

    const pipeTool = tools.get("neurodesk_create_pipeline")!;
    const runTool = tools.get("neurodesk_run_boutiques_tool")!;

    // Real niimath.json has output: { type: "String", output: true } — MUST reject RO mount & traversal!
    const roNiimathPipe = (await pipeTool.execute({
      name: "bad_ro",
      steps: [{ descriptorId: "niimath", values: { input: "ro_mount/t1.nii.gz", operations: "-s 2", output: "ro_mount/out.nii.gz" } }],
    })) as Record<string, unknown>;
    assert.equal(roNiimathPipe.success, false);
    assert.match(String(roNiimathPipe.error), /read-only/i);

    const traversalNiimathPipe = (await pipeTool.execute({
      name: "bad_trav",
      steps: [{ descriptorId: "niimath", values: { input: "t1.nii.gz", operations: "-s 2", output: "../escape.nii.gz" } }],
    })) as Record<string, unknown>;
    assert.equal(traversalNiimathPipe.success, false);

    // Real dcm2niix.json with omitted outdir writes beside RO input — MUST reject in both tools!
    const roDcmRun = (await runTool.execute({
      descriptorId: "dcm2niix",
      values: { input: "ro_mount/dicoms" },
    })) as Record<string, unknown>;
    assert.equal(roDcmRun.success, false);
    assert.match(String(roDcmRun.error), /outdir/i);

    const roDcmPipe = (await pipeTool.execute({
      name: "bad_dcm",
      steps: [{ descriptorId: "dcm2niix", values: { input: "ro_mount/dicoms" } }],
    })) as Record<string, unknown>;
    assert.equal(roDcmPipe.success, false);

    // AbortSignal forwarded to registerCancel
    const ac = new AbortController();
    const runPromise = runTool.execute(
      {
        descriptorId: "niimath",
        values: { input: "t1.nii.gz", operations: "-s 2", output: "derivatives/out.nii.gz" },
      },
      { abortSignal: ac.signal },
    ) as Promise<Record<string, unknown>>;
    setTimeout(() => ac.abort(), 10);
    const cancelledRes = await runPromise;
    assert.equal(cancelInvoked, true);
    assert.equal(cancelledRes.success, false);
    assert.equal(cancelledRes.cancelled, true);

    // 2-step bound pipeline validation via compilePipelineSteps (real niimath + fsl-flirt descriptors!)
    const realFlirt = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/fsl-flirt.json"), "utf8"),
    ) as Descriptor;
    const realDescs = [realNiimath as unknown as Descriptor, realFlirt];
    const descById = new Map(realDescs.map((d) => [d.id ?? d.name, d]));
    const boundWritten = new Map<string, Uint8Array>();
    const boundBridge = {
      async write(p: string, data: Uint8Array) {
        boundWritten.set(p, data);
      },
      isReadOnly(p: string) {
        return p === "ro_mount" || p.startsWith("ro_mount/");
      },
      outputPathFor(p: string) {
        return { path: `derivatives/${p}`, redirected: p.startsWith("ro_mount/") };
      },
      async loadToolDescriptors() {
        return realDescs as unknown as BridgeToolDescriptor[];
      },
      buildToolArgv(id: string, vals: Record<string, unknown>) {
        return buildArgv(descById.get(id)!, vals as never);
      },
      resolveToolOutputs(id: string, vals: Record<string, unknown>) {
        return resolveOutputs(descById.get(id)!, vals as never);
      },
    } as unknown as NeurodeskBridge;
    const boundPipeTool = createNeurodeskAiTools({
      getBridge: () => boundBridge,
      executeCommand: async () => undefined,
    }).find((t) => t.name === "neurodesk_create_pipeline")!.tool;

    // Missing required `reference` on bound FLIRT step MUST fail!
    const badBound = (await boundPipeTool.execute({
      name: "missing_ref",
      steps: [
        {
          stepId: "s1",
          descriptorId: "niimath",
          values: { input: "t1.nii.gz", operations: "-s 2", output: "derivatives/smooth.nii.gz" },
        },
        {
          stepId: "s2",
          descriptorId: "fsl-flirt",
          values: { output: "derivatives/reg.nii.gz" },
          bindings: { input: { fromStepId: "s1", outputId: "result" } },
        },
      ],
    })) as Record<string, unknown>;
    assert.equal(badBound.success, false);
    assert.equal(boundWritten.size, 0);

    // Providing required `reference` passes full bound compilation & saves!
    const okBound = (await boundPipeTool.execute({
      name: "valid_reg",
      steps: [
        {
          stepId: "s1",
          descriptorId: "niimath",
          values: { input: "t1.nii.gz", operations: "-s 2", output: "derivatives/smooth.nii.gz" },
        },
        {
          stepId: "s2",
          descriptorId: "fsl-flirt",
          values: { reference: "mni152.nii.gz", output: "derivatives/reg.nii.gz" },
          bindings: { input: { fromStepId: "s1", outputId: "result" } },
        },
      ],
    })) as Record<string, unknown>;
    assert.equal(okBound.success, true);
    assert.equal(boundWritten.size, 1);

    // Non-canonical list binding key `inputs[00]` MUST be rejected (cannot be silently dropped by compiler)
    const realMerge = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "src/tools/fsl-fslmerge.json"), "utf8"),
    ) as Descriptor;
    const mergeDescs = [realNiimath as unknown as Descriptor, realMerge];
    const mergeById = new Map(mergeDescs.map((d) => [d.id ?? d.name, d]));
    const mergeBridge = {
      ...boundBridge,
      async loadToolDescriptors() {
        return mergeDescs as unknown as BridgeToolDescriptor[];
      },
      buildToolArgv(id: string, vals: Record<string, unknown>) {
        return buildArgv(mergeById.get(id)!, vals as never);
      },
      resolveToolOutputs(id: string, vals: Record<string, unknown>) {
        return resolveOutputs(mergeById.get(id)!, vals as never);
      },
    } as unknown as NeurodeskBridge;
    const mergePipeTool = createNeurodeskAiTools({
      getBridge: () => mergeBridge,
      executeCommand: async () => undefined,
    }).find((t) => t.name === "neurodesk_create_pipeline")!.tool;
    const badListKey = (await mergePipeTool.execute({
      name: "bad_list_slot",
      steps: [
        {
          stepId: "s1",
          descriptorId: "niimath",
          values: { input: "t1.nii.gz", operations: "-s 2", output: "derivatives/a.nii.gz" },
        },
        {
          stepId: "s2",
          descriptorId: "fsl-fslmerge",
          values: { axis: "-t", output: "derivatives/merged.nii.gz", inputs: ["", "b.nii.gz"] },
          bindings: { "inputs[00]": { fromStepId: "s1", outputId: "result" } },
        },
      ],
    })) as Record<string, unknown>;
    assert.equal(badListKey.success, false);
    assert.match(String(badListKey.error), /canonical index/i);

    // Direct compilePipelineSteps call MUST also report an error for `inputs[00]` (never silently drop it!)
    const directCompile = compilePipelineSteps(
      [
        {
          stepId: "s1",
          descriptorId: "niimath",
          values: { input: "t1.nii.gz", operations: "-s 2", output: "derivatives/a.nii.gz" },
          bindings: {},
          status: "idle",
        },
        {
          stepId: "s2",
          descriptorId: "fsl-fslmerge",
          values: { axis: "-t", output: "derivatives/merged.nii.gz", inputs: ["x.nii.gz", "y.nii.gz"] },
          bindings: { "inputs[00]": { fromStepId: "s1", outputId: "result" } },
          status: "idle",
        },
      ],
      new Map(mergeDescs.map((d) => [d.id ?? d.name, d as unknown as BridgeToolDescriptor])),
      mergeDescs[0] as unknown as BridgeToolDescriptor,
      {
        buildToolArgv: (id, vals) => buildArgv(mergeById.get(id)!, vals as never),
        resolveToolOutputs: (id, vals) => resolveOutputs(mergeById.get(id)!, vals as never),
      },
    );
    assert.ok(
      directCompile.compiled[1].errors.some((e) => /canonical index/i.test(e)),
      `Expected compilePipelineSteps to reject inputs[00], got: ${JSON.stringify(directCompile.compiled[1].errors)}`,
    );
  });

  it("registers Tutorial 12 (12 total) and its Python cells run cleanly in CPython", async () => {
    assert.equal(TUTORIALS.length, 12);
    const t12 = TUTORIALS.find((t) => t.id === "ai-assisted-neuroimaging");
    assert.ok(t12, "Tutorial 12 missing from TUTORIALS");
    assert.equal(t12.filename, "12_ai_assisted_neuroimaging.ipynb");

    const ws = new Workspace(new LocalMemoryFs());
    const installedPath = await installTutorialNotebook(ws, "ai-assisted-neuroimaging");
    assert.equal(installedPath, "tutorials/12_ai_assisted_neuroimaging.ipynb");

    const nb = tutorialNotebook("ai-assisted-neuroimaging");
    const codeCells = nb.cells
      .filter((c) => c.cell_type === "code")
      .map((c) => (Array.isArray(c.source) ? c.source.join("") : String(c.source)));
    assert.ok(codeCells.length >= 2);

    const scratch = mkdtempSync(path.join(tmpdir(), "neurodesk-tut12-"));
    try {
      const script = codeCells
        .join("\n\n")
        .replaceAll('workspace_root = "/drive" if os.path.isdir("/drive") else "/data"', `workspace_root = ${JSON.stringify(scratch)}`);
      const scriptFile = path.join(scratch, "run_tut12.py");
      writeFileSync(scriptFile, script, "utf8");
      // Run with `-S -I` (isolated stdlib-only mode, no site/dist-packages) so bare CI runners without numpy always pass!
      const stdout = execFileSync("python3", ["-S", "-I", scriptFile], { encoding: "utf8", timeout: 15_000 });
      assert.match(stdout, /TUTORIAL12_DEMO_DATA_READY/);
      assert.match(stdout, /TUTORIAL12_ARTIFACTS_READY/);

      // Validate the generated .neurodesk-pipeline.json against the REAL niimath Boutiques descriptor
      const realNiimath = JSON.parse(
        readFileSync(path.join(REPO_ROOT, "src/tools/niimath.json"), "utf8"),
      ) as BridgeToolDescriptor;
      const pipeRaw = readFileSync(path.join(scratch, "ai_demo_bids/ai_demo_smooth.neurodesk-pipeline.json"), "utf8");
      const validated = parseAndValidatePipelineDraft(pipeRaw, new Map([["niimath", realNiimath]]));
      assert.equal(validated.steps.length, 1);
      assert.equal(validated.steps[0].values.operations, "-s 2");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("Wave AC Track 2 — containers.html instant first-paint shell", () => {
  it("keeps src/app/main.ts free of static imports of heavy runtime and storage modules", () => {
    const src = readFileSync(path.join(REPO_ROOT, "src/app/main.ts"), "utf8");
    assert.match(src, /import\("\.\/containers-boot\.ts"\)/);
    assert.doesNotMatch(src, /import\s+\{[^}]*\}\s+from\s+["']\.\/(explorer|tabs|storage-panel|tool-panel|shell-controller|display-controller)/);
    assert.doesNotMatch(src, /from\s+["']\.\.\/storage\/(opfs|local-mounts)/);
  });
});

describe("Wave AC Track 3 — Full Desktop /data mount runtime adapter", () => {
  it("mounts/unmounts folders at /data/<name>, creates mountpoints, and rejects invalid names or aborted sessions", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    const mounted: Array<{ path: string; readOnly?: boolean; unmounted: boolean }> = [];
    const fakeVm = {
      async mount(mountPath: string, _fs: unknown, opts?: { readOnly?: boolean }) {
        const rec = { path: mountPath, readOnly: opts?.readOnly, unmounted: false };
        mounted.push(rec);
        return {
          async unmount() {
            rec.unmounted = true;
          },
        };
      },
    };
    const ac = new AbortController();
    const rt = createDesktopMountableRuntime(fakeVm, ws, ac.signal);

    await assert.rejects(() => rt.mountFolder("../escape", {} as never), /Invalid folder name/);
    await assert.rejects(() => rt.mountFolder("a/b", {} as never), /Invalid folder name/);

    await rt.mountFolder("bids_study", {} as never, { readOnly: true });
    assert.equal(ws.memory.exists("/bids_study"), true);
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0].path, "/data/bids_study");
    assert.equal(mounted[0].readOnly, true);

    // Re-mounting same name unmounts prior handle first
    await rt.mountFolder("bids_study", {} as never, { readOnly: false });
    assert.equal(mounted[0].unmounted, true);
    assert.equal(mounted[1].readOnly, false);

    await rt.unmountFolder("bids_study");
    assert.equal(mounted[1].unmounted, true);

    // Failed guest unmount (e.g. EBUSY) must retain the handle so retry still unmounts it
    let busyOnce = true;
    let retryUnmounted = false;
    const busyVm = {
      async mount(mountPath: string) {
        return {
          async unmount() {
            if (busyOnce) {
              busyOnce = false;
              throw new Error(`EBUSY: ${mountPath} is busy`);
            }
            retryUnmounted = true;
          },
        };
      },
    };
    const rtBusy = createDesktopMountableRuntime(busyVm, ws, ac.signal);
    await rtBusy.mountFolder("busy_study", {} as never, { readOnly: true });
    await assert.rejects(() => rtBusy.unmountFolder("busy_study"), /EBUSY/);
    assert.equal(retryUnmounted, false);
    await rtBusy.unmountFolder("busy_study");
    assert.equal(retryUnmounted, true);

    ac.abort();
    await assert.rejects(() => rt.mountFolder("after_stop", {} as never), /stopped/);
  });
});

describe("Wave AC Track 4 — .neurodesk-session.zip bundles & NiiVue surface/tract upgrades", () => {
  it("round-trips ZIP (STORE + DEFLATE), verifies CRC-32, and rejects traversal/symlinks/corruption/caps", async () => {
    const small = new TextEncoder().encode("hello");
    const big = new TextEncoder().encode("Neurodesk reproducible session payload! ".repeat(200));
    const zip = await encodeZip([
      { path: "a.txt", bytes: small },
      { path: "sub/big.json", bytes: big },
    ]);
    const decoded = await decodeZip(zip);
    assert.equal(decoded.length, 2);
    assert.equal(decoded[0].path, "a.txt");
    assert.deepEqual(decoded[0].bytes, small);
    assert.equal(decoded[1].path, "sub/big.json");
    assert.deepEqual(decoded[1].bytes, big);
    assert.equal(decoded[1].crc32, crc32(big));

    // Bit-flip payload -> CRC-32 mismatch
    const corrupted = zip.slice();
    corrupted[36] ^= 0xff;
    await assert.rejects(() => decodeZip(corrupted), /CRC-32|Corrupt|Decompression/i);

    // Enforce size cap
    await assert.rejects(() => decodeZip(zip, { maxEntryBytes: 100 }), /exceeds 100 byte/);

    // Reject path traversal & absolute paths
    assert.throws(() => sanitizeSessionEntryPath("../evil.ipynb"), /Unsafe|traversal/i);
    assert.throws(() => sanitizeSessionEntryPath("/etc/passwd"), /Unsafe/);
    assert.throws(() => sanitizeSessionEntryPath("a\\b.ipynb"), /Unsafe/);

    // Reject Unix symlink in Central Directory
    const symZip = (await encodeZip([{ path: "link.ipynb", bytes: small }])).slice();
    const dv = new DataView(symZip.buffer);
    // Find Central Directory header signature 0x02014b50 and set Unix mode to 0120777 (symlink)
    let cdPos = -1;
    for (let i = 0; i <= symZip.byteLength - 46; i++) {
      if (dv.getUint32(i, true) === 0x02014b50) {
        cdPos = i;
        break;
      }
    }
    assert.ok(cdPos >= 0);
    dv.setUint32(cdPos + 38, 0o120777 << 16, true);
    await assert.rejects(() => decodeZip(symZip), /Symbolic link/);
  });

  it("exports, previews conflicts/blocked mounts, verifies SHA-256, and imports session bundles", async () => {
    const nbJson = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { neurodesk: { build: "fsl_arm64_6.0.7_20250101" } },
      cells: [],
    });
    const pipeJson = JSON.stringify({
      schemaVersion: 1,
      name: "demo",
      steps: [{ stepId: "s1", descriptorId: "niimath", values: {}, bindings: {} }],
    });
    const bmJson = JSON.stringify({ schemaVersion: 1, volumes: [{ path: "mni152.nii.gz" }] });

    const { ws: srcWs } = makeMemorySessionWorkspace(
      {
        "analysis.ipynb": nbJson,
        "demo.neurodesk-pipeline.json": pipeJson,
        "scene.niivue.json": bmJson,
        "qc_ratings.tsv": "subject\tstatus\nsub-01\tpass\n",
        ".git/config": "[core]\n",
        "mounted_host/ignored.ipynb": nbJson,
        "large_volume.nii.gz": new Uint8Array([1, 2, 3, 4]),
      },
      ["mounted_host"],
    );

    assert.equal(classifySessionArtifact(".git/config"), undefined);
    assert.equal(classifySessionArtifact("analysis.ipynb"), "notebook");

    const { zipBytes, manifest, filename } = await exportSessionBundleZip(srcWs, { sourceView: "jupyter" });
    assert.match(filename, /\.neurodesk-session\.zip$/);
    assert.equal(manifest.files.length, 4);
    assert.ok(manifest.pinnedContainers.some((p) => p.container === "fsl_arm64_6.0.7_20250101"));

    // Import into destination with one existing conflict and one blocked mounted root
    const { ws: dstWs, store: dstStore } = makeMemorySessionWorkspace(
      { "analysis.ipynb": '{"old":true}' },
      ["blocked_mount"],
    );
    const { preview } = await previewSessionBundleImport(dstWs, zipBytes);
    assert.deepEqual(preview.conflicts, ["analysis.ipynb"]);
    assert.equal(preview.entries.length, 4);

    // Skip policy preserves existing conflict
    const skipRes = await importSessionBundleZip(dstWs, zipBytes, { conflictPolicy: "skip" });
    assert.deepEqual(skipRes.skipped, ["analysis.ipynb"]);
    assert.equal(new TextDecoder().decode(dstStore.get("analysis.ipynb")!), '{"old":true}');
    assert.ok(dstStore.has("demo.neurodesk-pipeline.json"));

    // Rename policy writes non-conflicting copy
    const renameRes = await importSessionBundleZip(dstWs, zipBytes, { conflictPolicy: "rename" });
    assert.ok(renameRes.renamed.some((r) => r.from === "analysis.ipynb" && r.to === "analysis-imported-1.ipynb"));

    // Overwrite policy replaces conflict
    const ovRes = await importSessionBundleZip(dstWs, zipBytes, { conflictPolicy: "overwrite" });
    assert.ok(ovRes.written.includes("analysis.ipynb"));
    assert.equal(new TextDecoder().decode(dstStore.get("analysis.ipynb")!), nbJson);

    // Manifest size mismatch AND same-length SHA-256 tamper detection
    const entries = await decodeZip(zipBytes);
    const sizeTampered = await encodeZip(
      entries.map((e) =>
        e.path === "qc_ratings.tsv"
          ? { path: e.path, bytes: new TextEncoder().encode("tampered!") }
          : { path: e.path, bytes: e.bytes },
      ),
    );
    assert.ok(entries.some((e) => e.path === SESSION_MANIFEST_FILENAME));
    await assert.rejects(() => previewSessionBundleImport(dstWs, sizeTampered), /Size mismatch/);

    const hashTampered = await encodeZip(
      entries.map((e) => {
        if (e.path !== "qc_ratings.tsv") return { path: e.path, bytes: e.bytes };
        const mutated = e.bytes.slice();
        mutated[0] ^= 0x01;
        return { path: e.path, bytes: mutated };
      }),
    );
    await assert.rejects(() => previewSessionBundleImport(dstWs, hashTampered), /SHA-256 digest mismatch/);

    // Mandatory manifest enforcement: missing manifest & unlisted files rejected
    const noManifest = await encodeZip([{ path: "analysis.ipynb", bytes: new TextEncoder().encode(nbJson) }]);
    await assert.rejects(() => previewSessionBundleImport(dstWs, noManifest), /missing required "neurodesk-session\.json"/i);

    const unlisted = await encodeZip([
      ...entries.map((e) => ({ path: e.path, bytes: e.bytes })),
      { path: "sneaky.ipynb", bytes: new TextEncoder().encode(nbJson) },
    ]);
    await assert.rejects(() => previewSessionBundleImport(dstWs, unlisted), /unlisted file|not declared in neurodesk-session\.json/i);

    // Real Workspace host-folder boundary: export skips mounted host folder AND import blocks writes into RW mounts!
    const realWs = new Workspace(new LocalMemoryFs());
    await realWs.write("local.ipynb", new TextEncoder().encode(nbJson));
    const hostFs = new LocalMemoryFs();
    hostFs.writeFile("/host.ipynb", new TextEncoder().encode(nbJson));
    hostFs.writeFile("/ignored_volume.nii.gz", new Uint8Array([1, 2, 3]));
    realWs.memory.mkdirp("/rw_host");
    realWs.folders.set("rw_host", hostFs);
    assert.equal(realWs.mountedRootFor("rw_host/host.ipynb"), "rw_host");
    assert.equal(realWs.mountedRootFor("local.ipynb"), undefined);

    // Atomic capped memory read enforces mount exclusion & byte limit synchronously
    assert.equal(realWs.readMemoryFileCapped("rw_host/host.ipynb", 1024).status, "mounted");
    assert.equal(realWs.readMemoryFileCapped("local.ipynb", 4).status, "too-large");
    assert.equal(realWs.readMemoryFileCapped("local.ipynb", 1024 * 1024).status, "ok");

    const realExp = await exportSessionBundleZip(realWs, { sourceView: "containers" });
    assert.deepEqual(realExp.manifest.files.map((f) => f.path), ["local.ipynb"]);
    // Non-session files (like .nii.gz) in mounted folders must NOT inflate skippedCount
    assert.equal(realExp.skippedCount, 1);

    // Same-size delete+recreate replacement with identical mtimeMs & version=1 (only `ino` changes!) MUST abort!
    const inoWs = new Workspace(new LocalMemoryFs());
    await inoWs.write("analysis.ipynb", new TextEncoder().encode('{"v":1}'));
    const origStat = await inoWs.stat("analysis.ipynb");
    const inoPrev = await previewSessionBundleImport(inoWs, zipBytes);
    await inoWs.remove("analysis.ipynb");
    await inoWs.write("analysis.ipynb", new TextEncoder().encode('{"v":2}'));
    inoWs.memory.setattr("/analysis.ipynb", { mtimeMs: origStat.mtimeMs });
    // Now size, type, mtimeMs, and version (after setattr bump or even reset) — verify inode mismatch is caught!
    const replStat = await inoWs.stat("analysis.ipynb");
    assert.notEqual(String(replStat.ino), String(origStat.ino));
    await assert.rejects(
      () =>
        importSessionBundleZip(inoWs, zipBytes, {
          conflictPolicy: "overwrite",
          expectedPreview: inoPrev.preview,
        }),
      /modified after preview/i,
    );
    assert.equal(new TextDecoder().decode(await inoWs.read("analysis.ipynb")), '{"v":2}');
    assert.equal(await inoWs.exists("demo.neurodesk-pipeline.json"), false);

    // Direct synchronous commit-time inode check (same type, size, mtimeMs, version=1, different ino!)
    const inoDirectWs = new Workspace(new LocalMemoryFs());
    await inoDirectWs.write("analysis.ipynb", new TextEncoder().encode('{"v":1}'));
    const st1 = await inoDirectWs.stat("analysis.ipynb");
    await inoDirectWs.remove("analysis.ipynb");
    await inoDirectWs.write("analysis.ipynb", new TextEncoder().encode('{"v":2}'));
    const st2 = await inoDirectWs.stat("analysis.ipynb");
    assert.equal(st1.version, st2.version);
    assert.notEqual(String(st1.ino), String(st2.ino));
    assert.throws(
      () =>
        inoDirectWs.commitStagedMemoryFiles(
          new Map([
            ["demo.neurodesk-pipeline.json", new TextEncoder().encode("{}")],
            ["analysis.ipynb", new TextEncoder().encode('{"v":9}')],
          ]),
          new Map([
            [
              "analysis.ipynb",
              {
                existed: true,
                type: st1.type,
                size: st1.size,
                mtimeMs: st2.mtimeMs,
                version: st1.version,
                ino: String(st1.ino),
              },
            ],
          ]),
        ),
      /modified after preview/i,
    );
    assert.equal(await inoDirectWs.exists("demo.neurodesk-pipeline.json"), false);

    // Jupyter bridge adapter: commit-time rename-destination race & mounted skippedCount parity
    const jupBackingWs = new Workspace(new LocalMemoryFs());
    const jupHostFs = new LocalMemoryFs();
    jupHostFs.writeFile("/host.ipynb", new TextEncoder().encode(nbJson));
    jupHostFs.writeFile("/ignored_volume.nii.gz", new Uint8Array([1, 2, 3]));
    jupBackingWs.memory.mkdirp("/rw_host");
    jupBackingWs.folders.set("rw_host", jupHostFs);
    await jupBackingWs.write("local.ipynb", new TextEncoder().encode(nbJson));
    const jupBridgeSlice = createWorkspaceBridge({
      workspace: jupBackingWs,
      dirMtimes: new DirMtimeCache(),
      localMounts: {
        capability: "fsa",
        list: () => [{ name: "rw_host", label: "rw_host", kind: "fsa", access: "readwrite", canUpgrade: false, mountId: 1 }],
        entries: () => [],
        restore: async () => [],
        mount: async () => undefined,
        reconnect: async () => { throw new Error("unused"); },
        forget: async () => {},
        allowWrites: async () => { throw new Error("unused"); },
        unmount: async () => {},
        onChange: () => () => {},
      } as never,
    });
    const jupSessionWs = createBridgeSessionWorkspace(jupBridgeSlice as unknown as NeurodeskBridge);

    // Parity: Jupyter export skips mounted files AND counts only session artifacts (skippedCount === 1)
    const jupExp = await exportSessionBundleZip(jupSessionWs, { sourceView: "jupyter" });
    assert.deepEqual(jupExp.manifest.files.map((f) => f.path), ["local.ipynb"]);
    assert.equal(jupExp.skippedCount, 1);

    // Large mount + large local raw-file crowding + depth-3 mount boundary:
    // - 2,050 local raw .nii.gz files in `aa_local_raw/` (sorting BEFORE both mount and local notebook)
    // - 2,100 mounted .nii.gz files in `mm_bids_mount/` + `zzz_shallow_mount.ipynb` (sorts AFTER vol_*.nii.gz)
    //   + `d1/d2/boundary_ok.ipynb` (depth 3 = allowed) + `d1/d2/d3/too_deep.ipynb` (depth 4 = excluded)
    // - 1 local `zz_projects/analysis.ipynb`
    // Jupyter MUST export `["zz_projects/analysis.ipynb"]` with `skippedCount === 2` and `truncated === false`!
    const crowdWs = new Workspace(new LocalMemoryFs());
    crowdWs.memory.mkdirp("/aa_local_raw");
    for (let i = 0; i < 2050; i++) {
      crowdWs.memory.writeFile(`/aa_local_raw/raw_${String(i).padStart(4, "0")}.nii.gz`, new Uint8Array([1]));
    }
    const crowdHost = new LocalMemoryFs();
    for (let i = 0; i < 2100; i++) {
      crowdHost.writeFile(`/vol_${String(i).padStart(4, "0")}.nii.gz`, new Uint8Array([1]));
    }
    crowdHost.writeFile("/zzz_shallow_mount.ipynb", new TextEncoder().encode(nbJson));
    crowdHost.mkdirp("/d1/d2/d3");
    crowdHost.writeFile("/d1/d2/boundary_ok.ipynb", new TextEncoder().encode(nbJson));
    crowdHost.writeFile("/d1/d2/d3/too_deep.ipynb", new TextEncoder().encode(nbJson));
    crowdWs.memory.mkdirp("/mm_bids_mount");
    crowdWs.folders.set("mm_bids_mount", crowdHost);
    crowdWs.memory.mkdirp("/zz_projects");
    await crowdWs.write("zz_projects/analysis.ipynb", new TextEncoder().encode(nbJson));
    const crowdBridge = createWorkspaceBridge({
      workspace: crowdWs,
      dirMtimes: new DirMtimeCache(),
      localMounts: {
        capability: "fsa",
        list: () => [{ name: "mm_bids_mount", label: "mm_bids_mount", kind: "fsa", access: "read", canUpgrade: false, mountId: 2 }],
        entries: () => [],
        restore: async () => [],
        mount: async () => undefined,
        reconnect: async () => { throw new Error("unused"); },
        forget: async () => {},
        allowWrites: async () => { throw new Error("unused"); },
        unmount: async () => {},
        onChange: () => () => {},
      } as never,
    });
    const crowdSessionWs = createBridgeSessionWorkspace(crowdBridge as unknown as NeurodeskBridge);
    const crowdExp = await exportSessionBundleZip(crowdSessionWs, { sourceView: "jupyter" });
    assert.deepEqual(crowdExp.manifest.files.map((f) => f.path), ["zz_projects/analysis.ipynb"]);
    assert.equal(crowdExp.skippedCount, 2);
    assert.equal(crowdExp.truncated, false);

    // Upfront mount seeding: even when >2,000 real local `.ipynb` artifacts hit LOCAL_ARTIFACT_LIMIT
    // BEFORE walkLocal reaches `zz_mount`, upfront seeding still discovers the mount and counts its skipped artifact!
    const seedWs = new Workspace(new LocalMemoryFs());
    seedWs.memory.mkdirp("/aa_many_nbs");
    const tinyNbBytes = new TextEncoder().encode('{"cells":[]}');
    for (let i = 0; i < 2005; i++) {
      seedWs.memory.writeFile(`/aa_many_nbs/nb_${String(i).padStart(4, "0")}.ipynb`, tinyNbBytes);
    }
    const seedHost = new LocalMemoryFs();
    seedHost.writeFile("/mounted_nb.ipynb", tinyNbBytes);
    seedWs.memory.mkdirp("/zz_mount");
    seedWs.folders.set("zz_mount", seedHost);
    const seedBridge = createWorkspaceBridge({
      workspace: seedWs,
      dirMtimes: new DirMtimeCache(),
      localMounts: {
        capability: "fsa",
        list: () => [{ name: "zz_mount", label: "zz_mount", kind: "fsa", access: "read", canUpgrade: false, mountId: 3 }],
        entries: () => [],
        restore: async () => [],
        mount: async () => undefined,
        reconnect: async () => { throw new Error("unused"); },
        forget: async () => {},
        allowWrites: async () => { throw new Error("unused"); },
        unmount: async () => {},
        onChange: () => () => {},
      } as never,
    });
    const seedFound = await createBridgeSessionWorkspace(seedBridge as unknown as NeurodeskBridge).find(/./);
    assert.ok(seedFound.includes("zz_mount/mounted_nb.ipynb"), "Expected upfront mount seeding to find mount past 2,000 local artifacts");

    // Pure inode-only replacement (identical type, size, mtimeMs, AND version=1) through the REAL Jupyter bridge!
    const realNow = Date.now;
    const frozenMs = 1_770_000_000_000;
    try {
      Date.now = () => frozenMs;
      const inoJupBacking = new Workspace(new LocalMemoryFs());
      const inoJupBridge = createWorkspaceBridge({
        workspace: inoJupBacking,
        dirMtimes: new DirMtimeCache(),
        localMounts: {
          capability: "none",
          list: () => [],
          entries: () => [],
          restore: async () => [],
          mount: async () => undefined,
          reconnect: async () => { throw new Error("unused"); },
          forget: async () => {},
          allowWrites: async () => { throw new Error("unused"); },
          unmount: async () => {},
          onChange: () => () => {},
        } as never,
      });
      const inoJupWs = createBridgeSessionWorkspace(inoJupBridge as unknown as NeurodeskBridge);
      await inoJupBacking.write("analysis.ipynb", new TextEncoder().encode('{"v":1}'));
      const bSt1 = await inoJupBridge.stat("analysis.ipynb");
      const bPrev = await previewSessionBundleImport(inoJupWs, zipBytes);

      // (a) Preview-time inode check: replace with same size, same frozen mtimeMs, same version=1 -> caught BEFORE commit!
      await inoJupBacking.remove("analysis.ipynb");
      await inoJupBacking.write("analysis.ipynb", new TextEncoder().encode('{"v":2}'));
      const bSt2 = await inoJupBridge.stat("analysis.ipynb");
      assert.equal(bSt1.size, bSt2.size);
      assert.equal(bSt1.mtimeMs, bSt2.mtimeMs);
      assert.equal(bSt1.version, bSt2.version);
      assert.notEqual(bSt1.ino, bSt2.ino);
      let bridgeCommitCalls = 0;
      const spyPreviewWs: SessionBundleWorkspaceLike = {
        ...inoJupWs,
        commitStagedMemoryFiles(files, pre) {
          bridgeCommitCalls++;
          return inoJupWs.commitStagedMemoryFiles!(files, pre);
        },
      };
      await assert.rejects(
        () => importSessionBundleZip(spyPreviewWs, zipBytes, { conflictPolicy: "overwrite", expectedPreview: bPrev.preview }),
        /modified after preview/i,
      );
      assert.equal(bridgeCommitCalls, 0, "Expected assertPreviewStillValid to reject inode mismatch before commit");

      // (b) Commit-time inode race through the REAL Jupyter bridge: replace AFTER re-preview, immediately before bridge commit!
      const bPrev2 = await previewSessionBundleImport(inoJupWs, zipBytes);
      let inoRaceInjected = false;
      const inoRaceWs: SessionBundleWorkspaceLike = {
        ...inoJupWs,
        async commitStagedMemoryFiles(files, pre) {
          if (!inoRaceInjected) {
            inoRaceInjected = true;
            await inoJupBacking.remove("analysis.ipynb");
            await inoJupBacking.write("analysis.ipynb", new TextEncoder().encode('{"v":3}'));
          }
          return inoJupWs.commitStagedMemoryFiles!(files, pre);
        },
      };
      await assert.rejects(
        () => importSessionBundleZip(inoRaceWs, zipBytes, { conflictPolicy: "overwrite", expectedPreview: bPrev2.preview }),
        /modified after preview/i,
      );
      assert.equal(inoRaceInjected, true);
      assert.equal(await inoJupBacking.exists("demo.neurodesk-pipeline.json"), false);
      assert.equal(new TextDecoder().decode(await inoJupBacking.read("analysis.ipynb")), '{"v":3}');
    } finally {
      Date.now = realNow;
    }

    // Commit-time race: create `analysis-imported-1.ipynb` AFTER preflight, right before bridge commit!
    await jupBackingWs.write("analysis.ipynb", new TextEncoder().encode('{"v":1}'));
    const origBridgeCommit = jupSessionWs.commitStagedMemoryFiles!;
    let raceInjected = false;
    const racingJupWs: SessionBundleWorkspaceLike = {
      ...jupSessionWs,
      async commitStagedMemoryFiles(files, pre) {
        if (!raceInjected) {
          raceInjected = true;
          await jupBackingWs.write("analysis-imported-1.ipynb", new TextEncoder().encode('{"raced":true}'));
        }
        return origBridgeCommit(files, pre);
      },
    };
    await assert.rejects(
      () => importSessionBundleZip(racingJupWs, zipBytes, { conflictPolicy: "rename" }),
      /file created/i,
    );
    assert.equal(raceInjected, true);
    assert.equal(await jupBackingWs.exists("demo.neurodesk-pipeline.json"), false);
    assert.equal(new TextDecoder().decode(await jupBackingWs.read("analysis-imported-1.ipynb")), '{"raced":true}');

    const hostWriteAttempt = await exportSessionBundleZip(
      makeMemorySessionWorkspace({ "rw_host/pwn.ipynb": nbJson }).ws,
      { sourceView: "containers" },
    );
    const blockedPrev = await previewSessionBundleImport(realWs, hostWriteAttempt.zipBytes);
    assert.deepEqual(blockedPrev.preview.blocked, ["rw_host/pwn.ipynb"]);
    const blockedImp = await importSessionBundleZip(realWs, hostWriteAttempt.zipBytes, {
      conflictPolicy: "overwrite",
      expectedPreview: blockedPrev.preview,
    });
    assert.deepEqual(blockedImp.blocked, ["rw_host/pwn.ipynb"]);
    assert.equal(hostFs.exists("/pwn.ipynb"), false);

    // TOCTOU expectedPreview drift aborts before writing anything
    const { ws: toctouWs, store: toctouStore } = makeMemorySessionWorkspace({});
    const cleanPrev = await previewSessionBundleImport(toctouWs, zipBytes);
    toctouStore.set("analysis.ipynb", new TextEncoder().encode('{"created_after_preview":true}'));
    await assert.rejects(
      () =>
        importSessionBundleZip(toctouWs, zipBytes, {
          conflictPolicy: "overwrite",
          expectedPreview: cleanPrev.preview,
        }),
      /Workspace state changed/i,
    );
    assert.equal(toctouStore.has("demo.neurodesk-pipeline.json"), false);

    // Strict ZIP decoder: rejects local/CD header mismatch, data-descriptor flag, case-insensitive duplicates, and whitespace
    const badLocal = zipBytes.slice();
    const ldv = new DataView(badLocal.buffer);
    ldv.setUint32(14, (ldv.getUint32(14, true) ^ 0x12345678) >>> 0, true);
    await assert.rejects(() => decodeZip(badLocal), /disagrees with Central Directory/i);

    const ddZip = (await encodeZip([{ path: "a.txt", bytes: new TextEncoder().encode("hi") }])).slice();
    const ddv = new DataView(ddZip.buffer);
    ddv.setUint16(6, 0x0008, true);
    await assert.rejects(() => decodeZip(ddZip), /data-descriptor|disagrees with Central Directory/i);

    assert.throws(() => sanitizeSessionEntryPath(" leading.ipynb"), /leading\/trailing whitespace/i);
    await assert.rejects(
      () =>
        encodeZip([
          { path: "Note.ipynb", bytes: new TextEncoder().encode("{}") },
          { path: "note.ipynb", bytes: new TextEncoder().encode("{}") },
        ]),
      /Duplicate ZIP entry/i,
    );
    // Craft a ZIP with colliding case ("Note.ipynb" vs "note.ipynb") to test decodeZip directly
    const twoEntry = (
      await encodeZip([
        { path: "Note.ipynb", bytes: new TextEncoder().encode("{}") },
        { path: "xote.ipynb", bytes: new TextEncoder().encode("{}") },
      ])
    ).slice();
    const xoteBytes = new TextEncoder().encode("xote.ipynb");
    for (let i = 0; i <= twoEntry.length - xoteBytes.length; i++) {
      let match = true;
      for (let j = 0; j < xoteBytes.length; j++) {
        if (twoEntry[i + j] !== xoteBytes[j]) {
          match = false;
          break;
        }
      }
      if (match) twoEntry[i] = "n".charCodeAt(0);
    }
    await assert.rejects(() => decodeZip(twoEntry), /Duplicate|case-insensitive/i);

    // ZIP directory entry with non-zero payload must be rejected (no silent bypass)
    const dirZip = (await encodeZip([{ path: "sub/a.txt", bytes: new TextEncoder().encode("hi") }])).slice();
    const subABytes = new TextEncoder().encode("sub/a.txt");
    const subDirBytes = new TextEncoder().encode("sub/a.tx/");
    for (let i = 0; i <= dirZip.length - subABytes.length; i++) {
      let match = true;
      for (let j = 0; j < subABytes.length; j++) {
        if (dirZip[i + j] !== subABytes[j]) {
          match = false;
          break;
        }
      }
      if (match) dirZip.set(subDirBytes, i);
    }
    await assert.rejects(() => decodeZip(dirZip), /zero payload size/i);

    // ZIP directory entry with zero payload but non-zero CRC-32 must be rejected
    const badDirCrc = (await encodeZip([{ path: "sub/d", bytes: new Uint8Array(0) }])).slice();
    const subD = new TextEncoder().encode("sub/d");
    const subDir = new TextEncoder().encode("subd/");
    for (let i = 0; i <= badDirCrc.length - subD.length; i++) {
      let match = true;
      for (let j = 0; j < subD.length; j++) {
        if (badDirCrc[i + j] !== subD[j]) {
          match = false;
          break;
        }
      }
      if (match) badDirCrc.set(subDir, i);
    }
    const cdvDir = new DataView(badDirCrc.buffer);
    // Set matching non-zero CRC in both local header (+14) and CD header (+16)
    cdvDir.setUint32(14, 0xdeadbeef, true);
    for (let i = 0; i <= badDirCrc.length - 46; i++) {
      if (cdvDir.getUint32(i, true) === 0x02014b50) {
        cdvDir.setUint32(i + 16, 0xdeadbeef, true);
        break;
      }
    }
    await assert.rejects(() => decodeZip(badDirCrc), /CRC-32 of 0/i);

    // ZIP directory entry with non-STORE compression method (e.g. DEFLATE = 8) must be rejected
    const badDirMethod = (await encodeZip([{ path: "sub/d", bytes: new Uint8Array(0) }])).slice();
    for (let i = 0; i <= badDirMethod.length - subD.length; i++) {
      let match = true;
      for (let j = 0; j < subD.length; j++) {
        if (badDirMethod[i + j] !== subD[j]) {
          match = false;
          break;
        }
      }
      if (match) badDirMethod.set(subDir, i);
    }
    const mdvDir = new DataView(badDirMethod.buffer);
    // Set matching method=8 in both local header (+8) and CD header (+10)
    mdvDir.setUint16(8, 8, true);
    for (let i = 0; i <= badDirMethod.length - 46; i++) {
      if (mdvDir.getUint32(i, true) === 0x02014b50) {
        mdvDir.setUint16(i + 10, 8, true);
        break;
      }
    }
    await assert.rejects(() => decodeZip(badDirMethod), /STORE compression/i);

    // Same-batch rename collision: bundle contains both `analysis.ipynb` AND `analysis-imported-1.ipynb`
    const dualBundle = await exportSessionBundleZip(
      makeMemorySessionWorkspace({
        "analysis.ipynb": '{"v":1}',
        "analysis-imported-1.ipynb": '{"v":2}',
      }).ws,
      { sourceView: "containers" },
    );
    const { ws: colWs, store: colStore } = makeMemorySessionWorkspace({ "analysis.ipynb": '{"orig":true}' });
    const colRes = await importSessionBundleZip(colWs, dualBundle.zipBytes, { conflictPolicy: "rename" });
    assert.ok(colRes.renamed.some((r) => r.from === "analysis.ipynb" && r.to === "analysis-imported-2.ipynb"));
    assert.equal(new TextDecoder().decode(colStore.get("analysis-imported-1.ipynb")!), '{"v":2}');
    assert.equal(new TextDecoder().decode(colStore.get("analysis-imported-2.ipynb")!), '{"v":1}');
  });

  it("round-trips and validates NiiVue surface/mesh shaders and tractography fields in .niivue.json bookmarks", () => {
    assert.equal(isTractFile("bundles/cst.trk"), true);
    assert.equal(isTractFile("bundles/af.tck"), true);
    assert.equal(isTractFile("bundles/whole.trx"), true);
    assert.equal(isTractFile("surf/lh.pial"), false);
    assert.ok(MESH_SHADERS.includes("Toon"));
    assert.ok(FIBER_COLOR_MODES.includes("Local"));

    const snap = buildSceneBookmarkSnapshot({
      volumes: [],
      meshes: [
        { id: "m1", opacity: 0.75 },
        { id: "m2", opacity: 0.9, fiberRadius: 0.6, fiberColor: "Local" },
      ],
      volumeWorkspacePaths: new Map(),
      meshWorkspacePaths: new Map([
        ["m1", "surf/lh.pial"],
        ["m2", "tracts/cst.trk"],
      ]),
      meshShaderNames: new Map([
        ["m1", "Toon"],
        ["m2", "Rim"],
      ]),
      validColormaps: ["gray", "hot"],
      sliceType: "render",
      totalFrames4D: 1,
      currentFrame4D: 0,
    });
    const parsed = parseAndValidateSceneBookmark(serializeSceneBookmark(snap));
    assert.equal(parsed.volumes.length, 0);
    assert.equal(parsed.meshes?.length, 2);
    assert.equal(parsed.meshes?.[0].shader, "Toon");
    assert.equal(parsed.meshes?.[0].opacity, 0.75);
    assert.equal(parsed.meshes?.[1].shader, "Rim");
    assert.equal(parsed.meshes?.[1].fiberRadius, 0.6);
    assert.equal(parsed.meshes?.[1].fiberColor, "Local");

    // Alias "DPV" normalizes to "DPV0"
    const dpvBm = parseAndValidateSceneBookmark(
      JSON.stringify({
        schemaVersion: 1,
        volumes: [],
        meshes: [{ path: "tracts/cst.trk", fiberColor: "DPV" }],
      }),
    );
    assert.equal(dpvBm.meshes?.[0].fiberColor, "DPV0");

    // Rejects invalid shader, out-of-range fiberRadius, invalid fiberColor, and empty scene
    assert.throws(
      () => parseAndValidateSceneBookmark(JSON.stringify({ schemaVersion: 1, volumes: [], meshes: [] })),
      /at least 1 volume or mesh/,
    );
    assert.throws(
      () =>
        parseAndValidateSceneBookmark(
          JSON.stringify({ schemaVersion: 1, volumes: [], meshes: [{ path: "a.gii", shader: "Bogus" }] }),
        ),
      /shader/,
    );
    assert.throws(
      () =>
        parseAndValidateSceneBookmark(
          JSON.stringify({ schemaVersion: 1, volumes: [], meshes: [{ path: "a.trk", fiberRadius: 99 }] }),
        ),
      /fiberRadius/,
    );
    assert.throws(
      () =>
        parseAndValidateSceneBookmark(
          JSON.stringify({ schemaVersion: 1, volumes: [], meshes: [{ path: "a.trk", fiberColor: "Rainbow" }] }),
        ),
      /fiberColor/,
    );
  });

  it("restores mesh bookmark settings and rolls back cleanly if nv.loadMeshes throws mid-load", async () => {
    const files = new Map<string, Uint8Array>([
      ["orig.nii.gz", new Uint8Array([1])],
      ["orig.obj", new Uint8Array([2])],
      ["bad.obj", new Uint8Array([3])],
      [
        "good.niivue.json",
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            volumes: [{ path: "orig.nii.gz" }],
            meshes: [{ path: "orig.obj", shader: "Toon", opacity: 0.7, fiberRadius: 1.2, fiberColor: "Local" }],
          }),
        ),
      ],
      [
        "corrupt.niivue.json",
        new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            volumes: [{ path: "orig.nii.gz" }],
            meshes: [{ path: "bad.obj", shader: "Rim" }],
          }),
        ),
      ],
    ]);

    let emptyLoadVolumesCalls = 0;
    let failRollbackMeshOnce = false;
    let resolveLateMeshDecode: (() => void) | undefined;
    let resolveLateRollbackMeshDecode: (() => void) | undefined;
    const nv = {
      volumes: [{ id: "v0", name: "orig.nii.gz", colormap: "gray", opacity: 1 }] as Array<{ id: string; name: string; colormap?: string; opacity?: number }>,
      back: { id: "v0", name: "orig.nii.gz", colormap: "gray", opacity: 1 } as { id: string; name: string; colormap?: string; opacity?: number } | null,
      overlays: [] as Array<{ id: string; name: string; colormap?: string; opacity?: number }>,
      meshes: [{ id: "m0", name: "orig.obj", opacity: 0.9 }] as Array<{ id: string; name: string; opacity?: number }>,
      mediaUrlMap: new Map<unknown, string>(),
      drawBitmap: null,
      async loadVolumes(specs: Array<{ url?: string; name: string; colormap?: string; opacity?: number }>) {
        if (specs.length === 0) emptyLoadVolumesCalls++;
        nv.volumes = specs.map((s, i) => {
          const v = { id: `v_${s.name}_${i}`, name: s.name, colormap: s.colormap, opacity: s.opacity };
          nv.mediaUrlMap.set(v, s.url ?? s.name);
          return v;
        });
        nv.back = nv.volumes[0] ?? null;
        nv.overlays = nv.volumes.slice(1);
      },
      async loadMeshes(specs: Array<{ url?: string; name: string; opacity?: number }>) {
        if (specs.some((s) => s.name === "bad.obj")) {
          const badSpec = specs.find((s) => s.name === "bad.obj")!;
          // Simulate NiiVue registering a decoded mesh before throwing AND a late sibling Promise.all decode finishing AFTER rollback!
          nv.mediaUrlMap.set({ id: "leaked_mesh", name: "bad.obj" }, badSpec.url ?? "blob:bad.obj");
          resolveLateMeshDecode = () => {
            nv.mediaUrlMap.set({ id: "late_sibling_mesh", name: "bad.obj" }, badSpec.url ?? "blob:bad.obj");
          };
          nv.meshes = [];
          throw new Error("Corrupt mesh decode");
        }
        if (failRollbackMeshOnce && specs.some((s) => s.name === "orig.obj")) {
          failRollbackMeshOnce = false;
          const rbSpec = specs.find((s) => s.name === "orig.obj")!;
          resolveLateRollbackMeshDecode = () => {
            nv.mediaUrlMap.set({ id: "late_rollback_mesh", name: "orig.obj" }, rbSpec.url ?? "blob:orig.obj");
          };
          nv.meshes = [];
          throw new Error("Rollback mesh reload failed");
        }
        nv.meshes = specs.map((s, i) => {
          const m = { id: `m_${s.name}_${i}`, name: s.name, opacity: s.opacity };
          nv.mediaUrlMap.set(m, s.url ?? s.name);
          return m;
        });
      },
      updateGLVolume() {},
    };
    nv.mediaUrlMap.set(nv.volumes[0], "blob:orig.nii.gz");
    nv.mediaUrlMap.set(nv.meshes[0], "blob:orig.obj");

    const state = {
      disposed: false,
      ready: true,
      selectedLayer: 0,
      selectedMesh: 0,
      currentSliceType: 3,
      totalFrames4D: 5,
      currentFrame4D: 3,
      hasDrawing: false,
      drawingRevision: 0,
      volumeWorkspacePaths: new Map([["v0", "orig.nii.gz"]]),
      volumeXformCode: new Map(),
      volumeRawHeader: new Map(),
      meshWorkspacePaths: new Map([["m0", "orig.obj"]]),
      meshShaderNames: new Map([["m0", "Matte"]]),
    } as unknown as NiivueViewState;

    const appliedSettings: Array<{ idx: number; shader?: string; fiberColor?: string; fiberRadius?: number }> = [];
    const restoredFrames: number[] = [];
    let meshSyncCalls = 0;
    let blobSeq = 0;
    const scene = createSceneSection({
      nv: nv as never,
      io: {
        readFile: async (p) => {
          const b = files.get(p);
          if (!b) throw new Error(`ENOENT ${p}`);
          return b;
        },
        statFile: async (p) => {
          const b = files.get(p);
          if (!b) throw new Error(`ENOENT ${p}`);
          return { dir: false, size: b.byteLength, mtimeMs: 0 };
        },
        listFiles: async () => [],
      },
      dom: {
        bannerEl: { textContent: "", hidden: true, classList: { toggle() {} } } as never,
        footer: { textContent: "" } as never,
      },
      state,
      layerResolver: {
        resolveLayersBatch: async (specs) =>
          specs.map((s) => {
            const url = `blob:${s.path ?? ""}#${++blobSeq}`;
            return {
              url,
              name: s.path ?? "layer",
              blobUrl: url,
            };
          }),
        revokeUrl: () => {},
      },
      formatFooterReadout: () => "",
      stopCinePlayback: () => {},
      resetFmriQcUi: () => {},
      resetClustersUi: () => {},
      resetSidecars: () => {},
      syncLayerControls: () => {},
      syncMeshControls: () => {
        meshSyncCalls++;
      },
      applyMeshBookmarkSettings: (idx, bm) => {
        appliedSettings.push({ idx, shader: bm.shader, fiberColor: bm.fiberColor, fiberRadius: bm.fiberRadius });
        if (bm.shader && nv.meshes[idx]) state.meshShaderNames.set(nv.meshes[idx].id, bm.shader);
      },
      detectDwiSidecarsForBackground: async () => {},
      detectMotionSidecarForBackground: async () => {},
      setSliceType: () => {},
      setFrame4D: (f) => {
        restoredFrames.push(f);
        state.currentFrame4D = f;
      },
      applyWorldMM: () => undefined,
      emitStateChange: () => {},
    });

    const assertExactLiveMediaMap = () => {
      const live = new Set<unknown>([...nv.volumes, ...nv.meshes]);
      assert.equal(nv.mediaUrlMap.size, live.size, `Stale entries in mediaUrlMap (size=${nv.mediaUrlMap.size}, live=${live.size})`);
      for (const k of nv.mediaUrlMap.keys()) {
        assert.ok(live.has(k), "Unexpected stale key in mediaUrlMap");
      }
    };

    // 1. Corrupt mesh fails AND rolls back to original scene + 4D frame + re-syncs mesh controls + prunes mediaUrlMap
    await assert.rejects(() => scene.loadSceneBookmark("corrupt.niivue.json"), /Corrupt mesh decode/);
    resolveLateMeshDecode?.();
    assert.equal(nv.volumes[0]?.name, "orig.nii.gz");
    assert.equal(nv.meshes[0]?.name, "orig.obj");
    assert.equal(state.meshShaderNames.get(nv.meshes[0].id), "Matte");
    assert.ok(restoredFrames.includes(3), "Expected rollback to restore saved 4D frame 3");
    assert.ok(meshSyncCalls >= 1);
    assertExactLiveMediaMap();

    // 1b. If the rollback workspace reload ALSO fails, fallback restores captured objects AND blocks late rollback-batch URLs!
    failRollbackMeshOnce = true;
    resolveLateRollbackMeshDecode = undefined;
    await assert.rejects(() => scene.loadSceneBookmark("corrupt.niivue.json"), /Corrupt mesh decode/);
    const lateRb = resolveLateRollbackMeshDecode as (() => void) | undefined;
    assert.ok(lateRb, "Expected rollback mesh reload to fail and register a late sibling callback");
    lateRb();
    assert.equal(nv.volumes[0]?.name, "orig.nii.gz");
    assert.equal(nv.meshes[0]?.name, "orig.obj");
    assertExactLiveMediaMap();

    // 2. Non-workspace scene (no workspace path for prior volumes) restores volumes, back, overlays, AND prunes mediaUrlMap!
    const rem0 = { id: "remote_v0", name: "remote_mni.nii.gz", colormap: "gray", opacity: 1 };
    const rem1 = { id: "remote_v1", name: "remote_stat.nii.gz", colormap: "hot", opacity: 0.5 };
    nv.volumes = [rem0, rem1];
    nv.back = rem0;
    nv.overlays = [rem1];
    nv.meshes = [];
    nv.mediaUrlMap.clear();
    nv.mediaUrlMap.set(rem0, "https://example.invalid/remote_mni.nii.gz");
    nv.mediaUrlMap.set(rem1, "https://example.invalid/remote_stat.nii.gz");
    nv.mediaUrlMap.set({ id: "preexisting_stale" }, "blob:stale");
    state.volumeWorkspacePaths.clear();
    state.meshWorkspacePaths.clear();
    await assert.rejects(() => scene.loadSceneBookmark("corrupt.niivue.json"), /Corrupt mesh decode/);
    resolveLateMeshDecode?.();
    assert.equal(nv.volumes[0]?.id, "remote_v0");
    assert.equal(nv.back?.id, "remote_v0");
    assert.equal(nv.overlays.length, 1);
    assert.equal(nv.overlays[0]?.id, "remote_v1");
    assertExactLiveMediaMap();

    // 3. Empty viewer starting state clears incoming volume, calls loadVolumes([]), AND blocks late sibling mediaUrlMap repopulation!
    nv.volumes = [];
    nv.back = null;
    nv.overlays = [];
    nv.meshes = [];
    nv.mediaUrlMap.clear();
    emptyLoadVolumesCalls = 0;
    await assert.rejects(() => scene.loadSceneBookmark("corrupt.niivue.json"), /Corrupt mesh decode/);
    resolveLateMeshDecode?.();
    assert.equal(nv.volumes.length, 0);
    assert.equal(nv.back, null);
    assert.equal(nv.overlays.length, 0);
    assert.equal(nv.meshes.length, 0);
    assert.equal(emptyLoadVolumesCalls, 1, "Expected empty-scene rollback to clear via loadVolumes([])");
    assert.equal(nv.mediaUrlMap.size, 0, "Expected rollback + aborted-URL guard to prevent late mediaUrlMap leaks");

    // 4. Valid bookmark restores mesh settings (shader, opacity, fiberRadius, fiberColor)
    appliedSettings.length = 0;
    await scene.loadSceneBookmark("good.niivue.json");
    assert.equal(appliedSettings.length, 1);
    assert.equal(appliedSettings[0].shader, "Toon");
    assert.equal(appliedSettings[0].fiberColor, "Local");
    assert.equal(appliedSettings[0].fiberRadius, 1.2);
  });
});
