import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { Workspace } from "../../src/app/files.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { LazyLocalMounts } from "../../src/storage/local-mounts-lazy.ts";
import {
  hasSavedMountHandles,
  MOUNT_HANDLES_CHANNEL_NAME,
} from "../../src/storage/mount-handles-schema.ts";
import { IdbMountHandleStore } from "../../src/storage/mount-handles.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import {
  commitCopyToWorkspace,
  planCopyToWorkspace,
} from "../../src/storage/mount-transfer.ts";
import type { FolderPicker, MountableRuntime } from "../../src/storage/local-mount-types.ts";

function makeFakeDir(name: string, id: string, files: Record<string, string> = { "README.txt": "hello" }) {
  const fileMap = new Map(Object.entries(files));
  const handle = {
    kind: "directory" as const,
    name,
    __fakeId: id,
    async queryPermission() {
      return "granted" as PermissionState;
    },
    async requestPermission() {
      return "granted" as PermissionState;
    },
    async isSameEntry(other: unknown) {
      return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === id);
    },
    async *values(): AsyncIterableIterator<unknown> {
      for (const [fname, content] of fileMap) {
        const bytes = new TextEncoder().encode(content);
        yield {
          kind: "file",
          name: fname,
          async getFile() {
            return new File([bytes], fname, { lastModified: 1700000000000 });
          },
        };
      }
    },
    async *entries(): AsyncIterableIterator<[string, unknown]> {
      for (const [fname, content] of fileMap) {
        const bytes = new TextEncoder().encode(content);
        yield [
          fname,
          {
            kind: "file",
            name: fname,
            async getFile() {
              return new File([bytes], fname, { lastModified: 1700000000000 });
            },
          },
        ];
      }
    },
    async getFileHandle(fname: string) {
      if (!fileMap.has(fname)) throw new DOMException("Not found", "NotFoundError");
      const bytes = new TextEncoder().encode(fileMap.get(fname)!);
      return {
        kind: "file",
        name: fname,
        async getFile() {
          return new File([bytes], fname, { lastModified: 1700000000000 });
        },
      };
    },
    async getDirectoryHandle() {
      throw new DOMException("Not found", "NotFoundError");
    },
  } as unknown as FileSystemDirectoryHandle;
  return handle;
}

