// Generate an optional static index beside existing arm64 .simg files.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("Usage: node scripts/index-archives.mjs <archive-directory>");
const window = 4 * 1024 * 1024;
const index = {};
for (const item of await readdir(root, { withFileTypes: true })) {
  if (!item.isFile() || !/^[a-z0-9][a-z0-9_.+-]*_(?:arm64_[a-z0-9.+-]+|[a-z0-9.+-]+_arm64)_\d{8}\.simg$/i.test(item.name)) continue;
  const hash = createHash("sha256"), blocks = [];
  let block = createHash("sha256"), used = 0, size = 0;
  for await (const bytes of createReadStream(join(root, item.name))) {
    hash.update(bytes);
    size += bytes.length;
    for (let pos = 0; pos < bytes.length;) {
      const length = Math.min(window - used, bytes.length - pos);
      block.update(bytes.subarray(pos, pos + length));
      used += length; pos += length;
      if (used === window) {
        blocks.push(block.digest("hex"));
        block = createHash("sha256"); used = 0;
      }
    }
  }
  if (used) blocks.push(block.digest("hex"));
  index[item.name.slice(0, -5)] = { size, digest: "sha256:" + hash.digest("hex"), blocks };
}
const pending = join(root, ".archive-index-" + randomUUID());
await writeFile(pending, JSON.stringify(index));
await rename(pending, join(root, "index.json"));
console.log(`Indexed ${Object.keys(index).length} archives.`);
