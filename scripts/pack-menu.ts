import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import initSqlJs from "sql.js";
import type { KernelHandle } from "unkernel/node";
import { Cvmfs } from "../src/cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "../src/repository.ts";

// Generate exactly what the guest installer would publish, including its
// symlinks to the live repository. This archive contains no container payloads.
export async function packMenu(vm: KernelHandle, root: string) {
  const fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite: await initSqlJs() });
  try {
    await vm.mount(mountPath, fs, { readOnly: true });
    const result = await vm.exec("/usr/local/libexec/neurodesk-menu", [], { user: "user", timeout: 180000 });
    if (result.exitCode) throw Error(result.stderr);
    const tar = await vm.exec("/bin/tar", ["--sort=name", "--mtime=@0", "-C", "/home/user/.local/share", "-czf", "-", "neurodesk-arm64"],
      { user: "user", encoding: "buffer", timeout: 120000 });
    if (tar.exitCode) throw Error(new TextDecoder().decode(tar.stderr));
    const sha256 = createHash("sha256").update(tar.stdout).digest("hex");
    await writeFile(join(root, `menu-${sha256}.tar.gz`), tar.stdout);
    const guest = await vm.exec("/bin/cat", ["/usr/lib/kw-image"], { user: "user" });
    if (guest.exitCode) throw Error(guest.stderr);
    return { catalog: fs.snapshot.rootCatalog, guest: guest.stdout.trim(), sha256 };
  } finally { fs.close(); }
}
