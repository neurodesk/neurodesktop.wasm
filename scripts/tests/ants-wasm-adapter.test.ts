import test from "node:test";
import assert from "node:assert/strict";
import { ANTS_WASM_ASSETS, ANTS_WASM_SOURCE_COMMIT } from "../../src/container/ants-assets.ts";
import {
  antsApplyTransforms,
  createAntsApplyTransformsTool,
  parseAntsApplyTransformsArgs,
  type AntsApplyExecutionRequest,
} from "../../src/container/ants-wasm.ts";
import { buildArgv } from "../../src/container/descriptor.ts";
import { WASM_UNSUPPORTED, wasmCommand, wasmTools, type WorkspaceFiles } from "../../src/container/wasm.ts";
import { findToolDescriptor } from "../../src/tools/registry.ts";

class MemoryWorkspace implements WorkspaceFiles {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>([""]);
  readonly writes: string[] = [];

  setFile(path: string, data: Uint8Array): void {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      this.dirs.add(parts.slice(0, i).join("/"));
    }
    this.files.set(path, data);
  }

  async read(path: string): Promise<Uint8Array> {
    const data = this.files.get(path);
    if (!data) throw new Error(`ENOENT: ${path}`);
    return data;
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.writes.push(path);
    this.setFile(path, bytes);
  }

  async stat(path: string) {
    if (this.dirs.has(path)) {
      return { type: "dir" as const, size: 0, mode: 0o755, uid: 0, gid: 0, mtime: 0 };
    }
    const f = this.files.get(path);
    if (f) {
      return { type: "file" as const, size: f.byteLength, mode: 0o644, uid: 0, gid: 0, mtime: 0 };
    }
    throw new Error(`ENOENT: ${path}`);
  }

  async list(path: string) {
    const prefix = path ? `${path}/` : "";
    const seen = new Set<string>();
    const out: { name: string; path: string; dir: boolean }[] = [];
    for (const dir of this.dirs) {
      if (!dir || !dir.startsWith(prefix)) continue;
      const rest = dir.slice(prefix.length);
      if (rest && !rest.includes("/") && !seen.has(rest)) {
        seen.add(rest);
        out.push({ name: rest, path: dir, dir: true });
      }
    }
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (rest && !rest.includes("/") && !seen.has(rest)) {
        seen.add(rest);
        out.push({ name: rest, path: file, dir: false });
      }
    }
    return out;
  }

  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }
}

function makeTextStream() {
  const chunks: string[] = [];
  const stream = new WritableStream<string>({
    write(chunk) {
      chunks.push(chunk);
    },
  });
  return { stream, text: () => chunks.join("") };
}

