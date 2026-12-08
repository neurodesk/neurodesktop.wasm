import assert from "node:assert/strict";
import { MemoryFs as UpstreamMemoryFs } from "unkernel";
import type { FsAttr, MemoryFsChange } from "unkernel";
import { LocalMemoryFs, type WorkspaceMemoryFs } from "../src/storage/memory-fs.ts";

function stripVolatile(attr: FsAttr | undefined): Omit<FsAttr, "atimeMs" | "mtimeMs" | "ctimeMs"> | undefined {
  if (!attr) return undefined;
  const { atimeMs: _a, mtimeMs: _m, ctimeMs: _c, ...rest } = attr;
  return rest;
}

function captureError(fn: () => unknown): { code?: string; errno?: number; name?: string } | undefined {
  try {
    fn();
    return undefined;
  } catch (err) {
    const e = err as { code?: string; errno?: number; name?: string };
    return { code: e.code, errno: e.errno, name: e.name };
  }
}

function assertSameError(fnA: () => unknown, fnB: () => unknown, label: string): void {
  const errA = captureError(fnA);
  const errB = captureError(fnB);
  assert.ok(errA && errB, `${label}: expected both to throw, got local=${JSON.stringify(errA)} upstream=${JSON.stringify(errB)}`);
  assert.deepEqual(errA, errB, `${label}: error mismatch`);
}

