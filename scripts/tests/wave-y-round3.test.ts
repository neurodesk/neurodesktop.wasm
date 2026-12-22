import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { ArchiveLibrary } from "../../src/archives/library.ts";
import { ArchiveStorage } from "../../src/archives/storage.ts";
import type { ArchiveSource } from "../../src/archives/source.ts";
import type { ContainerRuntime } from "../../src/container/runtime.ts";
import { setCvmfsBudgetPreset } from "../../src/cvmfs/cache.ts";
import { createSessionsBridge } from "../../src/jupyter/sessions-bridge.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import type { MountableRuntime } from "../../src/storage/local-mount-types.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { MemoryMountHandleStore } from "../../src/storage/mount-handles.ts";
import { extractStaticRelativeImports } from "../bundle-static-imports.mjs";
import { CHECK_NO_SURVIVING_PROCS_SH } from "../smoke-utils.ts";

function fakeDirHandle(name: string): FileSystemDirectoryHandle {
  const handle = {
    kind: "directory",
    name,
    async queryPermission() {
      return "granted" as PermissionState;
    },
    async requestPermission() {
      return "granted" as PermissionState;
    },
    async isSameEntry(other: unknown) {
      return other === handle;
    },
    async *entries() {},
    async *values() {},
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

test("Wave Y Round 3: extractStaticRelativeImports uses AST parsing (comments, empty re-exports, template literals)", () => {
  const src = [
    `import/**/{a}from"./named.js";`,
    `export{}from"./empty-reexport.js";`,
    `export*as ns from"../star-ns.js";`,
    `const tpl = \`\nimport "./fake-in-template.js";\nexport * from "./also-fake.js";\n\`;`,
    `const str = ";import './fake-in-string.js'";`,
    `const dyn = () => import("./dynamic.js");`,
  ].join("\n");

  const found = extractStaticRelativeImports(src);
  assert.deepEqual(found, ["./named.js", "./empty-reexport.js", "../star-ns.js"]);
});

test("Wave Y Round 3: LocalMounts.allowWrites survives attachRuntime(undefined) and replacement runtime mid-unmountFolder", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const store = new MemoryMountHandleStore();
  const mounts = new LocalMounts({ workspace, handleStore: store });

  let enterUnmount!: () => void;
  const unmountEntered = new Promise<void>((r) => {
    enterUnmount = r;
  });
  let releaseUnmount!: () => void;
  const unmountGate = new Promise<void>((r) => {
    releaseUnmount = r;
  });

  const rt1Calls: string[] = [];
  const rt1: MountableRuntime = {
    async mountFolder(name, _fs, opts) {
      rt1Calls.push(`mount:${name}:${opts?.readOnly ? "ro" : "rw"}`);
      return { unmount: async () => {} };
    },
    async unmountFolder(name) {
      rt1Calls.push(`unmount:${name}`);
      enterUnmount();
      await unmountGate;
    },
  };

  const rt2Calls: string[] = [];
  const rt2: MountableRuntime = {
    async mountFolder(name, _fs, opts) {
      rt2Calls.push(`mount:${name}:${opts?.readOnly ? "ro" : "rw"}`);
      return { unmount: async () => {} };
    },
    async unmountFolder(name) {
      rt2Calls.push(`unmount:${name}`);
    },
  };

  try {
    const mounted = await mounts.mountHandle(fakeDirHandle("study"), "read", { persist: false });
    await mounts.attachRuntime(rt1);
    assert.deepEqual(rt1Calls, ["mount:study:ro"]);

    const allowP = mounts.allowWrites(mounted.name);
    await unmountEntered;

    // While rt1.unmountFolder is awaiting, detach rt1 and attach replacement rt2.
    await mounts.attachRuntime(undefined);
    const attachRt2P = mounts.attachRuntime(rt2);
    releaseUnmount();

    const upgraded = await allowP;
    await attachRt2P;

    assert.equal(upgraded.access, "readwrite");
    assert.deepEqual(
      rt1Calls,
      ["mount:study:ro", "unmount:study"],
      "allowWrites must not remount onto detached rt1 after unmountFolder resolves",
    );
    assert.deepEqual(
      rt2Calls,
      ["mount:study:rw"],
      "replacement rt2 must receive the upgraded readwrite mount cleanly",
    );
  } finally {
    mounts.dispose();
  }
});

test("Wave Y Round 3: createSessionsBridge forwards expectedStopCount and rejects stale runtime in startKernel/startTerminal", async () => {
  const fakeRun = { id: "run-1" } as unknown as ContainerRuntime;
  let currentRun: ContainerRuntime | undefined = fakeRun;
  const seenStopCounts: Array<number | undefined> = [];
  const activeKernels = new Set<never>();
  const activeTerminals = new Set<never>();

  let bindCalled = false;
  const bridge = createSessionsBridge({
    ensureRuntime: async (expectedStopCount) => {
      seenStopCounts.push(expectedStopCount);
      return fakeRun;
    },
    getCurrentRuntime: () => currentRun,
    getModuleSystem: async () => {
      // Simulate Stop VM occurring while getModuleSystem is awaiting.
      currentRun = undefined;
      return {
        bindForCaller: async () => {
          bindCalled = true;
        },
        shell: async () => {
          throw new Error("should not reach shell() on stopped runtime");
        },
      } as never;
    },
    normalizePath: (p) => p,
    activeKernels,
    activeTerminals,
  });

  await assert.rejects(
    () => bridge.startKernel("fsl_arm64_6.0.7_20260101", "", 7),
    /Container runtime was stopped during kernel startup/,
  );
  assert.equal(bindCalled, false, "startKernel must not call bindForCaller after runtime stops during getModuleSystem");
  assert.deepEqual(seenStopCounts, [7]);
  assert.equal(activeKernels.size, 0);

  currentRun = fakeRun;
  await assert.rejects(
    () =>
      bridge.startTerminal(
        80,
        24,
        "",
        () => {},
        () => {},
        () => false,
        9,
      ),
    /Container runtime was stopped during terminal startup/,
  );
  assert.deepEqual(seenStopCounts, [7, 9]);
  assert.equal(activeTerminals.size, 0);
});

test("Wave Y Round 3: ArchiveLibrary.saveBuild cancels cleanly while getStorage() is awaiting OPFS", async () => {
  let resolveStorage!: (s: ArchiveStorage | undefined) => void;
  const storageReady = new Promise<ArchiveStorage | undefined>((r) => {
    resolveStorage = r;
  });
  let saveCalled = false;
  const fakeStorage = {
    async save() {
      saveCalled = true;
      return new File([], "fake.simg");
    },
    async listSaved() {
      return [];
    },
    async remove() {
      return { ok: true };
    },
  } as unknown as ArchiveStorage;

  const lib = new ArchiveLibrary(() => storageReady);
  const build = "niimath_arm64_1.0.0_20260101";
  const ac = new AbortController();
  const states: string[] = [];

  const saveP = lib.saveBuild(build, (ev) => states.push(ev.state), { signal: ac.signal });
  assert.equal(lib.isSaving(build), true, "build must be tracked active before getStorage resolves");

  // Cancel via AbortSignal while getStorage() is still pending.
  ac.abort(new DOMException("Aborted", "AbortError"));
  resolveStorage(fakeStorage);

  await assert.rejects(saveP, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
  assert.equal(saveCalled, false, "storage.save must not be called after cancellation during getStorage()");
  assert.equal(lib.isSaving(build), false);
  assert.deepEqual(states, ["starting", "cancelled"]);
});

test("Wave Y Round 3: CHECK_NO_SURVIVING_PROCS_SH checks each process independently and surfaces pgrep errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "nd-pgrep-test-"));
  const fakePgrep = join(dir, "pgrep");
  try {
    const runWithPgrep = (scriptBody: string) => {
      writeFileSync(fakePgrep, `#!/bin/sh\n${scriptBody}\n`);
      chmodSync(fakePgrep, 0o755);
      try {
        execFileSync("/bin/sh", ["-c", CHECK_NO_SURVIVING_PROCS_SH, "check-procs", "Xorg", "openbox", "xev"], {
          env: { PATH: `${dir}:/usr/bin:/bin` },
          stdio: "pipe",
        });
        return { exitCode: 0, stderr: "" };
      } catch (err) {
        const e = err as { status?: number; stderr?: Buffer };
        return { exitCode: e.status ?? -1, stderr: e.stderr?.toString("utf8") ?? "" };
      }
    };

    // All three return 1 (not running) -> exit 0.
    assert.equal(runWithPgrep("exit 1").exitCode, 0);

    // One process returns 0 (still running) -> exit 10.
    const alive = runWithPgrep('[ "$2" = "openbox" ] && exit 0; exit 1');
    assert.equal(alive.exitCode, 10);
    assert.match(alive.stderr, /still running: openbox/);

    // Earlier process errors with exit 2 while later processes return 1 -> must surface exit 2 (not mask!).
    const errored = runWithPgrep('[ "$2" = "Xorg" ] && exit 2; exit 1');
    assert.equal(errored.exitCode, 2);
    assert.match(errored.stderr, /pgrep failed for Xorg \(exit 2\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave Y Round 4: setCvmfsBudgetPreset surfaces localStorage write failures", () => {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        setItem() {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
        getItem() {
          return null;
        },
      },
    });
    assert.throws(() => setCvmfsBudgetPreset("4g"), /Quota exceeded/);
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, "localStorage", prevDescriptor);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
});

