import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { KeyedSerialQueue } from "../../src/storage/local-mounts-queue.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { MemoryMountHandleStore } from "../../src/storage/mount-handles.ts";

function fakeDirHandle(name: string, permission: PermissionState = "prompt"): FileSystemDirectoryHandle {
  const handle = {
    kind: "directory",
    name,
    async queryPermission() {
      return permission;
    },
    async requestPermission() {
      return permission;
    },
    async isSameEntry(other: unknown) {
      return other === handle;
    },
    async *entries() {
      // empty
    },
    async *values() {
      // empty
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

test("KeyedSerialQueue serializes same-key work, runs distinct keys concurrently, and cleans up after rejections", async () => {
  const queue = new KeyedSerialQueue();
  const events: string[] = [];

  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = queue.run("k1", async () => {
    events.push("k1:1:start");
    await firstDone;
    events.push("k1:1:end");
    return "one";
  });
  const p2 = queue.run("k1", async () => {
    events.push("k1:2:start");
    throw new Error("boom");
  });
  const p3 = queue.run("k1", async () => {
    events.push("k1:3:start");
    return "three";
  });
  const pOther = queue.run("k2", async () => {
    events.push("k2:start");
    return "other";
  });

  assert.equal(await pOther, "other");
  assert.deepEqual(events, ["k1:1:start", "k2:start"]);

  releaseFirst();
  assert.equal(await p1, "one");
  await assert.rejects(p2, /boom/);
  assert.equal(await p3, "three");
  // Let microtask `.finally()` settle.
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(queue.activeKeyCount, 0);
  assert.deepEqual(events, ["k1:1:start", "k2:start", "k1:1:end", "k1:2:start", "k1:3:start"]);
});

test("LocalMounts.restore coalesces concurrent calls and re-reads the store on a subsequent call", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const store = new MemoryMountHandleStore();
  await store.upsert({ alias: "study_a", label: "study_a", handle: fakeDirHandle("study_a", "prompt") });

  let listCalls = 0;
  let releaseFirstList!: () => void;
  const firstListGate = new Promise<void>((resolve) => {
    releaseFirstList = resolve;
  });
  const origList = store.list.bind(store);
  store.list = async () => {
    listCalls++;
    if (listCalls === 1) {
      await firstListGate;
    }
    return await origList();
  };

  const mounts = new LocalMounts({ workspace, handleStore: store });
  try {
    const r1 = mounts.restore();
    const r2 = mounts.restore();
    assert.equal(r1, r2, "concurrent restore() calls should return the same in-flight promise");

    releaseFirstList();
    const entries1 = await r1;
    assert.equal(listCalls, 1);
    assert.equal(entries1.length, 1);
    assert.equal(entries1[0]!.name, "study_a");

    // Add a second record and call restore() again: must not stay stuck on the settled first promise.
    await store.upsert({ alias: "study_b", label: "study_b", handle: fakeDirHandle("study_b", "prompt") });
    const entries2 = await mounts.restore();
    assert.equal(listCalls, 2, "subsequent restore() must re-list the handle store");
    assert.deepEqual(
      entries2.map((e) => e.name).sort(),
      ["study_a", "study_b"],
    );
  } finally {
    mounts.dispose();
  }
});
