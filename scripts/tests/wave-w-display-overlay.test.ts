import assert from "node:assert/strict";
import test from "node:test";
import type { WorkerKernel } from "unkernel/web";
import type { ContainerRuntime, RunResult } from "../../src/container/runtime.ts";
import type { XServer } from "../../src/container/xserver.ts";
import type { DisplayView, DisplayViewOptions } from "../../src/app/display-tab.ts";
import { createDisplayOverlayHost } from "../../src/app/display-overlay.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeViewRecord {
  id: number;
  statusText: string;
  statusGen: number;
  disposed: boolean;
  refreshes: number;
  options?: DisplayViewOptions;
  view: DisplayView;
  setExternalStatus(text: string): number;
}

function makeFakeViewFactory() {
  const created: FakeViewRecord[] = [];
  const factory = (
    _vm: WorkerKernel,
    _x: XServer,
    _onWindows: unknown,
    options?: DisplayViewOptions,
  ): DisplayView => {
    const rec: FakeViewRecord = {
      id: created.length + 1,
      statusText: "",
      statusGen: 0,
      disposed: false,
      refreshes: 0,
      options,
      setExternalStatus(text: string) {
        rec.statusText = text;
        return ++rec.statusGen;
      },
      view: {
        element: undefined as unknown as HTMLElement,
        status(text: string) {
          rec.statusText = text;
          return ++rec.statusGen;
        },
        clearStatus(token: number | undefined) {
          if (token !== undefined && rec.statusGen === token) {
            rec.statusText = "";
            rec.statusGen++;
          }
        },
        getScaleMode: () => "fit",
        setScaleMode() {},
        refreshStatus() {
          rec.refreshes++;
        },
        focus() {},
        shown() {},
        hidden() {},
        dispose() {
          rec.disposed = true;
        },
      },
    };
    created.push(rec);
    return rec.view;
  };
  return { created, factory };
}

