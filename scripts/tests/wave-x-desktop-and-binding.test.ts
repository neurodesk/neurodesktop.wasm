import assert from "node:assert/strict";
import test from "node:test";
import "fake-indexeddb/auto";
import type { Mount } from "unkernel/web";
import { Workspace } from "../../src/app/files.ts";
import { buildGuiFileLaunchGuards, resolveGuiFileBinding } from "../../src/app/gui-file-binding.ts";
import { buildSanitizedDiagnosticsReport, formatDiagnosticsLines } from "../../src/diagnostics.ts";
import { DesktopFolderShareController, sharedFolder, type SharedDirectory } from "../../src/sharing.ts";
import { LocalMounts } from "../../src/storage/local-mounts.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

function makeFakeHostDir(
  name: string,
  initialFiles: Record<string, string>,
  opts: {
    permissionState?: PermissionState;
    rejectPermission?: boolean;
  } = {},
) {
  const files = new Map<string, Uint8Array>();
  const mtimes = new Map<string, number>();
  let clock = 1_700_000_000_000;
  const enc = new TextEncoder();
  for (const [k, v] of Object.entries(initialFiles)) {
    files.set(k, enc.encode(v));
    mtimes.set(k, ++clock);
  }
  const permissionRequests: Array<string | undefined> = [];
  let permState: PermissionState = opts.permissionState ?? "granted";

  const makeFileHandle = (fname: string): FileSystemFileHandle => ({
    kind: "file",
    name: fname,
    async getFile() {
      const cur = files.get(fname);
      if (!cur) throw new DOMException("Not found", "NotFoundError");
      return new File([cur.slice()], fname, { lastModified: mtimes.get(fname) ?? clock });
    },
    async createWritable() {
      const chunks: Uint8Array[] = [];
      return {
        async seek() {},
        async truncate(sz: number) {
          const cur = files.get(fname) ?? new Uint8Array(0);
          files.set(fname, cur.slice(0, sz));
          mtimes.set(fname, ++clock);
        },
        async write(data: BufferSource | Blob | string) {
          if (typeof data === "string") chunks.push(enc.encode(data));
          else if (data instanceof Blob) chunks.push(new Uint8Array(await data.arrayBuffer()));
          else if (ArrayBuffer.isView(data)) {
            chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
          } else {
            chunks.push(new Uint8Array(data).slice());
          }
        },
        async close() {
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          files.set(fname, merged);
          mtimes.set(fname, ++clock);
        },
        async abort() {},
      } as unknown as FileSystemWritableFileStream;
    },
  } as unknown as FileSystemFileHandle);

  const dirHandle: SharedDirectory = {
    kind: "directory",
    name,
    async queryPermission() {
      return permState;
    },
    async requestPermission(desc?: { mode?: "read" | "readwrite" }) {
      permissionRequests.push(desc?.mode);
      if (opts.rejectPermission) throw new DOMException("User activation required", "SecurityError");
      return permState;
    },
    async isSameEntry(other: unknown) {
      return other === dirHandle;
    },
    async *values(): AsyncIterableIterator<FileSystemFileHandle | SharedDirectory> {
      for (const fname of files.keys()) {
        yield makeFileHandle(fname);
      }
    },
    async getFileHandle(fname: string, getOpts?: { create?: boolean }) {
      if (!files.has(fname)) {
        if (!getOpts?.create) throw new DOMException("Not found", "NotFoundError");
        files.set(fname, new Uint8Array(0));
        mtimes.set(fname, ++clock);
      }
      return makeFileHandle(fname);
    },
    async getDirectoryHandle() {
      throw new DOMException("Not found", "NotFoundError");
    },
    async removeEntry(fname: string) {
      if (!files.has(fname)) throw new DOMException("Not found", "NotFoundError");
      files.delete(fname);
    },
  } as unknown as SharedDirectory;

  return {
    handle: dirHandle,
    permissionRequests,
    setPermissionState(s: PermissionState) {
      permState = s;
    },
    updateFile(fname: string, text: string, bumpMtime = true) {
      files.set(fname, enc.encode(text));
      if (bumpMtime) mtimes.set(fname, ++clock);
    },
  };
}

