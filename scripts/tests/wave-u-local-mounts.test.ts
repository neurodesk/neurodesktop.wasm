import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import { Workspace } from "../../src/app/files.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import {
  IdbMountHandleStore,
  MemoryMountHandleStore,
  type MountHandleStore,
} from "../../src/storage/mount-handles.ts";
import { localFolderActions } from "../../src/storage/local-folder-actions.ts";

interface FakeDirOptions {
  name: string;
  id?: string;
  readPerm?: PermissionState;
  requestReadResult?: PermissionState;
  deletedOnDisk?: boolean;
  files?: Record<string, string>;
}

function makeFakeDirHandle(opts: FakeDirOptions) {
  const id = opts.id ?? opts.name;
  let readPerm: PermissionState = opts.readPerm ?? "granted";
  let requestReadResult: PermissionState = opts.requestReadResult ?? "granted";
  let deletedOnDisk = opts.deletedOnDisk ?? false;
  let queryCalls = 0;
  let requestCalls = 0;
  let removeEntryCalls = 0;
  const files = new Map<string, string>(Object.entries(opts.files ?? { "README.txt": "hello" }));

  const handle = {
    kind: "directory" as const,
    name: opts.name,
    __fakeId: id,
    async queryPermission(desc?: { mode?: "read" | "readwrite" }): Promise<PermissionState> {
      queryCalls++;
      if (desc?.mode === "readwrite") return "prompt";
      return readPerm;
    },
    async requestPermission(desc?: { mode?: "read" | "readwrite" }): Promise<PermissionState> {
      requestCalls++;
      if (desc?.mode === "readwrite") return "granted";
      readPerm = requestReadResult;
      return readPerm;
    },
    async isSameEntry(other: unknown): Promise<boolean> {
      return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === id);
    },
    async *keys(): AsyncIterableIterator<string> {
      if (deletedOnDisk) {
        throw new DOMException("Directory not found", "NotFoundError");
      }
      for (const k of files.keys()) yield k;
    },
    async *entries(): AsyncIterableIterator<[string, FileSystemFileHandle]> {
      if (deletedOnDisk) {
        throw new DOMException("Directory not found", "NotFoundError");
      }
      for (const [fname, content] of files) {
        yield [
          fname,
          {
            kind: "file",
            name: fname,
            async getFile() {
              return new File([content], fname, { lastModified: 1_700_000_000_000 });
            },
          } as unknown as FileSystemFileHandle,
        ];
      }
    },
    async getFileHandle(name: string): Promise<FileSystemFileHandle> {
      const content = files.get(name);
      if (content === undefined) throw new DOMException("Missing", "NotFoundError");
      return {
        kind: "file",
        name,
        async getFile() {
          return new File([content], name, { lastModified: 1_700_000_000_000 });
        },
      } as unknown as FileSystemFileHandle;
    },
    async getDirectoryHandle(_name: string): Promise<FileSystemDirectoryHandle> {
      throw new DOMException("Missing", "NotFoundError");
    },
    async removeEntry() {
      removeEntryCalls++;
    },
  } as unknown as FileSystemDirectoryHandle;

  return {
    handle,
    get queryCalls() {
      return queryCalls;
    },
    get requestCalls() {
      return requestCalls;
    },
    get removeEntryCalls() {
      return removeEntryCalls;
    },
    setReadPerm(state: PermissionState) {
      readPerm = state;
    },
    setRequestReadResult(state: PermissionState) {
      requestReadResult = state;
    },
    setDeletedOnDisk(flag: boolean) {
      deletedOnDisk = flag;
    },
  };
}

test("Wave U Track 1: MountHandleStore persists, dedupes via isSameEntry, and degrades cleanly", async () => {
  const mem = new MemoryMountHandleStore();
  assert.equal(mem.persistent, false);
  const d1 = makeFakeDirHandle({ name: "bids_a", id: "same-host-dir" });
  const d1Again = makeFakeDirHandle({ name: "bids_a", id: "same-host-dir" });
  const d2 = makeFakeDirHandle({ name: "bids_b", id: "other-host-dir" });

  const r1 = await mem.upsert({ alias: "bids_a", label: "bids_a", handle: d1.handle });
  const r1Dup = await mem.upsert({ alias: "bids_a_renamed", label: "bids_a", handle: d1Again.handle });
  assert.equal(r1Dup.id, r1.id, "isSameEntry should deduplicate matching host handles");
  assert.equal(r1Dup.alias, "bids_a_renamed");

  const r2 = await mem.upsert({ alias: "bids_b", label: "bids_b", handle: d2.handle });
  const all = await mem.list();
  assert.equal(all.length, 2);
  await mem.remove(r2.id);
  assert.equal((await mem.list()).length, 1);

  // IdbMountHandleStore handles DataCloneError (functions on mock handle) by degrading cleanly to memory.
  const idbStore = new IdbMountHandleStore(`wave-u-test-${Date.now()}`);
  const stored = await idbStore.upsert({ alias: "bids_a", label: "bids_a", handle: d1.handle });
  assert.ok(stored.id);
  const fetched = await idbStore.get(stored.id);
  assert.equal(fetched?.alias, "bids_a");
  idbStore.close();

  // Plain structured-cloneable records persist across separate IdbMountHandleStore instances in fake-indexeddb.
  const dbName = `wave-u-idb-persist-${Date.now()}`;
  const cloneableHandle = { kind: "directory", name: "cloneable_bids" } as unknown as FileSystemDirectoryHandle;
  const storeA = new IdbMountHandleStore(dbName);
  assert.equal(storeA.persistent, true);
  const saved = await storeA.upsert({ alias: "cloneable_bids", label: "cloneable_bids", handle: cloneableHandle });
  storeA.close();

  const storeB = new IdbMountHandleStore(dbName);
  const restored = await storeB.list();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, saved.id);
  assert.equal(restored[0].alias, "cloneable_bids");
  await storeB.remove(saved.id);
  assert.equal((await storeB.list()).length, 0);
  storeB.close();
});

test("Wave U Track 1: restore() never prompts, auto-mounts granted RO, reconnect() uses hydrated handle, forget() never touches host", async () => {
  const store = new MemoryMountHandleStore();
  const grantedDir = makeFakeDirHandle({ name: "bids_granted", readPerm: "granted" });
  const promptDir = makeFakeDirHandle({ name: "bids_prompt", readPerm: "prompt", requestReadResult: "granted" });
  const missingDir = makeFakeDirHandle({ name: "bids_deleted", readPerm: "granted", deletedOnDisk: true });

  // Session 1: mount grantedDir & promptDir, upgrade grantedDir to readwrite.
  const ws1 = new Workspace(new LocalMemoryFs());
  const mounts1 = new LocalMounts({ workspace: ws1, handleStore: store });
  const mGranted = await mounts1.mountHandle(grantedDir.handle, "read");
  await mounts1.allowWrites(mGranted.name);
  assert.equal(mounts1.get(mGranted.name)?.access, "readwrite");
  const mPrompt = await mounts1.mountHandle(promptDir.handle, "read");
  const mMissing = await mounts1.mountHandle(missingDir.handle, "read");
  assert.ok(mGranted.savedId && mPrompt.savedId && mMissing.savedId);
  mounts1.dispose();

  // Session 2 (simulated reload): occupy `/data/bids_prompt` with an OPFS-restored file to test alias collision on reconnect.
  const ws2 = new Workspace(new LocalMemoryFs());
  ws2.memory.mkdirp("/bids_prompt");
  ws2.memory.writeFile("/bids_prompt/from_opfs.txt", new TextEncoder().encode("keep me"));

  let storeGetCallsBeforeRequest = 0;
  const spyingStore: MountHandleStore = {
    get persistent() {
      return store.persistent;
    },
    list: () => store.list(),
    get: async (id) => {
      if (promptDir.requestCalls === 0) storeGetCallsBeforeRequest++;
      return store.get(id);
    },
    upsert: (input) => store.upsert(input),
    remove: (id) => store.remove(id),
    onExternalChange: (cb) => store.onExternalChange(cb),
    close: () => store.close(),
  };

  const mounts2 = new LocalMounts({ workspace: ws2, handleStore: spyingStore });
  const reqCallsBeforeRestore = grantedDir.requestCalls + promptDir.requestCalls + missingDir.requestCalls;
  const entries = await mounts2.restore();

  // Zero background permission prompts during restore()!
  assert.equal(
    grantedDir.requestCalls + promptDir.requestCalls + missingDir.requestCalls,
    reqCallsBeforeRestore,
    "restore() must NEVER call requestPermission()",
  );

  // grantedDir auto-mounted READ-ONLY (never auto-restored as readwrite!).
  const restoredGranted = entries.find((e) => e.savedId === mGranted.savedId);
  assert.equal(restoredGranted?.state, "mounted");
  assert.equal(restoredGranted?.access, "read");
  assert.equal(restoredGranted?.canUpgrade, true);
  assert.equal(ws2.isReadOnly("bids_granted/README.txt"), true);

  // promptDir stays remembered as needs-permission.
  const restoredPrompt = entries.find((e) => e.savedId === mPrompt.savedId);
  assert.equal(restoredPrompt?.state, "needs-permission");

  // missingDir detected as unavailable.
  const restoredMissing = entries.find((e) => e.savedId === mMissing.savedId);
  assert.equal(restoredMissing?.state, "unavailable");

  // One-click reconnect on promptDir calls requestPermission directly on the hydrated handle
  // (0 store.get() awaits BEFORE requestPermission!) and resolves collision with OPFS `/data/bids_prompt`.
  storeGetCallsBeforeRequest = 0;
  const [reconnectedA, reconnectedB] = await Promise.all([
    mounts2.reconnect(mPrompt.savedId!),
    mounts2.reconnect(mPrompt.savedId!),
  ]);
  assert.equal(storeGetCallsBeforeRequest, 0, "reconnect() must use hydrated handle before requestPermission()");
  assert.equal(promptDir.requestCalls, 1, "concurrent reconnect() calls should single-flight");
  assert.equal(reconnectedA.name, "bids_prompt_1");
  assert.equal(reconnectedB.name, "bids_prompt_1");
  assert.equal(reconnectedA.access, "read");
  assert.equal(ws2.isReadOnly("bids_prompt_1/README.txt"), true);

  // Forget unmounts active mount, deletes remembered record, and NEVER calls removeEntry on host handle.
  await mounts2.forget(mGranted.savedId!);
  assert.equal(mounts2.get("bids_granted"), undefined);
  assert.equal(mounts2.entries().some((e) => e.savedId === mGranted.savedId), false);
  assert.equal(grantedDir.removeEntryCalls, 0, "forget() must NEVER touch host files");

  // Reconnect on deleted directory marks unavailable and throws cleanly.
  missingDir.setRequestReadResult("granted");
  await assert.rejects(() => mounts2.reconnect(mMissing.savedId!), /moved or deleted/i);
  assert.equal(
    mounts2.entries().find((e) => e.savedId === mMissing.savedId)?.state,
    "unavailable",
  );
  mounts2.dispose();
});