test("Wave W Track 1: DisplayOverlayHost enforces token-owned status clearing, replacement-view isolation, and invalidated launch cleanup", async () => {
  const notifications: Array<{ text: string; state?: string }> = [];
  let stopCallbackCount = 0;
  const { created, factory } = makeFakeViewFactory();

  const host = createDisplayOverlayHost({
    testId: "test-overlay",
    onStatus: (text, state) => notifications.push({ text, state }),
    onDisplayStop: () => {
      stopCallbackCount++;
    },
    createView: factory,
  });

  // Runtime A with controllable launch & exit
  let epochA = 0;
  let runningA = true;
  let rootGateA = deferred<{ exited: Promise<RunResult>; kill: () => void }>();
  const exitGateA = deferred<RunResult>();
  const fakeXA = {
    get state() {
      return runningA ? "running" : "idle";
    },
    get running() {
      return runningA;
    },
    imageMiB: () => 42,
    async start() {
      runningA = true;
    },
    async stop() {
      runningA = false;
    },
    async restart() {
      runningA = true;
    },
  } as unknown as XServer;

  const rtA = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    get displayEpoch() {
      return epochA;
    },
    async xserver() {
      return fakeXA;
    },
    launch() {
      return rootGateA.promise;
    },
    async stopDisplay() {
      epochA++;
      runningA = false;
    },
    async restartDisplay() {
      epochA++;
      runningA = true;
    },
  } as unknown as ContainerRuntime;

  // 1. Launch app on runtime A while root preparation is pending; bridge stop clears "Starting fsleyes…" immediately!
  const launchP = host.launchApp(rtA, "fsl", "fsleyes", ["/data/t1.nii.gz"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(created.length, 1);
  const viewA = created[0];
  assert.equal(viewA.statusText, "Starting fsleyes…");

  await host.stopDisplay(rtA);
  assert.equal(viewA.statusText, "", "stopDisplay must clear invalidated launch status immediately");

  // Resolve pending launch rejection/exit after stop -> must not notify for stale epoch!
  rootGateA.resolve({ exited: exitGateA.promise, kill() {} });
  await launchP;
  exitGateA.resolve({ exitCode: 1, stdout: "", stderr: "boom", changed: [], milliseconds: 10 });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(notifications, [], "non-zero exit from stale epoch must not emit failure notification");

  // 2. Overlay Stop button invokes onDisplayStop AND routes through host.stopDisplay without wiping overlay error text.
  runningA = true;
  rootGateA = deferred();
  const launchP2 = host.launchApp(rtA, "fsl", "fsleyes", []);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(viewA.statusText, "Starting fsleyes…");
  viewA.setExternalStatus("Stop X11 failed: busy mount");
  await viewA.options!.onStop!();
  assert.equal(stopCallbackCount, 1, "overlay Stop must invoke onDisplayStop");
  assert.equal(
    viewA.statusText,
    "Stop X11 failed: busy mount",
    "invalidated launch cleanup must never erase newer overlay error text",
  );
  rootGateA.reject(new Error("aborted"));
  await assert.rejects(() => launchP2, /aborted/);
  assert.equal(viewA.statusText, "Stop X11 failed: busy mount");

  // 3. Replacement view on Runtime B is NEVER cleared by late exit from Runtime A!
  runningA = true;
  const exitA2 = deferred<RunResult>();
  rootGateA = deferred();
  const launchA3 = host.launchApp(rtA, "fsl", "appA", []);
  await Promise.resolve();
  await Promise.resolve();
  rootGateA.resolve({ exited: exitA2.promise, kill() {} });
  await launchA3;

  let epochB = 0;
  const fakeXB = {
    state: "running",
    running: true,
    imageMiB: () => 50,
    async start() {},
  } as unknown as XServer;
  const rootGateB = deferred<{ exited: Promise<RunResult>; kill: () => void }>();
  const rtB = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    get displayEpoch() {
      return epochB;
    },
    async xserver() {
      return fakeXB;
    },
    launch() {
      return rootGateB.promise;
    },
    async stopDisplay() {
      epochB++;
    },
    async restartDisplay() {
      epochB++;
    },
  } as unknown as ContainerRuntime;

  const launchB = host.launchApp(rtB, "fsl", "appB", []);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(created.length, 2);
  const viewB = created[1];
  assert.equal(viewA.disposed, true);
  assert.equal(viewB.statusText, "Starting appB…");

  // Late exit from runtime A must target disposed viewA, NEVER viewB (even though token numbers match!).
  exitA2.resolve({ exitCode: 0, stdout: "", stderr: "", changed: [], milliseconds: 5 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(viewB.statusText, "Starting appB…", "late exit on runtime A must not clear view B's status");

  rootGateB.reject(new Error("cancel B"));
  await assert.rejects(() => launchB, /cancel B/);
  assert.equal(viewB.statusText, "");

  // 4. Startup aborts if epoch changes while awaiting xserver() or x.start(); dispose() is idempotent.
  let epochC = 0;
  const xStartGate = deferred<void>();
  const fakeXC = {
    state: "idle",
    running: false,
    imageMiB: () => 10,
    start: () => xStartGate.promise,
  } as unknown as XServer;
  const rtC = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    get displayEpoch() {
      return epochC;
    },
    async xserver() {
      return fakeXC;
    },
    async stopDisplay() {
      epochC++;
    },
    async restartDisplay() {
      epochC++;
    },
  } as unknown as ContainerRuntime;

  const openC = host.openForRuntime(rtC);
  await Promise.resolve();
  await Promise.resolve();
  epochC++;
  xStartGate.resolve();
  await assert.rejects(() => openC, /stopped or restarted/i);

  host.dispose();
  host.dispose();
  assert.equal(host.isOpen(), false);
});

test("Wave W Round 2: disposed DisplayOverlayHost never reopens when pending xserver() resolves", async () => {
  const { created, factory } = makeFakeViewFactory();
  const host = createDisplayOverlayHost({
    onStatus() {},
    createView: factory,
  });

  const xGate = deferred<XServer>();
  const fakeX = {
    state: "running",
    running: true,
    imageMiB: () => 5,
    async start() {},
  } as unknown as XServer;
  const rt = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    displayEpoch: 0,
    xserver: () => xGate.promise,
    async stopDisplay() {},
    async restartDisplay() {},
  } as unknown as ContainerRuntime;

  const openP = host.openForRuntime(rt);
  host.dispose();
  xGate.resolve(fakeX);
  await assert.rejects(() => openP, /disposed/i);
  assert.equal(created.length, 0, "disposed host must not mount a new view when xserver() resolves");
  assert.equal(host.isOpen(), false);
});