test("Wave Y Round 4: ArchiveLibrary.saveBuild cleans up active state and listener when initial progress callback throws", async () => {
  const lib = new ArchiveLibrary(async () => undefined);
  const build = "niimath_arm64_1.0.0_20260101";
  const ac = new AbortController();

  await assert.rejects(
    () =>
      lib.saveBuild(
        build,
        () => {
          throw new Error("progress UI exploded");
        },
        { signal: ac.signal },
      ),
    /progress UI exploded/,
  );
  assert.equal(lib.isSaving(build), false, "isSaving must be cleared even when initial progress callback throws");

  // Retry must NOT fail with "Already saving".
  await assert.rejects(
    () => lib.saveBuild(build),
    /OPFS.*unavailable/i,
  );
  assert.equal(lib.isSaving(build), false);
});

test("Wave Y Round 4: ArchiveStorage.save aborted during verification does not commit complete=true", async () => {
  const files = new Map<string, Uint8Array>();
  let imageGetFileCount = 0;
  let enterVerify!: () => void;
  const verifyEntered = new Promise<void>((r) => {
    enterVerify = r;
  });
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((r) => {
    releaseVerify = r;
  });

  const makeFileHandle = (name: string) => ({
    kind: "file",
    name,
    async getFile() {
      if (name === "image.simg") {
        imageGetFileCount++;
        if (imageGetFileCount === 2) {
          // Second getFile() is right after writer.close() at the start of verification.
          enterVerify();
          await verifyGate;
        }
      }
      const bytes = files.get(name) ?? new Uint8Array();
      return new File([bytes.slice()], name);
    },
    async createWritable() {
      let buf = (files.get(name) ?? new Uint8Array()).slice();
      let pos = 0;
      return {
        async seek(offset: number) {
          pos = offset;
        },
        async write(data: Uint8Array | string) {
          const chunk = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
          const next = new Uint8Array(Math.max(buf.byteLength, pos + chunk.byteLength));
          next.set(buf);
          next.set(chunk, pos);
          buf = next;
          pos += chunk.byteLength;
        },
        async close() {
          files.set(name, buf);
        },
        async abort() {},
      };
    },
  });

  const buildDir = {
    kind: "directory",
    name: "niimath_arm64_1.0.0_20260101",
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!opts?.create && !files.has(name)) {
        throw new DOMException("Not found", "NotFoundError");
      }
      return makeFileHandle(name);
    },
  };
  const rootDir = {
    kind: "directory",
    name: "archives",
    async getDirectoryHandle() {
      return buildDir;
    },
  } as unknown as FileSystemDirectoryHandle;

  const storage = new (ArchiveStorage as unknown as new (root: FileSystemDirectoryHandle) => ArchiveStorage)(rootDir);
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const fakeSource = {
    key: "https://example.test/niimath.simg",
    async fetch() {
      return {
        response: new Response(payload, {
          status: 200,
          headers: { "Content-Length": String(payload.byteLength), ETag: '"etag-1"' },
        }),
      };
    },
  } as unknown as ArchiveSource;

  const ac = new AbortController();
  const saveP = storage.save("niimath_arm64_1.0.0_20260101", fakeSource, ac.signal, () => {});
  await verifyEntered;
  ac.abort(new DOMException("Aborted during verification", "AbortError"));
  releaseVerify();

  await assert.rejects(saveP, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
  const metaRaw = files.get("state.json");
  assert.ok(metaRaw, "state.json should exist");
  const meta = JSON.parse(new TextDecoder().decode(metaRaw)) as { complete?: boolean };
  assert.equal(meta.complete, false, "aborted verification must never commit complete=true");
});

