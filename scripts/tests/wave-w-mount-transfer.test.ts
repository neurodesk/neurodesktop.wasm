import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import {
  commitCopyToWorkspace,
  commitWriteBack,
  planCopyToWorkspace,
  planWriteBack,
} from "../../src/storage/mount-transfer.ts";

function makeFakeDir(
  name: string,
  files: Record<string, string>,
  hooks?: {
    onStreamWrite?: (fileName: string) => void;
    abortedStreams?: string[];
    closedStreams?: string[];
  },
): FileSystemDirectoryHandle {
  const store = new Map<string, string>(Object.entries(files));
  const subdirs = new Map<string, FileSystemDirectoryHandle>();
  const dir: Record<string, unknown> = {
    kind: "directory",
    name,
    async queryPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async isSameEntry(other: unknown) {
      return other === dir;
    },
    async *entries() {
      for (const fname of store.keys()) {
        yield [fname, makeFileHandle(fname)] as const;
      }
      for (const [dname, sub] of subdirs.entries()) {
        yield [dname, sub] as const;
      }
    },
    async *values() {
      for (const fname of store.keys()) {
        yield makeFileHandle(fname);
      }
      for (const sub of subdirs.values()) {
        yield sub;
      }
    },
    async getFileHandle(fname: string, opts?: { create?: boolean }) {
      if (!store.has(fname)) {
        if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
        store.set(fname, "");
      }
      return makeFileHandle(fname);
    },
    async getDirectoryHandle(dname: string, opts?: { create?: boolean }) {
      let sub = subdirs.get(dname);
      if (!sub) {
        if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
        sub = makeFakeDir(dname, {}, hooks);
        subdirs.set(dname, sub);
      }
      return sub;
    },
    async removeEntry(entryName: string) {
      if (store.delete(entryName) || subdirs.delete(entryName)) return;
      throw new DOMException("Not found", "NotFoundError");
    },
  };

  function makeFileHandle(fname: string): FileSystemFileHandle {
    return {
      kind: "file",
      name: fname,
      async getFile() {
        const text = store.get(fname) ?? "";
        return new File([text], fname);
      },
      async createWritable() {
        let pending = "";
        return {
          async write(chunk: unknown) {
            if (chunk instanceof Uint8Array) {
              pending += new TextDecoder().decode(chunk);
            } else if (typeof chunk === "string") {
              pending += chunk;
            }
            hooks?.onStreamWrite?.(fname);
          },
          async close() {
            store.set(fname, pending);
            hooks?.closedStreams?.push(fname);
          },
          async abort() {
            hooks?.abortedStreams?.push(fname);
          },
        } as unknown as FileSystemWritableFileStream;
      },
    } as unknown as FileSystemFileHandle;
  }

  return dir as unknown as FileSystemDirectoryHandle;
}

test("Wave W Track 2: commitCopyToWorkspace rejects on short/shrunk snapshot without writing partial files", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const dir = makeFakeDir("study", { "short.txt": "0123456789" });
    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].size, 10);

    // Simulate the host file shrinking mid-copy to 4 bytes.
    ws.blob = async () => new Blob(["0123"]);

    await assert.rejects(
      () => commitCopyToWorkspace(ws, plan, { localMounts: mounts }),
      /changed during copy \(expected 10 bytes, got 4\)/i,
    );
    assert.equal(ws.memory.exists(`/${plan.destRoot}`), false, "short-read failure must not commit partial workspace files");
  } finally {
    mounts.dispose();
  }
});

test("Wave W Track 2: commitWriteBack reports progress and aborts stream before close when cancelled mid-write", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    ws.memory.writeFile("/out/a.txt", new TextEncoder().encode("hello"));
    ws.memory.writeFile("/out/b.txt", new TextEncoder().encode("world!"));

    const ac = new AbortController();
    const abortedStreams: string[] = [];
    const closedStreams: string[] = [];
    const progressEvents: Array<[number, number, string]> = [];

    const dir = makeFakeDir(
      "export_host",
      {},
      {
        abortedStreams,
        closedStreams,
        onStreamWrite(fname) {
          // Abort right after writing b.txt so commitWriteBack must abort the stream instead of closing it.
          if (fname === "b.txt") ac.abort();
        },
      },
    );
    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planWriteBack(ws, mounts, "out", mounted.name, "");
    assert.equal(plan.items.length, 2);

    const res = await commitWriteBack(ws, mounts, plan, {
      conflictPolicy: "skip",
      signal: ac.signal,
      onProgress: (writtenBytes, totalBytes, currentFile) => {
        progressEvents.push([writtenBytes, totalBytes, currentFile]);
      },
    });

    assert.deepEqual(res.written, ["out/a.txt"]);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(closedStreams, ["a.txt"]);
    assert.deepEqual(abortedStreams, ["b.txt"], "aborted file stream must be aborted before close");
    assert.deepEqual(progressEvents, [[5, 11, "out/a.txt"]]);
  } finally {
    mounts.dispose();
  }
});