async function runViaHostCommand(
  files: MemoryWorkspace,
  tool: ReturnType<typeof createAntsApplyTransformsTool>,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal; manifest?: string } = {},
) {
  const cmd = wasmCommand(files, [tool]);
  const stdout = makeTextStream();
  const stderr = makeTextStream();
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  const exitCode = await cmd({
    args: ["antsApplyTransforms", options.manifest ?? "/data/.wasm-manifest", ...args],
    cwd: options.cwd ?? "/data",
    env: {},
    stdin: new ReadableStream(),
    stdout: stdout.stream,
    stderr: stderr.stream,
    signal,
  } as unknown as Parameters<typeof cmd>[0]);
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

test("pinned ANTs WASM assets use immutable commit URLs and valid SHA-256 digests", () => {
  assert.match(ANTS_WASM_SOURCE_COMMIT, /^[0-9a-f]{40}$/);
  for (const asset of [ANTS_WASM_ASSETS.module, ANTS_WASM_ASSETS.wasm]) {
    assert.ok(asset.url.startsWith(`https://raw.githubusercontent.com/neurodesk/webapps/${ANTS_WASM_SOURCE_COMMIT}/`));
    assert.ok(Number.isInteger(asset.bytes) && asset.bytes > 0);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  }
});

test("wasmTools registers antsApplyTransforms for ants/2.6.5", () => {
  const found = wasmTools.find((t) => t.commands.includes("antsApplyTransforms"));
  assert.equal(found, antsApplyTransforms);
  assert.equal(antsApplyTransforms.tool, "ants");
  assert.equal(antsApplyTransforms.version, "2.6.5");
});

test("parseAntsApplyTransformsArgs accepts verified 3D float32 Linear/NearestNeighbor invocations", () => {
  const parsed = parseAntsApplyTransformsArgs([
    "-d", "3",
    "-i", "mov.nii.gz",
    "-r", "ref.nii",
    "-o", "out.nii.gz",
    "-t", "warp.nii.gz",
    "-t", "[aff.mat,1]",
    "-n", "NearestNeighbor",
    "-f", "-1.5e-2",
    "--float", "1",
    "-e", "0",
    "-v", "0",
  ]);
  assert.deepEqual(parsed, {
    input: "mov.nii.gz",
    inputExt: ".nii.gz",
    reference: "ref.nii",
    referenceExt: ".nii",
    output: "out.nii.gz",
    outputExt: ".nii.gz",
    interpolation: "nearest",
    fill: -0.015,
    transforms: [
      { path: "warp.nii.gz", ext: ".nii.gz", invert: false },
      { path: "aff.mat", ext: ".mat", invert: true },
    ],
  });

  // Bare --float, --float=true, long flags, default interpolation=linear and fill=0.
  const bare = parseAntsApplyTransformsArgs([
    "--dimensionality=3",
    "--input", "a.nii",
    "--reference-image", "b.nii.gz",
    "--output=c.nii",
    "--transform", "[tx.txt, 0]",
    "--float",
  ]);
  assert.deepEqual(bare, {
    input: "a.nii",
    inputExt: ".nii",
    reference: "b.nii.gz",
    referenceExt: ".nii.gz",
    output: "c.nii",
    outputExt: ".nii",
    interpolation: "linear",
    fill: 0,
    transforms: [{ path: "tx.txt", ext: ".txt", invert: false }],
  });

  const eqFloat = parseAntsApplyTransformsArgs([
    "-d", "3", "-i", "a.nii.gz", "-r", "b.nii.gz", "-o", "c.nii.gz", "-t", "x.mat", "--float=true",
  ]);
  assert.ok(eqFloat);
  assert.equal(eqFloat.interpolation, "linear");
});

test("parseAntsApplyTransformsArgs rejects unsupported flags, float64 default, and non-matching modes", () => {
  const base = ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "a.mat"];
  const rejectedCases: [string, string[]][] = [
    ["omitted --float (upstream ANTs defaults to float64)", base],
    ["omitted -d (upstream ANTs infers dimensionality from image header)", ["-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "a.mat", "--float", "1"]],
    ["--float 0", [...base, "--float", "0"]],
    ["--float false", [...base, "--float", "false"]],
    ["--float=0", [...base, "--float=0"]],
    ["2D image (-d 2)", ["-d", "2", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "a.mat", "--float", "1"]],
    ["4D image (-d 4)", ["-d", "4", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "a.mat", "--float", "1"]],
    ["BSpline interpolation", [...base, "--float", "1", "-n", "BSpline"]],
    ["GenericLabel interpolation", [...base, "--float", "1", "-n", "GenericLabel"]],
    ["MultiLabel interpolation", [...base, "--float", "1", "-n", "MultiLabel"]],
    ["time-series image type (-e 3)", [...base, "--float", "1", "-e", "3"]],
    ["verbose mode (-v 1)", [...base, "--float", "1", "-v", "1"]],
    ["help flag", [...base, "--float", "1", "-h"]],
    ["version flag", ["--version"]],
    ["output data type (-u uchar)", [...base, "--float", "1", "-u", "uchar"]],
    ["composite output spec", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "[o.nii.gz,1]", "-t", "a.mat", "--float", "1"]],
    ["non-NIfTI output", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.mgz", "-t", "a.mat", "--float", "1"]],
    ["identity transform", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "identity", "--float", "1"]],
    ["HDF5 composite transform (.h5)", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "comp.h5", "--float", "1"]],
    ["malformed bracketed transform", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "-t", "[a.mat,2]", "--float", "1"]],
    ["missing transforms", ["-d", "3", "-i", "m.nii.gz", "-r", "r.nii.gz", "-o", "o.nii.gz", "--float", "1"]],
    ["unknown option", [...base, "--float", "1", "--unknown", "1"]],
    ["stray positional", [...base, "--float", "1", "extra.nii.gz"]],
  ];
  for (const [label, argv] of rejectedCases) {
    assert.equal(parseAntsApplyTransformsArgs(argv), undefined, `expected fallback for: ${label}`);
  }
});

