import assert from "node:assert/strict";
import test from "node:test";
import { Workspace } from "../../src/app/files.ts";
import { FolderFs } from "../../src/container/folder.ts";
import { FileListFs } from "../../src/storage/file-list-fs.ts";
import { LocalMounts, outputPathFor, sanitizeMountBaseName } from "../../src/storage/local-mounts.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";
import {
  commitCopyToWorkspace,
  commitWriteBack,
  planCopyToWorkspace,
  planWriteBack,
} from "../../src/storage/mount-transfer.ts";
import { OpfsPersistence } from "../../src/storage/opfs.ts";
import { createLayerResolver } from "../../src/niivue/layer-source.ts";
import { DirMtimeCache } from "../../src/jupyter/dir-mtimes.ts";
import { createWorkspaceBridge } from "../../src/jupyter/workspace-bridge.ts";
import { findMatchingOverlay, parseBidsEntityMeta } from "../../jupyter/src/qc-entries.ts";
import { chooseWelchNperseg, computeWelchPsd, fftRadix2 } from "../../jupyter/src/eeg-spectral.ts";
import { writeOptimisticBidsSidecar } from "../../jupyter/src/eeg-bids-ui.ts";

// ---------------------------------------------------------------------------
// Minimal in-memory mock FileSystemDirectoryHandle / FileSystemFileHandle
// ---------------------------------------------------------------------------

interface MockNode {
  kind: "file" | "directory";
  name: string;
}

class MockFileNode implements MockNode {
  readonly kind = "file" as const;
  name: string;
  bytes: Uint8Array;
  lastModified: number;
  getFileCalls = 0;
  customFile?: File;

  constructor(name: string, content: Uint8Array | string, customFile?: File) {
    this.name = name;
    this.bytes = typeof content === "string" ? new TextEncoder().encode(content) : content.slice();
    this.lastModified = 1_700_000_000_000;
    this.customFile = customFile;
  }

