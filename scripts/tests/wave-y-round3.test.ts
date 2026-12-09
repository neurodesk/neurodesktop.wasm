import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { ArchiveLibrary } from "../../src/archives/library.ts";
import type { ArchiveStorage } from "../../src/archives/storage.ts";
import type { ContainerRuntime } from "../../src/container/runtime.ts";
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
        bindForCaller: async () => {},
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