function runParityScenario(): void {
  const seed = {
    hello: "world",
    nested: {
      bytes: new Uint8Array([1, 2, 3, 4]),
      computed: () => "dynamic-data",
    },
  };
  const local: WorkspaceMemoryFs = new LocalMemoryFs(seed);
  const upstream: WorkspaceMemoryFs = new UpstreamMemoryFs(seed);

  const localEvents: MemoryFsChange[] = [];
  const upstreamEvents: MemoryFsChange[] = [];
  const unsubLocal = local.onChange((ev) => localEvents.push(ev));
  const unsubUpstream = upstream.onChange((ev) => upstreamEvents.push(ev));

  const both = <T>(op: (fs: WorkspaceMemoryFs) => T, label: string): [T, T] => {
    const a = op(local);
    const b = op(upstream);
    assert.deepEqual(localEvents, upstreamEvents, `${label}: onChange event mismatch`);
    return [a, b];
  };

  // 1. Seeded tree checks (host init must NOT fire onChange)
  assert.equal(localEvents.length, 0, "constructor seed must not emit onChange");
  {
    const [a, b] = both((fs) => fs.readText("/hello"), "readText /hello");
    assert.equal(a, b);
    const [ra, rb] = both((fs) => fs.readFile("/nested/bytes"), "readFile /nested/bytes");
    assert.deepEqual(ra, rb);
    const [da, db] = both((fs) => fs.readText("/nested/computed"), "readText dynamic");
    assert.equal(da, db);
    const [sa, sb] = both((fs) => stripVolatile(fs.stat("/nested/computed")), "stat dynamic");
    assert.deepEqual(sa, sb);
    assert.equal(sa?.version, 0, "dynamic file must have version 0");
  }

  // 2. Host mutations must NOT emit onChange
  both((fs) => fs.mkdirp("/sub-01/anat"), "host mkdirp");
  both((fs) => fs.writeFile("/sub-01/anat/t1.txt", "abc", { mode: 0o600 }), "host writeFile");
  both((fs) => fs.writeLink("/sub-01/latest", "anat/t1.txt"), "host writeLink");
  both((fs) => fs.move("/sub-01/anat/t1.txt", "/sub-01/anat/t1w.txt"), "host move");
  assert.equal(localEvents.length, 0, "host methods must not emit onChange");

  {
    const [la, lb] = both((fs) => fs.readlink("/sub-01/latest"), "readlink");
    assert.equal(la, lb);
    const [sa, sb] = both((fs) => stripVolatile(fs.stat("/sub-01/anat/t1w.txt")), "stat moved");
    assert.deepEqual(sa, sb);
    const [da, db] = both((fs) => fs.readdir("/sub-01"), "readdir /sub-01");
    assert.deepEqual(da, db);
  }

  // 3. Guest operations MUST emit identical onChange events & version increments
  both((fs) => fs.mkdir("/guest", 0o750), "guest mkdir");
  const [fLocal, fUpstream] = both((fs) => fs.create("/guest/file.bin", 0o640), "guest create");
  const v0Local = stripVolatile(local.getattr("/guest/file.bin"))!.version!;
  const v0Upstream = stripVolatile(upstream.getattr("/guest/file.bin"))!.version!;
  assert.equal(v0Local, v0Upstream);

  // Write with gap (sparse zero fill)
  const payload = new Uint8Array([10, 20, 30, 40]);
  assert.equal(fLocal.write!(4, payload), fUpstream.write!(4, payload));
  assert.deepEqual(localEvents, upstreamEvents, "after sparse write");
  assert.deepEqual(local.readFile("/guest/file.bin"), upstream.readFile("/guest/file.bin"));
  assert.deepEqual(local.readFile("/guest/file.bin"), new Uint8Array([0, 0, 0, 0, 10, 20, 30, 40]));

  // Open handle remains valid across rename and unlink!
  both((fs) => fs.rename("/guest/file.bin", "/guest/renamed.bin"), "guest rename open file");
  assert.deepEqual(fLocal.read(4, 4), fUpstream.read(4, 4));
  both((fs) => fs.remove("/guest/renamed.bin", false), "guest unlink open file");
  assert.equal(fLocal.write!(0, new Uint8Array([99])), fUpstream.write!(0, new Uint8Array([99])));
  assert.deepEqual(fLocal.read(0, 8), fUpstream.read(0, 8));
  assert.deepEqual(stripVolatile(fLocal.getattr!() as FsAttr), stripVolatile(fUpstream.getattr!() as FsAttr));

  // setattr on file path: truncate, chmod, utimes
  both((fs) => fs.writeFile("/guest/meta.txt", "0123456789"), "host seed meta.txt");
  both((fs) => fs.setattr("/guest/meta.txt", { size: 4, mode: 0o644, mtimeMs: 1234567890 }), "guest setattr shrink");
  assert.equal(local.readText("/guest/meta.txt"), upstream.readText("/guest/meta.txt"));
  assert.equal(local.readText("/guest/meta.txt"), "0123");
  assert.deepEqual(stripVolatile(local.getattr("/guest/meta.txt")), stripVolatile(upstream.getattr("/guest/meta.txt")));
  assert.equal(local.getattr("/guest/meta.txt").mtimeMs, 1234567890);

  // setattr extend with zeroes
  both((fs) => fs.setattr("/guest/meta.txt", { size: 7 }), "guest setattr extend");
  assert.deepEqual(local.readFile("/guest/meta.txt"), upstream.readFile("/guest/meta.txt"));

  // open(truncate: true)
  both((fs) => fs.open("/guest/meta.txt", { read: true, write: true, truncate: true, append: false }), "guest open truncate");
  assert.equal(local.getattr("/guest/meta.txt").size, 0);
  assert.deepEqual(stripVolatile(local.getattr("/guest/meta.txt")), stripVolatile(upstream.getattr("/guest/meta.txt")));

  // guest symlink + statfs
  both((fs) => fs.symlink("/guest/link", "meta.txt"), "guest symlink");
  assert.deepEqual(local.statfs(), upstream.statfs(), "statfs parity");

  // Unsubscribe stops further event delivery
  unsubLocal();
  unsubUpstream();
  const countBefore = localEvents.length;
  both((fs) => fs.mkdir("/guest/after-unsub", 0o755), "after unsubscribe");
  assert.equal(localEvents.length, countBefore, "unsubscribe must stop events");
  assert.equal(upstreamEvents.length, countBefore);

  // 4. Error parity across POSIX errno cases
  assertSameError(() => local.getattr("/nope"), () => upstream.getattr("/nope"), "ENOENT");
  assertSameError(() => local.create("/hello", 0o644), () => upstream.create("/hello", 0o644), "EEXIST");
  assertSameError(() => local.readFile("/nested"), () => upstream.readFile("/nested"), "EISDIR readFile");
  assertSameError(() => local.readdir("/hello"), () => upstream.readdir("/hello"), "ENOTDIR readdir");
  assertSameError(() => local.remove("/nested", true), () => upstream.remove("/nested", true), "ENOTEMPTY rmdir");
  assertSameError(() => local.remove("/nested", false), () => upstream.remove("/nested", false), "EISDIR unlink dir");
  assertSameError(() => local.remove("/hello", true), () => upstream.remove("/hello", true), "ENOTDIR rmdir file");
  assertSameError(() => local.rm("/"), () => upstream.rm("/"), "EBUSY rm root");
  assertSameError(() => local.rename("/sub-01", "/sub-01/anat/into-self"), () => upstream.rename("/sub-01", "/sub-01/anat/into-self"), "EINVAL rename into self");
  assertSameError(() => local.open("/nested/computed", { read: true, write: true, truncate: false, append: false }), () => upstream.open("/nested/computed", { read: true, write: true, truncate: false, append: false }), "EACCES write dynamic");
  assertSameError(() => local.mkdirp("/sub-01/../bad"), () => upstream.mkdirp("/sub-01/../bad"), "EINVAL ..");
  assertSameError(() => local.readlink("/hello"), () => upstream.readlink("/hello"), "EINVAL readlink regular");

  // 5. Host rm(force) and recursive
  both((fs) => fs.rm("/missing/path", { force: true }), "rm force missing");
  both((fs) => fs.rm("/sub-01", { recursive: true }), "rm recursive");
  assert.equal(local.exists("/sub-01"), false);
  assert.equal(upstream.exists("/sub-01"), false);
}

runParityScenario();
console.log("PASS: LocalMemoryFs matches upstream unkernel MemoryFs across all parity checks.");