test("Wave U Track 1: localFolderActions computes consistent buttons and badges across views", () => {
  const ro = localFolderActions({
    state: "mounted",
    savedId: "s1",
    name: "bids",
    label: "bids",
    kind: "fsa",
    access: "read",
    canUpgrade: true,
  });
  assert.deepEqual(ro, {
    canReconnect: false,
    canAllowWrites: true,
    canUnmount: true,
    canForget: true,
    canCopyToWorkspace: true,
    canExportToFolder: true,
    badgeText: "Read-Only",
  });

  const needs = localFolderActions({
    state: "needs-permission",
    savedId: "s1",
    name: "bids",
    label: "bids",
    kind: "fsa",
    access: "read",
    canUpgrade: false,
  });
  assert.deepEqual(needs, {
    canReconnect: true,
    canAllowWrites: false,
    canUnmount: false,
    canForget: true,
    canCopyToWorkspace: false,
    canExportToFolder: false,
    badgeText: "Needs Permission",
  });

  const snap = localFolderActions({
    state: "mounted",
    name: "snap",
    label: "snap",
    kind: "file-list",
    access: "read",
    canUpgrade: false,
  });
  assert.deepEqual(snap, {
    canReconnect: false,
    canAllowWrites: false,
    canUnmount: true,
    canForget: false,
    canCopyToWorkspace: true,
    canExportToFolder: false,
    badgeText: "Snapshot (RO)",
  });
});

test("Wave U Track 1 hardening: concurrent registration dedupes, DataCloneError preserves durable deletes, and Forget coordinates races & multi-alias", async () => {
  // 1. Concurrent upsert across two separate IdbMountHandleStore connections (same DB) deduplicates to one ID.
  const dbName = `wave-u-conc-reg-${Date.now()}`;
  const storeA = new IdbMountHandleStore(dbName);
  const storeB = new IdbMountHandleStore(dbName);
  const sameTag = "host-dir-shared-identity";
  // Cloneable handle + symmetric isSameEntry on incoming handles (simulating browser structured-cloned FSAA handles).
  const makeCloneableTagged = (name: string) => ({ kind: "directory", name, __tag: sameTag }) as unknown as FileSystemDirectoryHandle;
  const withSymmetricMatch = (base: FileSystemDirectoryHandle) => {
    const h = makeFakeDirHandle({ name: "shared", id: sameTag }).handle as unknown as Record<string, unknown>;
    h.isSameEntry = async (other: unknown) =>
      Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === sameTag || (other as { __fakeId?: string }).__fakeId === sameTag));
    return { base, h: h as unknown as FileSystemDirectoryHandle };
  };
  // Use MemoryMountHandleStore and IdbMountHandleStore concurrent upsert tests:
  const memConc = new MemoryMountHandleStore();
  const h1 = makeFakeDirHandle({ name: "shared", id: sameTag });
  const h2 = makeFakeDirHandle({ name: "shared", id: sameTag });
  const [mRec1, mRec2] = await Promise.all([
    memConc.upsert({ alias: "shared", label: "shared", handle: h1.handle }),
    memConc.upsert({ alias: "shared", label: "shared", handle: h2.handle }),
  ]);
  assert.equal(mRec1.id, mRec2.id, "concurrent MemoryMountHandleStore upserts must share one ID");
  assert.equal((await memConc.list()).length, 1);

  // Two IDB connections racing on the same dbName: first persists durable handle, second sees it (no duplicate record).
  const clone1 = makeCloneableTagged("shared");
  const { h: nonCloneMatcher } = withSymmetricMatch(clone1);
  // First verify durable + non-cloneable DataCloneError isolation:
  const durableRec = await storeA.upsert({ alias: "durable_dir", label: "durable_dir", handle: clone1 });
  // Trigger DataCloneError on storeA with an unrelated non-cloneable mock handle:
  const nonCloneRec = await storeA.upsert({ alias: "ephemeral_dir", label: "ephemeral_dir", handle: h1.handle });
  assert.notEqual(nonCloneRec.id, durableRec.id);
  // Now delete the DURABLE record via storeA — must still delete from IndexedDB on disk!
  await storeA.remove(durableRec.id);
  const visibleFromB = await storeB.list();
  assert.equal(
    visibleFromB.some((r) => r.id === durableRec.id),
    false,
    "durable IDB record must remain deletable on disk after an unrelated DataCloneError",
  );
  // Also verify concurrent IDB upserts across two connections serialize and dedupe via existingId/isSameEntry:
  const sharedDurable = makeCloneableTagged("shared");
  const [c1, c2] = await Promise.all([
    storeA.upsert({ alias: "shared", label: "shared", handle: sharedDurable }),
    storeB.upsert({ alias: "shared", label: "shared", handle: nonCloneMatcher }),
  ]);
  assert.equal(c1.id, c2.id, "concurrent IDB connections must serialize identity resolution and reuse one ID");
  storeA.close();
  storeB.close();

  // 2. Deferred reconnect raced with Forget: Forget wins, reconnect rejects and NEVER remounts or recreates record.
  const store2 = new MemoryMountHandleStore();
  const deferredDir = makeFakeDirHandle({ name: "race_bids", id: "race-id", readPerm: "prompt" });
  let resolvePerm!: (s: PermissionState) => void;
  const origReq = (deferredDir.handle as unknown as { requestPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).requestPermission;
  (deferredDir.handle as unknown as { requestPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).requestPermission = (desc) => {
    if (desc?.mode === "read") {
      return new Promise<PermissionState>((resolve) => {
        resolvePerm = resolve;
      });
    }
    return origReq(desc);
  };
  const savedRace = await store2.upsert({ alias: "race_bids", label: "race_bids", handle: deferredDir.handle });
  const wsRace = new Workspace(new LocalMemoryFs());
  const mountsRace = new LocalMounts({ workspace: wsRace, handleStore: store2 });
  await mountsRace.restore();
  const reconnectPromise = mountsRace.reconnect(savedRace.id);
  // While permission prompt is pending, Forget completes:
  await mountsRace.forget(savedRace.id);
  assert.equal(await store2.get(savedRace.id), undefined);
  // Now resolve the stale permission prompt to "granted":
  resolvePerm("granted");
  await assert.rejects(() => reconnectPromise, /forgotten/i);
  assert.equal(mountsRace.list().length, 0, "stale reconnect must not mount after Forget");
  assert.equal(await store2.get(savedRace.id), undefined, "stale reconnect must not recreate forgotten record");
  assert.equal(mountsRace.entries().length, 0, "stale reconnect must not repopulate remembered list");
  mountsRace.dispose();

  // 3. Same directory mounted under TWO aliases with the same savedId:
  //    - allowWrites on second alias gives same-tab error without prompting permission.
  //    - forget(savedId) detaches BOTH active aliases.
  const store3 = new MemoryMountHandleStore();
  const dupDir = makeFakeDirHandle({ name: "dup_bids", id: "dup-host-id", readPerm: "granted" });
  const wsDup = new Workspace(new LocalMemoryFs());
  const mountsDup = new LocalMounts({ workspace: wsDup, handleStore: store3 });
  const m1 = await mountsDup.mountHandle(dupDir.handle, "read");
  const m2 = await mountsDup.mountHandle(dupDir.handle, "read");
  assert.equal(m1.savedId, m2.savedId);
  assert.notEqual(m1.name, m2.name);
  await mountsDup.allowWrites(m1.name);
  const reqBeforeSecond = dupDir.requestCalls;
  await assert.rejects(() => mountsDup.allowWrites(m2.name), /already mounted read-write.*in this tab/i);
  assert.equal(dupDir.requestCalls, reqBeforeSecond, "second same-tab allowWrites must fail before prompting");
  await mountsDup.forget(m1.savedId!);
  assert.equal(mountsDup.list().length, 0, "forget() must detach EVERY active alias for savedId");
  assert.equal(await store3.get(m1.savedId!), undefined);
  mountsDup.dispose();

  // 4. Durable remove() failure propagates out of forget() and retains remembered entry.
  const failingStore: MountHandleStore = {
    persistent: true,
    list: () => store3.list(),
    get: (id) => store3.get(id),
    upsert: (input) => store3.upsert(input),
    remove: async () => {
      throw new Error("Simulated IndexedDB disk error");
    },
    onExternalChange: () => () => {},
    close: () => {},
  };
  const wsFail = new Workspace(new LocalMemoryFs());
  const mountsFail = new LocalMounts({ workspace: wsFail, handleStore: failingStore });
  const failDir = makeFakeDirHandle({ name: "fail_forget", id: "fail-forget-id" });
  const mFail = await mountsFail.mountHandle(failDir.handle, "read");
  await assert.rejects(() => mountsFail.forget(mFail.savedId!), /Simulated IndexedDB disk error/);
  assert.ok(
    mountsFail.entries().some((e) => e.savedId === mFail.savedId),
    "remembered entry must remain visible when durable Forget fails",
  );
  mountsFail.dispose();

  // 5. restore() does not double-mount when the same savedId becomes active mid-restore.
  const store5 = new MemoryMountHandleStore();
  const slowRestoreDir = makeFakeDirHandle({ name: "slow_restore", id: "slow-restore-id", readPerm: "granted" });
  let releaseQuery!: () => void;
  const queryGate = new Promise<void>((r) => {
    releaseQuery = r;
  });
  const origQuery = (slowRestoreDir.handle as unknown as { queryPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).queryPermission;
  (slowRestoreDir.handle as unknown as { queryPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).queryPermission = async (desc) => {
    await queryGate;
    return origQuery(desc);
  };
  const savedSlow = await store5.upsert({ alias: "slow_restore", label: "slow_restore", handle: slowRestoreDir.handle });
  const wsSlow = new Workspace(new LocalMemoryFs());
  const mountsSlow = new LocalMounts({ workspace: wsSlow, handleStore: store5 });
  const restorePromise = mountsSlow.restore();
  // Mount the same folder while restore() is awaiting queryPermission:
  await mountsSlow.mountHandle(slowRestoreDir.handle, "read", { savedId: savedSlow.id });
  releaseQuery();
  await restorePromise;
  assert.equal(mountsSlow.list().length, 1, "restore() must not mount a second alias for an already-active savedId");
  mountsSlow.dispose();

  // 6. Active external write lock prevents forget() from deleting the lock identity record.
  const store6 = new MemoryMountHandleStore();
  const lockedDir = makeFakeDirHandle({ name: "locked_bids", id: "locked-id" });
  const savedLocked = await store6.upsert({ alias: "locked_bids", label: "locked_bids", handle: lockedDir.handle });
  const origLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
        if (opts?.ifAvailable) return await cb(null);
        return await cb({ name: _name });
      },
    },
  });
  try {
    const wsLocked = new Workspace(new LocalMemoryFs());
    const mountsLocked = new LocalMounts({ workspace: wsLocked, handleStore: store6 });
    await mountsLocked.restore();
    await assert.rejects(() => mountsLocked.forget(savedLocked.id), /another Neurodesk tab holds read-write/i);
    assert.ok(await store6.get(savedLocked.id), "locked record must remain in store while another tab holds RW lock");
    mountsLocked.dispose();
  } finally {
    if (origLocks) Object.defineProperty(navigator, "locks", origLocks);
    else delete (navigator as unknown as Record<string, unknown>).locks;
  }
});