function makeMinimalArm64Sif(): Uint8Array<ArrayBuffer> {
  const start = 128;
  const data = 1024;
  const sqSize = 96;
  const buf = new Uint8Array(data + sqSize);
  const view = new DataView(buf.buffer);
  const magic = new TextEncoder().encode("SIF_MAGIC\x0001\x0004\x00");
  buf.set(magic, 32);
  view.setBigUint64(88, 1n, true); // descriptor count
  view.setBigUint64(96, BigInt(start), true); // descriptor table start
  view.setBigUint64(112, BigInt(data), true); // data start
  view.setBigUint64(120, BigInt(sqSize), true); // data size

  // Partition descriptor at `start`
  view.setUint32(start, 0x4004, true); // DataPartition
  buf[start + 4] = 1; // used
  view.setBigUint64(start + 17, BigInt(data), true); // offset
  view.setBigUint64(start + 25, BigInt(sqSize), true); // size
  view.setUint32(start + 201, 1, true); // SquashFS
  view.setUint32(start + 205, 2, true); // System partition
  buf.set(new TextEncoder().encode("04\0"), start + 209); // arm64 arch

  // SquashFS v4 superblock at `data`
  view.setUint32(data, 0x73717368, true); // hsqs magic
  view.setUint16(data + 28, 4, true); // version 4
  view.setBigUint64(data + 40, BigInt(sqSize), true); // bytes_used
  return buf;
}