test("Wave W Round 2: commitCopyToWorkspace rejects when source file grows after planning", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const files: Record<string, string> = { "grow.txt": "ab" };
    let text = "ab";
    const dir = makeFakeDir("study", files);
    const origGetFileHandle = dir.getFileHandle.bind(dir);
    (dir as unknown as Record<string, unknown>).getFileHandle = async (fname: string, opts?: { create?: boolean }) => {
      const h = await origGetFileHandle(fname, opts);
      return {
        ...h,
        async getFile() {
          return new File([text], fname);
        },
      };
    };

    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    assert.equal(plan.items[0].size, 2);

    // Grow file from 2 bytes to 3 bytes after planning!
    text = "abc";
    await assert.rejects(
      () => commitCopyToWorkspace(ws, plan, { localMounts: mounts }),
      /changed during copy \(expected 2 bytes, got 3\)/i,
      "commitCopyToWorkspace must reject instead of silently truncating grown files",
    );
    assert.equal(ws.memory.exists(`/${plan.destRoot}`), false, "failed growth copy must commit zero files");
  } finally {
    mounts.dispose();
  }
});

test("Wave W Round 3: commitCopyToWorkspace copies from a single snapshot (never mixes two same-size file versions)", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const size = 2 * 1024 * 1024 + 16; // > COPY_CHUNK_BYTES (2 MiB) so copy reads 2 chunks
    const v1 = new Uint8Array(size).fill(0x41); // 'A'
    const v2 = new Uint8Array(size).fill(0x42); // 'B'
    let currentBytes = v1;
    let getFileCalls = 0;

    const dir = makeFakeDir("study", { "big.bin": "" });
    const origGetFileHandle = dir.getFileHandle.bind(dir);
    (dir as unknown as Record<string, unknown>).getFileHandle = async (fname: string, opts?: { create?: boolean }) => {
      const h = await origGetFileHandle(fname, opts);
      return {
        ...h,
        async getFile() {
          getFileCalls++;
          return new File([currentBytes], fname);
        },
      };
    };

    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    assert.equal(plan.items[0].size, size);

    const beforeCommitCalls = getFileCalls;
    let flipped = false;
    const copied = await commitCopyToWorkspace(ws, plan, {
      localMounts: mounts,
      onProgress() {
        // Mutate the underlying host file to same-size v2 right after chunk 1 completes!
        if (!flipped) {
          flipped = true;
          currentBytes = v2;
        }
      },
    });
    assert.equal(flipped, true, "onProgress must have run between chunks");
    assert.equal(getFileCalls - beforeCommitCalls, 1, "commit must open only ONE File snapshot per source file");
    const written = ws.memory.readFile(`/${copied.copiedFiles[0]}`);
    assert.equal(written.byteLength, size);
    assert.equal(written[0], 0x41, "chunk 1 must come from v1");
    assert.equal(written[size - 1], 0x41, "chunk 2 must come from the SAME v1 snapshot (never mixed with v2)");
  } finally {
    mounts.dispose();
  }
});

test("Wave W Round 2: commitWriteBack reads strictly from memory (rejects replacement mount & replaced inode)", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    ws.memory.writeFile("/results/report.txt", new TextEncoder().encode("original-memory"));
    const exportDir = makeFakeDir("export_dest", {});
    const exportMount = await mounts.mountHandle(exportDir, "read");
    const plan = await planWriteBack(ws, mounts, "results", exportMount.name, "");
    assert.equal(plan.items.length, 1);

    // Replace the in-memory `results` directory with a mounted host folder under the same name!
    ws.memory.rm("/results", { recursive: true, force: true });
    const replacementDir = makeFakeDir("results", { "report.txt": "SECRET-HOST-DATA" });
    await mounts.mountHandle(replacementDir, "read");

    const res = await commitWriteBack(ws, mounts, plan, { conflictPolicy: "skip" });
    assert.deepEqual(res.written, [], "must never export replacement mount data");
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0].error, /shadowed by mounted local folder/i);

    // Also verify replaced memory inode fails closed instead of silently exporting different file:
    ws.memory.writeFile("/single.txt", new TextEncoder().encode("v1"));
    const plan2 = await planWriteBack(ws, mounts, "single.txt", exportMount.name, "");
    ws.memory.rm("/single.txt", { force: true });
    ws.memory.writeFile("/single.txt", new TextEncoder().encode("v2-different-inode"));
    const res2 = await commitWriteBack(ws, mounts, plan2, { conflictPolicy: "skip" });
    assert.deepEqual(res2.written, []);
    assert.equal(res2.failed.length, 1);
    assert.match(res2.failed[0].error, /replaced after export preview/i);
  } finally {
    mounts.dispose();
  }
});