test("Wave U Track 1 Round 2 hardening: write-lock identity after Forget, reconnect probe race, restore snapshot invalidation, failed-scan delete propagation, mount(rw) ordering, and reverse isSameEntry", async () => {
  // 1. Two tabs cannot both hold RW access after Forget + reselect (verified under shared store + real navigator.locks).
  const sharedStore = new MemoryMountHandleStore();
  const dirA = makeFakeDirHandle({ name: "shared_bids", id: "same-folder-1", readPerm: "granted" });
  const dirB = makeFakeDirHandle({ name: "shared_bids", id: "same-folder-1", readPerm: "granted" });
  const tabA = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: sharedStore });
  const tabB = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: sharedStore });
  const mountA = await tabA.mountHandle(dirA.handle, "read");
  // Tab B forgets the saved ID, then reselects the same folder read-write under a new ID.
  await tabB.forget(mountA.savedId!);
  const mountB = await tabB.mountHandle(dirB.handle, "readwrite");
  assert.notEqual(mountB.savedId, mountA.savedId);
  // Tab A attempts to upgrade its stale RO mount -> must detect canonical ID mountB.savedId and be blocked by Tab B's lock!
  await assert.rejects(() => tabA.allowWrites(mountA.name), /Another Neurodesk tab already holds read-write/i);
  assert.equal(tabA.get(mountA.name)?.access, "read");
  // Now test the opposite order: Tab B unmounts + forgets, Tab A upgrades FIRST (re-registering canonical ID under lock),
  // then Tab B reselects the same folder read-write -> Tab B must see Tab A's canonical ID and be blocked!
  await tabB.forget(mountB.savedId!);
  const upgradedA = await tabA.allowWrites(mountA.name);
  assert.equal(upgradedA.access, "readwrite");
  await assert.rejects(() => tabB.mountHandle(dirB.handle, "readwrite"), /Another Neurodesk tab already holds read-write/i);
  tabA.dispose();
  tabB.dispose();

  // 2. Reconnect paused at git-annex probe while another tab completes Forget must NOT recreate the record.
  const storeProbe = new MemoryMountHandleStore();
  const probeDir = makeFakeDirHandle({ name: "probe_bids", id: "probe-id", readPerm: "prompt", requestReadResult: "granted" });
  let releaseGitProbe!: () => void;
  let gitProbeEntered!: () => void;
  const gitProbeGate = new Promise<void>((r) => {
    releaseGitProbe = r;
  });
  const gitProbeStarted = new Promise<void>((r) => {
    gitProbeEntered = r;
  });
  const origGetDir = (probeDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle;
  (probeDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle = async (n: string) => {
    if (n === ".git") {
      gitProbeEntered();
      await gitProbeGate;
    }
    return origGetDir(n);
  };
  const savedProbe = await storeProbe.upsert({ alias: "probe_bids", label: "probe_bids", handle: probeDir.handle });
  const peerA = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeProbe });
  const peerB = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeProbe });
  await peerA.restore();
  const reconnectP = peerA.reconnect(savedProbe.id);
  await gitProbeStarted;
  // Peer tab completes Forget while peerA is paused at the git-annex probe:
  await peerB.forget(savedProbe.id);
  assert.equal(await storeProbe.get(savedProbe.id), undefined);
  releaseGitProbe();
  await assert.rejects(() => reconnectP, /forgotten/i);
  assert.equal(await storeProbe.get(savedProbe.id), undefined, "reconnect must not recreate a peer-forgotten record");
  assert.equal(peerA.list().length, 0);
  peerA.dispose();
  peerB.dispose();

  // 3. Restore paused at folder #1's queryPermission while same-tab Forget deletes folder #2.
  const storeSnap = new MemoryMountHandleStore();
  const f1 = makeFakeDirHandle({ name: "snap_first", id: "snap-1", readPerm: "granted" });
  const f2 = makeFakeDirHandle({ name: "snap_second", id: "snap-2", readPerm: "granted" });
  let releaseF1Query!: () => void;
  let f1QueryEntered!: () => void;
  const f1Gate = new Promise<void>((r) => {
    releaseF1Query = r;
  });
  const f1Started = new Promise<void>((r) => {
    f1QueryEntered = r;
  });
  const origF1Query = (f1.handle as unknown as { queryPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).queryPermission;
  (f1.handle as unknown as { queryPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).queryPermission = async (desc) => {
    f1QueryEntered();
    await f1Gate;
    return origF1Query(desc);
  };
  await storeSnap.upsert({ alias: "snap_first", label: "snap_first", handle: f1.handle });
  const rec2 = await storeSnap.upsert({ alias: "snap_second", label: "snap_second", handle: f2.handle });
  // Ensure f1 sorts first (higher lastMountedAt) so restore awaits f1 before reaching f2:
  await storeSnap.upsert({ alias: "snap_first", label: "snap_first", handle: f1.handle });
  const mountsSnap = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeSnap });
  const restoreP = mountsSnap.restore();
  await f1Started;
  await mountsSnap.forget(rec2.id);
  releaseF1Query();
  await restoreP;
  assert.equal(mountsSnap.get("snap_second"), undefined, "restore must not mount a folder forgotten mid-restore");
  assert.equal(
    mountsSnap.entries().some((e) => e.savedId === rec2.id),
    false,
    "restore must not display a folder forgotten mid-restore",
  );
  mountsSnap.dispose();

  // 4. Failed IDB scan + failed upsert + failed delete on an existing durable ID must propagate delete error.
  const failDbName = `wave-u-failed-scan-${Date.now()}`;
  const durableConn = new IdbMountHandleStore(failDbName);
  const durableCheckConn = new IdbMountHandleStore(failDbName);
  const cloneable = { kind: "directory", name: "keep_on_disk" } as unknown as FileSystemDirectoryHandle;
  const persisted = await durableConn.upsert({ alias: "keep_on_disk", label: "keep_on_disk", handle: cloneable });
  // Close durableConn's cached dbPromise and inject failing indexedDB.open for scan, upsert, and remove:
  durableConn.close();
  const origOpen = indexedDB.open.bind(indexedDB);
  (indexedDB as unknown as { open: typeof indexedDB.open }).open = (() => {
    throw new DOMException("Injected IDB open failure", "UnknownError");
  }) as unknown as typeof indexedDB.open;
  try {
    // Upsert with existingId when scan fails must NOT mark persisted.id as ephemeral-only:
    await durableConn.upsert({ alias: "keep_on_disk", label: "keep_on_disk", handle: cloneable, existingId: persisted.id });
    // Subsequent remove() while IDB is still failing MUST reject instead of reporting false success:
    await assert.rejects(() => durableConn.remove(persisted.id), /Injected IDB open failure/);
  } finally {
    (indexedDB as unknown as { open: typeof indexedDB.open }).open = origOpen;
  }
  assert.ok(
    await durableCheckConn.get(persisted.id),
    "durable record must still exist on disk after failed remove",
  );
  await durableCheckConn.remove(persisted.id);
  durableConn.close();
  durableCheckConn.close();

  // 5. mount("readwrite") picks in read mode and rejects on contended write lock BEFORE requesting write permission.
  const storePicker = new MemoryMountHandleStore();
  const pickerDirA = makeFakeDirHandle({ name: "rw_pick", id: "rw-pick-id", readPerm: "granted" });
  const pickerDirB = makeFakeDirHandle({ name: "rw_pick", id: "rw-pick-id", readPerm: "granted" });
  const pickedModes: string[] = [];
  const holderTab = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storePicker });
  await holderTab.mountHandle(pickerDirA.handle, "readwrite");
  const contenderTab = new LocalMounts(
    { workspace: new Workspace(new LocalMemoryFs()), handleStore: storePicker },
    {
      capability: "fsa",
      async pick(mode) {
        pickedModes.push(mode);
        return { kind: "fsa", name: "rw_pick", handle: pickerDirB.handle };
      },
    },
  );
  await assert.rejects(() => contenderTab.mount("readwrite"), /Another Neurodesk tab already holds read-write/i);
  assert.deepEqual(pickedModes, ["read"], "mount('readwrite') must open picker in read mode first");
  assert.equal(pickerDirB.requestCalls, 0, "contended mount('readwrite') must not prompt for write permission");
  holderTab.dispose();
  contenderTab.dispose();

  // 6. Reverse isSameEntry fallback runs when a.isSameEntry(b) throws or returns false.
  const memReverse = new MemoryMountHandleStore();
  const throwingHandle = {
    kind: "directory",
    name: "rev_dir",
    async isSameEntry() {
      throw new Error("Transient stale handle error");
    },
  } as unknown as FileSystemDirectoryHandle;
  const matchingHandle = {
    kind: "directory",
    name: "rev_dir",
    async isSameEntry(other: unknown) {
      return other === throwingHandle;
    },
  } as unknown as FileSystemDirectoryHandle;
  const rFirst = await memReverse.upsert({ alias: "rev_dir", label: "rev_dir", handle: throwingHandle });
  const rSecond = await memReverse.upsert({ alias: "rev_dir", label: "rev_dir", handle: matchingHandle });
  assert.equal(rSecond.id, rFirst.id, "reverse b.isSameEntry(a) must still match when a.isSameEntry(b) throws");
  assert.equal((await memReverse.list()).length, 1);
});

