import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { OpfsDrainController } from "../../src/storage/opfs-drain.ts";
import { OpfsSession } from "../../src/storage/opfs-session.ts";
import { collectMemorySymlinks, flushBatch, syncAllLocked } from "../../src/storage/opfs-sync.ts";
import { OpfsWriterLock } from "../../src/storage/opfs-writer-lock.ts";
import { OpfsPersistence, setPersistPreference } from "../../src/storage/opfs.ts";
import type { Workspace } from "../../src/app/files.ts";
import { MemDir } from "./helpers/mem-opfs.ts";

function makeWorkspace(mountedNames: string[] = []): Workspace {
  const memory = new LocalMemoryFs();
  const folders = new Map<string, unknown>();
  for (const name of mountedNames) folders.set(name, {});
  return { memory, folders } as unknown as Workspace;
}

function installFakeBrowserEnv(opfsRoot: MemDir) {
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  const heldLocks = new Map<string, Promise<void>>();
  const store = new Map<string, string>();

  const fakeLocks = {
    async request(
      name: string,
      opts: { mode?: string; ifAvailable?: boolean; signal?: AbortSignal },
      cb: (lock: { name: string } | null) => Promise<void> | void,
    ) {
      if (opts?.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (heldLocks.has(name)) {
        if (opts?.ifAvailable) {
          return cb(null);
        }
        // Wait for either lock release or abort signal.
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          const check = () => {
            if (!heldLocks.has(name)) {
              opts?.signal?.removeEventListener("abort", onAbort);
              resolve();
            } else {
              void heldLocks.get(name)!.finally(check);
            }
          };
          check();
        });
      }
      let done!: () => void;
      const p = new Promise<void>((r) => {
        done = r;
      });
      heldLocks.set(name, p);
      try {
        return await cb({ name });
      } finally {
        heldLocks.delete(name);
        done();
      }
    },
    async query() {
      return {
        held: [...heldLocks.keys()].map((name) => ({ name, mode: "exclusive" })),
        pending: [],
      };
    },
  };

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      storage: {
        async getDirectory() {
          return opfsRoot.asDirectoryHandle();
        },
        async persist() {
          return true;
        },
      },
      locks: fakeLocks,
    },
  });

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    },
  });

  return {
    heldLocks,
    restore() {
      const put = (key: string, desc: PropertyDescriptor | undefined) => {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      };
      put("navigator", prevNavigator);
      put("localStorage", prevLocalStorage);
      put("window", prevWindow);
    },
  };
}

