import type { Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr } from "unkernel";

const MAX_READ_CHUNK_BYTES = 16 * 1024 * 1024;

function fsError(code: string, path: string, detail?: string) {
  return Object.assign(new Error(detail ? `${code}: ${path} (${detail})` : `${code}: ${path}`), { code });
}

function normalizeParts(path: string): string[] {
  if (path.includes("\0")) throw fsError("EINVAL", path);
  const segs = path.split("/").filter(Boolean);
  if (segs.some((s) => s === "." || s === ".." || s.includes("\0"))) {
    throw fsError("EINVAL", path);
  }
  return segs;
}

interface DirNode {
  kind: "dir";
  dirs: Map<string, DirNode>;
  files: Map<string, File>;
}

/**
 * Lazy, read-only `Fs` over `<input type="file" webkitdirectory>` `File` objects.
 * Enables zero-copy read-only BIDS/neuroimaging folder browsing in browsers without
 * `window.showDirectoryPicker()` (e.g. Firefox, Safari). Reads stay lazy via `File.slice()`.
 */
export class FileListFs implements Fs {
  readonly rootName: string;
  private readonly root: DirNode = { kind: "dir", dirs: new Map(), files: new Map() };
  readonly skippedCount: number;

  constructor(files: readonly File[], fallbackName = "local_folder") {
    let detectedRoot = "";
    let skipped = 0;

    // Detect shared top-level folder prefix from webkitRelativePath.
    for (const file of files) {
      const rel = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
      const first = rel.split("/")[0];
      if (first && first !== "." && first !== "..") {
        detectedRoot = first;
        break;
      }
    }
    this.rootName = detectedRoot || fallbackName;

    for (const file of files) {
      const rawRel = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name)
        .replace(/\\/g, "/")
        .replace(/^\/+/, "");
      const segs = rawRel.split("/").filter(Boolean);
      if (segs.length === 0 || segs.some((s) => s === "." || s === ".." || s.includes("\0"))) {
        skipped++;
        continue;
      }
      // Strip the shared picked-folder prefix when present so `/data/<mount>/sub-01/...` isn't doubled.
      const innerSegs = detectedRoot && segs.length > 1 && segs[0] === detectedRoot ? segs.slice(1) : segs;
      if (innerSegs.length === 0) {
        skipped++;
        continue;
      }
      let cur = this.root;
      let valid = true;
      for (let i = 0; i < innerSegs.length - 1; i++) {
        const part = innerSegs[i];
        if (cur.files.has(part)) {
          skipped++;
          valid = false;
          break;
        }
        let next = cur.dirs.get(part);
        if (!next) {
          next = { kind: "dir", dirs: new Map(), files: new Map() };
          cur.dirs.set(part, next);
        }
        cur = next;
      }
      if (!valid) continue;
      const leaf = innerSegs[innerSegs.length - 1];
      if (cur.dirs.has(leaf)) {
        skipped++;
        continue;
      }
      cur.files.set(leaf, file);
    }
    this.skippedCount = skipped;
  }

  isReadOnly(): boolean {
    return true;
  }

  private lookup(path: string): DirNode | File {
    const segs = normalizeParts(path);
    let cur: DirNode = this.root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const subDir = cur.dirs.get(seg);
      if (subDir) {
        cur = subDir;
        continue;
      }
      if (i === segs.length - 1) {
        const file = cur.files.get(seg);
        if (file) return file;
      }
      throw fsError("ENOENT", path);
    }
    return cur;
  }

  async blob(path: string): Promise<File> {
    const node = this.lookup(path);
    if ("kind" in node && node.kind === "dir") throw fsError("EISDIR", path);
    return node as File;
  }

  async getattr(path: string): Promise<FsAttr> {
    const node = this.lookup(path);
    if ("kind" in node && node.kind === "dir") {
      return { type: "dir", mode: 0o555 };
    }
    const file = node as File;
    return { type: "file", mode: 0o444, size: file.size, mtimeMs: file.lastModified };
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const node = this.lookup(path);
    if (!("kind" in node) || node.kind !== "dir") throw fsError("ENOTDIR", path);
    const out: FsDirEntry[] = [];
    for (const name of node.dirs.keys()) out.push({ name, type: "dir" });
    for (const name of node.files.keys()) out.push({ name, type: "file" });
    return out;
  }

  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    if (flags.write || flags.append || flags.truncate) {
      throw fsError("EROFS", path, "snapshot folder mount is read-only");
    }
    const node = this.lookup(path);
    if ("kind" in node && node.kind === "dir") throw fsError("EISDIR", path);
    const file = node as File;
    return {
      read: async (offset, length) => {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || !Number.isSafeInteger(offset + length)) {
          throw fsError("EINVAL", path);
        }
        if (length === 0 || offset >= file.size) return new Uint8Array(0);
        const clamped = Math.min(length, file.size - offset);
        try {
          if (clamped <= MAX_READ_CHUNK_BYTES) {
            return new Uint8Array(await file.slice(offset, offset + clamped).arrayBuffer());
          }
          const out = new Uint8Array(clamped);
          let written = 0;
          while (written < clamped) {
            const chunkLen = Math.min(MAX_READ_CHUNK_BYTES, clamped - written);
            const slice = new Uint8Array(await file.slice(offset + written, offset + written + chunkLen).arrayBuffer());
            if (slice.byteLength === 0) return out.subarray(0, written);
            out.set(slice, written);
            written += slice.byteLength;
            if (slice.byteLength < chunkLen) return out.subarray(0, written);
          }
          return out;
        } catch (error) {
          if (error instanceof DOMException && error.name === "NotReadableError") {
            throw fsError("EIO", path, "local file changed on disk — re-pick the folder to refresh");
          }
          throw error;
        }
      },
      getattr: async () => ({ type: "file", mode: 0o444, size: file.size, mtimeMs: file.lastModified }),
      setattr: async () => {
        throw fsError("EROFS", path, "snapshot folder mount is read-only");
      },
    };
  }

  async create(path: string, _mode?: number): Promise<FsFile> {
    throw fsError("EROFS", path, "snapshot folder mount is read-only");
  }

  async writeFile(path: string, _bytes?: Uint8Array): Promise<void> {
    throw fsError("EROFS", path, "snapshot folder mount is read-only");
  }

  async mkdir(path: string, _mode?: number): Promise<void> {
    throw fsError("EROFS", path, "snapshot folder mount is read-only");
  }

  async remove(path: string, _dir?: boolean): Promise<void> {
    throw fsError("EROFS", path, "snapshot folder mount is read-only");
  }

  async rename(from: string, _to?: string): Promise<void> {
    throw fsError("EROFS", from, "snapshot folder mount is read-only");
  }

  async setattr(path: string, _attr: FsSetAttr): Promise<void> {
    throw fsError("EROFS", path, "snapshot folder mount is read-only");
  }
}