test("Wave U Track 1 Round 3 hardening: durable-first write identity, restore probe race, fresh durable-absence delete check, quota-preserving reconnect, and SecurityError RO fallback", async () => {
  // 1. Ephemeral fallback ID in Tab A cannot bypass a durable ID held by Tab B during allowWrites.
  const db1 = `wave-u-r3-durfirst-${Date.now()}`;
  const storeA = new IdbMountHandleStore(db1);
  const storeB = new IdbMountHandleStore(db1);
  const tag = "r3-shared-folder";
  // Cloneable handle (stored in fake-indexeddb) + incoming handle with symmetric isSameEntry.
  const cloneableB = { kind: "directory", name: "dur_bids", __tag: tag } as unknown as FileSystemDirectoryHandle;
  const dirA = makeFakeDirHandle({ name: "dur_bids", id: tag, readPerm: "granted" });
  (dirA.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag || (other as { __fakeId?: string }).__fakeId === tag));
  // Tab A mounts RO (non-cloneable handle -> ephemeral ID ephA):
  const tabA = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeA });
  const mA = await tabA.mountHandle(dirA.handle, "read");
  // Tab B durably saves the same folder under a durable ID and holds its exclusive write lock:
  const durRecB = await storeB.upsert({ alias: "dur_bids", label: "dur_bids", handle: cloneableB });
  assert.notEqual(durRecB.id, mA.savedId);
  let releaseTabBLock!: () => void;
  let tabBLockAcquired!: () => void;
  const tabBLockReady = new Promise<void>((r) => {
    tabBLockAcquired = r;
  });
  const tabBLockP = navigator.locks.request(`neurodesk-mount-rw:${durRecB.id}`, { mode: "exclusive" }, () => {
    tabBLockAcquired();
    return new Promise<void>((r) => {
      releaseTabBLock = r;
    });
  });
  await tabBLockReady;
  try {
    // Tab A tries to upgrade -> verifyWriteIdentity MUST resolve durRecB.id first and block on Tab B's lock!
    await assert.rejects(() => tabA.allowWrites(mA.name), /Another Neurodesk tab already holds read-write/i);
    assert.equal(tabA.get(mA.name)?.access, "read");
  } finally {
    releaseTabBLock();
    await tabBLockP;
    tabA.dispose();
    storeA.close();
    storeB.close();
  }

  // 2. Restore paused at git-annex probe while peer tab completes Forget must NOT mount the deleted entry.
  const storeRestoreProbe = new MemoryMountHandleStore();
  const rProbeDir = makeFakeDirHandle({ name: "restore_probe_bids", id: "rp-1", readPerm: "granted" });
  let releaseRProbe!: () => void;
  let rProbeEntered!: () => void;
  const rProbeGate = new Promise<void>((r) => {
    releaseRProbe = r;
  });
  const rProbeStarted = new Promise<void>((r) => {
    rProbeEntered = r;
  });
  const origRGetDir = (rProbeDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle;
  (rProbeDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle = async (n: string) => {
    if (n === ".git") {
      rProbeEntered();
      await rProbeGate;
    }
    return origRGetDir(n);
  };
  const savedRP = await storeRestoreProbe.upsert({ alias: "restore_probe_bids", label: "restore_probe_bids", handle: rProbeDir.handle });
  const rTabA = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeRestoreProbe });
  const rTabB = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: storeRestoreProbe });
  const restoreRP = rTabA.restore();
  await rProbeStarted;
  await rTabB.forget(savedRP.id);
  releaseRProbe();
  await restoreRP;
  assert.equal(rTabA.list().length, 0, "restore paused at git-annex probe must not mount a peer-forgotten folder");
  assert.equal(rTabA.entries().length, 0);
  rTabA.dispose();
  rTabB.dispose();

  // 3. Peer durably registers an ID that this tab previously cached as ephemeral-only -> failed remove() MUST reject.
  const db3 = `wave-u-r3-eph-peer-${Date.now()}`;
  const s3A = new IdbMountHandleStore(db3);
  const s3B = new IdbMountHandleStore(db3);
  const nonClone3 = makeFakeDirHandle({ name: "peer_recreated", id: "peer-3" }).handle;
  const ephRec3 = await s3A.upsert({ alias: "peer_recreated", label: "peer_recreated", handle: nonClone3 });
  // Peer durably writes the exact same ID to IndexedDB:
  const clone3 = { kind: "directory", name: "peer_recreated" } as unknown as FileSystemDirectoryHandle;
  await s3B.upsert({ alias: "peer_recreated", label: "peer_recreated", handle: clone3, existingId: ephRec3.id });
  // Now fail readwrite delete on s3A (while readonly get still succeeds and sees the durable record!):
  const dbHandle3 = await (s3A as unknown as { openDb: () => Promise<IDBDatabase> }).openDb();
  const origTx3 = dbHandle3.transaction.bind(dbHandle3);
  (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = ((
    storeNames: string | Iterable<string>,
    mode?: IDBTransactionMode,
  ) => {
    if (mode === "readwrite") {
      throw new DOMException("Injected readwrite delete failure", "QuotaExceededError");
    }
    return origTx3(storeNames, mode);
  }) as typeof dbHandle3.transaction;
  try {
    await assert.rejects(() => s3A.remove(ephRec3.id), /Injected readwrite delete failure/);
  } finally {
    (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = origTx3;
  }
  assert.ok(await s3B.get(ephRec3.id), "durable record must still exist after failed delete");
  await s3B.remove(ephRec3.id);
  s3A.close();
  s3B.close();

  // 4. Reconnect hitting a transient QuotaExceededError preserves the remembered row (unlike confirmed Forget).
  const backing4 = new MemoryMountHandleStore();
  const dir4 = makeFakeDirHandle({ name: "quota_bids", id: "quota-4", readPerm: "prompt", requestReadResult: "granted" });
  const saved4 = await backing4.upsert({ alias: "quota_bids", label: "quota_bids", handle: dir4.handle });
  const quotaStore: MountHandleStore = {
    persistent: true,
    list: () => backing4.list(),
    get: (id) => backing4.get(id),
    upsert: async (input) => {
      if (input.requireExisting) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return backing4.upsert(input);
    },
    remove: (id) => backing4.remove(id),
    onExternalChange: () => () => {},
    close: () => {},
  };
  const mounts4 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: quotaStore });
  await mounts4.restore();
  await assert.rejects(() => mounts4.reconnect(saved4.id), /Quota exceeded/);
  assert.ok(
    mounts4.entries().some((e) => e.savedId === saved4.id),
    "remembered row must be preserved when reconnect hits a transient storage/quota error",
  );
  mounts4.dispose();

  // 5. mount("readwrite") hitting SecurityError (expired user activation after >5s picker) falls back to RO mount with canUpgrade=true.
  const store5 = new MemoryMountHandleStore();
  const expiredDir = makeFakeDirHandle({ name: "slow_picker_bids", id: "slow-5", readPerm: "granted" });
  (expiredDir.handle as unknown as { requestPermission: (d?: { mode?: "read" | "readwrite" }) => Promise<PermissionState> }).requestPermission = async (desc) => {
    if (desc?.mode === "readwrite") {
      throw new DOMException("User activation is required to request permissions.", "SecurityError");
    }
    return "granted";
  };
  const ws5 = new Workspace(new LocalMemoryFs());
  const mounts5 = new LocalMounts(
    { workspace: ws5, handleStore: store5 },
    {
      capability: "fsa",
      async pick() {
        return { kind: "fsa", name: "slow_picker_bids", handle: expiredDir.handle };
      },
    },
  );
  const events5: Array<{ type: string; reason?: string }> = [];
  mounts5.onChange((ev) => {
    events5.push({ type: ev.type, reason: ev.reason });
  });
  const mounted5 = await mounts5.mount("readwrite");
  assert.ok(mounted5);
  assert.equal(mounted5.access, "read", "expired activation should fall back cleanly to read-only mount");
  assert.equal(mounted5.canUpgrade, true, "fallback read-only mount must allow one-click Allow Writes");
  assert.equal(ws5.isReadOnly(`${mounted5.name}/README.txt`), true);
  await assert.rejects(() => ws5.write(`${mounted5.name}/blocked.txt`, new TextEncoder().encode("x")), /read-only|EROFS/i);
  assert.ok(
    events5.some((e) => e.type === "notice" && e.reason && /Allow Writes/i.test(e.reason)),
    "should emit non-error 'notice' event with user-visible guidance to click Allow Writes",
  );
  assert.equal(
    events5.some((e) => e.type === "unavailable"),
    false,
    "read-only fallback should emit 'notice' rather than 'unavailable'",
  );
  // Verify the write lock was released on fallback so a peer tab can acquire write access if needed:
  const lockFree = await navigator.locks.request(
    `neurodesk-mount-rw:${mounted5.savedId}`,
    { mode: "exclusive", ifAvailable: true },
    (lock) => Boolean(lock),
  );
  assert.equal(lockFree, true, "write lock must be released when mount('readwrite') falls back to read-only");
  mounts5.dispose();
});