test("Wave X Track 1: shared gui-file-binding handles special filenames, rejects symlinks/dirs/races, and guards pre/post-spawn", async () => {
  const mem = new LocalMemoryFs();
  const ws = new Workspace(mem);
  const mounts = new LocalMounts({ workspace: ws });

  try {
    // 1. Filename with spaces, punctuation, and trailing whitespace binds cleanly.
    const trickyName = "sub 01 (run-1)/T1w [final].nii.gz ";
    mem.mkdirp("/sub 01 (run-1)");
    mem.writeFile(`/${trickyName}`, new Uint8Array([1, 2, 3, 4]));
    const boundTricky = await resolveGuiFileBinding(ws, trickyName, mounts);
    assert.equal(boundTricky.wsPath, trickyName);
    assert.equal(boundTricky.guestPath, `/data/${trickyName}`);
    const trickyGuards = buildGuiFileLaunchGuards({
      workspace: ws,
      localMounts: mounts,
      rawPath: trickyName,
      fresh: boundTricky,
      binding: boundTricky,
    });
    await trickyGuards.launchOptions.beforeSpawn();
    trickyGuards.launchOptions.assertReady();
    await trickyGuards.launchOptions.afterSpawn();

    // 2. Directories, symlinks, missing files, traversal, and absolute paths are rejected.
    mem.mkdirp("/folder");
    mem.symlink("/link.nii", "/sub 01 (run-1)/T1w [final].nii.gz ");
    await assert.rejects(() => resolveGuiFileBinding(ws, "folder", mounts), /Cannot open directory/i);
    await assert.rejects(() => resolveGuiFileBinding(ws, "link.nii", mounts), /non-regular entry.*symlink/i);
    await assert.rejects(() => resolveGuiFileBinding(ws, "missing.nii", mounts), /not found/i);
    await assert.rejects(() => resolveGuiFileBinding(ws, "/etc/passwd", mounts), /expected a relative/i);
    await assert.rejects(() => resolveGuiFileBinding(ws, "../escape.nii", mounts), /invalid|unsafe|escapes/i);

    // 3. In-memory file replacement (unlink + recreate with same size) changes inode and is rejected.
    mem.writeFile("/swap.nii", new Uint8Array([10, 20, 30, 40]));
    const boundSwap = await resolveGuiFileBinding(ws, "swap.nii", mounts);
    const swapGuards = buildGuiFileLaunchGuards({
      workspace: ws,
      localMounts: mounts,
      rawPath: "swap.nii",
      fresh: boundSwap,
      binding: boundSwap,
    });
    mem.remove("/swap.nii", false);
    mem.writeFile("/swap.nii", new Uint8Array([99, 98, 97, 96]));
    assert.throws(() => swapGuards.assertFileBinding(), /replaced before GUI launch/i);
    await assert.rejects(async () => { await swapGuards.launchOptions.afterSpawn(); }, /replaced before GUI launch/i);

    // 4. Mounted file remount during stat() and same-mount size/mtime change are rejected.
    const hostA = makeFakeHostDir("study_x", { "scan.nii": "abcd" });
    const mountedA = await mounts.mountHandle(hostA.handle, "read", { persist: false });
    const boundMount = await resolveGuiFileBinding(ws, `${mountedA.name}/scan.nii`, mounts);
    assert.equal(boundMount.mountId, mountedA.mountId);
    const mountGuards = buildGuiFileLaunchGuards({
      workspace: ws,
      localMounts: mounts,
      rawPath: `${mountedA.name}/scan.nii`,
      fresh: boundMount,
      binding: boundMount,
    });
    hostA.updateFile("scan.nii", "wxyz", true);
    await assert.rejects(async () => { await mountGuards.launchOptions.beforeSpawn(); }, /changed or was replaced before GUI launch/i);

    // Unmount and remount same alias -> different mountId must fail assertReady!
    await mounts.unmount(mountedA.name);
    const hostB = makeFakeHostDir("study_x", { "scan.nii": "abcd" });
    await mounts.mountHandle(hostB.handle, "read", { persist: false });
    assert.throws(() => mountGuards.launchOptions.assertReady(), /changed or was unmounted/i);
  } finally {
    mounts.dispose();
  }
});