test("Wave V Track 1: hasSavedMountHandles detects empty vs populated DB without leaving empty DB behind", async () => {
  const dbName = `wave-v-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  assert.equal(await hasSavedMountHandles(dbName), false);

  const dbsAfterColdProbe = await indexedDB.databases();
  assert.equal(
    dbsAfterColdProbe.some((d) => d.name === dbName),
    false,
    "cold probe via indexedDB.databases() must not create an empty database",
  );

  const store = new IdbMountHandleStore(dbName);
  try {
    const cloneable = { kind: "directory", name: "bids_probe" } as unknown as FileSystemDirectoryHandle;
    const saved = await store.upsert({ alias: "bids_probe", label: "bids_probe", handle: cloneable });
    assert.equal(await hasSavedMountHandles(dbName), true, "probe must see newly saved handle");

    await store.remove(saved.id);
    assert.equal(await hasSavedMountHandles(dbName), false, "probe returns false once store is empty");
  } finally {
    store.close();
  }
});

test("Wave V Track 1: LazyLocalMounts defers loading on cold profile, picks before import, replays runtime, retries load error, and handles BroadcastChannel", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const order: string[] = [];
  let loadCalls = 0;
  let pickResult: Awaited<ReturnType<FolderPicker["pick"]>> = undefined;

  const picker: FolderPicker = {
    capability: "fsa",
    async pick() {
      order.push("pick");
      return pickResult;
    },
  };

  let failFirstLoad = true;
  const loader = async () => {
    loadCalls++;
    order.push(`load#${loadCalls}`);
    if (failFirstLoad) {
      failFirstLoad = false;
      throw new Error("Transient chunk fetch error");
    }
    return await import("../../src/storage/local-mounts.ts");
  };

  let probeVal = false;
  const lazy = new LazyLocalMounts(
    { workspace: ws },
    {
      picker,
      loader,
      probe: async () => probeVal,
      dbName: `wave-v-lazy-main-${Date.now()}`,
    },
  );

  try {
    // 1. Cold restore does NOT load local-mounts.ts.
    const coldEntries = await lazy.restore();
    assert.deepEqual(coldEntries, []);
    assert.equal(loadCalls, 0);
    assert.equal(lazy.loaded, false);

    // 2. attachRuntime before load does NOT trigger load, and records latest runtime.
    const mountedInVm: string[] = [];
    const runtimeA: MountableRuntime = {
      async mountFolder(name) {
        mountedInVm.push(`A:${name}`);
        return { async unmount() {} };
      },
      async unmountFolder() {},
    };
    const runtimeB: MountableRuntime = {
      async mountFolder(name) {
        mountedInVm.push(`B:${name}`);
        return { async unmount() {} };
      },
      async unmountFolder() {},
    };
    await lazy.attachRuntime(runtimeA);
    await lazy.attachRuntime(runtimeB);
    assert.equal(loadCalls, 0, "attachRuntime must not trigger lazy module load");

    // 3. Cancelled picker does NOT load local-mounts.ts.
    pickResult = undefined;
    const cancelled = await lazy.mount("read");
    assert.equal(cancelled, undefined);
    assert.deepEqual(order, ["pick"]);
    assert.equal(loadCalls, 0, "cancelled picker must not load local-mounts.ts");

    // 4. First real mount runs picker BEFORE loader; transient load error resets single-flight so retry succeeds.
    const dirHandle = makeFakeDir("bids_lazy", "lazy-1", { "sub-01.txt": "ok" });
    pickResult = { kind: "fsa", name: "bids_lazy", handle: dirHandle };
    await assert.rejects(() => lazy.mount("read"), /Transient chunk fetch error/);
    assert.deepEqual(order, ["pick", "pick", "load#1"]);
    assert.equal(lazy.loaded, false);

    // Retry succeeds and replays runtimeB (not stale runtimeA)!
    const mounted = await lazy.mount("read");
    assert.ok(mounted);
    assert.equal(mounted.name, "bids_lazy");
    assert.equal(lazy.loaded, true);
    assert.deepEqual(order, ["pick", "pick", "load#1", "pick", "load#2"]);
    assert.deepEqual(mountedInVm, ["B:bids_lazy"], "latest runtime must be replayed on load");

    await lazy.unmount(mounted.name);
  } finally {
    lazy.dispose();
  }

  // 5. BroadcastChannel handoff:
  //    (a) While pre-OPFS (before restore() is called), incoming broadcast is DEFERRED so OPFS
  //        workspace restore never gets shadowed by an early host mount.
  //    (b) Once restore() runs (post-OPFS), subsequent BroadcastChannel updates load + restore live.
  if (typeof BroadcastChannel !== "undefined") {
    const bcDb = `wave-v-bc-${Date.now()}`;
    let bcLoadCalls = 0;
    let restoreResolved!: () => void;
    const restoredP = new Promise<void>((r) => {
      restoreResolved = r;
    });
    const wsBc = new Workspace(new LocalMemoryFs());
    const lazyBc = new LazyLocalMounts(
      { workspace: wsBc },
      {
        picker: { capability: "fsa", async pick() { return undefined; } },
        probe: async () => false,
        dbName: bcDb,
        loader: async () => {
          bcLoadCalls++;
          return await import("../../src/storage/local-mounts.ts");
        },
      },
    );
    const unsub = lazyBc.onChange((ev) => {
      if (ev.type === "restore") restoreResolved();
    });
    const sender = new BroadcastChannel(MOUNT_HANDLES_CHANNEL_NAME);
    try {
      // Broadcast arrives BEFORE startup restore() -> must NOT load or mount yet!
      sender.postMessage({ dbName: bcDb, reason: "upsert" });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(bcLoadCalls, 0, "pre-OPFS broadcast must defer loading/mounting until restore()");
      assert.equal(lazyBc.loaded, false);

      // Simulate OPFS restoring /data/study/saved.txt before localMounts.restore():
      wsBc.memory.mkdirp("/study");
      wsBc.memory.writeFile("/study/saved.txt", new TextEncoder().encode("from-opfs"));

      // Now startup restore() runs -> honors deferred broadcast, loads manager, preserves OPFS data!
      await lazyBc.restore();
      await restoredP;
      assert.equal(bcLoadCalls, 1, "deferred broadcast must trigger load + restore once startup restore() runs");
      assert.equal(lazyBc.loaded, true);
      assert.equal(wsBc.memory.readText("/study/saved.txt"), "from-opfs");
    } finally {
      unsub();
      sender.close();
      lazyBc.dispose();
    }
  }

  // 6. Negative probe result is NOT cached indefinitely: a later explicit restore() re-probes fresh.
  let probeRuns = 0;
  let probeReturn = false;
  let reProbeLoads = 0;
  const lazyReprobe = new LazyLocalMounts(
    { workspace: new Workspace(new LocalMemoryFs()) },
    {
      picker: { capability: "fsa", async pick() { return undefined; } },
      dbName: `wave-v-reprobe-${Date.now()}`,
      probe: async () => {
        probeRuns++;
        return probeReturn;
      },
      loader: async () => {
        reProbeLoads++;
        return await import("../../src/storage/local-mounts.ts");
      },
    },
  );
  try {
    assert.deepEqual(await lazyReprobe.restore(), []);
    assert.equal(probeRuns, 1);
    assert.equal(reProbeLoads, 0);

    probeReturn = true;
    await lazyReprobe.restore();
    assert.equal(probeRuns, 2, "second restore() must re-probe rather than reusing cached false");
    assert.equal(reProbeLoads, 1);
  } finally {
    lazyReprobe.dispose();
  }

  // 7. hasSavedMountHandles() bounds a hung indexedDB.databases() call within timeoutMs (fails open true).
  const origDatabases = indexedDB.databases;
  try {
    indexedDB.databases = () => new Promise<IDBDatabaseInfo[]>(() => {});
    const started = performance.now();
    const res = await hasSavedMountHandles(`wave-v-hung-dbs-${Date.now()}`, 50);
    const elapsed = performance.now() - started;
    assert.equal(res, true, "hung indexedDB.databases() must fail open true");
    assert.ok(elapsed < 1000, `hung indexedDB.databases() should settle promptly, took ${elapsed}ms`);
  } finally {
    indexedDB.databases = origDatabases;
  }
});