test("Wave U Track 1 Round 4 hardening: blocked upgrade preserves reconnect, restore rejects rebound ID, requireExisting propagates ephemeral quota error, and malformed IDB key blocks false-success delete", async () => {
  // 1. Blocked Allow Writes after ephemeral->durable canonical switch preserves Reconnect after unmount.
  const db1 = `wave-u-r4-reconn-${Date.now()}`;
  const s1A = new IdbMountHandleStore(db1);
  const s1B = new IdbMountHandleStore(db1);
  const tag1 = "r4-reconn-tag";
  const clone1 = { kind: "directory", name: "reconn_bids", __tag: tag1 } as unknown as FileSystemDirectoryHandle;
  const dir1A = makeFakeDirHandle({ name: "reconn_bids", id: tag1, readPerm: "granted", requestReadResult: "granted" });
  (dir1A.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag1 || (other as { __fakeId?: string }).__fakeId === tag1));
  const tab1A = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s1A });
  const m1A = await tab1A.mountHandle(dir1A.handle, "read");
  const dur1B = await s1B.upsert({ alias: "reconn_bids", label: "reconn_bids", handle: clone1 });
  let releaseLock1!: () => void;
  let lock1Ready!: () => void;
  const lock1Gate = new Promise<void>((r) => {
    lock1Ready = r;
  });
  const lock1P = navigator.locks.request(`neurodesk-mount-rw:${dur1B.id}`, { mode: "exclusive" }, () => {
    lock1Ready();
    return new Promise<void>((r) => {
      releaseLock1 = r;
    });
  });
  await lock1Gate;
  try {
    await assert.rejects(() => tab1A.allowWrites(m1A.name), /Another Neurodesk tab already holds read-write/i);
    // Unmount and reconnect must succeed (not fail with "was forgotten")!
    const adoptedId = tab1A.get(m1A.name)?.savedId;
    assert.equal(adoptedId, dur1B.id, "blocked allowWrites should adopt canonical durable ID");
    await tab1A.unmount(m1A.name);
    const reconn = await tab1A.reconnect(adoptedId!);
    assert.equal(reconn.access, "read");
  } finally {
    releaseLock1();
    await lock1P;
    tab1A.dispose();
    s1A.close();
    s1B.close();
  }

  // 2. Restore rejects a savedId rebound to a different directory handle while git-annex probe is paused.
  const store2 = new MemoryMountHandleStore();
  const origDir = makeFakeDirHandle({ name: "original", id: "orig-2", readPerm: "granted" });
  const replDir = makeFakeDirHandle({ name: "replacement", id: "repl-2", readPerm: "granted" });
  let releaseProbe2!: () => void;
  let probe2Entered!: () => void;
  const probe2Gate = new Promise<void>((r) => {
    releaseProbe2 = r;
  });
  const probe2Started = new Promise<void>((r) => {
    probe2Entered = r;
  });
  const origGetDir2 = (origDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle;
  (origDir.handle as unknown as { getDirectoryHandle: (n: string) => Promise<FileSystemDirectoryHandle> }).getDirectoryHandle = async (n: string) => {
    if (n === ".git") {
      probe2Entered();
      await probe2Gate;
    }
    return origGetDir2(n);
  };
  const recOrig = await store2.upsert({ alias: "original", label: "original", handle: origDir.handle });
  const mounts2 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store2 });
  const restore2P = mounts2.restore();
  await probe2Started;
  // Peer rebinds recOrig.id to a completely different directory handle during the probe:
  await store2.upsert({ alias: "replacement", label: "replacement", handle: replDir.handle, existingId: recOrig.id });
  releaseProbe2();
  await restore2P;
  assert.equal(mounts2.list().length, 0, "restore must not mount original handle under replacement folder's name");
  mounts2.dispose();

  // 3. requireExisting propagates QuotaExceededError even when the record was previously saved ephemerally due to quota.
  const db3 = `wave-u-r4-eph-quota-${Date.now()}`;
  const s3 = new IdbMountHandleStore(db3);
  const clone3 = { kind: "directory", name: "quota_eph" } as unknown as FileSystemDirectoryHandle;
  const dbHandle3 = await (s3 as unknown as { openDb: () => Promise<IDBDatabase> }).openDb();
  const origTx3 = dbHandle3.transaction.bind(dbHandle3);
  (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = ((
    storeNames: string | Iterable<string>,
    mode?: IDBTransactionMode,
  ) => {
    if (mode === "readwrite") {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    }
    return origTx3(storeNames, mode);
  }) as typeof dbHandle3.transaction;
  try {
    const eph3 = await s3.upsert({ alias: "quota_eph", label: "quota_eph", handle: clone3 });
    await assert.rejects(
      () => s3.upsert({ alias: "quota_eph", label: "quota_eph", handle: clone3, existingId: eph3.id, requireExisting: true }),
      /Quota exceeded/,
    );
  } finally {
    (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = origTx3;
    s3.close();
  }

  // 4. Malformed record at an IndexedDB key prevents remove() from suppressing a delete failure.
  const db4 = `wave-u-r4-malformed-${Date.now()}`;
  const s4 = new IdbMountHandleStore(db4);
  const dbHandle4 = await (s4 as unknown as { openDb: () => Promise<IDBDatabase> }).openDb();
  const malformedId = "malformed-key-1";
  await new Promise<void>((resolve, reject) => {
    const tx = dbHandle4.transaction("handles", "readwrite");
    tx.objectStore("handles").put({ id: malformedId, corrupted: true });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const origTx4 = dbHandle4.transaction.bind(dbHandle4);
  (dbHandle4 as unknown as { transaction: typeof dbHandle4.transaction }).transaction = ((
    storeNames: string | Iterable<string>,
    mode?: IDBTransactionMode,
  ) => {
    if (mode === "readwrite") {
      throw new DOMException("Injected delete error", "UnknownError");
    }
    return origTx4(storeNames, mode);
  }) as typeof dbHandle4.transaction;
  try {
    await assert.rejects(() => s4.remove(malformedId), /Injected delete error/);
  } finally {
    (dbHandle4 as unknown as { transaction: typeof dbHandle4.transaction }).transaction = origTx4;
    s4.close();
  }

  // 5. Blocked Allow Writes emits "update", clears superseded ephemeral ID so it never reappears,
  //    and even a stale Forget closure using the old ephemeral ID targets the canonical mount/record.
  const db5 = `wave-u-r5-superseded-${Date.now()}`;
  const s5A = new IdbMountHandleStore(db5);
  const s5B = new IdbMountHandleStore(db5);
  const tag5 = "r5-superseded-tag";
  const clone5 = { kind: "directory", name: "sup_bids", __tag: tag5 } as unknown as FileSystemDirectoryHandle;
  const dir5A = makeFakeDirHandle({ name: "sup_bids", id: tag5, readPerm: "granted" });
  (dir5A.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag5 || (other as { __fakeId?: string }).__fakeId === tag5));
  const tab5A = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s5A });
  const events5: Array<{ type: string; savedId?: string }> = [];
  tab5A.onChange((ev) => events5.push({ type: ev.type, savedId: ev.savedId }));
  const m5A = await tab5A.mountHandle(dir5A.handle, "read");
  const staleOldId = m5A.savedId!;
  const dur5B = await s5B.upsert({ alias: "sup_bids", label: "sup_bids", handle: clone5 });
  let releaseLock5!: () => void;
  let lock5Ready!: () => void;
  const lock5Gate = new Promise<void>((r) => {
    lock5Ready = r;
  });
  const lock5P = navigator.locks.request(`neurodesk-mount-rw:${dur5B.id}`, { mode: "exclusive" }, () => {
    lock5Ready();
    return new Promise<void>((r) => {
      releaseLock5 = r;
    });
  });
  await lock5Gate;
  try {
    await assert.rejects(() => tab5A.allowWrites(m5A.name), /Another Neurodesk tab already holds read-write/i);
    // "update" event was emitted with canonical ID so UI panels re-render Forget buttons:
    assert.ok(events5.some((e) => e.type === "update" && e.savedId === dur5B.id));
    // Superseded ephemeral ID is removed from store list:
    const remainingIds = (await s5A.list()).map((r) => r.id);
    assert.deepEqual(remainingIds, [dur5B.id]);
    // Calling forget with the STALE old ID while peer holds RW lock must fail (not silently succeed):
    await assert.rejects(() => tab5A.forget(staleOldId), /Another Neurodesk tab holds read-write/i);
  } finally {
    releaseLock5();
    await lock5P;
  }
  // Once peer releases RW lock, forget via staleOldId detaches canonical mount AND deletes durable record,
  // and nothing reappears after store refresh:
  await tab5A.forget(staleOldId);
  assert.equal(tab5A.list().length, 0);
  assert.equal(await s5B.get(dur5B.id), undefined);
  assert.deepEqual(await s5A.list(), []);
  tab5A.dispose();
  s5A.close();
  s5B.close();

  // 6. Restore's getIfMatches holds the store lock across isSameEntry so a peer cannot rebind mid-check.
  const store6 = new MemoryMountHandleStore();
  const dir6Orig = makeFakeDirHandle({ name: "orig6", id: "orig-6", readPerm: "granted" });
  const dir6Copy = makeFakeDirHandle({ name: "orig6", id: "orig-6", readPerm: "granted" });
  const dir6Repl = makeFakeDirHandle({ name: "repl6", id: "repl-6", readPerm: "granted" });
  let releaseMatch6!: () => void;
  let match6Entered!: () => void;
  const match6Gate = new Promise<void>((r) => {
    releaseMatch6 = r;
  });
  const match6Started = new Promise<void>((r) => {
    match6Entered = r;
  });
  (dir6Orig.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    match6Entered();
    await match6Gate;
    return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === "orig-6");
  };
  const rec6 = await store6.upsert({ alias: "orig6", label: "orig6", handle: dir6Orig.handle });
  // Swap stored handle to a distinct object representing the same directory so getIfMatches enters isSameEntry:
  await store6.upsert({ alias: "orig6", label: "orig6", handle: dir6Copy.handle, existingId: rec6.id });
  const checkP = store6.getIfMatches(rec6.id, dir6Orig.handle);
  await match6Started;
  // Concurrent rebind MUST wait behind getIfMatches's lock (never slip in mid-isSameEntry):
  let rebindCompleted = false;
  const rebindP = store6
    .upsert({ alias: "repl6", label: "repl6", handle: dir6Repl.handle, existingId: rec6.id })
    .then(() => {
      rebindCompleted = true;
    });
  // Give the event loop a real timer tick so an unlocked upsert would finish while isSameEntry is paused.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(rebindCompleted, false, "peer rebind must wait behind getIfMatches lock");
  releaseMatch6();
  const matchedRec = await checkP;
  assert.equal(matchedRec?.alias, "orig6");
  await rebindP;
  assert.equal(rebindCompleted, true);
  // After rebind completes, getIfMatches rejects the old handle cleanly:
  assert.equal(await store6.getIfMatches(rec6.id, dir6Orig.handle), undefined);

  // 7. Forget started with old ID while Allow Writes is paused in isSameEntry follows the
  //    canonical ID once Allow Writes discovers it and rejects while the peer holds the lock.
  const db7 = `wave-u-r6-inflight-${Date.now()}`;
  const s7A = new IdbMountHandleStore(db7);
  const s7B = new IdbMountHandleStore(db7);
  const tag7 = "r6-inflight-tag";
  const clone7 = { kind: "directory", name: "race_up", __tag: tag7 } as unknown as FileSystemDirectoryHandle;
  const dir7A = makeFakeDirHandle({ name: "race_up", id: tag7, readPerm: "granted" });
  let releaseMatch7!: () => void;
  let match7Entered!: () => void;
  const match7Gate = new Promise<void>((r) => {
    releaseMatch7 = r;
  });
  const match7Started = new Promise<void>((r) => {
    match7Entered = r;
  });
  let pauseNextMatch7 = false;
  (dir7A.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    if (pauseNextMatch7) {
      pauseNextMatch7 = false;
      match7Entered();
      await match7Gate;
    }
    return Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag7 || (other as { __fakeId?: string }).__fakeId === tag7));
  };
  const tab7A = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s7A });
  const m7A = await tab7A.mountHandle(dir7A.handle, "read");
  const oldId7 = m7A.savedId!;
  const dur7B = await s7B.upsert({ alias: "race_up", label: "race_up", handle: clone7 });
  let releaseLock7!: () => void;
  let lock7Ready!: () => void;
  const lock7Gate = new Promise<void>((r) => {
    lock7Ready = r;
  });
  const lock7P = navigator.locks.request(`neurodesk-mount-rw:${dur7B.id}`, { mode: "exclusive" }, () => {
    lock7Ready();
    return new Promise<void>((r) => {
      releaseLock7 = r;
    });
  });
  await lock7Gate;
  try {
    pauseNextMatch7 = true;
    const upgrade7P = tab7A.allowWrites(m7A.name);
    await match7Started;
    // Start Forget with the old ID while Allow Writes is paused mid-isSameEntry:
    const forget7P = tab7A.forget(oldId7);
    releaseMatch7();
    await assert.rejects(() => upgrade7P, /Another Neurodesk tab already holds read-write/i);
    // Forget MUST follow the newly adopted canonical ID and reject while peer holds lock:
    await assert.rejects(() => forget7P, /Another Neurodesk tab holds read-write/i);
    assert.ok(await s7B.get(dur7B.id));
  } finally {
    releaseLock7();
    await lock7P;
    tab7A.dispose();
    s7A.close();
    s7B.close();
  }

  // 8. Canonical adoption after a rebound durable ID does NOT reassign an alias for a different folder.
  const store8 = new MemoryMountHandleStore();
  const orig8 = makeFakeDirHandle({ name: "orig8", id: "orig-8", readPerm: "granted" });
  const repl8 = makeFakeDirHandle({ name: "repl8", id: "repl-8", readPerm: "granted" });
  const tab8 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store8 });
  const mOrig8 = await tab8.mountHandle(orig8.handle, "read");
  const sharedReboundId = mOrig8.savedId!;
  // Rebind sharedReboundId to a completely different folder repl8 and mount repl8 under that ID:
  await store8.upsert({ alias: "repl8", label: "repl8", handle: repl8.handle, existingId: sharedReboundId });
  const mRepl8 = await tab8.mountHandle(repl8.handle, "read", { savedId: sharedReboundId, persist: false });
  // Upgrade original alias -> gets a new canonical ID for orig8 without touching mRepl8!
  const upOrig8 = await tab8.allowWrites(mOrig8.name);
  assert.notEqual(upOrig8.savedId, sharedReboundId);
  assert.equal(tab8.get(mRepl8.name)?.savedId, sharedReboundId, "replacement alias must keep its rebound savedId");
  // Forget on replacement's ID detaches ONLY replacement and deletes ONLY replacement's record:
  await tab8.forget(sharedReboundId);
  assert.equal(tab8.get(mRepl8.name), undefined);
  assert.ok(tab8.get(mOrig8.name), "original mount must remain attached");
  assert.equal(await store8.get(sharedReboundId), undefined);
  assert.ok(await store8.get(upOrig8.savedId!), "original record must remain intact");
  tab8.dispose();

  // 9. Read-write picker adopting a canonical durable ID also updates existing same-folder RO aliases
  //    so they can still reconnect cleanly after unmount.
  const db9 = `wave-u-r6-picker-ro-${Date.now()}`;
  const s9A = new IdbMountHandleStore(db9);
  const s9B = new IdbMountHandleStore(db9);
  const tag9 = "r6-picker-ro-tag";
  const clone9 = { kind: "directory", name: "pick_ro", __tag: tag9 } as unknown as FileSystemDirectoryHandle;
  const dir9A = makeFakeDirHandle({ name: "pick_ro", id: tag9, readPerm: "granted", requestReadResult: "granted" });
  const dir9Pick = makeFakeDirHandle({ name: "pick_ro", id: tag9, readPerm: "granted", requestReadResult: "granted" });
  for (const h of [dir9A.handle, dir9Pick.handle]) {
    (h as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
      Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag9 || (other as { __fakeId?: string }).__fakeId === tag9));
  }
  const tab9 = new LocalMounts(
    { workspace: new Workspace(new LocalMemoryFs()), handleStore: s9A },
    {
      capability: "fsa",
      async pick() {
        return { kind: "fsa", name: "pick_ro", handle: dir9Pick.handle };
      },
    },
  );
  // Existing RO alias holds an ephemeral ID:
  const existingRo9 = await tab9.mountHandle(dir9A.handle, "read");
  // Peer registers the durable canonical record between upsert and write verification:
  const dur9B = await s9B.upsert({ alias: "pick_ro", label: "pick_ro", handle: clone9 });
  assert.notEqual(dur9B.id, existingRo9.savedId);
  // Enter readwrite mount with the pre-race ephemeral ID -> verifyWriteIdentity deletes ephemeral
  // and adopts dur9B.id for BOTH the new RW mount and existingRo9!
  const rwPicked9 = await tab9.mountHandle(dir9Pick.handle, "readwrite", {
    savedId: existingRo9.savedId,
    persist: false,
  });
  assert.equal(rwPicked9.savedId, dur9B.id);
  assert.equal(tab9.get(existingRo9.name)?.savedId, dur9B.id, "existing RO alias must adopt canonical durable ID");
  // Unmount both and reconnect via existingRo9's updated ID -> succeeds!
  await tab9.unmount(rwPicked9.name);
  await tab9.unmount(existingRo9.name);
  const reconn9 = await tab9.reconnect(dur9B.id);
  assert.equal(reconn9.access, "read");
  tab9.dispose();
  s9A.close();
  s9B.close();
});