test("Wave W Round 2: resolveGuiGuestFileArg rejects directories and symlinks", async () => {
  const { Workspace } = await import("../../src/app/files.ts");
  const { LocalMemoryFs } = await import("../../src/storage/memory-fs.ts");
  const { resolveGuiGuestFileArg } = await import("../../src/jupyter/runtime-host.ts");

  const mem = new LocalMemoryFs();
  mem.mkdirp("/sub-01");
  mem.writeFile("/sub-01/t1.nii.gz", new Uint8Array([1, 2, 3]));
  mem.writeLink("/sub-01/link.nii.gz", "/sub-01/t1.nii.gz");
  const ws = new Workspace(mem);

  const ok = await resolveGuiGuestFileArg(ws, "sub-01/t1.nii.gz");
  assert.equal(ok.guestPath, "/data/sub-01/t1.nii.gz");

  await assert.rejects(
    () => resolveGuiGuestFileArg(ws, "sub-01"),
    /Cannot open directory/i,
  );
  await assert.rejects(
    () => resolveGuiGuestFileArg(ws, "sub-01/link.nii.gz"),
    /non-regular entry.*symlink/i,
  );

  // If the file is replaced with a new inode WHILE workspace.stat() is awaiting, reject instead of binding the replacement!
  const origStat = ws.stat.bind(ws);
  let replaced = false;
  ws.stat = async (p: string) => {
    const res = await origStat(p);
    if (!replaced && p === "sub-01/t1.nii.gz") {
      replaced = true;
      mem.rm("/sub-01/t1.nii.gz", { force: true });
      mem.writeFile("/sub-01/t1.nii.gz", new Uint8Array([9, 9, 9]));
    }
    return res;
  };
  await assert.rejects(
    () => resolveGuiGuestFileArg(ws, "sub-01/t1.nii.gz"),
    /replaced during GUI file validation/i,
  );
  assert.equal(replaced, true);
});

test("Wave W Round 3: disposed or superseded Display view cannot emit onNotify to parent status", async () => {
  const notifications: string[] = [];
  const { created, factory } = makeFakeViewFactory();
  const host = createDisplayOverlayHost({
    onStatus: (text) => notifications.push(text),
    createView: factory,
  });

  const fakeX = { state: "running", running: true, imageMiB: () => 5, async start() {} } as unknown as XServer;
  const rtA = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    displayEpoch: 0,
    async xserver() { return fakeX; },
    async stopDisplay() {},
    async restartDisplay() {},
  } as unknown as ContainerRuntime;
  const rtB = {
    hasDisplay: true,
    kernel: {} as WorkerKernel,
    displayEpoch: 0,
    async xserver() { return fakeX; },
    async stopDisplay() {},
    async restartDisplay() {},
  } as unknown as ContainerRuntime;

  await host.openForRuntime(rtA);
  const viewA = created[0];
  viewA.options?.onNotify?.("active A", "info");
  assert.deepEqual(notifications, ["active A"]);

  // Supersede viewA with viewB -> stale notifications from viewA must be ignored!
  await host.openForRuntime(rtB);
  const viewB = created[1];
  viewA.options?.onNotify?.("stale A", "error");
  assert.deepEqual(notifications, ["active A"], "superseded view must not overwrite parent status");

  // Dispose host -> notifications from viewB must also be ignored!
  host.dispose();
  viewB.options?.onNotify?.("stale B", "error");
  assert.deepEqual(notifications, ["active A"], "disposed view must not overwrite parent status");
});

