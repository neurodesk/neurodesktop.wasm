import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import initSqlJs from "sql.js";
import type * as Unkernel from "unkernel/node";
import { ContainerRuntime } from "../src/container/runtime.ts";

// Usage: node scripts/bench-fp-containers.ts niimath|numpy <cpus> <runs> [MNI152.nii.gz]
// Set NEURODESK_BENCH_SDK to a locally built unkernel dist/node.mjs and
// NEURODESK_BENCH_KERNEL to a bundle file to test an unpublished kernel.
// Set NEURODESK_BENCH_BUILD to a specific CVMFS build ID.
// Set NEURODESK_BENCH_GZ_LEVEL=6 to compare niimath's built-in gzip writer.
// Stdout is one JSON row per run. The first run warms the container and JIT.
const [workload, cpuArg, runArg, inputPath] = process.argv.slice(2);
const cpus = Number(cpuArg);
const runs = Number(runArg);
if ((workload !== "niimath" && workload !== "numpy") ||
    !Number.isInteger(cpus) || cpus < 1 ||
    !Number.isInteger(runs) || runs < 1 ||
    (workload === "niimath" && !inputPath)) {
  throw new Error("Usage: node scripts/bench-fp-containers.ts niimath|numpy <cpus> <runs> [MNI152.nii.gz]");
}

const sdkPath = process.env.NEURODESK_BENCH_SDK;
const kernelPath = process.env.NEURODESK_BENCH_KERNEL;
const { createKernel, MemoryFs }: typeof Unkernel = await import(
  sdkPath ? pathToFileURL(resolve(sdkPath)).href : "unkernel/node"
);
const kernel = kernelPath ? new Uint8Array(await readFile(kernelPath)) : undefined;
const workspace = new MemoryFs();
if (inputPath) workspace.writeFile("/input.nii.gz", new Uint8Array(await readFile(inputPath)));

const runtime = await ContainerRuntime.start({
  workspace,
  sqlite: await initSqlJs(),
  boot: (mounts) => createKernel({ kernel, cpus, worker: true, memoryMiB: 1536, mounts }),
});
const signal = AbortSignal.timeout(600_000);
const threads = [`OMP_NUM_THREADS=${cpus}`, `OPENBLAS_NUM_THREADS=${cpus}`];
const numpy = `
import hashlib
import json
import time
import numpy as np

rng = np.random.default_rng(618)
a, b = [rng.integers(-32768, 32768, (384, 384)).astype(np.float64) / 65536 for _ in range(2)]
with open("/proc/self/maps") as mappings:
    blas = sorted({line.split()[-1] for line in mappings if "/libblas" in line or "/libopenblas" in line})
print(json.dumps({"numpy": np.__version__, "blas": blas, "shape": list(a.shape)}), flush=True)
for _ in range(REPETITIONS):
    start = time.perf_counter()
    c = a @ b
    elapsed = 1000 * (time.perf_counter() - start)
    print(json.dumps({"milliseconds": elapsed, "sha256": hashlib.sha256(c.tobytes()).hexdigest()}), flush=True)
`;
try {
  const tool = workload === "niimath" ? "niimath" : "fsl";
  const builds = (await runtime.tools()).get(tool);
  const requestedBuild = process.env.NEURODESK_BENCH_BUILD;
  const build = requestedBuild ? builds?.find(({ id }) => id === requestedBuild) : builds?.[0];
  assert(build, `Missing arm64 ${requestedBuild ?? tool} on CVMFS`);
  const info = { cpus, build: build.id, revision: runtime.cvmfs.snapshot.revision };
  const benchmark = await runtime.run(build.id, ["getconf", "_NPROCESSORS_ONLN"], signal);
  assert.equal(benchmark.exitCode, 0, benchmark.stderr);
  assert.equal(Number(benchmark.stdout.trim()), cpus);
  if (workload === "niimath") {
    const level = process.env.NEURODESK_BENCH_GZ_LEVEL;
    if (level !== undefined && !/^[1-9]$/.test(level)) throw new Error("Expected a gzip level of 1 through 9");
    const gzipEnv = level === undefined ? [] : [`NIIMATH_GZ_LEVEL=${level}`];
    const cases = [
      { operation: "smooth", args: ["-s", "1"] },
      { operation: "otsu", args: ["-otsu"] },
    ];
    for (let i = 0; i <= runs; i++) {
      for (const { operation, args } of cases) {
        const name = `${operation}.nii.gz`;
        const result = await runtime.run(build.id, ["env", ...threads, ...gzipEnv, "FSLOUTPUTTYPE=NIFTI_GZ", "niimath", "input.nii.gz", ...args, name], signal);
        assert.equal(result.exitCode, 0, result.stderr || result.stdout);
        const output = workspace.readFile(`/${name}`);
        const sha256 = createHash("sha256").update(gunzipSync(output)).digest("hex");
        console.log(JSON.stringify({ ...info, workload, operation, gzipLevel: level ?? "default", bytes: output.length,
          warmup: i === 0, milliseconds: result.milliseconds, sha256 }));
      }
    }
  } else {
    const python = `/opt/fsl-${build.version}/bin/python3`;
    const result = await runtime.run(build.id, ["env", ...threads, python, "-c", `REPETITIONS = ${runs + 1}\n${numpy}`], signal);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    const [metadata, ...samples] = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(samples.length, runs + 1);
    samples.forEach((sample, i) => console.log(JSON.stringify({ ...info, ...metadata, workload, warmup: i === 0, ...sample })));
  }
} finally {
  await runtime.stop();
}