test("Wave Y Round 5: ArchiveStorage.save aborted during final state.json write aborts writer and leaves complete=false", async () => {
  const files = new Map<string, Uint8Array>();
  let stateWriteCount = 0;
  let stateWriterAborted = false;
  let enterFinalStateWrite!: () => void;
  const finalWriteEntered = new Promise<void>((r) => {
    enterFinalStateWrite = r;
  });
  let releaseFinalStateWrite!: () => void;
  const finalWriteGate = new Promise<void>((r) => {
    releaseFinalStateWrite = r;
  });

  const makeFileHandle = (name: string) => ({
    kind: "file",
    name,
    async getFile() {
      const bytes = files.get(name) ?? new Uint8Array();
      return new File([bytes.slice()], name);
    },
    async createWritable() {
      let buf = (files.get(name) ?? new Uint8Array()).slice();
      let pos = 0;
      return {
        async seek(offset: number) {
          pos = offset;
        },
        async write(data: Uint8Array | string) {
          if (name === "state.json") {
            stateWriteCount++;
            if (stateWriteCount === 2) {
              // Second state.json write is the `complete: true` commit after systemPartition().
              enterFinalStateWrite();
              await finalWriteGate;
            }
          }
          const chunk = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
          const next = new Uint8Array(Math.max(buf.byteLength, pos + chunk.byteLength));
          next.set(buf);
          next.set(chunk, pos);
          buf = next;
          pos += chunk.byteLength;
        },
        async close() {
          files.set(name, buf);
        },
        async abort() {
          if (name === "state.json") stateWriterAborted = true;
        },
      };
    },
  });

  const buildDir = {
    kind: "directory",
    name: "niimath_arm64_1.0.0_20260101",
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      if (!opts?.create && !files.has(name)) {
        throw new DOMException("Not found", "NotFoundError");
      }
      return makeFileHandle(name);
    },
  };
  const rootDir = {
    kind: "directory",
    name: "archives",
    async getDirectoryHandle() {
      return buildDir;
    },
  } as unknown as FileSystemDirectoryHandle;

  const storage = new (ArchiveStorage as unknown as new (root: FileSystemDirectoryHandle) => ArchiveStorage)(rootDir);
  const sif = makeMinimalArm64Sif();
  const fakeSource = {
    key: "https://example.test/niimath.simg",
    async fetch() {
      return {
        response: new Response(sif, {
          status: 200,
          headers: { "Content-Length": String(sif.byteLength), ETag: '"etag-sif"' },
        }),
      };
    },
  } as unknown as ArchiveSource;

  const ac = new AbortController();
  const saveP = storage.save("niimath_arm64_1.0.0_20260101", fakeSource, ac.signal, () => {});
  await finalWriteEntered;
  ac.abort(new DOMException("Aborted during final metadata write", "AbortError"));
  releaseFinalStateWrite();

  await assert.rejects(saveP, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
  assert.equal(stateWriterAborted, true, "state.json writer must be aborted before close()");
  const metaRaw = files.get("state.json");
  assert.ok(metaRaw, "initial state.json should remain intact");
  const meta = JSON.parse(new TextDecoder().decode(metaRaw)) as { complete?: boolean };
  assert.equal(meta.complete, false, "aborted final metadata write must never commit complete=true");
});
