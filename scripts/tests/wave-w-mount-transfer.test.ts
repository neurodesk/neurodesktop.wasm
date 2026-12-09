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
        return new File([text], fname, { lastModified: 1_700_000_000_000 });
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
    assert.equal(res.failed.length, 1, "cancelling after host file handle creation must be reported in failed");
    assert.equal(res.failed[0].path, "out/b.txt");
    assert.match(res.failed[0].error, /cancelled/i);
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
          return new File([text], fname, { lastModified: 1_700_000_000_000 });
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

test("Wave W Round 4: commitCopyToWorkspace reads each file in a single arrayBuffer() call (no multi-slice re-opens) and rejects mtime change", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const size = 2 * 1024 * 1024 + 16; // > 2 MiB
    const v1 = new Uint8Array(size).fill(0x41);
    let mtime = 1_700_000_000_000;
    let sliceCalls = 0;
    let arrayBufferCalls = 0;

    const dir = makeFakeDir("study", { "big.bin": "" });
    const origGetFileHandle = dir.getFileHandle.bind(dir);
    (dir as unknown as Record<string, unknown>).getFileHandle = async (fname: string, opts?: { create?: boolean }) => {
      const h = await origGetFileHandle(fname, opts);
      return {
        ...h,
        async getFile() {
          const f = new File([v1], fname, { lastModified: mtime });
          const origSlice = f.slice.bind(f);
          const origAb = f.arrayBuffer.bind(f);
          f.slice = (...args: Parameters<Blob["slice"]>) => {
            sliceCalls++;
            return origSlice(...args);
          };
          f.arrayBuffer = () => {
            arrayBufferCalls++;
            return origAb();
          };
          return f;
        },
      };
    };

    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    assert.equal(plan.items[0].size, size);
    assert.equal(plan.items[0].mtimeMs, mtime);

    const copied = await commitCopyToWorkspace(ws, plan, { localMounts: mounts });
    assert.equal(sliceCalls, 0, "copy must read via a single arrayBuffer() call without multi-slice File.slice() re-opens");
    assert.equal(arrayBufferCalls, 1, "copy must invoke arrayBuffer() exactly once per file");
    const written = ws.memory.readFile(`/${copied.copiedFiles[0]}`);
    assert.equal(written.byteLength, size);
    assert.equal(written[0], 0x41);
    assert.equal(written[size - 1], 0x41);

    // Same-size modification with updated mtime after planning must be rejected!
    const plan2 = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    mtime += 5000;
    await assert.rejects(
      () => commitCopyToWorkspace(ws, plan2, { localMounts: mounts }),
      /modified after copy preview/i,
    );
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

test("Wave W Round 5: cancelled commitWriteBack never deletes host entries and reports created dirs or files", async () => {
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

    // Part B: abort while `getFileHandle({ create: true })` is pending -> NEVER calls `removeEntry`
    // (host files are never deleted!) AND explicitly reports the cancelled target in `res.failed`.
    ws.memory.writeFile("/orphan.txt", new TextEncoder().encode("real-data"));
    const ac2 = new AbortController();
    let armedCreateAbort = false;
    let removeCalls = 0;
    const hostDir2 = makeFakeDir("export_cancel_create", {});
    const origGetFile2 = hostDir2.getFileHandle.bind(hostDir2);
    const origRemove2 = hostDir2.removeEntry.bind(hostDir2);
    (hostDir2 as unknown as Record<string, unknown>).removeEntry = async (name: string) => {
      removeCalls++;
      return origRemove2(name);
    };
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
    assert.equal(removeCalls, 0, "commitWriteBack must NEVER delete host entries via removeEntry()");
    assert.deepEqual(res2.written, []);
    assert.equal(res2.failed.length, 1, "cancellation after create:true must be reported explicitly in failed");
    assert.equal(res2.failed[0].path, "orphan.txt");
    assert.match(res2.failed[0].error, /cancelled after opening the host target/i);

    // Part C: previewed overwrite target opens with `create: false` first so cancelling leaves
    // the pre-existing file untouched and reports no created empty file!
    ws.memory.writeFile("/existing.txt", new TextEncoder().encode("new-version"));
    const ac3 = new AbortController();
    let armedOverwriteAbort = false;
    let overwriteCreateTrueCalls = 0;
    const hostDir3 = makeFakeDir("export_overwrite_cancel", { "existing.txt": "keep-me" });
    const origGetFile3 = hostDir3.getFileHandle.bind(hostDir3);
    (hostDir3 as unknown as Record<string, unknown>).getFileHandle = async (
      fname: string,
      opts?: { create?: boolean },
    ) => {
      if (armedOverwriteAbort && opts?.create) overwriteCreateTrueCalls++;
      const h = await origGetFile3(fname, opts);
      if (armedOverwriteAbort) {
        armedOverwriteAbort = false;
        ac3.abort();
      }
      return h;
    };
    const exportMount3 = await mounts.mountHandle(hostDir3, "read");
    const plan3 = await planWriteBack(ws, mounts, "existing.txt", exportMount3.name, "");
    assert.equal(plan3.overwriteCount, 1);
    armedOverwriteAbort = true;
    const res3 = await commitWriteBack(ws, mounts, plan3, { conflictPolicy: "overwrite", signal: ac3.signal });
    assert.equal(overwriteCreateTrueCalls, 0, "existing overwrite target must open with create:false first");
    assert.deepEqual(res3.written, []);
    assert.deepEqual(res3.failed, []);
    const intact = await (await hostDir3.getFileHandle("existing.txt")).getFile();
    assert.equal(await intact.text(), "keep-me");

    // Part D: abort while nested parent `getDirectoryHandle(..., { create: true })` is pending ->
    // NEVER calls `removeEntry` AND reports the created parent directory in `res.failed`!
    ws.memory.writeFile("/nested/deep.txt", new TextEncoder().encode("nested-data"));
    const ac4 = new AbortController();
    let armedDirCreateAbort = false;
    let dirRemoveCalls = 0;
    const hostDir4 = makeFakeDir("export_cancel_parent_dir", {});
    const origGetDir4 = hostDir4.getDirectoryHandle.bind(hostDir4);
    const origRemove4 = hostDir4.removeEntry.bind(hostDir4);
    (hostDir4 as unknown as Record<string, unknown>).removeEntry = async (name: string) => {
      dirRemoveCalls++;
      return origRemove4(name);
    };
    (hostDir4 as unknown as Record<string, unknown>).getDirectoryHandle = async (
      dname: string,
      opts?: { create?: boolean },
    ) => {
      const h = await origGetDir4(dname, opts);
      if (armedDirCreateAbort && opts?.create) {
        armedDirCreateAbort = false;
        ac4.abort();
      }
      return h;
    };
    const exportMount4 = await mounts.mountHandle(hostDir4, "read");
    const plan4 = await planWriteBack(ws, mounts, "nested", exportMount4.name, "");
    armedDirCreateAbort = true;
    const res4 = await commitWriteBack(ws, mounts, plan4, { conflictPolicy: "skip", signal: ac4.signal });
    assert.equal(ac4.signal.aborted, true);
    assert.equal(dirRemoveCalls, 0, "commitWriteBack must NEVER delete host directories");
    assert.deepEqual(res4.written, []);
    assert.equal(res4.failed.length, 1, "cancellation during parent dir creation must be reported in failed");
    assert.equal(res4.failed[0].path, "nested/deep.txt");
    assert.match(res4.failed[0].error, /parent directory/i);

    // Part E: cancelling an overwrite of an EXISTING nested file (`nested/existing.txt`) during
    // `stream.write` must NOT report a false parent-directory creation and must keep the original intact!
    ws.memory.writeFile("/nested_over/existing.txt", new TextEncoder().encode("updated-body"));
    const ac5 = new AbortController();
    let armedNestedOverwriteAbort = false;
    let nestedOverwriteWriteHits = 0;
    let nestedDirCreateTrueCalls = 0;
    const hostDir5 = makeFakeDir(
      "export_nested_overwrite",
      {},
      {
        onStreamWrite(fname) {
          if (armedNestedOverwriteAbort && fname === "existing.txt") {
            nestedOverwriteWriteHits++;
            ac5.abort();
          }
        },
      },
    );
    const preSub = await hostDir5.getDirectoryHandle("nested_over", { create: true });
    const preFile = await preSub.getFileHandle("existing.txt", { create: true });
    const preW = await preFile.createWritable();
    await preW.write("keep-nested-original");
    await preW.close();

    const origGetDir5 = hostDir5.getDirectoryHandle.bind(hostDir5);
    (hostDir5 as unknown as Record<string, unknown>).getDirectoryHandle = async (
      dname: string,
      opts?: { create?: boolean },
    ) => {
      if (opts?.create) nestedDirCreateTrueCalls++;
      return origGetDir5(dname, opts);
    };
    const exportMount5 = await mounts.mountHandle(hostDir5, "read");
    const plan5 = await planWriteBack(ws, mounts, "nested_over", exportMount5.name, "");
    assert.equal(plan5.overwriteCount, 1);
    assert.equal(ac5.signal.aborted, false, "abort must not fire during fixture setup");
    armedNestedOverwriteAbort = true;
    const res5 = await commitWriteBack(ws, mounts, plan5, { conflictPolicy: "overwrite", signal: ac5.signal });
    assert.equal(nestedOverwriteWriteHits, 1, "commitWriteBack must actually enter stream.write before aborting");
    assert.equal(ac5.signal.aborted, true);
    assert.equal(nestedDirCreateTrueCalls, 0, "existing nested parent must open with create:false");
    assert.deepEqual(res5.written, []);
    assert.deepEqual(res5.failed, [], "cancelling existing nested overwrite must not emit false directory failure");
    const nestedIntact = await (await preSub.getFileHandle("existing.txt")).getFile();
    assert.equal(await nestedIntact.text(), "keep-nested-original");
  } finally {
    mounts.dispose();
  }
});