test("Wave V Track 1: CopyToWorkspacePlan binds mountId and rejects stale/swapped mounts on commit", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const dirA = makeFakeDir("study", "study-a", { "a.txt": "alpha" });
    const dirB = makeFakeDir("study", "study-b", { "a.txt": "beta" });

    const mountedA = await mounts.mountHandle(dirA, "read");
    const plan = await planCopyToWorkspace(ws, mountedA.name, { localMounts: mounts });
    assert.equal(plan.mountName, mountedA.name);
    assert.equal(plan.mountId, mountedA.mountId);

    // Swap mount under the same alias before commit:
    await mounts.unmount(mountedA.name);
    const mountedB = await mounts.mountHandle(dirB, "read");
    assert.equal(mountedB.name, mountedA.name);
    assert.notEqual(mountedB.mountId, mountedA.mountId);

    await assert.rejects(
      () => commitCopyToWorkspace(ws, plan, { localMounts: mounts }),
      /changed or was unmounted/i,
      "commitCopyToWorkspace must reject when mountId changed since plan",
    );

    // Re-planning against mountedB succeeds:
    const freshPlan = await planCopyToWorkspace(ws, mountedB.name, { localMounts: mounts });
    const result = await commitCopyToWorkspace(ws, freshPlan, { localMounts: mounts });
    assert.equal(result.copiedFiles.length, 1);
    assert.equal(ws.memory.readText(`/${result.copiedFiles[0]}`), "beta");
  } finally {
    mounts.dispose();
  }
});

test("Wave V Track 1: reconnect() revalidates raw key absence when supersededIds has savedId", async () => {
  const dbName = `wave-v-reconn-revalidate-${Date.now()}`;
  const sA = new IdbMountHandleStore(dbName);
  const sB = new IdbMountHandleStore(dbName);
  const origTag = "wv-reconn-orig";
  const replTag = "wv-reconn-repl";
  const cloneOrig = { kind: "directory", name: "orig_study", __tag: origTag } as unknown as FileSystemDirectoryHandle;
  const cloneRepl = { kind: "directory", name: "repl_study", __tag: replTag } as unknown as FileSystemDirectoryHandle;
  const dirOrig = makeFakeDir("orig_study", origTag, { "a.txt": "orig" });
  (dirOrig as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === origTag || (other as { __fakeId?: string }).__fakeId === origTag));

  const tab = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: sA });
  try {
    const m = await tab.mountHandle(dirOrig, "read");
    const oldId = m.savedId!;
    const durOrig = await sB.upsert({ alias: "orig_study", label: "orig_study", handle: cloneOrig });
    await tab.allowWrites(m.name);
    assert.equal(tab.get(m.name)?.savedId, durOrig.id);

    // Unmount canonical so orig_study moves to remembered under durOrig.id
    await tab.unmount(m.name);

    // Peer reuses oldId for an unrelated replacement folder!
    await sB.upsert({ alias: "repl_study", label: "repl_study", handle: cloneRepl, existingId: oldId });

    // Reconnecting oldId MUST revalidate raw key absence and target the reused repl_study
    // record at oldId rather than following the stale redirect to durOrig.id!
    const reconnected = await tab.reconnect(oldId);
    assert.equal(reconnected.savedId, oldId, "reconnect(oldId) must bind to reused oldId, not durOrig.id");
    assert.equal(reconnected.name, "repl_study", "reconnect(oldId) must mount the reused replacement folder");
    assert.equal(tab.get("orig_study"), undefined, "stale redirect must not mount durOrig when oldId was reused");
  } finally {
    tab.dispose();
    sA.close();
    sB.close();
  }
});

