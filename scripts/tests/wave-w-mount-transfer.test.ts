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
