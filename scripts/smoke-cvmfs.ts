import assert from "node:assert/strict";
import initSqlJs from "sql.js";
import { CvmfsActivity } from "../src/cvmfs/activity.ts";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { masterKey, mirrors, niftyReg, repository } from "../src/repository.ts";

const sqlite = await initSqlJs();
const options = { repository, mirrors, masterKey, sqlite };
const fetched: URL[] = [];
let now = 0;
const activity = new CvmfsActivity(() => {}, () => now);
const filesystem = await Cvmfs.open({ ...options, activity, fetch: async (input, init) => {
  const url = new URL(String(input));
  fetched.push(url);
  return fetch(input, init);
} });
const flags = { read: true, write: false, append: false, truncate: false };
try {
  assert((await filesystem.readdir("/")).some((entry) => entry.name === "neurodesk-modules"));
  const image = `/containers/${niftyReg}/${niftyReg}.simg`;
  assert.equal(await filesystem.readlink(`${image}/bin`), "usr/bin");
  const binary = `${image}/opt/niftyreg-2.1.2/bin/reg_aladin`;
  const attributes = await filesystem.getattr(binary);
  assert.equal(attributes.type, "file");
  assert(attributes.mode! & 0o111);
  await assert.rejects(filesystem.open(binary, { ...flags, write: true }), { code: "EROFS" });
  const file = await filesystem.open(binary, flags);
  const header = await file.read(0, 24);
  assert.deepEqual(header.subarray(0, 6), Uint8Array.of(0x7f, 0x45, 0x4c, 0x46, 2, 1));
  assert.equal(new DataView(header.buffer).getUint16(18, true), 183);
  const requests = activity.requests;
  assert.deepEqual(await file.read(18, 2), Uint8Array.of(183, 0));
  assert.equal(activity.requests, requests, "An in-memory hit was counted as a download");
  assert((activity.history.get(binary) ?? 0) > 0);
  assert(activity.rate() > 0);
  now += 2_500;
  assert.equal(activity.rate(), 0);

  const packPath = "/neurocommand/.git/objects/pack/pack-fc0d2261bb5780e21af1ad56fefb274f27af97e4.pack";
  const pack = await filesystem.open(packPath, flags);
  const before = fetched.length;
  assert.equal(new TextDecoder().decode(await pack.read(0, 4)), "PACK");
  assert.equal(fetched.slice(before).filter((url) => url.pathname.endsWith("P")).length, 1);
  const packSize = (await filesystem.getattr(packPath)).size!;
  assert.equal((await pack.read(packSize - 4, 8)).length, 4);
  assert.equal((await pack.read(packSize, 8)).length, 0);

  assert.equal(activity.requests, fetched.length);
  assert.equal(activity.active.size, 0);
  assert((activity.history.get(packPath) ?? 0) > 0);

  await assert.rejects(Cvmfs.open({ ...options, mirrors: mirrors.slice(0, 1), fetch: async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).endsWith("/.cvmfspublished")) return response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    bytes[bytes.length - 1] ^= 1;
    return new Response(bytes);
  } }), /Could not open/);
  console.log(`Verified CVMFS revision ${filesystem.snapshot.revision}, arm64 ELF, symlink, chunk reads and signature rejection.`);
} finally {
  filesystem.close();
}