describe("Wave Z Track 3A — OPFS extracted seams (writer-lock, sync, drain, facade)", () => {
  it("OpfsWriterLock enforces single-writer exclusion, probes availability in readonly mode, and fails closed on errors", async () => {
    const env = installFakeBrowserEnv(new MemDir("opfs"));
    try {
      const ws1 = makeWorkspace();
      const ws2 = makeWorkspace();
      const s1 = new OpfsSession(ws1);
      const states2: string[] = [];
      const s2 = new OpfsSession(ws2, { onStateChange: (st) => states2.push(st) });

      const lock1 = new OpfsWriterLock(s1, { onFlushForHide: () => {} });
      const lock2 = new OpfsWriterLock(s2, { onFlushForHide: () => {} });

      const r1 = await lock1.acquire(0);
      assert.deepEqual(r1, { acquired: true });
      assert.equal(lock1.isHeld(), true);

      // Second tab sees busy immediately with waitMs=0 and after bounded waitMs=25.
      assert.deepEqual(await lock2.acquire(0), { acquired: false, reason: "busy" });
      assert.deepEqual(await lock2.acquire(25), { acquired: false, reason: "busy" });

      s2.state = "readonly";
      assert.equal(await lock2.probeAvailable(), false);
      assert.equal(s2.writerLockAvailable, false);

      // Release lock1 -> lock2 probe transitions writerLockAvailable to true and notifies onStateChange.
      lock1.release();
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(lock1.isHeld(), false);
      assert.equal(await lock2.probeAvailable(), true);
      assert.equal(s2.writerLockAvailable, true);
      assert.deepEqual(states2, ["readonly"]);

      // Lock error fails closed (never acquired).
      (navigator.locks as unknown as { request: () => Promise<never> }).request = async () => {
        throw new Error("LockManager unavailable");
      };
      const errRes = await lock2.acquire(0);
      assert.equal(errRes.acquired, false);
      assert.equal(errRes.reason, "error");

      // Missing navigator.locks also fails closed so two tabs can never write concurrently.
      Object.defineProperty(navigator, "locks", { configurable: true, writable: true, value: undefined });
      const missingLocksRes = await lock2.acquire(0);
      assert.equal(missingLocksRes.acquired, false);
      assert.equal(missingLocksRes.reason, "error");
    } finally {
      env.restore();
    }
  });

  it("opfs-sync snapshots atomically across v2 slots, preserves mounted-folder collisions, and tracks symlinks", async () => {
    const root = new MemDir("opfs");
    const env = installFakeBrowserEnv(root);
    try {
      // Seed slot-a with both a normal file and a stored file under "study/" that will later collide with a local mount.
      const ws1 = makeWorkspace();
      ws1.memory.writeFile("/notes.txt", new TextEncoder().encode("v1"));
      ws1.memory.mkdirp("/study");
      ws1.memory.writeFile("/study/persisted.txt", new TextEncoder().encode("keep-me"));
      ws1.memory.writeLink("/latest.txt", "/notes.txt");

      const s1 = new OpfsSession(ws1);
      s1.state = "writing";
      await syncAllLocked(s1);
      assert.ok(s1.loadedRevision, "initial atomic sync must assign a revision");

      // Now mount a local folder named "study" and edit notes.txt -> atomic cutover to the opposite slot must preserve study/persisted.txt!
      const ws2 = makeWorkspace(["study"]);
      ws2.memory.writeFile("/notes.txt", new TextEncoder().encode("v2"));
      ws2.memory.writeLink("/latest.txt", "/notes.txt");
      assert.deepEqual(collectMemorySymlinks(ws2), { "latest.txt": "/notes.txt" });

      const s2 = new OpfsSession(ws2);
      s2.state = "writing";
      await syncAllLocked(s2);

      // Verify restored snapshot has v2 notes.txt AND preserved study/persisted.txt!
      const wsCheck = makeWorkspace();
      setPersistPreference(true);
      const pCheck = new OpfsPersistence(wsCheck);
      const res = await pCheck.initOnStartup({ waitMs: 50 });
      assert.equal(res.state, "writing");
      assert.equal(new TextDecoder().decode(wsCheck.memory.readFile("/notes.txt")), "v2");
      assert.equal(new TextDecoder().decode(wsCheck.memory.readFile("/study/persisted.txt")), "keep-me");
      assert.equal(wsCheck.memory.readlink("/latest.txt"), "/notes.txt");
      await pCheck.disable();
    } finally {
      env.restore();
    }
  });

  it("flushBatch switches to atomic fallback when a removed path is recreated in memory", async () => {
    const root = new MemDir("opfs");
    const env = installFakeBrowserEnv(root);
    try {
      const ws = makeWorkspace();
      ws.memory.writeFile("/a.txt", new TextEncoder().encode("initial"));
      const session = new OpfsSession(ws);
      session.state = "writing";
      await syncAllLocked(session);

      // Recreate /a.txt after marking it removed.
      ws.memory.rm("/a.txt");
      ws.memory.mkdirp("/a.txt");
      ws.memory.writeFile("/a.txt/nested.txt", new TextEncoder().encode("inside-dir"));

      let fallbackCalled = 0;
      const ok = await flushBatch(session, ["a.txt"], ["a.txt"], true, async () => {
        fallbackCalled++;
        await syncAllLocked(session);
      });
      assert.equal(ok, true);
      assert.equal(fallbackCalled, 1, "recreated removed path must trigger atomic two-slot fallback");
    } finally {
      env.restore();
    }
  });

  it("OpfsDrainController installs/restores host hooks, skips mounted folders, and flushes cleanly", async () => {
    const root = new MemDir("opfs");
    const env = installFakeBrowserEnv(root);
    try {
      const ws = makeWorkspace(["mounted"]);
      const origWriteFile = ws.memory.writeFile;
      const session = new OpfsSession(ws);
      session.state = "writing";
      await syncAllLocked(session);

      const drain = new OpfsDrainController(session);
      drain.installWatchers();
      assert.notEqual(ws.memory.writeFile, origWriteFile);

      // Mounted top-level path is ignored; normal path is queued and flushed.
      ws.memory.mkdirp("/mounted");
      ws.memory.writeFile("/mounted/skip.txt", new TextEncoder().encode("ignore"));
      assert.equal(session.dirtyPaths.has("mounted/skip.txt"), false);

      ws.memory.writeFile("/saved.txt", new TextEncoder().encode("hello-drain"));
      assert.equal(session.dirtyPaths.has("saved.txt"), true);

      const flushed = await drain.flushNow(2000);
      assert.deepEqual(flushed, { ok: true, pending: 0, error: undefined });

      drain.teardownWatchers();
      ws.memory.writeFile("/after-teardown.txt", new TextEncoder().encode("nope"));
      assert.equal(session.dirtyPaths.has("after-teardown.txt"), false, "teardownWatchers must stop recording writes");
    } finally {
      env.restore();
    }
  });

  it("OpfsPersistence facade hands off read-only -> lock release detection and blocks stale re-enable", async () => {
    const root = new MemDir("opfs");
    const env = installFakeBrowserEnv(root);
    try {
      setPersistPreference(true);
      const ws1 = makeWorkspace();
      const tab1 = new OpfsPersistence(ws1);
      const init1 = await tab1.initOnStartup({ waitMs: 50 });
      assert.equal(init1.state, "writing");

      ws1.memory.writeFile("/hello.txt", new TextEncoder().encode("from-tab-1"));
      const flush1 = await tab1.flushNow(2000);
      assert.equal(flush1.ok, true);

      // Second tab opens while tab1 holds lock -> readonly snapshot with hello.txt.
      const ws2 = makeWorkspace();
      const tab2 = new OpfsPersistence(ws2);
      const init2 = await tab2.initOnStartup({ waitMs: 30 });
      assert.equal(init2.state, "readonly");
      assert.equal(new TextDecoder().decode(ws2.memory.readFile("/hello.txt")), "from-tab-1");
      assert.equal(await tab2.probeWriterLockAvailable(), false);

      // Tab 1 disables -> releases writer lock -> Tab 2 detects lock is available (reload required).
      await tab1.disable();
      assert.equal(await tab2.probeWriterLockAvailable(), true);
      assert.equal(tab2.writerLockAvailable(), true);
      await assert.rejects(() => tab2.enableAndSync(), /Reload this tab/);
    } finally {
      env.restore();
    }
  });
});