test("Wave U Track 1 Round 7 hardening: concurrent Forget on rebound ID, stale ephemeral marker on peer durable ID, queued Unmount before Forget, and sibling adoption re-check", async () => {
  // 1. Rebound durable ID: concurrent Allow Writes on original alias + Forget on replacement's ID
  //    deletes ONLY replacement's record and keeps original mounted & saved.
  const store1 = new MemoryMountHandleStore();
  const orig1 = makeFakeDirHandle({ name: "orig_r7", id: "orig-r7", readPerm: "granted" });
  const repl1 = makeFakeDirHandle({ name: "repl_r7", id: "repl-r7", readPerm: "granted" });
  let releaseMatch1!: () => void;
  let match1Entered!: () => void;
  const match1Gate = new Promise<void>((r) => {
    releaseMatch1 = r;
  });
  const match1Started = new Promise<void>((r) => {
    match1Entered = r;
  });
  let pauseMatch1 = false;
  (orig1.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    if (pauseMatch1) {
      pauseMatch1 = false;
      match1Entered();
      await match1Gate;
    }
    return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === "orig-r7");
  };
  const tab1 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store1 });
  const mOrig1 = await tab1.mountHandle(orig1.handle, "read");
  const reboundId1 = mOrig1.savedId!;
  await store1.upsert({ alias: "repl_r7", label: "repl_r7", handle: repl1.handle, existingId: reboundId1 });
  pauseMatch1 = true;
  const up1P = tab1.allowWrites(mOrig1.name);
  await match1Started;
  const forget1P = tab1.forget(reboundId1);
  releaseMatch1();
  const upgraded1 = await up1P;
  await forget1P;
  assert.notEqual(upgraded1.savedId, reboundId1);
  assert.equal(await store1.get(reboundId1), undefined, "replacement record must be forgotten");
  assert.ok(await store1.get(upgraded1.savedId!), "original record must NOT be deleted");
  assert.ok(tab1.get(mOrig1.name), "original mount must stay attached");
  tab1.dispose();

  // 2. Stale ephemeral marker on an ID that a peer durably persisted for a DIFFERENT folder
  //    must NOT redirect Forget away from that durable record.
  const db2 = `wave-u-r7-stale-eph-${Date.now()}`;
  const s2A = new IdbMountHandleStore(db2);
  const s2B = new IdbMountHandleStore(db2);
  const origTag2 = "r7-orig-tag";
  const replTag2 = "r7-repl-tag";
  const cloneOrig2 = { kind: "directory", name: "orig2", __tag: origTag2 } as unknown as FileSystemDirectoryHandle;
  const cloneRepl2 = { kind: "directory", name: "repl2", __tag: replTag2 } as unknown as FileSystemDirectoryHandle;
  const dirOrig2 = makeFakeDirHandle({ name: "orig2", id: origTag2, readPerm: "granted" });
  (dirOrig2.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === origTag2 || (other as { __fakeId?: string }).__fakeId === origTag2));
  const tab2 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s2A });
  const mOrig2 = await tab2.mountHandle(dirOrig2.handle, "read");
  const ephId2 = mOrig2.savedId!;
  // Peer persists a DIFFERENT folder under ephId2 AND persists orig2 under its own durable ID:
  await s2B.upsert({ alias: "repl2", label: "repl2", handle: cloneRepl2, existingId: ephId2 });
  const durOrig2 = await s2B.upsert({ alias: "orig2", label: "orig2", handle: cloneOrig2 });
  await tab2.allowWrites(mOrig2.name);
  assert.equal(tab2.get(mOrig2.name)?.savedId, durOrig2.id);
  // Forget on ephId2 must delete repl2 (durable row at ephId2) and leave durOrig2 intact:
  await tab2.forget(ephId2);
  assert.equal(await s2B.get(ephId2), undefined, "durable replacement record at ephId2 must be deleted");
  assert.ok(await s2B.get(durOrig2.id), "original canonical record must remain intact");
  tab2.dispose();
  s2A.close();
  s2B.close();

  // 3. Queued Unmount during paused Allow Writes on a deleted durable ID: subsequent Forget
  //    still follows supersededIds to the new canonical ID and rejects while peer holds RW lock.
  const store3 = new MemoryMountHandleStore();
  const dir3A = makeFakeDirHandle({ name: "q_unmount", id: "q-unmount-3", readPerm: "granted" });
  const dir3B = makeFakeDirHandle({ name: "q_unmount", id: "q-unmount-3", readPerm: "granted" });
  let releaseMatch3!: () => void;
  let match3Entered!: () => void;
  const match3Gate = new Promise<void>((r) => {
    releaseMatch3 = r;
  });
  const match3Started = new Promise<void>((r) => {
    match3Entered = r;
  });
  let pauseMatch3 = false;
  (dir3B.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    if (pauseMatch3) {
      pauseMatch3 = false;
      match3Entered();
      await match3Gate;
    }
    return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === "q-unmount-3");
  };
  const tab3A = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store3 });
  const tab3B = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store3 });
  const m3A = await tab3A.mountHandle(dir3A.handle, "read");
  const oldDurId3 = m3A.savedId!;
  await tab3B.forget(oldDurId3);
  const m3B = await tab3B.mountHandle(dir3B.handle, "readwrite");
  assert.notEqual(m3B.savedId, oldDurId3);
  pauseMatch3 = true;
  const up3P = tab3A.allowWrites(m3A.name);
  await match3Started;
  // Queue Unmount BEFORE Forget while Allow Writes is paused:
  const unmount3P = tab3A.unmount(m3A.name);
  const forget3P = tab3A.forget(oldDurId3);
  releaseMatch3();
  await assert.rejects(() => up3P, /Another Neurodesk tab already holds read-write/i);
  await unmount3P;
  await assert.rejects(() => forget3P, /Another Neurodesk tab holds read-write/i);
  assert.ok(await store3.get(m3B.savedId!));
  tab3A.dispose();
  tab3B.dispose();

  // 4. Sibling adoption re-checks live state after async handlesMatch so a concurrently
  //    upgraded sibling is NEVER overwritten with an older savedId.
  const store4 = new MemoryMountHandleStore();
  const sibA = makeFakeDirHandle({ name: "sib", id: "sib-4", readPerm: "granted" });
  const sibB = makeFakeDirHandle({ name: "sib", id: "sib-4", readPerm: "granted" });
  let releaseSibMatch!: () => void;
  let sibMatchEntered!: () => void;
  const sibMatchGate = new Promise<void>((r) => {
    releaseSibMatch = r;
  });
  const sibMatchStarted = new Promise<void>((r) => {
    sibMatchEntered = r;
  });
  let pauseSibMatch = false;
  (sibB.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    if (pauseSibMatch && other === sibA.handle) {
      pauseSibMatch = false;
      sibMatchEntered();
      await sibMatchGate;
    }
    return Boolean(other && typeof other === "object" && (other as { __fakeId?: string }).__fakeId === "sib-4");
  };
  const tab4 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: store4 });
  const mSibA = await tab4.mountHandle(sibA.handle, "read");
  const mSibB = await tab4.mountHandle(sibB.handle, "read");
  const oldId4 = mSibA.savedId!;
  assert.equal(mSibB.savedId, oldId4);
  // Delete oldId4 and create canon1 in store4:
  await store4.remove(oldId4);
  const canon1 = await store4.upsert({ alias: "sib", label: "sib", handle: sibA.handle });
  // Start allowWrites on mSibA -> discovers canon1 and pauses during adoptCanonicalSavedId's handlesMatch on mSibB:
  pauseSibMatch = true;
  const upSibAP = tab4.allowWrites(mSibA.name);
  await sibMatchStarted;
  // While mSibA's sibling check is paused, delete canon1, create canon2, and upgrade mSibB to readwrite under canon2:
  await store4.remove(canon1.id);
  const canon2 = await store4.upsert({ alias: "sib", label: "sib", handle: sibB.handle });
  const upSibB = await tab4.allowWrites(mSibB.name);
  assert.equal(upSibB.savedId, canon2.id);
  assert.equal(upSibB.access, "readwrite");
  // Resume mSibA's paused sibling adoption -> MUST NOT overwrite mSibB's newer canon2 savedId!
  releaseSibMatch();
  await assert.rejects(() => upSibAP, /already mounted read-write.*in this tab/i);
  assert.equal(tab4.get(mSibB.name)?.savedId, canon2.id, "upgraded sibling must keep its newer canonical savedId");
  assert.equal(tab4.get(mSibB.name)?.access, "readwrite");
  tab4.dispose();

  // 5. Peer reuses oldId while adoptCanonicalSavedId awaits sibling handlesMatch:
  //    subsequent forget(oldId) revalidates raw key presence, drops the stale redirect,
  //    deletes ONLY oldId (replacement), and preserves the original canonical mount & record.
  const db5 = `wave-u-r8-reuse-adopt-${Date.now()}`;
  const s5A = new IdbMountHandleStore(db5);
  const s5B = new IdbMountHandleStore(db5);
  const origTag5 = "r8-orig-5";
  const replTag5 = "r8-repl-5";
  const cloneOrig5 = { kind: "directory", name: "orig5", __tag: origTag5 } as unknown as FileSystemDirectoryHandle;
  const cloneRepl5 = { kind: "directory", name: "repl5", __tag: replTag5 } as unknown as FileSystemDirectoryHandle;
  const dir5A = makeFakeDirHandle({ name: "orig5", id: origTag5, readPerm: "granted" });
  const dir5Sib = makeFakeDirHandle({ name: "orig5", id: origTag5, readPerm: "granted" });
  let releaseAdopt5!: () => void;
  let adopt5Entered!: () => void;
  const adopt5Gate = new Promise<void>((r) => {
    releaseAdopt5 = r;
  });
  const adopt5Started = new Promise<void>((r) => {
    adopt5Entered = r;
  });
  let pauseAdopt5 = false;
  (dir5A.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === origTag5 || (other as { __fakeId?: string }).__fakeId === origTag5));
  (dir5Sib.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) => {
    if (pauseAdopt5 && other === dir5A.handle) {
      pauseAdopt5 = false;
      adopt5Entered();
      await adopt5Gate;
    }
    return Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === origTag5 || (other as { __fakeId?: string }).__fakeId === origTag5));
  };
  const tab5 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s5A });
  const m5A = await tab5.mountHandle(dir5A.handle, "read");
  const m5Sib = await tab5.mountHandle(dir5Sib.handle, "read");
  const oldId5 = m5A.savedId!;
  assert.equal(m5Sib.savedId, oldId5);
  // Peer creates durable canonical record for orig5:
  const durOrig5 = await s5B.upsert({ alias: "orig5", label: "orig5", handle: cloneOrig5 });
  // Start allowWrites on m5A -> verifies oldId5 absent, then pauses during sibling handlesMatch:
  pauseAdopt5 = true;
  const up5P = tab5.allowWrites(m5A.name);
  await adopt5Started;
  // Peer reuses oldId5 for a DIFFERENT replacement folder while adoption is paused:
  await s5B.upsert({ alias: "repl5", label: "repl5", handle: cloneRepl5, existingId: oldId5 });
  releaseAdopt5();
  await up5P;
  // Forget(oldId5) must revalidate raw key presence, delete oldId5 (replacement), and preserve durOrig5!
  await tab5.forget(oldId5);
  assert.equal(await s5B.get(oldId5), undefined, "reused replacement record at oldId5 must be deleted");
  assert.ok(await s5B.get(durOrig5.id), "original canonical record must remain intact");
  assert.ok(tab5.get(m5A.name), "original mount must remain attached");
  tab5.dispose();
  s5A.close();
  s5B.close();

  // 6. Malformed IndexedDB row at oldId is treated as a present raw key (NOT absent),
  //    so Forget(oldId) deletes the malformed key and preserves the valid canonical record.
  const db6 = `wave-u-r8-malformed-key-${Date.now()}`;
  const s6A = new IdbMountHandleStore(db6);
  const s6B = new IdbMountHandleStore(db6);
  const tag6 = "r8-malformed-tag";
  const clone6 = { kind: "directory", name: "valid6", __tag: tag6 } as unknown as FileSystemDirectoryHandle;
  const dir6 = makeFakeDirHandle({ name: "valid6", id: tag6, readPerm: "granted" });
  (dir6.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag6 || (other as { __fakeId?: string }).__fakeId === tag6));
  const tab6 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s6A });
  const m6 = await tab6.mountHandle(dir6.handle, "read");
  const malformedId6 = m6.savedId!;
  // Write a malformed row directly at malformedId6 AND a valid durable record for valid6:
  const dbHandle6 = await (s6B as unknown as { openDb: () => Promise<IDBDatabase> }).openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = dbHandle6.transaction("handles", "readwrite");
    tx.objectStore("handles").put({ id: malformedId6, corrupted: true });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const durValid6 = await s6B.upsert({ alias: "valid6", label: "valid6", handle: clone6 });
  // Direct verifyWriteIdentity assertion: malformed row at malformedId6 MUST report expectedIdAbsent === false.
  const verifyMalformed = await s6A.verifyWriteIdentity(malformedId6, {
    alias: "valid6",
    label: "valid6",
    handle: dir6.handle,
  });
  assert.equal(verifyMalformed.id, durValid6.id);
  assert.equal(verifyMalformed.expectedIdAbsent, false, "malformed row at expectedId must not report expectedIdAbsent=true");
  await tab6.allowWrites(m6.name);
  assert.equal(tab6.get(m6.name)?.savedId, durValid6.id);
  // Forget(malformedId6) must delete the malformed key and NOT redirect to durValid6!
  await tab6.forget(malformedId6);
  assert.equal(await s6B.hasKey(malformedId6), false, "malformed key must be deleted");
  assert.ok(await s6B.get(durValid6.id), "valid canonical record must remain intact");
  tab6.dispose();
  s6A.close();
  s6B.close();

  // 7. Peer reuses oldId while Forget awaits runtime unmountFolder() on canonical mount:
  //    Forget rechecks from savedId after unmount, deletes oldId (replacement), and preserves canonical record.
  const db7 = `wave-u-r9-reuse-unmount-${Date.now()}`;
  const s7A = new IdbMountHandleStore(db7);
  const s7B = new IdbMountHandleStore(db7);
  const origTag7 = "r9-orig-7";
  const replTag7 = "r9-repl-7";
  const cloneOrig7 = { kind: "directory", name: "orig7", __tag: origTag7 } as unknown as FileSystemDirectoryHandle;
  const cloneRepl7 = { kind: "directory", name: "repl7", __tag: replTag7 } as unknown as FileSystemDirectoryHandle;
  const dir7 = makeFakeDirHandle({ name: "orig7", id: origTag7, readPerm: "granted" });
  (dir7.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === origTag7 || (other as { __fakeId?: string }).__fakeId === origTag7));
  let releaseRtUnmount7!: () => void;
  let rtUnmountEntered7!: () => void;
  const rtUnmountGate7 = new Promise<void>((r) => {
    releaseRtUnmount7 = r;
  });
  const rtUnmountStarted7 = new Promise<void>((r) => {
    rtUnmountEntered7 = r;
  });
  let pauseRtUnmount7 = false;
  const tab7 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s7A });
  await tab7.attachRuntime({
    async mountFolder() {
      return { async unmount() {} };
    },
    async unmountFolder() {
      if (pauseRtUnmount7) {
        pauseRtUnmount7 = false;
        rtUnmountEntered7();
        await rtUnmountGate7;
      }
    },
  });
  const m7 = await tab7.mountHandle(dir7.handle, "read");
  const oldId7 = m7.savedId!;
  const durOrig7 = await s7B.upsert({ alias: "orig7", label: "orig7", handle: cloneOrig7 });
  await tab7.allowWrites(m7.name);
  assert.equal(tab7.get(m7.name)?.savedId, durOrig7.id);
  pauseRtUnmount7 = true;
  const forget7P = tab7.forget(oldId7);
  await rtUnmountStarted7;
  // Peer reuses oldId7 for replacement while runtime.unmountFolder() is paused:
  await s7B.upsert({ alias: "repl7", label: "repl7", handle: cloneRepl7, existingId: oldId7 });
  releaseRtUnmount7();
  await forget7P;
  assert.equal(await s7B.get(oldId7), undefined, "reused replacement record at oldId7 must be deleted");
  assert.ok(await s7B.get(durOrig7.id), "canonical original record must remain intact");
  tab7.dispose();
  s7A.close();
  s7B.close();

  // 8. Two concurrent forget(oldId) calls with a deterministic gate holding the second lookup
  //    paused inside hasKey(oldId) until the first call completes and clears the redirect.
  const db8 = `wave-u-r9-conc-forget-${Date.now()}`;
  const s8A = new IdbMountHandleStore(db8);
  const s8B = new IdbMountHandleStore(db8);
  const tag8 = "r9-conc-8";
  const clone8 = { kind: "directory", name: "conc8", __tag: tag8 } as unknown as FileSystemDirectoryHandle;
  const dir8 = makeFakeDirHandle({ name: "conc8", id: tag8, readPerm: "granted" });
  (dir8.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag8 || (other as { __fakeId?: string }).__fakeId === tag8));
  const tab8 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s8A });
  const m8 = await tab8.mountHandle(dir8.handle, "read");
  const oldId8 = m8.savedId!;
  const dur8 = await s8B.upsert({ alias: "conc8", label: "conc8", handle: clone8 });
  await tab8.allowWrites(m8.name);
  const origHasKey8 = s8A.hasKey.bind(s8A);
  let hasKeyCalls8 = 0;
  let releaseSecondHasKey8!: () => void;
  let secondHasKeyEntered8!: () => void;
  const secondHasKeyGate8 = new Promise<void>((r) => {
    releaseSecondHasKey8 = r;
  });
  const secondHasKeyStarted8 = new Promise<void>((r) => {
    secondHasKeyEntered8 = r;
  });
  s8A.hasKey = async (id: string) => {
    const idx = ++hasKeyCalls8;
    const res = await origHasKey8(id);
    // Hold the second caller's initial hasKey() until the first forget() finishes and clears the redirect:
    if (idx === 2) {
      secondHasKeyEntered8();
      await secondHasKeyGate8;
    }
    return res;
  };
  const firstForget8 = tab8.forget(oldId8);
  const secondForget8 = tab8.forget(oldId8);
  await secondHasKeyStarted8;
  await firstForget8;
  releaseSecondHasKey8();
  await secondForget8;
  assert.equal(await s8B.get(dur8.id), undefined);
  tab8.dispose();
  s8A.close();
  s8B.close();

  // 9. One-time transient hasKey() failure propagates error and retains redirect so retry succeeds.
  const db9 = `wave-u-r9-transient-haskey-${Date.now()}`;
  const s9A = new IdbMountHandleStore(db9);
  const s9B = new IdbMountHandleStore(db9);
  const tag9 = "r9-haskey-9";
  const clone9 = { kind: "directory", name: "retry9", __tag: tag9 } as unknown as FileSystemDirectoryHandle;
  const dir9 = makeFakeDirHandle({ name: "retry9", id: tag9, readPerm: "granted" });
  (dir9.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag9 || (other as { __fakeId?: string }).__fakeId === tag9));
  const tab9 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s9A });
  const m9 = await tab9.mountHandle(dir9.handle, "read");
  const oldId9 = m9.savedId!;
  const dur9 = await s9B.upsert({ alias: "retry9", label: "retry9", handle: clone9 });
  await tab9.allowWrites(m9.name);
  const origHasKey9 = s9A.hasKey.bind(s9A);
  let failOnce9 = true;
  s9A.hasKey = async (id: string) => {
    if (failOnce9) {
      failOnce9 = false;
      throw new DOMException("Transient getKey error", "UnknownError");
    }
    return origHasKey9(id);
  };
  await assert.rejects(() => tab9.forget(oldId9), /Transient getKey error/);
  assert.ok(await s9B.get(dur9.id), "canonical record still exists after failed forget");
  // Retry after recovery must still follow the retained redirect and delete dur9!
  await tab9.forget(oldId9);
  assert.equal(await s9B.get(dur9.id), undefined, "retry after recovery must forget the canonical record");
  tab9.dispose();
  s9A.close();
  s9B.close();
});

