import type { Fs } from "unkernel/web";
import { arm64Build, type Cvmfs } from "../cvmfs/filesystem.ts";

export const rawRoot = "/cvmfs/.neurodesk-origin";
export const activeImage = (build: string) => `/cvmfs/.neurodesk-images/${build}/${build}.simg`;

// Keep the published directory and wrappers. Only the image entry resolves to a
// guest-managed mount; the signed origin is independently available for fallback.
export function archiveOverlay(fs: Cvmfs, resolve: (build: string) => Promise<string>): Fs {
  function buildAt(path: string) {
    const [, root, build, name, extra] = path.split("/");
    return root === "containers" && build && name === build + ".simg" && extra === undefined && arm64Build.test(build) ? build : undefined;
  }
  return {
    async getattr(path) {
      const attr = await fs.getattr(path);
      const build = buildAt(path);
      return build && attr.type === "dir" ? { ...attr, type: "symlink", mode: 0o777, size: activeImage(build).length } : attr;
    },
    async readdir(path) {
      return (await fs.readdir(path)).map(entry =>
        entry.type === "dir" && buildAt(path + "/" + entry.name) ? { ...entry, type: "symlink" } : entry);
    },
    async readlink(path) {
      const build = buildAt(path);
      return build && (await fs.getattr(path)).type === "dir" ? resolve(build) : fs.readlink(path);
    },
    open: (path, flags) => fs.open(path, flags),
  };
}
