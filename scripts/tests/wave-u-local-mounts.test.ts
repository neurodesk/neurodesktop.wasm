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

  let storeGetCalls = 0;
  const spyingStore: MountHandleStore = {
    get persistent() {
      return store.persistent;
    },
    list: () => store.list(),
    get: async (id) => {
      storeGetCalls++;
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
  // (0 store.get() awaits beforehand!) and resolves collision with OPFS `/data/bids_prompt`.
  const [reconnectedA, reconnectedB] = await Promise.all([
    mounts2.reconnect(mPrompt.savedId!),
    mounts2.reconnect(mPrompt.savedId!),
  ]);
  assert.equal(storeGetCalls, 0, "reconnect() must use hydrated handle directly to preserve user activation");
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
    badgeText: "Snapshot (RO)",
  });
});