test("wasmCommand runs antsApplyTransforms happy path and stages output + manifest cleanly", async () => {
  const ws = new MemoryWorkspace();
  const movBytes = new Uint8Array([1, 2, 3, 4]);
  const refBytes = new Uint8Array([5, 6, 7, 8]);
  const matBytes = new Uint8Array([9, 10, 11]);
  ws.setFile("sub/mov.nii.gz", movBytes);
  ws.setFile("sub/ref.nii.gz", refBytes);
  ws.setFile("sub/aff.mat", matBytes);

  const captured: AntsApplyExecutionRequest[] = [];
  const tool = createAntsApplyTransformsTool(async (req) => {
    captured.push(req);
    return {
      exitCode: 0,
      log: [["stdout", "ok"]],
      output: new Uint8Array([42, 43, 44]),
    };
  });

  const res = await runViaHostCommand(ws, tool, [
    "-d", "3",
    "-i", "mov.nii.gz",
    "-r", "ref.nii.gz",
    "-o", "out.nii.gz",
    "-t", "[aff.mat,1]",
    "-n", "Linear",
    "--float", "1",
  ], { cwd: "/data/sub" });

  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, "ok\n");
  assert.equal(res.stderr, "");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].interpolation, "linear");
  assert.equal(captured[0].transforms.length, 1);
  assert.equal(captured[0].transforms[0].invert, true);
  assert.equal(captured[0].transforms[0].ext, ".mat");
  // Input buffers were copied so workspace storage cannot be detached by transfer.
  assert.notEqual(captured[0].moving.buffer, movBytes.buffer);
  assert.notEqual(captured[0].fixed.buffer, refBytes.buffer);
  assert.notEqual(captured[0].transforms[0].data.buffer, matBytes.buffer);

  const manifestBytes = ws.files.get(".wasm-manifest");
  assert.ok(manifestBytes, "manifest should be written");
  const manifestText = new TextDecoder().decode(manifestBytes).trim();
  const [tmpPath, finalPath] = manifestText.split("\t");
  assert.equal(finalPath, "/data/sub/out.nii.gz");
  assert.ok(tmpPath.startsWith("/data/sub/.out.nii.gz.wasm-"));
  const stagedKey = tmpPath.slice("/data/".length);
  assert.deepEqual(ws.files.get(stagedKey), new Uint8Array([42, 43, 44]));
});

test("unsupported args, paths outside /data, missing files, and unavailable runtime fall back with zero writes", async () => {
  const ws = new MemoryWorkspace();
  ws.setFile("mov.nii.gz", new Uint8Array([1]));
  ws.setFile("ref.nii.gz", new Uint8Array([2]));
  ws.setFile("aff.mat", new Uint8Array([3]));

  let called = 0;
  const neverCalledTool = createAntsApplyTransformsTool(async () => {
    called++;
    return { exitCode: 0, log: [], output: new Uint8Array([1]) };
  });

  // 1. Missing --float (float64 default)
  const noFloat = await runViaHostCommand(ws, neverCalledTool, [
    "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "aff.mat",
  ]);
  assert.equal(noFloat.exitCode, WASM_UNSUPPORTED);

  // 2. Path outside /data
  const outside = await runViaHostCommand(ws, neverCalledTool, [
    "-d", "3", "-i", "/opt/template.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "aff.mat", "--float", "1",
  ]);
  assert.equal(outside.exitCode, WASM_UNSUPPORTED);

  // 3. Missing transform file
  const missingTx = await runViaHostCommand(ws, neverCalledTool, [
    "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "missing.mat", "--float", "1",
  ]);
  assert.equal(missingTx.exitCode, WASM_UNSUPPORTED);

  // 4. Non-existent output parent directory
  const missingDir = await runViaHostCommand(ws, neverCalledTool, [
    "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "nope/out.nii.gz", "-t", "aff.mat", "--float", "1",
  ]);
  assert.equal(missingDir.exitCode, WASM_UNSUPPORTED);

  assert.equal(called, 0, "executor must not run for unsupported or unresolvable invocations");
  assert.deepEqual(ws.writes, [], "zero files must be written on fallback");

  // 5. Offline / unavailable WASM runtime falls back cleanly
  const offlineTool = createAntsApplyTransformsTool(async () => ({
    unavailable: "Failed to fetch",
    log: [],
  }));
  const offlineRes = await runViaHostCommand(ws, offlineTool, [
    "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "aff.mat", "--float", "1",
  ]);
  assert.equal(offlineRes.exitCode, WASM_UNSUPPORTED);
  assert.match(offlineRes.stderr, /unavailable.*Falling back to container/i);
  assert.deepEqual(ws.writes, [], "zero files must be written when WASM runtime is unavailable");

  // 6. Non-zero ANTs exit falls back cleanly to the container with zero outputs written
  const failTool = createAntsApplyTransformsTool(async () => ({
    exitCode: 1,
    log: [["stderr", "Transform has no inverse"]],
  }));
  const failRes = await runViaHostCommand(ws, failTool, [
    "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "[aff.mat,1]", "--float", "1",
  ]);
  assert.equal(failRes.exitCode, WASM_UNSUPPORTED);
  assert.match(failRes.stderr, /Transform has no inverse/);
  assert.match(failRes.stderr, /Falling back to container/i);
  assert.deepEqual(ws.writes, [], "zero files must be written on non-zero exit");
});

