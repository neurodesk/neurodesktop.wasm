import test from "node:test";
import assert from "node:assert/strict";
import { buildArgv } from "../../src/container/descriptor.ts";
import { N4_WASM_ASSETS, N4_WASM_SOURCE_COMMIT } from "../../src/container/n4-assets.ts";
import {
  createN4BiasFieldCorrectionTool,
  n4BiasFieldCorrection,
  parseN4BiasFieldCorrectionArgs,
  type N4ExecutionRequest,
} from "../../src/container/n4-wasm.ts";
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
    const out: { name: string; path: string; dir: boolean }[] = [];
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      if (rest && !rest.includes("/")) out.push({ name: rest, path: file, dir: false });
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
  tool: ReturnType<typeof createN4BiasFieldCorrectionTool>,
  args: string[],
  options: { cwd?: string; signal?: AbortSignal; manifest?: string } = {},
) {
  const cmd = wasmCommand(files, [tool]);
  const stdout = makeTextStream();
  const stderr = makeTextStream();
  const signal = options.signal ?? new AbortController().signal;
  const exitCode = await cmd({
    args: ["N4BiasFieldCorrection", options.manifest ?? "/data/.wasm-manifest", ...args],
    cwd: options.cwd ?? "/data",
    env: {},
    stdin: new ReadableStream(),
    stdout: stdout.stream,
    stderr: stderr.stream,
    signal,
  } as unknown as Parameters<typeof cmd>[0]);
  return { exitCode, stdout: stdout.text(), stderr: stderr.text() };
}

test("pinned N4 WASM assets use immutable commit URLs and valid SHA-256 digests", () => {
  assert.match(N4_WASM_SOURCE_COMMIT, /^[0-9a-f]{40}$/);
  for (const asset of [N4_WASM_ASSETS.module, N4_WASM_ASSETS.wasm]) {
    assert.ok(asset.url.startsWith(`https://raw.githubusercontent.com/neurodesk/webapps/${N4_WASM_SOURCE_COMMIT}/`));
    assert.ok(Number.isInteger(asset.bytes) && asset.bytes > 0);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  }
});

test("wasmTools registers both antsApplyTransforms and N4BiasFieldCorrection for ants/2.6.5", () => {
  const antsTools = wasmTools.filter((t) => t.tool === "ants" && t.version === "2.6.5");
  assert.ok(antsTools.some((t) => t.commands.includes("antsApplyTransforms")));
  assert.ok(antsTools.some((t) => t === n4BiasFieldCorrection && t.commands.includes("N4BiasFieldCorrection")));
});

test("parseN4BiasFieldCorrectionArgs accepts verified 3D NIfTI invocations", () => {
  const parsed = parseN4BiasFieldCorrectionArgs([
    "-d", "3",
    "-i", "t1.nii.gz",
    "-x", "mask.nii",
    "-w", "weight.nii.gz",
    "-s", "4",
    "-c", "[50x50x30,1e-6]",
    "-b", "[180,3]",
    "-t", "[0.15,0.01,200]",
    "-r", "1",
    "-v", "0",
    "-o", "[corrected.nii.gz,bias.nii]",
  ]);
  assert.deepEqual(parsed, {
    input: "t1.nii.gz",
    inputExt: ".nii.gz",
    mask: "mask.nii",
    maskExt: ".nii",
    weight: "weight.nii.gz",
    weightExt: ".nii.gz",
    output: "corrected.nii.gz",
    outputExt: ".nii.gz",
    bias: "bias.nii",
    biasExt: ".nii",
    extraArgs: ["-s", "4", "-c", "[50x50x30,1e-6]", "-b", "[180,3]", "-t", "[0.15,0.01,200]", "-r", "1", "-v", "0"],
  });

  const longForm = parseN4BiasFieldCorrectionArgs([
    "--image-dimensionality", "3",
    "--input-image", "t1.nii",
    "--shrink-factor", "2",
    "--rescale-intensities",
    "--verbose",
    "--output", "out.nii.gz",
  ]);
  assert.deepEqual(longForm, {
    input: "t1.nii",
    inputExt: ".nii",
    mask: undefined,
    maskExt: undefined,
    weight: undefined,
    weightExt: undefined,
    output: "out.nii.gz",
    outputExt: ".nii.gz",
    bias: undefined,
    biasExt: undefined,
    extraArgs: ["-s", "2", "-r", "1", "-v", "1"],
  });
});