test("Wave W Round 5: GUI file launch guards detect same-mount size/mtime replacement and reject initially-missing memory files", async () => {
  const { Workspace } = await import("../../src/app/files.ts");
  const { LocalMemoryFs } = await import("../../src/storage/memory-fs.ts");
  const { LocalMounts } = await import("../../src/storage/local-mounts.ts");
  const { buildGuiFileLaunchGuards, resolveGuiGuestFileArg } = await import("../../src/jupyter/runtime-host.ts");

  const mem = new LocalMemoryFs();
  const ws = new Workspace(mem);
  const mounts = new LocalMounts({ workspace: ws });
  try {
    let content = "1234";
    let mtime = 1_700_000_000_000;
    const fileHandle = {
      kind: "file",
      name: "scan.nii",
      async getFile() {
        return new File([content], "scan.nii", { lastModified: mtime });
      },
      async isSameEntry(other: unknown) {
        return other === fileHandle;
      },
    } as unknown as FileSystemFileHandle;

    const dir = {
      kind: "directory",
      name: "study",
      async queryPermission() { return "granted"; },
      async requestPermission() { return "granted"; },
      async isSameEntry(other: unknown) { return other === dir; },
      async *entries() { yield ["scan.nii", fileHandle] as const; },
      async *values() { yield fileHandle; },
      async getFileHandle(name: string) {
        if (name === "scan.nii") return fileHandle;
        throw new DOMException("Not found", "NotFoundError");
      },
      async getDirectoryHandle() {
        throw new DOMException("Not found", "NotFoundError");
      },
    } as unknown as FileSystemDirectoryHandle;

    const mounted = await mounts.mountHandle(dir, "read");
    const bound = await resolveGuiGuestFileArg(ws, `${mounted.name}/scan.nii`, mounts);
    assert.equal(bound.mountId, mounted.mountId);
    assert.equal(bound.fileSize, 4);
    assert.equal(bound.fileMtimeMs, mtime);

    // 1. Replacing scan.nii inside the same mount with different mtime (same size) is rejected during app selection!
    mtime += 2000;
    const freshAfterMtime = await resolveGuiGuestFileArg(ws, `${mounted.name}/scan.nii`, mounts);
    await assert.rejects(
      () =>
        buildGuiFileLaunchGuards({
          workspace: ws,
          localMounts: mounts,
          rawPath: `${mounted.name}/scan.nii`,
          fresh: freshAfterMtime,
          binding: bound,
        }),
      /changed or was replaced during app selection/i,
    );

    // 2. Replacing scan.nii with different size before spawn is rejected by revalidateFile()!
    const guards = await buildGuiFileLaunchGuards({
      workspace: ws,
      localMounts: mounts,
      rawPath: `${mounted.name}/scan.nii`,
      fresh: freshAfterMtime,
      binding: freshAfterMtime,
    });
    content = "123456";
    await assert.rejects(() => guards.revalidateFile(), /changed or was replaced before GUI launch/i);

    // 3. An initially-missing in-memory file appearing during workspace.stat() must be rejected!
    const origStat = ws.stat.bind(ws);
    ws.stat = async (p: string) => {
      if (p === "late.nii") {
        mem.writeFile("/late.nii", new Uint8Array([1, 2, 3]));
      }
      return origStat(p);
    };
    await assert.rejects(
      () => resolveGuiGuestFileArg(ws, "late.nii", mounts),
      /replaced during GUI file validation/i,
    );
  } finally {
    mounts.dispose();
  }
});