test("AbortSignal cancels pre-aborted and in-flight runs with exit 130 and zero partial outputs", async () => {
  const ws = new MemoryWorkspace();
  ws.setFile("mov.nii.gz", new Uint8Array([1]));
  ws.setFile("ref.nii.gz", new Uint8Array([2]));
  ws.setFile("aff.mat", new Uint8Array([3]));

  // Pre-aborted
  let called = 0;
  const preAbort = new AbortController();
  preAbort.abort();
  const tool1 = createAntsApplyTransformsTool(async () => {
    called++;
    return { exitCode: 0, log: [], output: new Uint8Array([1]) };
  });
  const res1 = await runViaHostCommand(
    ws,
    tool1,
    ["-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "aff.mat", "--float", "1"],
    { signal: preAbort.signal },
  );
  assert.equal(res1.exitCode, 130);
  assert.equal(called, 0);
  assert.deepEqual(ws.writes, []);

  // Mid-run abort
  const midAbort = new AbortController();
  let executorSawAbort = false;
  const tool2 = createAntsApplyTransformsTool(
    (_req, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            executorSawAbort = true;
            reject(new DOMException("Interrupted", "AbortError"));
          },
          { once: true },
        );
        queueMicrotask(() => midAbort.abort());
      }),
  );
  const res2 = await runViaHostCommand(
    ws,
    tool2,
    ["-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz", "-o", "out.nii.gz", "-t", "aff.mat", "--float", "1"],
    { signal: midAbort.signal },
  );
  assert.equal(res2.exitCode, 130);
  assert.equal(executorSawAbort, true);
  assert.deepEqual(ws.writes, []);
});

test("ants-apply-transforms Boutiques descriptor preserves default argv and supports opt-in --float", () => {
  const desc = findToolDescriptor("ants-apply-transforms");
  assert.ok(desc);
  const defaultArgv = buildArgv(desc, {
    dim: 3,
    input: "mov.nii.gz",
    reference: "ref.nii.gz",
    transform1: "aff.mat",
    interpolation: "Linear",
    output: "warped.nii.gz",
  });
  assert.deepEqual(defaultArgv, [
    "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
    "-o", "warped.nii.gz", "-t", "aff.mat", "-n", "Linear",
  ]);
  assert.equal(parseAntsApplyTransformsArgs(defaultArgv.slice(1)), undefined);

  const floatArgv = buildArgv(desc, {
    dim: 3,
    input: "mov.nii.gz",
    reference: "ref.nii.gz",
    transform1: "aff.mat",
    interpolation: "NearestNeighbor",
    float: true,
    output: "warped.nii.gz",
  });
  assert.deepEqual(floatArgv, [
    "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
    "-o", "warped.nii.gz", "-t", "aff.mat", "-n", "NearestNeighbor", "--float",
  ]);
  const parsed = parseAntsApplyTransformsArgs(floatArgv.slice(1));
  assert.ok(parsed);
  assert.equal(parsed.interpolation, "nearest");
});