test("Wave W Round 3: directory planWriteBack snapshots inodes atomically so recreated files are never exported", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    ws.memory.writeFile("/dir/a.txt", new TextEncoder().encode("first"));
    ws.memory.writeFile("/dir/b.txt", new TextEncoder().encode("second"));
    const exportDir = makeFakeDir("export_dir_race", {});
    const exportMount = await mounts.mountHandle(exportDir, "read");

    // During planWriteBack's host-existence check for a.txt, delete b.txt and recreate it with a new inode!
    let mutated = false;
    const origExists = ws.exists.bind(ws);
    ws.exists = async (p: string) => {
      if (!mutated && p.endsWith("a.txt")) {
        mutated = true;
        ws.memory.rm("/dir/b.txt", { force: true });
        ws.memory.writeFile("/dir/b.txt", new TextEncoder().encode("REPLACED-SECOND"));
      }
      return origExists(p);
    };

    const plan = await planWriteBack(ws, mounts, "dir", exportMount.name, "");
    assert.equal(mutated, true);
    assert.equal(plan.items.length, 2);
    assert.ok(plan.items.every((i) => i.sourceIno !== undefined), "every planned item must capture sourceIno");

    const res = await commitWriteBack(ws, mounts, plan, { conflictPolicy: "skip" });
    assert.deepEqual(res.written, ["dir/a.txt"]);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].path, "dir/b.txt");
    assert.match(res.failed[0].error, /replaced after export preview/i);
  } finally {
    mounts.dispose();
  }
});

test("Wave W Round 3: cancelled commitWriteBack creates zero host entries and cleans up newly created 0-byte files", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    // Part A: abort during commit's destination lookup (armed ONLY after mount + plan) -> zero dirs/files created.
    ws.memory.writeFile("/sub/data.txt", new TextEncoder().encode("payload"));
    const ac1 = new AbortController();
    let armedLookupAbort = false;
    const createdDirs: string[] = [];
    const createdFiles: string[] = [];

    const baseDir = makeFakeDir("export_cancel_lookup", {});
    const origGetDir = baseDir.getDirectoryHandle.bind(baseDir);
    const origGetFile = baseDir.getFileHandle.bind(baseDir);
    (baseDir as unknown as Record<string, unknown>).getDirectoryHandle = async (
      dname: string,
      opts?: { create?: boolean },
    ) => {
      if (opts?.create) {
        createdDirs.push(dname);
      } else if (armedLookupAbort) {
        ac1.abort();
      }
      return origGetDir(dname, opts);
    };
    (baseDir as unknown as Record<string, unknown>).getFileHandle = async (
      fname: string,
      opts?: { create?: boolean },
    ) => {
      if (opts?.create) createdFiles.push(fname);
      return origGetFile(fname, opts);
    };

    const exportMount = await mounts.mountHandle(baseDir, "read");
    const plan = await planWriteBack(ws, mounts, "sub", exportMount.name, "");
    assert.equal(ac1.signal.aborted, false, "abort must NOT have fired during mount or planning");

    armedLookupAbort = true;
    const res1 = await commitWriteBack(ws, mounts, plan, { conflictPolicy: "skip", signal: ac1.signal });
    assert.equal(ac1.signal.aborted, true, "abort must fire during commit lookup");
    assert.deepEqual(res1.written, []);
    assert.deepEqual(res1.failed, []);
    assert.deepEqual(createdDirs, [], "cancelled export must create zero host directories");
    assert.deepEqual(createdFiles, [], "cancelled export must create zero host files");

    // Part B: abort while `getFileHandle({ create: true })` / `getFile()` is pending -> removes 0-byte created entry
    // so a subsequent retry with conflictPolicy: "skip" writes the real output instead of skipping a 0-byte orphan!
    ws.memory.writeFile("/orphan.txt", new TextEncoder().encode("real-data"));
    const ac2 = new AbortController();
    let armedCreateAbort = false;
    const hostDir2 = makeFakeDir("export_cancel_create", {});
    const origGetFile2 = hostDir2.getFileHandle.bind(hostDir2);
    (hostDir2 as unknown as Record<string, unknown>).getFileHandle = async (
      fname: string,
      opts?: { create?: boolean },
    ) => {
      const h = await origGetFile2(fname, opts);
      if (armedCreateAbort && opts?.create) {
        armedCreateAbort = false;
        ac2.abort();
      }
      return h;
    };

    const exportMount2 = await mounts.mountHandle(hostDir2, "read");
    const plan2 = await planWriteBack(ws, mounts, "orphan.txt", exportMount2.name, "");
    armedCreateAbort = true;
    const res2 = await commitWriteBack(ws, mounts, plan2, { conflictPolicy: "skip", signal: ac2.signal });
    assert.equal(ac2.signal.aborted, true);
    assert.deepEqual(res2.written, []);
    assert.deepEqual(res2.failed, []);

    // Confirm orphan.txt was cleaned up (NotFoundError on getFileHandle(create: false)) and retry succeeds!
    await assert.rejects(() => hostDir2.getFileHandle("orphan.txt", { create: false }));
    const retryPlan = await planWriteBack(ws, mounts, "orphan.txt", exportMount2.name, "");
    assert.equal(retryPlan.overwriteCount, 0, "cleaned-up cancelled export must leave zero overwrite conflict");
    const retryRes = await commitWriteBack(ws, mounts, retryPlan, { conflictPolicy: "skip" });
    assert.deepEqual(retryRes.written, ["orphan.txt"]);
    const saved = await (await hostDir2.getFileHandle("orphan.txt")).getFile();
    assert.equal(await saved.text(), "real-data");
  } finally {
    mounts.dispose();
  }
});