  asHandle(): FileSystemFileHandle {
    const node = this;
    return {
      kind: "file",
      name: node.name,
      async getFile(): Promise<File> {
        node.getFileCalls++;
        if (node.customFile) return node.customFile;
        const copy = new Uint8Array(node.bytes.byteLength);
        copy.set(node.bytes);
        return new File([copy], node.name, { lastModified: node.lastModified });
      },
      async createWritable(options?: { keepExistingData?: boolean }) {
        let draft = options?.keepExistingData ? node.bytes.slice() : new Uint8Array(0);
        let pos = 0;
        return {
          async write(chunk: unknown) {
            let data: Uint8Array;
            if (chunk && typeof chunk === "object" && "type" in (chunk as Record<string, unknown>)) {
              const cmd = chunk as { type: string; position?: number; size?: number; data?: Uint8Array };
              if (cmd.type === "seek") {
                pos = cmd.position ?? 0;
                return;
              }
              if (cmd.type === "truncate") {
                const next = new Uint8Array(cmd.size ?? 0);
                next.set(draft.subarray(0, Math.min(draft.length, next.length)));
                draft = next;
                return;
              }
              if (cmd.type === "write") {
                if (typeof cmd.position === "number") pos = cmd.position;
                data = cmd.data instanceof Uint8Array ? cmd.data : new Uint8Array(cmd.data ?? 0);
              } else {
                data = new Uint8Array(0);
              }
            } else if (chunk instanceof Uint8Array) {
              data = chunk;
            } else if (ArrayBuffer.isView(chunk)) {
              data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            } else if (chunk instanceof ArrayBuffer) {
              data = new Uint8Array(chunk);
            } else if (typeof chunk === "string") {
              data = new TextEncoder().encode(chunk);
            } else {
              data = new Uint8Array(0);
            }
            const end = pos + data.byteLength;
            if (end > draft.byteLength) {
              const next = new Uint8Array(end);
              next.set(draft);
              draft = next;
            }
            draft.set(data, pos);
            pos = end;
          },
          async truncate(size: number) {
            const next = new Uint8Array(size);
            next.set(draft.subarray(0, Math.min(draft.length, size)));
            draft = next;
          },
          async close() {
            node.bytes = draft.slice();
            node.lastModified = Date.now();
          },
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;
  }
}

class MockDirNode implements MockNode {
  readonly kind = "directory" as const;
  name: string;
  entries = new Map<string, MockFileNode | MockDirNode>();
  permission: PermissionState = "granted";
  readWritePermission: PermissionState = "prompt";
  grantReadWriteOnRequest = true;

  constructor(name: string) {
    this.name = name;
  }

  addFile(name: string, content: Uint8Array | string, customFile?: File): MockFileNode {
    const f = new MockFileNode(name, content, customFile);
    this.entries.set(name, f);
    return f;
  }

  addDir(name: string): MockDirNode {
    const d = new MockDirNode(name);
    this.entries.set(name, d);
    return d;
  }

  asHandle(): FileSystemDirectoryHandle {
    const dir = this;
    const handle = {
      kind: "directory" as const,
      name: dir.name,
      async queryPermission(desc?: { mode?: "read" | "readwrite" }): Promise<PermissionState> {
        if (desc?.mode === "readwrite") return dir.readWritePermission;
        return dir.permission;
      },
      async requestPermission(desc?: { mode?: "read" | "readwrite" }): Promise<PermissionState> {
        if (desc?.mode === "readwrite") {
          if (dir.grantReadWriteOnRequest) {
            dir.readWritePermission = "granted";
          } else {
            dir.readWritePermission = "denied";
          }
          return dir.readWritePermission;
        }
        return dir.permission;
      },
      async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemFileHandle> {
        const existing = dir.entries.get(name);
        if (existing) {
          if (existing.kind !== "file") {
            throw new DOMException(`${name} is a directory`, "TypeMismatchError");
          }
          return existing.asHandle();
        }
        if (opts?.create) {
          const created = dir.addFile(name, new Uint8Array(0));
          return created.asHandle();
        }
        throw new DOMException(`${name} not found`, "NotFoundError");
      },
      async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemDirectoryHandle> {
        const existing = dir.entries.get(name);
        if (existing) {
          if (existing.kind !== "directory") {
            throw new DOMException(`${name} is a file`, "TypeMismatchError");
          }
          return existing.asHandle();
        }
        if (opts?.create) {
          const created = dir.addDir(name);
          return created.asHandle();
        }
        throw new DOMException(`${name} not found`, "NotFoundError");
      },
      async removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void> {
        const existing = dir.entries.get(name);
        if (!existing) throw new DOMException(`${name} not found`, "NotFoundError");
        if (existing.kind === "directory" && existing.entries.size > 0 && !opts?.recursive) {
          throw new DOMException(`${name} not empty`, "InvalidModificationError");
        }
        dir.entries.delete(name);
      },
      async *entries(): AsyncIterableIterator<[string, FileSystemFileHandle | FileSystemDirectoryHandle]> {
        for (const [k, v] of dir.entries) {
          yield [k, v.kind === "file" ? v.asHandle() : v.asHandle()];
        }
      },
      async *values(): AsyncIterableIterator<FileSystemFileHandle | FileSystemDirectoryHandle> {
        for (const v of dir.entries.values()) {
          yield v.kind === "file" ? v.asHandle() : v.asHandle();
        }
      },
    };
    return handle as unknown as FileSystemDirectoryHandle;
  }
}

test("Wave T: FolderFs enforces readOnly EROFS, streams >2 GiB via File.slice() without arrayBuffer(), and validates paths/ranges", async () => {
  const root = new MockDirNode("bids-dataset");
  root.addFile("dataset_description.json", '{"Name":"Demo","BIDSVersion":"1.9.0"}');

  // Sparse virtual 3 GiB File whose whole-file arrayBuffer() throws!
  const HUGE_SIZE = 3_000_000_000;
  const SENTINEL_OFFSET = 2_500_000_000;
  const SENTINEL = new TextEncoder().encode("NIFTI-3GB-SENTINEL");
  let sliceCalls = 0;
  const sparseVirtualFile = {
    name: "huge_4d.nii",
    size: HUGE_SIZE,
    lastModified: 1_700_000_000_000,
    type: "application/octet-stream",
    arrayBuffer() {
      throw new Error("BUG: arrayBuffer() must never be called on a 3 GiB file!");
    },
    slice(start = 0, end = HUGE_SIZE) {
      sliceCalls++;
      const s = Math.max(0, start);
      const e = Math.min(HUGE_SIZE, end);
      const len = Math.max(0, e - s);
      const out = new Uint8Array(len);
      // Populate sentinel range if it overlaps [s, e)
      const ovStart = Math.max(s, SENTINEL_OFFSET);
      const ovEnd = Math.min(e, SENTINEL_OFFSET + SENTINEL.byteLength);
      if (ovEnd > ovStart) {
        out.set(SENTINEL.subarray(ovStart - SENTINEL_OFFSET, ovEnd - SENTINEL_OFFSET), ovStart - s);
      }
      return new Blob([out]);
    },
  } as unknown as File;
  root.addFile("huge_4d.nii", new Uint8Array(0), sparseVirtualFile);

  const fs = new FolderFs(root.asHandle(), { readOnly: true });
  assert.equal(fs.isReadOnly(), true);

  // Every mutator must throw EROFS while readOnly
  await assert.rejects(() => fs.writeFile("/new.txt", new Uint8Array([1])), { code: "EROFS" });
  await assert.rejects(() => fs.mkdir("/sub-02", 0o755), { code: "EROFS" });
  await assert.rejects(() => fs.create("/new.txt", 0o644), { code: "EROFS" });
  await assert.rejects(() => fs.remove("/dataset_description.json", false), { code: "EROFS" });
  await assert.rejects(() => fs.rename("/dataset_description.json", "/x.json"), { code: "EROFS" });
  await assert.rejects(() => fs.setattr("/dataset_description.json", { size: 0 }), { code: "EROFS" });
  await assert.rejects(() => fs.open("/dataset_description.json", { read: false, write: true, truncate: false, append: false }), { code: "EROFS" });
  await assert.rejects(() => fs.open("/dataset_description.json", { read: false, write: false, truncate: false, append: true }), { code: "EROFS" });
  await assert.rejects(() => fs.open("/dataset_description.json", { read: false, write: false, truncate: true, append: false }), { code: "EROFS" });

  // Path traversal rejected
  await assert.rejects(() => fs.getattr("/../etc/passwd"), { code: "EINVAL" });

  // Ranged read at 2.5 GiB offset succeeds via File.slice() without ever calling arrayBuffer()
  const fh = await fs.open("/huge_4d.nii", { read: true, write: false, truncate: false, append: false });
  try {
    const chunk = await fh.read(SENTINEL_OFFSET, SENTINEL.byteLength);
    assert.equal(new TextDecoder().decode(chunk), "NIFTI-3GB-SENTINEL");
    assert.equal(sliceCalls, 1);

    // Invalid offsets/lengths rejected; multi-chunk reads stream in 16 MiB slices without arrayBuffer()
    await assert.rejects(async () => await fh.read(-1, 10), { code: "EINVAL" });
    await assert.rejects(async () => await fh.read(0.5, 10), { code: "EINVAL" });
    const chunked = await fh.read(0, 32 * 1024 * 1024);
    assert.equal(chunked.byteLength, 32 * 1024 * 1024);
  } finally {
    await fh.close?.();
  }

  // blob() returns the lazy File directly without reading bytes (1 sentinel slice + 2x16MiB slices = 3)
  const blob = await fs.blob("/huge_4d.nii");
  assert.equal(blob.size, HUGE_SIZE);
  assert.equal(sliceCalls, 3);

  // Toggling readOnly off enables writes
  fs.setReadOnly(false);
  assert.equal(fs.isReadOnly(), false);
  await fs.writeFile("/created.txt", new TextEncoder().encode("hello"));
  const readBack = await (await fs.blob("/created.txt")).text();
  assert.equal(readBack, "hello");
});

test("Wave T: FileListFs provides lazy read-only webkitdirectory tree with EROFS on writes", async () => {
  const makeRelFile = (relPath: string, text: string): File => {
    const f = new File([text], relPath.split("/").pop() ?? "file", { lastModified: 1_700_000_000_000 });
    Object.defineProperty(f, "webkitRelativePath", { value: relPath, configurable: true });
    return f;
  };
  const files = [
    makeRelFile("my-study/dataset_description.json", '{"Name":"Study"}'),
    makeRelFile("my-study/sub-01/anat/sub-01_T1w.nii.gz", "FAKE_NIFTI_DATA"),
    makeRelFile("my-study/../evil.txt", "ignored"),
  ];
  const flfs = new FileListFs(files);
  assert.equal(flfs.rootName, "my-study");
  assert.equal(flfs.skippedCount, 1);
  assert.equal(flfs.isReadOnly(), true);

  const rootEnts = await flfs.readdir("/");
  const names = rootEnts.map((e) => e.name).sort();
  assert.deepEqual(names, ["dataset_description.json", "sub-01"]);

  const fh = await flfs.open("/sub-01/anat/sub-01_T1w.nii.gz", { read: true, write: false, truncate: false, append: false });
  try {
    const part = await fh.read(5, 5);
    assert.equal(new TextDecoder().decode(part), "NIFTI");
  } finally {
    await fh.close?.();
  }
  const blob = await flfs.blob("/sub-01/anat/sub-01_T1w.nii.gz");
  assert.equal(blob.size, "FAKE_NIFTI_DATA".length);

  await assert.rejects(() => flfs.writeFile("/x.txt", new Uint8Array([1])), { code: "EROFS" });
  await assert.rejects(() => flfs.mkdir("/dir", 0o755), { code: "EROFS" });
  await assert.rejects(() => flfs.remove("/dataset_description.json", false), { code: "EROFS" });
});

test("Wave T: LocalMounts fixes reserved-prefix infinite loop, enforces read-only default, upgrades writes, redirects outputs, and excludes OPFS", async () => {
  // 1. Regression test for `.neurodesk-stage-*` infinite loop & reserved redirect namespaces
  assert.equal(sanitizeMountBaseName(".neurodesk-stage-12345"), "folder");
  assert.equal(sanitizeMountBaseName(".neurodesk-niivue"), "folder");
  assert.equal(sanitizeMountBaseName("derivatives"), "folder");
  assert.equal(sanitizeMountBaseName("imported"), "folder");
  assert.equal(sanitizeMountBaseName(".."), "folder");
  assert.equal(sanitizeMountBaseName("My BIDS (2026)"), "My_BIDS__2026_");

  const workspace = new Workspace(new LocalMemoryFs());
  const runtimeCalls: string[] = [];
  const mockRuntime = {
    async mountFolder(name: string, _fs: unknown, opts?: { readOnly?: boolean }) {
      runtimeCalls.push(`mount:${name}:ro=${Boolean(opts?.readOnly)}`);
      return {
        async unmount() {
          runtimeCalls.push(`unmountHandle:${name}`);
        },
      };
    },
    async unmountFolder(name: string) {
      runtimeCalls.push(`unmountFolder:${name}`);
    },
  };

  const events: string[] = [];
  const mounts = new LocalMounts({ workspace });
  mounts.onChange((ev) => events.push(`${ev.type}:${ev.name}`));
  await mounts.attachRuntime(mockRuntime);

  const bidsRoot = new MockDirNode(".neurodesk-stage-bids");
  const trackedFile = bidsRoot.addFile("sub-01_T1w.nii", "BRAIN_BYTES");
  const info = await mounts.mountHandle(bidsRoot.asHandle(), "read");
  assert.equal(info.name, "folder");
  assert.equal(info.access, "read");
  assert.equal(info.canUpgrade, true);
  assert.equal(workspace.isReadOnly("folder/sub-01_T1w.nii"), true);
  assert.ok(runtimeCalls.includes("mount:folder:ro=true"));

  // Duplicate mount gets unique suffix synchronously
  const secondRoot = new MockDirNode("folder");
  secondRoot.addFile("a.txt", "a");
  const info2 = await mounts.mountHandle(secondRoot.asHandle(), "read");
  assert.equal(info2.name, "folder_1");

  // outputPathFor redirects writes inside read-only mounts to derivatives/<mount>/...
  const redirected = outputPathFor(workspace, "folder/sub-01/qc_ratings.tsv");
  assert.deepEqual(redirected, {
    path: "derivatives/folder/sub-01/qc_ratings.tsv",
    redirected: true,
    mountName: "folder",
  });
  const nonMounted = outputPathFor(workspace, "work/qc_ratings.tsv");
  assert.deepEqual(nonMounted, { path: "work/qc_ratings.tsv", redirected: false });

  // OPFS exclusion: mounting must NOT trigger getFile() on mounted host files,
  // and OpfsPersistence sees mounted top-level folders as excluded!
  assert.equal(trackedFile.getFileCalls, 0);
  const opfs = new OpfsPersistence(workspace);
  assert.equal(workspace.folders.has("folder"), true);
  assert.equal(opfs.isReadOnly(), false);

  // Explicit upgrade to readwrite
  const upgraded = await mounts.allowWrites("folder");
  assert.equal(upgraded.access, "readwrite");
  assert.equal(upgraded.canUpgrade, false);
  assert.equal(workspace.isReadOnly("folder/sub-01_T1w.nii"), false);
  assert.ok(runtimeCalls.includes("mount:folder:ro=false"));
  // Once writable, outputPathFor does NOT redirect!
  assert.deepEqual(outputPathFor(workspace, "folder/sub-01/qc_ratings.tsv"), {
    path: "folder/sub-01/qc_ratings.tsv",
    redirected: false,
  });

  // Unmount detaches cleanly from workspace & runtime
  await mounts.unmount("folder");
  assert.equal(workspace.folders.has("folder"), false);
  assert.equal(mounts.get("folder"), undefined);
  assert.ok(runtimeCalls.includes("unmountFolder:folder"));
  assert.ok(events.includes("attach:folder"));
  assert.ok(events.includes("update:folder"));
  assert.ok(events.includes("detach:folder"));
});

test("Wave T: mount-transfer enforces Copy-to-Workspace RAM budget, AbortSignal rollback, and non-destructive Write-Back", async () => {
  const workspace = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace });

  const hostDir = new MockDirNode("bids-host");
  const subDir = hostDir.addDir("sub-01");
  subDir.addFile("a.txt", "alpha-data");
  subDir.addFile("b.txt", "beta-data-12345");
  hostDir.addFile("untouched_host_file.txt", "MUST_STAY_INTACT");

  const mounted = await mounts.mountHandle(hostDir.asHandle(), "read");
  assert.equal(mounted.name, "bids-host");

  // 1. Copy-to-Workspace plan exceeds tiny budget -> commit refuses without writing
  const overBudgetPlan = await planCopyToWorkspace(workspace, "bids-host/sub-01", { budgetBytes: 8 });
  assert.equal(overBudgetPlan.exceedsBudget, true);
  await assert.rejects(() => commitCopyToWorkspace(workspace, overBudgetPlan), /exceeds the workspace RAM budget/);

  // 2. AbortSignal cancellation rolls back partial files
  const plan = await planCopyToWorkspace(workspace, "bids-host/sub-01", { budgetBytes: 1024 * 1024 });
  assert.equal(plan.exceedsBudget, false);
  assert.equal(plan.items.length, 2);
  const ac = new AbortController();
  let calls = 0;
  await assert.rejects(
    () =>
      commitCopyToWorkspace(workspace, plan, {
        signal: ac.signal,
        onProgress: () => {
          calls++;
          if (calls === 1) ac.abort();
        },
      }),
    /cancelled/i,
  );
  assert.equal(workspace.memory.exists(`/${plan.destRoot}`), false);

  // 3. Normal Copy-to-Workspace succeeds
  const copied = await commitCopyToWorkspace(workspace, plan);
  assert.equal(copied.copiedFiles.length, 2);
  const importedA = await workspace.read(`${copied.destRoot}/a.txt`);
  assert.equal(new TextDecoder().decode(importedA), "alpha-data");

  // 4. Write-Back from workspace into host folder: detects overwrite, never deletes unrelated host files
  await workspace.mkdir("derivatives/sub-01");
  await workspace.write("derivatives/sub-01/a.txt", new TextEncoder().encode("UPDATED_ALPHA"));
  await workspace.write("derivatives/sub-01/new_result.txt", new TextEncoder().encode("NEW_OUTPUT"));

  const wbPlan = await planWriteBack(workspace, mounts, "derivatives/sub-01", "bids-host", "");
  assert.equal(wbPlan.items.length, 2);
  assert.equal(wbPlan.overwriteCount, 1);

  // With conflictPolicy: "skip", existing a.txt is skipped and new_result.txt is written
  const wbSkip = await commitWriteBack(workspace, mounts, wbPlan, { conflictPolicy: "skip" });
  assert.equal(wbSkip.written.length, 1);
  assert.equal(wbSkip.skipped.length, 1);
  assert.equal(new TextDecoder().decode(await workspace.read("bids-host/sub-01/a.txt")), "alpha-data");
  assert.equal(new TextDecoder().decode(await workspace.read("bids-host/sub-01/new_result.txt")), "NEW_OUTPUT");
  assert.equal(new TextDecoder().decode(await workspace.read("bids-host/untouched_host_file.txt")), "MUST_STAY_INTACT");

  // Re-plan after first write-back so both files are explicitly confirmed overwrites, then commit!
  const wbPlan2 = await planWriteBack(workspace, mounts, "derivatives/sub-01", "bids-host", "");
  assert.equal(wbPlan2.overwriteCount, 2);
  const wbOver = await commitWriteBack(workspace, mounts, wbPlan2, { conflictPolicy: "overwrite" });
  assert.equal(wbOver.written.length, 2);
  assert.equal(new TextDecoder().decode(await workspace.read("bids-host/sub-01/a.txt")), "UPDATED_ALPHA");
  assert.equal(new TextDecoder().decode(await workspace.read("bids-host/untouched_host_file.txt")), "MUST_STAY_INTACT");
});

test("Wave T: Track 3 extracted seams (layer-source, qc-entries, eeg-spectral, dir-mtimes)", async () => {
  // 1. NiiVue zero-copy layer-source uses readBlob when available & revokes object URLs on dispose
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = ((_blob: Blob) => {
    const u = `blob:mock-${createdUrls.length + 1}`;
    createdUrls.push(u);
    return u;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((u: string) => {
    revokedUrls.push(u);
  }) as typeof URL.revokeObjectURL;
  try {
    let readFileCalled = false;
    const resolver = createLayerResolver(
      {
        readFile: async () => {
          readFileCalled = true;
          return new Uint8Array([1, 2, 3]);
        },
        readBlob: async () => new Blob([new Uint8Array([4, 5, 6])]),
      },
      { useQFormNotSForm: () => false },
    );
    const resolved = await resolver.resolveLayer({ path: "sub-01/anat/sub-01_T1w.nii.gz" });
    assert.equal(readFileCalled, false);
    assert.equal(resolved.name, "sub-01_T1w.nii.gz");
    assert.equal(resolved.url, "blob:mock-1");
    resolver.dispose();
    assert.deepEqual(revokedUrls, ["blob:mock-1"]);
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }

  // 2. qc-entries BIDS parsing + unambiguous overlay matching
  const meta = parseBidsEntityMeta("bids/sub-01/ses-02/anat/sub-01_ses-02_run-01_T1w.nii.gz");
  assert.deepEqual(meta, { sub: "sub-01", ses: "ses-02", task: "", run: "run-01", suffix: "T1w" });
  const overlay = findMatchingOverlay("sub-01/anat/sub-01_T1w.nii.gz", [
    { path: "sub-01/anat/sub-01_T1w.nii.gz" },
    { path: "sub-01/anat/sub-01_T1w_mask.nii.gz" },
  ]);
  assert.equal(overlay, "sub-01/anat/sub-01_T1w_mask.nii.gz");

  // 3. eeg-spectral FFT + Welch PSD sanity check
  const fs = 128;
  const sig = new Float64Array(fs * 4);
  for (let i = 0; i < sig.length; i++) sig[i] = 10 * Math.sin((2 * Math.PI * 10 * i) / fs);
  const nperseg = chooseWelchNperseg([sig], fs);
  assert.equal(nperseg, 256);
  const psd = computeWelchPsd([sig], fs, nperseg);
  assert.equal(psd.insufficientData, false);
  let peakIdx = 0;
  for (let k = 1; k < psd.psd.length; k++) {
    if (psd.psd[k] > psd.psd[peakIdx]) peakIdx = k;
  }
  assert.equal(psd.freqs[peakIdx], 10);

  const re = new Float64Array([1, 0, 0, 0]);
  const im = new Float64Array([0, 0, 0, 0]);
  fftRadix2(re, im);
  assert.deepEqual([...re], [1, 1, 1, 1]);

  // 4. DirMtimeCache stable/rename/delete
  const cache = new DirMtimeCache();
  const t1 = cache.stable("a/b", 12345);
  assert.equal(t1, 12345);
  cache.rename("a", "z");
  assert.equal(cache.stable("z/b"), 12345);
  cache.delete("z");
  assert.notEqual(cache.stable("z/b"), 12345);
});

test("Wave T hardening: export keeps mount RO + blocks unplanned overwrites/mount swaps, copy protects existing dest + final-chunk abort, redirected EEG conflict guard, and attachRuntime race/isolation", async () => {
  // 1. Export keeps mount Read-Only, refuses unplanned post-preview overwrites, and rejects mount swaps
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  const hostA = new MockDirNode("study");
  const hostSub = hostA.addDir("out");
  hostSub.addFile("existing.txt", "OLD_EXISTING");
  await mounts.mountHandle(hostA.asHandle(), "read");

  await ws.mkdir("derivatives/out");
  await ws.write("derivatives/out/existing.txt", new TextEncoder().encode("NEW_EXISTING"));
  await ws.write("derivatives/out/appeared_later.txt", new TextEncoder().encode("SHOULD_NOT_CLOBBER"));

  const plan = await planWriteBack(ws, mounts, "derivatives/out", "study", "");
  assert.equal(plan.overwriteCount, 1);

  // Simulate another process creating `appeared_later.txt` AFTER preview
  hostSub.addFile("appeared_later.txt", "CREATED_AFTER_PREVIEW");

  const res = await commitWriteBack(ws, mounts, plan, { conflictPolicy: "overwrite" });
  assert.deepEqual(res.written, ["out/existing.txt"]);
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0].error, /unconfirmed overwrite/i);
  assert.equal(new TextDecoder().decode(await ws.read("study/out/appeared_later.txt")), "CREATED_AFTER_PREVIEW");
  assert.equal(new TextDecoder().decode(await ws.read("study/out/existing.txt")), "NEW_EXISTING");
  // Mount MUST STILL be strictly Read-Only after export!
  assert.equal(ws.isReadOnly("study/out/existing.txt"), true);
  assert.equal(mounts.get("study")?.access, "read");

  // Replacing the mount with a different host folder invalidates the old plan's mountId!
  await mounts.unmount("study");
  const hostB = new MockDirNode("study");
  await mounts.mountHandle(hostB.asHandle(), "read");
  await assert.rejects(() => commitWriteBack(ws, mounts, plan, { conflictPolicy: "skip" }), /replaced after planning/i);

  // 2. Copy refuses to clobber a destRoot created after planning AND aborts on final chunk without committing
  const copyPlan = await planCopyToWorkspace(ws, "study");
  hostB.addFile("x.txt", "hello-copy");
  const copyPlan2 = await planCopyToWorkspace(ws, "study/x.txt");
  // Create destRoot independently before commit -> must reject and preserve independent file!
  ws.memory.mkdirp("/imported");
  ws.memory.writeFile(`/${copyPlan2.destRoot}`, new TextEncoder().encode("INDEPENDENT_USER_DATA"));
  await assert.rejects(() => commitCopyToWorkspace(ws, copyPlan2), /already exists/i);
  assert.equal(ws.memory.readText(`/${copyPlan2.destRoot}`), "INDEPENDENT_USER_DATA");
  void copyPlan;

  // Aborting inside the final chunk progress callback must throw AbortError and leave no file behind!
  const copyPlan3 = await planCopyToWorkspace(ws, "study/x.txt");
  const ac = new AbortController();
  await assert.rejects(
    () =>
      commitCopyToWorkspace(ws, copyPlan3, {
        signal: ac.signal,
        onProgress: () => ac.abort(),
      }),
    /cancelled/i,
  );
  assert.equal(ws.memory.exists(`/${copyPlan3.destRoot}`), false);

  // 3. Redirected EEG sidecar write refuses to silently clobber an existing derivatives copy
  const wsEeg = new Workspace(new LocalMemoryFs());
  const mountsEeg = new LocalMounts({ workspace: wsEeg });
  const eegHost = new MockDirNode("eeg-ro");
  eegHost.addFile("sub-01_events.tsv", "onset\tduration\ttrial_type\n1.0\t0.5\torig\n");
  await mountsEeg.mountHandle(eegHost.asHandle(), "read");
  await wsEeg.mkdir("derivatives/eeg-ro");
  await wsEeg.write("derivatives/eeg-ro/sub-01_events.tsv", new TextEncoder().encode("PREVIOUS_DERIVATIVE"));

  const eegBridge = {
    stat: async (p: string) => {
      const st = await wsEeg.stat(p);
      return { size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0, dir: st.type === "dir" };
    },
    readRange: (p: string, off: number, len: number) => wsEeg.readRange(p, off, len),
    write: (p: string, bytes: Uint8Array) => wsEeg.write(p, bytes),
    mkdir: (p: string) => wsEeg.mkdir(p),
    outputPathFor: (p: string) => outputPathFor(wsEeg, p),
  };
  const sidecarRes = await writeOptimisticBidsSidecar(eegBridge, {
    path: "eeg-ro/sub-01_events.tsv",
    label: "*_events.tsv",
    content: "SHOULD_NOT_OVERWRITE",
    existedOnDisk: true,
    expectedMtimeMs: 1_700_000_000_000,
  });
  assert.equal(sidecarRes.status, "conflict");
  assert.equal(new TextDecoder().decode(await wsEeg.read("derivatives/eeg-ro/sub-01_events.tsv")), "PREVIOUS_DERIVATIVE");

  // 4. attachRuntime concurrent with mountHandle (delayed .git/annex probe) + per-mount error isolation
  const wsRace = new Workspace(new LocalMemoryFs());
  const mountsRace = new LocalMounts({ workspace: wsRace });
  const unavailEvents: string[] = [];
  mountsRace.onChange((ev) => {
    if (ev.type === "unavailable") unavailEvents.push(ev.name);
  });

  const slowDir = new MockDirNode("slow-ds");
  const slowHandle = slowDir.asHandle();
  const origGetDir = slowHandle.getDirectoryHandle.bind(slowHandle);
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((r) => {
    releaseProbe = r;
  });
  (slowHandle as unknown as { getDirectoryHandle: typeof origGetDir }).getDirectoryHandle = async (
    name: string,
    opts?: { create?: boolean },
  ) => {
    if (name === ".git") await probeGate;
    return origGetDir(name, opts);
  };

  const goodDir = new MockDirNode("good-ds");
  const badDir = new MockDirNode("bad-ds");
  await mountsRace.mountHandle(badDir.asHandle(), "read");
  await mountsRace.mountHandle(goodDir.asHandle(), "read");

  const mountedInGuest: string[] = [];
  const rt = {
    async mountFolder(name: string) {
      if (name === "bad-ds") throw new Error("Simulated guest mount error");
      mountedInGuest.push(name);
      return { async unmount() {} };
    },
    async unmountFolder() {},
  };

  // Start mounting slowDir BEFORE attachRuntime, then attachRuntime while slowDir awaits .git probe
  const slowPromise = mountsRace.mountHandle(slowHandle, "read");
  await mountsRace.attachRuntime(rt);
  releaseProbe();
  await slowPromise;

  assert.ok(mountedInGuest.includes("good-ds"), "Healthy mount must still attach despite bad-ds failing");
  assert.ok(mountedInGuest.includes("slow-ds"), "Concurrent mount finishing after attachRuntime must attach to VM");
  assert.deepEqual(unavailEvents, ["bad-ds"]);
});

test("Wave T Round 2 TOCTOU hardening: staged copy, write-back create race, concurrent redirected EEG saves, and alias collision during git-annex probe", async () => {
  // 1. Staged copy: creating destination mid-read aborts without clobbering concurrent user data
  const ws = new Workspace(new LocalMemoryFs());
  const mounts = new LocalMounts({ workspace: ws });
  const host = new MockDirNode("race-copy");
  host.addFile("f1.txt", "FROM_HOST");
  await mounts.mountHandle(host.asHandle(), "read");
  const plan = await planCopyToWorkspace(ws, "race-copy/f1.txt");
  await assert.rejects(
    () =>
      commitCopyToWorkspace(ws, plan, {
        onProgress: () => {
          // Concurrent workspace edit creates the target during the async read
          ws.memory.mkdirp("/imported");
          ws.memory.writeFile(`/${plan.destRoot}`, new TextEncoder().encode("CONCURRENT_EDIT"));
        },
      }),
    /appeared while copying|already exists/i,
  );
  assert.equal(ws.memory.readText(`/${plan.destRoot}`), "CONCURRENT_EDIT");

  // 2. Write-back skip policy: a non-empty file appearing between existence check and create:true is NOT overwritten
  const wsWb = new Workspace(new LocalMemoryFs());
  const mountsWb = new LocalMounts({ workspace: wsWb });
  const wbDir = new MockDirNode("wb-race");
  const wbHandle = wbDir.asHandle();
  const origGetFile = wbHandle.getFileHandle.bind(wbHandle);
  (wbHandle as unknown as { getFileHandle: typeof origGetFile }).getFileHandle = async (
    name: string,
    opts?: { create?: boolean },
  ) => {
    if (opts?.create && name === "raced.txt" && !wbDir.entries.has(name)) {
      // Simulate external actor creating non-empty file right before create:true completes
      wbDir.addFile("raced.txt", "EXTERNAL_WINNER");
    }
    return origGetFile(name, opts);
  };
  await mountsWb.mountHandle(wbHandle, "read");
  await wsWb.write("raced.txt", new TextEncoder().encode("SHOULD_BE_SKIPPED"));
  const wbPlan = await planWriteBack(wsWb, mountsWb, "raced.txt", "wb-race", "");
  const wbRes = await commitWriteBack(wsWb, mountsWb, wbPlan, { conflictPolicy: "skip" });
  assert.deepEqual(wbRes.written, []);
  assert.deepEqual(wbRes.skipped, ["raced.txt"]);
  assert.equal(new TextDecoder().decode(await wsWb.read("wb-race/raced.txt")), "EXTERNAL_WINNER");

  // 3. Concurrent first-time redirected EEG saves: strictly one saved, one conflict
  const wsEeg = new Workspace(new LocalMemoryFs());
  const mountsEeg = new LocalMounts({ workspace: wsEeg });
  const eegHost = new MockDirNode("eeg-conc");
  eegHost.addFile("sub-01_events.tsv", "onset\tduration\ttrial_type\n");
  await mountsEeg.mountHandle(eegHost.asHandle(), "read");
  const eegBridge = {
    stat: async (p: string) => {
      const st = await wsEeg.stat(p);
      return { size: st.size ?? 0, mtimeMs: st.mtimeMs ?? 0, dir: st.type === "dir" };
    },
    readRange: (p: string, off: number, len: number) => wsEeg.readRange(p, off, len),
    write: async (p: string, bytes: Uint8Array) => {
      await Promise.resolve();
      await wsEeg.write(p, bytes);
    },
    mkdir: (p: string) => wsEeg.mkdir(p),
    outputPathFor: (p: string) => outputPathFor(wsEeg, p),
  };
  const [r1, r2] = await Promise.all([
    writeOptimisticBidsSidecar(eegBridge, {
      path: "eeg-conc/sub-01_events.tsv",
      label: "*_events.tsv",
      content: "FIRST_SAVE",
      existedOnDisk: true,
      expectedMtimeMs: 1_700_000_000_000,
    }),
    writeOptimisticBidsSidecar(eegBridge, {
      path: "eeg-conc/sub-01_events.tsv",
      label: "*_events.tsv",
      content: "SECOND_SAVE",
      existedOnDisk: true,
      expectedMtimeMs: 1_700_000_000_000,
    }),
  ]);
  assert.equal(r1.status, "saved");
  assert.equal(r2.status, "conflict");
  assert.equal(new TextDecoder().decode(await wsEeg.read("derivatives/eeg-conc/sub-01_events.tsv")), "FIRST_SAVE");

  // 4. Mount alias never shadows a workspace folder created while .git/annex probe is pending
  const wsAlias = new Workspace(new LocalMemoryFs());
  const mountsAlias = new LocalMounts({ workspace: wsAlias });
  const pendingDir = new MockDirNode("shared-name");
  const pendingHandle = pendingDir.asHandle();
  const origGetDir = pendingHandle.getDirectoryHandle.bind(pendingHandle);
  let releaseAliasProbe!: () => void;
  const aliasGate = new Promise<void>((r) => {
    releaseAliasProbe = r;
  });
  (pendingHandle as unknown as { getDirectoryHandle: typeof origGetDir }).getDirectoryHandle = async (
    name: string,
    opts?: { create?: boolean },
  ) => {
    if (name === ".git") await aliasGate;
    return origGetDir(name, opts);
  };
  const mountPromise = mountsAlias.mountHandle(pendingHandle, "read");
  // While .git probe is pending, workspace creates /shared-name/keep.txt
  wsAlias.memory.mkdirp("/shared-name");
  wsAlias.memory.writeFile("/shared-name/keep.txt", new TextEncoder().encode("DO_NOT_HIDE"));
  releaseAliasProbe();
  const mounted = await mountPromise;
  assert.equal(mounted.name, "shared-name_1");
  assert.equal(new TextDecoder().decode(await wsAlias.read("shared-name/keep.txt")), "DO_NOT_HIDE");

  // 5. Two concurrent `skip` write-back exports to the same host folder mounted under TWO different aliases
  const wsConcWb = new Workspace(new LocalMemoryFs());
  const mountsConcWb = new LocalMounts({ workspace: wsConcWb });
  const concDir = new MockDirNode("conc-wb");
  const mA = await mountsConcWb.mountHandle(concDir.asHandle(), "read");
  const mB = await mountsConcWb.mountHandle(concDir.asHandle(), "read");
  assert.notEqual(mA.name, mB.name);
  await wsConcWb.write("first/same.txt", new TextEncoder().encode("FIRST_EXPORT"));
  await wsConcWb.write("second/same.txt", new TextEncoder().encode("SECOND_EXPORT"));
  const p1 = await planWriteBack(wsConcWb, mountsConcWb, "first/same.txt", mA.name, "");
  const p2 = await planWriteBack(wsConcWb, mountsConcWb, "second/same.txt", mB.name, "");
  const [wb1, wb2] = await Promise.all([
    commitWriteBack(wsConcWb, mountsConcWb, p1, { conflictPolicy: "skip" }),
    commitWriteBack(wsConcWb, mountsConcWb, p2, { conflictPolicy: "skip" }),
  ]);
  assert.deepEqual(wb1.written, ["same.txt"]);
  assert.deepEqual(wb2.written, []);
  assert.deepEqual(wb2.skipped, ["same.txt"]);
  assert.equal(new TextDecoder().decode(await wsConcWb.read(`${mA.name}/same.txt`)), "FIRST_EXPORT");

  // 6. Redirected EEG save via the REAL production workspace bridge's `writeIfAbsent`:
  //    an independent workspace write appearing between stat() and writeIfAbsent() is NEVER overwritten.
  const wsAtomic = new Workspace(new LocalMemoryFs());
  const mountsAtomic = new LocalMounts({ workspace: wsAtomic });
  const atomicHost = new MockDirNode("eeg-atomic");
  atomicHost.addFile("sub-01_events.tsv", "onset\tduration\ttrial_type\n");
  await mountsAtomic.mountHandle(atomicHost.asHandle(), "read");
  const atomicBridge = createWorkspaceBridge({
    workspace: wsAtomic,
    dirMtimes: new DirMtimeCache(),
    localMounts: mountsAtomic,
  });
  const raceRes = await writeOptimisticBidsSidecar(atomicBridge, {
    path: "eeg-atomic/sub-01_events.tsv",
    label: "*_events.tsv",
    getContent: () => {
      // Simulate an independent workspace write appearing after stat() but before writeIfAbsent()
      wsAtomic.memory.mkdirp("/derivatives/eeg-atomic");
      wsAtomic.memory.writeFile(
        "/derivatives/eeg-atomic/sub-01_events.tsv",
        new TextEncoder().encode("INDEPENDENT_DERIVATIVE"),
      );
      return "STALE_SAVE";
    },
    existedOnDisk: true,
    expectedMtimeMs: 1_700_000_000_000,
  });
  assert.equal(raceRes.status, "conflict");
  assert.equal(
    new TextDecoder().decode(await wsAtomic.read("derivatives/eeg-atomic/sub-01_events.tsv")),
    "INDEPENDENT_DERIVATIVE",
  );
});