test("Wave V Track 1 Round 4: LazyLocalMounts.ensureLoaded retries cleanly after synchronous loader throw", async () => {
  let calls = 0;
  const lazy = new LazyLocalMounts(
    { workspace: new Workspace(new LocalMemoryFs()) },
    {
      loader: () => {
        calls++;
        if (calls === 1) throw new Error("sync loader boom");
        return import("../../src/storage/local-mounts.ts");
      },
      probe: async () => false,
      dbName: `wave-v-sync-loader-${Date.now()}`,
    },
  );
  try {
    await assert.rejects(() => lazy.ensureLoaded(), /sync loader boom/);
    assert.equal(calls, 1);
    const mgr = await lazy.ensureLoaded();
    assert.equal(calls, 2, "second ensureLoaded() must retry after synchronous throw");
    assert.ok(mgr);
  } finally {
    lazy.dispose();
  }
});

test("Wave X Track 2: LazyLocalMounts.mount('readwrite') preloads in parallel with picker while 'read' cancel stays unloaded", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const events: string[] = [];
  let loadCalls = 0;
  let resolvePick!: (val: Awaited<ReturnType<FolderPicker["pick"]>>) => void;
  let pickPromise = new Promise<Awaited<ReturnType<FolderPicker["pick"]>>>((r) => {
    resolvePick = r;
  });

  const picker: FolderPicker = {
    capability: "fsa",
    pick() {
      events.push("pick");
      return pickPromise;
    },
  };

  let failLoad = false;
  const loader = async () => {
    loadCalls++;
    events.push(`load#${loadCalls}`);
    if (failLoad) throw new Error("chunk load failed");
    return await import("../../src/storage/local-mounts.ts");
  };

  const lazy = new LazyLocalMounts(
    { workspace: ws },
    {
      picker,
      loader,
      probe: async () => false,
      dbName: `wave-x-rw-preload-${Date.now()}`,
    },
  );

  try {
    // 1. Default read-only cancel does NOT trigger loader.
    const roCancel = lazy.mount("read");
    assert.equal(loadCalls, 0, "read-only mount must not preload before picker resolves");
    resolvePick(undefined);
    assert.equal(await roCancel, undefined);
    assert.equal(loadCalls, 0);
    assert.equal(lazy.loaded, false);

    // 2. Shift+click readwrite starts loader in parallel with picker AND handles cancel cleanly even if load rejects.
    failLoad = true;
    pickPromise = new Promise((r) => {
      resolvePick = r;
    });
    const rwCancel = lazy.mount("readwrite");
    assert.equal(loadCalls, 1, "readwrite mount must start loading in parallel with picker");
    assert.deepEqual(events.slice(-2), ["load#1", "pick"]);
    resolvePick(undefined);
    assert.equal(await rwCancel, undefined, "cancelled readwrite mount must resolve undefined cleanly even if parallel load failed");
    assert.equal(lazy.loaded, false);

    // 3. Subsequent readwrite mount retries loader and succeeds with readwrite access.
    failLoad = false;
    pickPromise = new Promise((r) => {
      resolvePick = r;
    });
    const rwMount = lazy.mount("readwrite");
    assert.equal(loadCalls, 2);
    const dir = makeFakeDir("rw_study", "rw-1", { "a.txt": "ok" });
    resolvePick({ kind: "fsa", name: dir.name, handle: dir });
    const mounted = await rwMount;
    assert.ok(mounted);
    assert.equal(mounted.access, "readwrite");
    assert.equal(lazy.loaded, true);
  } finally {
    lazy.dispose();
  }
});