test("parseN4BiasFieldCorrectionArgs rejects unsupported flags, omitted -d, and non-NIfTI formats", () => {
  const base = ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nii.gz"];
  const rejected: [string, string[]][] = [
    ["omitted -d", ["-i", "t1.nii.gz", "-o", "out.nii.gz"]],
    ["2D image (-d 2)", ["-d", "2", "-i", "t1.nii.gz", "-o", "out.nii.gz"]],
    ["4D image (-d 4)", ["-d", "4", "-i", "t1.nii.gz", "-o", "out.nii.gz"]],
    ["--flag=value syntax (ANTs rejects =)", ["--image-dimensionality=3", "-i", "t1.nii.gz", "-o", "out.nii.gz"]],
    ["--shrink-factor=4 syntax", [...base, "--shrink-factor=4"]],
    ["-r true word literal (ANTs requires 0/1)", [...base, "-r", "true"]],
    ["-v false word literal (ANTs requires 0/1)", [...base, "-v", "false"]],
    ["uppercase .NII.GZ extension", ["-d", "3", "-i", "t1.nii.gz", "-o", "OUT.NII.GZ"]],
    ["whitespace inside [out, bias]", ["-d", "3", "-i", "t1.nii.gz", "-o", "[out.nii.gz, bias.nii.gz]"]],
    ["invalid bspline letters (-b [A,B])", [...base, "-b", "[A,B]"]],
    ["invalid bspline semicolon (-b [1;2])", [...base, "-b", "[1;2]"]],
    ["non-NIfTI input (.mha)", ["-d", "3", "-i", "t1.mha", "-o", "out.nii.gz"]],
    ["non-NIfTI output (.nrrd)", ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nrrd"]],
    ["non-NIfTI bias output", ["-d", "3", "-i", "t1.nii.gz", "-o", "[out.nii.gz,bias.mha]"]],
    ["malformed bracketed output", ["-d", "3", "-i", "t1.nii.gz", "-o", "[out.nii.gz]"]],
    ["invalid shrink factor (0)", [...base, "-s", "0"]],
    ["invalid shrink factor (99)", [...base, "-s", "99"]],
    ["invalid convergence", [...base, "-c", "bad"]],
    ["help flag", [...base, "-h"]],
    ["version flag", ["--version"]],
    ["unknown flag", [...base, "--unknown", "1"]],
    ["stray positional", [...base, "extra.nii.gz"]],
  ];
  for (const [label, argv] of rejected) {
    assert.equal(parseN4BiasFieldCorrectionArgs(argv), undefined, `expected fallback for: ${label}`);
  }
});

test("wasmCommand runs N4BiasFieldCorrection happy path with [corrected,bias] and stages both outputs", async () => {
  const ws = new MemoryWorkspace();
  const inBytes = new Uint8Array([1, 2, 3]);
  const maskBytes = new Uint8Array([4, 5, 6]);
  ws.setFile("sub/t1.nii.gz", inBytes);
  ws.setFile("sub/mask.nii.gz", maskBytes);

  const captured: N4ExecutionRequest[] = [];
  const tool = createN4BiasFieldCorrectionTool(async (req) => {
    captured.push(req);
    return {
      exitCode: 0,
      log: [["stdout", "N4 done"]],
      output: new Uint8Array([10, 20]),
      bias: new Uint8Array([30, 40]),
    };
  });

  const res = await runViaHostCommand(
    ws,
    tool,
    ["-d", "3", "-i", "t1.nii.gz", "-x", "mask.nii.gz", "-s", "4", "-o", "[corr.nii.gz,bias.nii.gz]"],
    { cwd: "/data/sub" },
  );

  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, "N4 done\n");
  assert.equal(captured.length, 1);
  assert.notEqual(captured[0].input.buffer, inBytes.buffer);
  assert.notEqual(captured[0].mask?.buffer, maskBytes.buffer);
  assert.deepEqual(captured[0].extraArgs, ["-s", "4"]);

  const manifest = new TextDecoder().decode(ws.files.get(".wasm-manifest")!).trim().split("\n");
  assert.equal(manifest.length, 2);
  const finals = manifest.map((line) => line.split("\t")[1]);
  assert.deepEqual(finals, ["/data/sub/corr.nii.gz", "/data/sub/bias.nii.gz"]);
});