test("Wave U Track 1 Round 10 hardening: atomic remove guards ephemeral-only reuse, post-lookup durable reuse, and aborted guard checks", async () => {
  // 1. Reused ephemeral-only key (DataCloneError fallback while IDB is available) aborts guarded canonical delete.
  const db1 = `wave-u-r10-eph-guard-${Date.now()}`;
  const s1A = new IdbMountHandleStore(db1);
  const s1B = new IdbMountHandleStore(db1);
  const tag1 = "r10-orig-1";
  const clone1 = { kind: "directory", name: "orig10", __tag: tag1 } as unknown as FileSystemDirectoryHandle;
  const dir1 = makeFakeDirHandle({ name: "orig10", id: tag1, readPerm: "granted" });
  const replEph1 = makeFakeDirHandle({ name: "repl_eph10", id: "r10-repl-eph" });
  (dir1.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag1 || (other as { __fakeId?: string }).__fakeId === tag1));
  const tab1 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s1A });
  try {
    const m1 = await tab1.mountHandle(dir1.handle, "read");
    const oldId1 = m1.savedId!;
    const dur1 = await s1B.upsert({ alias: "orig10", label: "orig10", handle: clone1 });
    await tab1.allowWrites(m1.name);
    // Inject ephemeral-only reuse at oldId1 right after the post-unmount hasKey() lookup:
    const origHasKey1 = s1A.hasKey.bind(s1A);
    let hasKeyCount1 = 0;
    s1A.hasKey = async (id: string) => {
      const res = await origHasKey1(id);
      if (++hasKeyCount1 === 2) {
        // Non-cloneable handle falls back to ephemeral-only under oldId1!
        await s1A.upsert({ alias: "repl_eph10", label: "repl_eph10", handle: replEph1.handle, existingId: oldId1 });
      }
      return res;
    };
    await tab1.forget(oldId1);
    assert.equal(await s1A.get(oldId1), undefined, "reused ephemeral-only record at oldId1 must be deleted");
    assert.ok(await s1B.get(dur1.id), "canonical durable record must remain intact");
  } finally {
    tab1.dispose();
    s1A.close();
    s1B.close();
  }

  // 2. Durable key reuse right after the post-unmount hasKey() lookup hits MountHandleRedirectStaleError in remove().
  const db2 = `wave-u-r10-post-lookup-${Date.now()}`;
  const s2A = new IdbMountHandleStore(db2);
  const s2B = new IdbMountHandleStore(db2);
  const tag2 = "r10-orig-2";
  const cloneOrig2 = { kind: "directory", name: "orig10b", __tag: tag2 } as unknown as FileSystemDirectoryHandle;
  const cloneRepl2 = { kind: "directory", name: "repl10b", __tag: "r10-repl-2" } as unknown as FileSystemDirectoryHandle;
  const dir2 = makeFakeDirHandle({ name: "orig10b", id: tag2, readPerm: "granted" });
  (dir2.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag2 || (other as { __fakeId?: string }).__fakeId === tag2));
  const tab2 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s2A });
  try {
    const m2 = await tab2.mountHandle(dir2.handle, "read");
    const oldId2 = m2.savedId!;
    const dur2 = await s2B.upsert({ alias: "orig10b", label: "orig10b", handle: cloneOrig2 });
    await tab2.allowWrites(m2.name);
    const origHasKey2 = s2A.hasKey.bind(s2A);
    let hasKeyCount2 = 0;
    s2A.hasKey = async (id: string) => {
      const res = await origHasKey2(id);
      if (++hasKeyCount2 === 2) {
        await s2B.upsert({ alias: "repl10b", label: "repl10b", handle: cloneRepl2, existingId: oldId2 });
      }
      return res;
    };
    await tab2.forget(oldId2);
    assert.equal(await s2B.get(oldId2), undefined, "post-lookup reused durable record at oldId2 must be deleted");
    assert.ok(await s2B.get(dur2.id), "canonical durable record must NOT be deleted");
  } finally {
    tab2.dispose();
    s2A.close();
    s2B.close();
  }

  // 3. Aborted guard getKey(oldId) inside remove() propagates failure even when canonical record is already absent.
  const db3 = `wave-u-r10-abort-guard-${Date.now()}`;
  const s3A = new IdbMountHandleStore(db3);
  const s3B = new IdbMountHandleStore(db3);
  const tag3 = "r10-orig-3";
  const cloneOrig3 = { kind: "directory", name: "orig10c", __tag: tag3 } as unknown as FileSystemDirectoryHandle;
  const cloneRepl3 = { kind: "directory", name: "repl10c", __tag: "r10-repl-3" } as unknown as FileSystemDirectoryHandle;
  const dir3 = makeFakeDirHandle({ name: "orig10c", id: tag3, readPerm: "granted" });
  (dir3.handle as unknown as Record<string, unknown>).isSameEntry = async (other: unknown) =>
    Boolean(other && typeof other === "object" && ((other as { __tag?: string }).__tag === tag3 || (other as { __fakeId?: string }).__fakeId === tag3));
  const tab3 = new LocalMounts({ workspace: new Workspace(new LocalMemoryFs()), handleStore: s3A });
  const m3 = await tab3.mountHandle(dir3.handle, "read");
  const oldId3 = m3.savedId!;
  const dur3 = await s3B.upsert({ alias: "orig10c", label: "orig10c", handle: cloneOrig3 });
  await tab3.allowWrites(m3.name);
  const origHasKey3 = s3A.hasKey.bind(s3A);
  let hasKeyCount3 = 0;
  let dbHandle3: IDBDatabase | undefined;
  let origTx3: IDBDatabase["transaction"] | undefined;
  s3A.hasKey = async (id: string) => {
    const res = await origHasKey3(id);
    if (++hasKeyCount3 === 2) {
      // Peer deletes canonical dur3 AND writes replacement at oldId3, then readwrite getKey(oldId3) aborts:
      await s3B.remove(dur3.id);
      await s3B.upsert({ alias: "repl10c", label: "repl10c", handle: cloneRepl3, existingId: oldId3 });
      dbHandle3 = await (s3A as unknown as { openDb: () => Promise<IDBDatabase> }).openDb();
      origTx3 = dbHandle3.transaction.bind(dbHandle3);
      (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = ((
        storeNames: string | Iterable<string>,
        mode?: IDBTransactionMode,
      ) => {
        const tx = origTx3!(storeNames, mode);
        if (mode === "readwrite") {
          const origObjStore = tx.objectStore.bind(tx);
          tx.objectStore = ((name: string) => {
            const st = origObjStore(name);
            st.getKey = (() => {
              throw new DOMException("Aborted guard check", "AbortError");
            }) as typeof st.getKey;
            return st;
          }) as typeof tx.objectStore;
        }
        return tx;
      }) as typeof dbHandle3.transaction;
    }
    return res;
  };
  try {
    await assert.rejects(() => tab3.forget(oldId3), /Aborted guard check/);
    assert.ok(await s3B.get(oldId3), "replacement at oldId3 must remain and forget must not report false success");
  } finally {
    if (dbHandle3 && origTx3) {
      (dbHandle3 as unknown as { transaction: typeof dbHandle3.transaction }).transaction = origTx3;
    }
    tab3.dispose();
    s3A.close();
    s3B.close();
  }
});