test("Wave X Track 3: Full Desktop sharing mounts read-only by default, enforces EROFS, upgrades on gesture, rolls back on failure, and unmounts cleanly", async () => {
  const host = makeFakeHostDir("bids_host", { "notes.txt": "hello" });

  // 1. sharedFolder({ readOnly: true }) serves reads and rejects every mutating operation with EROFS.
  const roFs = sharedFolder(host.handle, { readOnly: true });
  const attr = await roFs.getattr("/notes.txt");
  assert.equal(attr.mode, 0o444);
  const f = await roFs.open("/notes.txt", { read: true, write: false, truncate: false, append: false });
  assert.equal(new TextDecoder().decode(await f.read(0, 10)), "hello");
  await assert.rejects(
    async () => { await roFs.open("/notes.txt", { read: false, write: true, truncate: false, append: false }); },
    (err: { code?: string }) => err.code === "EROFS",
  );
  await assert.rejects(async () => { await roFs.create!("/new.txt", 0o644); }, (err: { code?: string }) => err.code === "EROFS");
  await assert.rejects(async () => { await roFs.mkdir!("/sub", 0o755); }, (err: { code?: string }) => err.code === "EROFS");
  await assert.rejects(async () => { await roFs.remove!("/notes.txt", false); }, (err: { code?: string }) => err.code === "EROFS");
  await assert.rejects(async () => { await roFs.rename!("/notes.txt", "/other.txt"); }, (err: { code?: string }) => err.code === "EROFS");
  await assert.rejects(async () => { await roFs.setattr!("/notes.txt", { size: 0 }); }, (err: { code?: string }) => err.code === "EROFS");

  // 2. DesktopFolderShareController lifecycle: RO default -> denied upgrade keeps RO -> busy unmount keeps RO -> failed RW remount rolls back to RO -> successful upgrade -> unmount & re-pick.
  const pickModes: Array<string | undefined> = [];
  const mountCalls: Array<{ path: string; readOnly?: boolean }> = [];
  let failUnmount = false;
  let failNextRwMount = false;
  let unmountCount = 0;

  const fakeVm = {
    async mount(path: string, _fs: unknown, options?: { readOnly?: boolean }): Promise<Mount> {
      mountCalls.push({ path, readOnly: options?.readOnly });
      if (!options?.readOnly && failNextRwMount) {
        failNextRwMount = false;
        throw new Error("RW mount failed");
      }
      let mounted = true;
      return {
        path,
        get mounted() {
          return mounted;
        },
        stats: { requests: 0, errors: 0, bytesRead: 0, bytesWritten: 0 },
        async unmount() {
          if (failUnmount) throw new Error("EBUSY");
          mounted = false;
          unmountCount++;
        },
      };
    },
  };

  const ctrl = new DesktopFolderShareController(fakeVm, async (opts) => {
    pickModes.push(opts?.mode);
    return host.handle;
  });

  assert.deepEqual(ctrl.state, { mounted: false });
  const s1 = await ctrl.mountReadOnly();
  assert.deepEqual(pickModes, ["read"], "Initial pick must request read-only mode");
  assert.deepEqual(s1, { mounted: true, name: "bids_host", access: "read", path: "/mnt/host" });
  assert.equal(mountCalls[0].readOnly, true);

  // Denied write permission keeps RO mount intact without unmounting.
  host.setPermissionState("denied");
  await assert.rejects(() => ctrl.allowWrites(), /Write permission was denied/i);
  assert.deepEqual(ctrl.state, { mounted: true, name: "bids_host", access: "read", path: "/mnt/host" });
  assert.equal(unmountCount, 0);

  // Granted write permission but busy unmount keeps RO mount intact.
  host.setPermissionState("granted");
  failUnmount = true;
  await assert.rejects(() => ctrl.allowWrites(), /while busy/i);
  assert.deepEqual(ctrl.state, { mounted: true, name: "bids_host", access: "read", path: "/mnt/host" });

  // Failed RW remount rolls back to read-only.
  failUnmount = false;
  failNextRwMount = true;
  await assert.rejects(() => ctrl.allowWrites(), /RW mount failed/i);
  assert.deepEqual(ctrl.state, { mounted: true, name: "bids_host", access: "read", path: "/mnt/host" });

  // Successful upgrade transitions to readwrite.
  const s2 = await ctrl.allowWrites();
  assert.deepEqual(s2, { mounted: true, name: "bids_host", access: "readwrite", path: "/mnt/host" });

  // Unmount detaches and allows mounting another folder.
  const s3 = await ctrl.unmount();
  assert.deepEqual(s3, { mounted: false });
  const s4 = await ctrl.mountReadOnly();
  assert.deepEqual(s4, { mounted: true, name: "bids_host", access: "read", path: "/mnt/host" });
});

test("Wave X Track 3: desktop diagnostics report uses opfsState='n/a', sanitizes mirror URLs, and excludes host paths", () => {
  const report = buildSanitizedDiagnosticsReport({
    view: "desktop",
    appVersion: "1.0.0",
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    hardwareConcurrency: 8,
    webgpu: { status: "available", detail: "Mock GPU" },
    cvmfs: {
      initialized: true,
      mode: "online",
      repository: "neurodesk.ardc.edu.au",
      revision: 1234,
      rootCatalog: "abc123",
      mirror: "https://user:secret@mirror.example.org:8443/cvmfs/neurodesk?token=leak#frag",
      laggingMirrors: [
        { mirror: "https://lag.example.org/cvmfs?auth=1", revision: 1230 },
      ],
    },
    storage: {
      opfsState: "n/a",
      persistEnabled: false,
      storagePersisted: true,
      opfsFiles: 0,
      opfsBytes: 0,
      usageBytes: 1024 * 1024,
      quotaBytes: 10 * 1024 * 1024,
      cvmfsObjects: 42,
      cvmfsBytes: 512_000,
      cvmfsBudgetPreset: "auto",
      archiveRangeEntries: 0,
      mlCacheEntries: 0,
      mlCacheBytes: 0,
      mlCacheUnknownSizeEntries: 0,
    },
  });

  assert.equal(report.view, "desktop");
  assert.equal(report.opfsState, "n/a");
  assert.equal(report.cvmfs.mirror, "https://mirror.example.org:8443");
  assert.deepEqual(report.cvmfs.laggingMirrors, [{ mirror: "https://lag.example.org", revision: 1230 }]);
  const json = JSON.stringify(report);
  assert.equal(json.includes("secret"), false);
  assert.equal(json.includes("token=leak"), false);
  assert.equal(json.includes("auth=1"), false);

  const lines = formatDiagnosticsLines(report, "Mock GPU");
  assert.ok(lines.some((l) => l === "View: desktop"));
  assert.ok(lines.some((l) => l.includes("OPFS /data: n/a (Full Desktop view)")));
});