test("unsupported args, paths outside /data, unavailable runtime, and non-zero exit fall back cleanly with zero writes", async () => {
  const ws = new MemoryWorkspace();
  ws.setFile("t1.nii.gz", new Uint8Array([1]));

  let called = 0;
  const neverCalled = createN4BiasFieldCorrectionTool(async () => {
    called++;
    return { exitCode: 0, log: [], output: new Uint8Array([1]) };
  });

  assert.equal((await runViaHostCommand(ws, neverCalled, ["-i", "t1.nii.gz", "-o", "out.nii.gz"])).exitCode, WASM_UNSUPPORTED);
  assert.equal((await runViaHostCommand(ws, neverCalled, ["-d", "3", "-i", "/etc/t1.nii.gz", "-o", "out.nii.gz"])).exitCode, WASM_UNSUPPORTED);
  assert.equal((await runViaHostCommand(ws, neverCalled, ["-d", "3", "-i", "t1.nii.gz", "-x", "missing.nii.gz", "-o", "out.nii.gz"])).exitCode, WASM_UNSUPPORTED);
  assert.equal((await runViaHostCommand(ws, neverCalled, ["-d", "3", "-i", "t1.nii.gz", "-o", "missing-dir/out.nii.gz"])).exitCode, WASM_UNSUPPORTED);
  assert.equal(called, 0);

  const offlineTool = createN4BiasFieldCorrectionTool(async () => ({ unavailable: "Offline", log: [] }));
  const offRes = await runViaHostCommand(ws, offlineTool, ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nii.gz"]);
  assert.equal(offRes.exitCode, WASM_UNSUPPORTED);
  assert.match(offRes.stderr, /unavailable.*Falling back to container/i);

  const failTool = createN4BiasFieldCorrectionTool(async () => ({ exitCode: 1, log: [["stderr", "ITK error"]] }));
  const failRes = await runViaHostCommand(ws, failTool, ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nii.gz"]);
  assert.equal(failRes.exitCode, WASM_UNSUPPORTED);
  assert.match(failRes.stderr, /ITK error/);
  assert.match(failRes.stderr, /Falling back to container/i);
  assert.deepEqual(ws.writes, []);
});

test("AbortSignal cancels N4BiasFieldCorrection pre-aborted and mid-run with exit 130 and zero writes", async () => {
  const ws = new MemoryWorkspace();
  ws.setFile("t1.nii.gz", new Uint8Array([1]));

  const pre = new AbortController();
  pre.abort();
  let called = 0;
  const tool1 = createN4BiasFieldCorrectionTool(async () => {
    called++;
    return { exitCode: 0, log: [], output: new Uint8Array([1]) };
  });
  assert.equal(
    (await runViaHostCommand(ws, tool1, ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nii.gz"], { signal: pre.signal })).exitCode,
    130,
  );
  assert.equal(called, 0);

  const mid = new AbortController();
  let sawAbort = false;
  const tool2 = createN4BiasFieldCorrectionTool(
    (_req, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          sawAbort = true;
          reject(new DOMException("Interrupted", "AbortError"));
        }, { once: true });
        queueMicrotask(() => mid.abort());
      }),
  );
  assert.equal(
    (await runViaHostCommand(ws, tool2, ["-d", "3", "-i", "t1.nii.gz", "-o", "out.nii.gz"], { signal: mid.signal })).exitCode,
    130,
  );
  assert.equal(sawAbort, true);
  assert.deepEqual(ws.writes, []);
});

test("ants-n4 Boutiques descriptor produces argv accepted by N4BiasFieldCorrection WASM adapter", () => {
  const desc = findToolDescriptor("ants-n4");
  assert.ok(desc);
  const argv = buildArgv(desc, {
    input: "t1.nii.gz",
    mask: "brain_mask.nii.gz",
    shrink: 4,
    output: "n4_corrected.nii.gz",
  });
  assert.equal(argv[0], "N4BiasFieldCorrection");
  const parsed = parseN4BiasFieldCorrectionArgs(argv.slice(1));
  assert.ok(parsed);
  assert.equal(parsed.input, "t1.nii.gz");
  assert.equal(parsed.mask, "brain_mask.nii.gz");
  assert.equal(parsed.output, "n4_corrected.nii.gz");
  assert.deepEqual(parsed.extraArgs, ["-s", "4"]);
});
