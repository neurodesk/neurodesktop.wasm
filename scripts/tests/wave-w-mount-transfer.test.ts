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

test("Wave W Track 2: commitCopyToWorkspace rejects on short read without writing partial files", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    const dir = makeFakeDir("study", { "short.txt": "0123456789" });
    const mounted = await mounts.mountHandle(dir, "read");
    const plan = await planCopyToWorkspace(ws, mounted.name, { localMounts: mounts });
    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].size, 10);

    // Simulate the host file shrinking mid-copy: first readRange returns 4 bytes, next returns EOF.
    let readCalls = 0;
    const origReadRange = ws.readRange.bind(ws);
    ws.readRange = async (_path, offset, length) => {
      readCalls++;
      if (readCalls === 1) return new TextEncoder().encode("0123");
      if (offset >= 4) return new Uint8Array(0);
      return origReadRange(_path, offset, length);
    };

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
      /grew during copy/i,
      "commitCopyToWorkspace must reject instead of silently truncating grown files",
    );
    assert.equal(ws.memory.exists(`/${plan.destRoot}`), false, "failed growth copy must commit zero files");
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

test("Wave W Round 2: cancelled commitWriteBack creates zero host directories or files", async () => {
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  try {
    ws.memory.writeFile("/sub/data.txt", new TextEncoder().encode("payload"));
    const ac = new AbortController();
    const createdDirs: string[] = [];
    const createdFiles: string[] = [];

    const baseDir = makeFakeDir("export_cancel", {});
    const origGetDir = baseDir.getDirectoryHandle.bind(baseDir);
    const origGetFile = baseDir.getFileHandle.bind(baseDir);
    (baseDir as unknown as Record<string, unknown>).getDirectoryHandle = async (
      dname: string,
      opts?: { create?: boolean },
    ) => {
      if (opts?.create) {
        createdDirs.push(dname);
      } else {
        // Cancel mid-lookup BEFORE any creation!
        ac.abort();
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
    const res = await commitWriteBack(ws, mounts, plan, { conflictPolicy: "skip", signal: ac.signal });

    assert.deepEqual(res.written, []);
    assert.deepEqual(res.failed, []);
    assert.deepEqual(createdDirs, [], "cancelled export must create zero host directories");
    assert.deepEqual(createdFiles, [], "cancelled export must create zero host files");
  } finally {
    mounts.dispose();
  }
});
