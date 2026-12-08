// Trace the compressed blocks read by a real X11 session. Keep them in first-use
// order so the browser can start Linux while later desktop blocks are arriving.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packMenu } from "./pack-menu.ts";
import { traceDesktop } from "./trace-desktop.mjs";
import { createKernel } from "unkernel/node";

const [, , root, mode] = process.argv;
if (!root) throw Error("Usage: node scripts/pack-desktop.mjs <built images directory> [--publish]");
const publish = mode === "--publish";
const raw = join(root, "neurodesktop.erofs");
const source = await stat(raw).catch(error => { if (error.code !== "ENOENT") throw error; });
if (!source) {
  console.log("Build the guest image with sh guest/build.sh to include the desktop stream.");
  process.exit(0);
}
const size = source.size;

const hash = createHash("sha256");
// The first KiB is reserved before the EROFS superblock. Give the browser a
// content identity it can check in Unkernel's ordinary opening range request.
const stampOffset = 256, stampSize = 72;
let stored;
for await (const chunk of createReadStream(raw)) {
  if (!stored) {
    stored = Buffer.from(chunk.subarray(stampOffset, stampOffset + stampSize));
    chunk.fill(0, stampOffset, stampOffset + stampSize);
  }
  hash.update(chunk);
}
const imageId = hash.digest("hex"), stamp = Buffer.from("NDIMG1:" + imageId + "\n");
if (!stored.equals(stamp)) {
  if (stored.some(byte => byte !== 0) && !/^NDIMG1:[0-9a-f]{64}\n$/.test(stored.toString())) {
    throw Error("The reserved desktop image ID field is already in use");
  }
  const temp = raw + "." + process.pid + ".tmp";
  await copyFile(raw, temp, constants.COPYFILE_FICLONE);
  const stamped = await open(temp, "r+");
  try { await stamped.write(stamp, 0, stamp.length, stampOffset); }
  finally { await stamped.close(); }
  await rename(temp, raw);
}
const blockSize = 16384;
const manifest = join(root, "desktop-boot.json");
const previous = await readFile(manifest, "utf8").then(JSON.parse).catch(() => undefined);
const reusable = (previous?.version === 1 || previous?.version === 2) &&
  previous.imageId === imageId && previous.blockSize === blockSize &&
  previous.menu?.guest && /^[a-f0-9]{64}$/.test(previous.menu.sha256) &&
  (await stat(join(root, `menu-${previous.menu.sha256}.tar.gz`)).catch(() => null))?.size > 0 &&
  /^desktop-[a-f0-9]{64}\.boot$/.test(previous.pack) &&
  (await stat(join(root, previous.pack)).catch(() => null))?.size === previous.bytes;
const layout = reusable ? previous : await buildBundle();

// GitHub Pages can serve different deployments of a path while caches converge.
// A published path identifies the bytes even for reads outside the service worker.
if (publish) await rename(raw, join(root, `neurodesktop-${imageId}.erofs`));
const version = publish ? 2 : 1;
if (!reusable || layout.version !== version) {
  const pending = manifest + "." + process.pid + ".tmp";
  await writeFile(pending, JSON.stringify({ ...layout, version }));
  await rename(pending, manifest);
}
if (!reusable) {
  for (const name of await readdir(root)) {
    if (name !== layout.pack && name !== `menu-${layout.menu?.sha256}.tar.gz` &&
        /^(desktop-[a-f0-9]{64}\.boot|menu-[a-f0-9]{64}\.tar\.gz)$/.test(name)) await rm(join(root, name));
  }
}

async function buildBundle() {
  const vm = await createKernel({ distro: raw, display: true, gpu: true, memoryMiB: 1536, worker: true });
  let menu;
  try { menu = await packMenu(vm, root); }
  catch (error) { console.warn("Live menu will be built by the browser guest:", error.message); }
  finally { await vm.stop(); }
  const slots = await traceDesktop(raw, size, blockSize);
  const file = await open(raw);
  const packHash = createHash("sha256");
  const temp = join(root, "desktop-" + process.pid + ".boot.tmp");
  const bundle = await open(temp, "w");
  let bytes = 0;
  try {
    for (const id of slots) {
      const offset = id * blockSize;
      const buf = Buffer.alloc(Math.min(blockSize, size - offset));
      const { bytesRead } = await file.read(buf, 0, buf.length, offset);
      if (bytesRead !== buf.length) throw Error("Short desktop bundle read");
      await bundle.writeFile(buf);
      packHash.update(buf);
      bytes += buf.length;
    }
  } finally { await bundle.close(); await file.close(); }
  const pack = 'desktop-' + packHash.digest('hex') + '.boot';
  await rename(temp, join(root, pack));
  console.log(`Desktop stream: ${bytes} bytes in ${slots.length} blocks, image: ${size} bytes`);
  return { imageId, size, blockSize, pack, bytes, blocks: slots, menu };
}
