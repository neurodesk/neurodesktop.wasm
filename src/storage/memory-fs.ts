import type {
  Fs,
  FsAttr,
  FsDirEntry,
  FsFile,
  FsFileType,
  FsOpenFlags,
  FsSetAttr,
  FsStatFs,
  FsTree,
  FsTreeFile,
  MemoryFsChange,
} from "unkernel";

/**
 * Structural interface satisfied by both `LocalMemoryFs` and upstream
 * `unkernel`'s `MemoryFs`. Typing workspace/runtime against this interface
 * lets `jupyter.html` create its `/data` workspace without pulling the 1.2 MB
 * `unkernel/web` runtime into the static entry bundle.
 */
export interface WorkspaceMemoryFs extends Fs {
  onChange(listener: (change: MemoryFsChange) => void): () => void;
  writeFile(path: string, content: FsTreeFile, opts?: { mode?: number }): void;
  readFile(path: string): Uint8Array;
  readText(path: string): string;
  mkdirp(path: string, opts?: { mode?: number }): void;
  writeLink(path: string, target: string): void;
  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  move(from: string, to: string): void;
  list(path?: string): string[];
  stat(path: string): FsAttr | undefined;
  exists(path: string): boolean;
  getattr(path: string): FsAttr;
  readdir(path: string): FsDirEntry[];
  readlink(path: string): string;
  open(path: string, flags: FsOpenFlags): FsFile;
  create(path: string, mode: number): FsFile;
  mkdir(path: string, mode: number): void;
  symlink(path: string, target: string): void;
  remove(path: string, dir: boolean): void;
  rename(from: string, to: string): void;
  setattr(path: string, attr: FsSetAttr): void;
  statfs(): FsStatFs;
}

const ERRNO: Record<string, number> = {
  EPERM: 1,
  ENOENT: 2,
  EINTR: 4,
  EIO: 5,
  ENXIO: 6,
  E2BIG: 7,
  ENOEXEC: 8,
  EBADF: 9,
  EAGAIN: 11,
  EWOULDBLOCK: 11,
  ENOMEM: 12,
  EACCES: 13,
  EFAULT: 14,
  EBUSY: 16,
  EEXIST: 17,
  EXDEV: 18,
  ENODEV: 19,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOTTY: 25,
  ETXTBSY: 26,
  EFBIG: 27,
  ENOSPC: 28,
  ESPIPE: 29,
  EROFS: 30,
  EMLINK: 31,
  EPIPE: 32,
  ERANGE: 34,
  EDEADLK: 35,
  ENAMETOOLONG: 36,
  ENOLCK: 37,
  ENOSYS: 38,
  ENOTEMPTY: 39,
  ELOOP: 40,
  ENODATA: 61,
  EPROTO: 71,
  EOVERFLOW: 75,
  EILSEQ: 84,
  EOPNOTSUPP: 95,
  ENOTSUP: 95,
  ECONNABORTED: 103,
  ECONNRESET: 104,
  ENOTCONN: 107,
  ETIMEDOUT: 110,
  ESTALE: 116,
  EDQUOT: 122,
  ECANCELED: 125,
};

export class LocalFsError extends Error {
  readonly code: string;
  readonly errno: number;

  constructor(code: string, message?: string) {
    super(message === undefined || message === code ? code : `${code}: ${message}`);
    this.name = "FsError";
    this.code = code;
    this.errno = ERRNO[code] ?? ERRNO.EIO;
  }
}

const FS_DEFAULT_OWNER = 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY = new Uint8Array(0);

interface Node {
  ino: number;
  type: FsFileType;
  mode: number;
  uid: number;
  gid: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  version: number;
  nlink: number;
  data?: Uint8Array;
  size?: number;
  dynamic?: () => string | Uint8Array;
  target?: string;
  children?: Map<string, Node>;
}

function parts(path: string): string[] {
  return path.split("/").filter((p) => p && p !== ".");
}

function checkName(name: string, path: string): void {
  if (!name || name === ".." || name.includes("\0")) {
    throw new LocalFsError("EINVAL", `bad name in ${JSON.stringify(path)}`);
  }
}

/**
 * Standalone in-memory 9P/workspace filesystem faithfully matching `unkernel`'s
 * MIT-licensed `MemoryFs` semantics without importing `unkernel/web` at runtime.
 */
export class LocalMemoryFs implements WorkspaceMemoryFs {
  #root: Node;
  #nextIno = 2;
  #listeners = new Set<(change: MemoryFsChange) => void>();

  constructor(tree?: FsTree) {
    const now = Date.now();
    this.#root = {
      ino: 1,
      type: "dir",
      mode: 0o755,
      uid: FS_DEFAULT_OWNER,
      gid: FS_DEFAULT_OWNER,
      atimeMs: now,
      mtimeMs: now,
      ctimeMs: now,
      version: 1,
      nlink: 2,
      children: new Map(),
    };
    if (tree) this.#fill("", tree);
  }

  #fill(dir: string, tree: FsTree): void {
    for (const [name, v] of Object.entries(tree)) {
      const path = `${dir}/${name}`;
      if (typeof v === "string" || v instanceof Uint8Array || typeof v === "function") {
        this.writeFile(path, v);
      } else if (v && typeof v === "object") {
        this.mkdirp(path);
        this.#fill(path, v);
      } else {
        throw new TypeError(`MemoryFs: ${path}: a file is a string, a Uint8Array or a function, a directory an object`);
      }
    }
  }

  onChange(listener: (change: MemoryFsChange) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #emit(type: MemoryFsChange["type"], path: string, to?: string): void {
    for (const listener of this.#listeners) {
      try {
        listener(to === undefined ? { type, path } : { type, path, to });
      } catch {}
    }
  }

  #lookup(path: string): Node {
    let n = this.#root;
    for (const part of parts(path)) {
      if (!n.children) throw new LocalFsError("ENOTDIR", path);
      const c = n.children.get(part);
      if (!c) throw new LocalFsError("ENOENT", path);
      n = c;
    }
    return n;
  }

  #find(path: string): Node | undefined {
    try {
      return this.#lookup(path);
    } catch {
      return undefined;
    }
  }

  #dirOf(path: string): { dir: Node; name: string } {
    const p = parts(path);
    const name = p.pop();
    if (name === undefined) throw new LocalFsError("EBUSY", "the root");
    checkName(name, path);
    const dir = this.#lookup(p.join("/"));
    if (!dir.children) throw new LocalFsError("ENOTDIR", path);
    return { dir, name };
  }

  #node(type: FsFileType, mode: number, extra: Partial<Node> = {}): Node {
    const now = Date.now();
    return {
      ino: this.#nextIno++,
      type,
      mode,
      uid: FS_DEFAULT_OWNER,
      gid: FS_DEFAULT_OWNER,
      atimeMs: now,
      mtimeMs: now,
      ctimeMs: now,
      version: 1,
      nlink: type === "dir" ? 2 : 1,
      ...extra,
    };
  }

  #touchDir(dir: Node): void {
    dir.mtimeMs = dir.ctimeMs = Date.now();
    dir.version++;
  }

  #bytes(n: Node): Uint8Array {
    if (n.dynamic) {
      const v = n.dynamic();
      return typeof v === "string" ? encoder.encode(v) : v;
    }
    return n.data ? n.data.subarray(0, n.size ?? n.data.length) : EMPTY;
  }

  #changed(n: Node): void {
    n.mtimeMs = n.ctimeMs = Date.now();
    n.version++;
  }

  #ensure(n: Node, size: number): void {
    const cur = n.data ?? EMPTY;
    if (size <= cur.length) return;
    const b = new Uint8Array(Math.max(size, cur.length * 2, 4096));
    b.set(cur.subarray(0, n.size ?? cur.length));
    n.data = b;
  }

  #writeNode(n: Node, offset: number, data: Uint8Array): number {
    if (n.type !== "file") throw new LocalFsError("EISDIR");
    if (n.dynamic) throw new LocalFsError("EACCES");
    this.#ensure(n, offset + data.length);
    n.data!.set(data, offset);
    const size = n.size ?? 0;
    if (offset > size) n.data!.fill(0, size, offset);
    n.size = Math.max(size, offset + data.length);
    this.#changed(n);
    return data.length;
  }

  #truncate(n: Node, size: number): void {
    if (n.type !== "file") throw new LocalFsError(n.type === "dir" ? "EISDIR" : "EINVAL");
    if (n.dynamic) throw new LocalFsError("EACCES");
    const old = n.size ?? 0;
    if (size > old) {
      this.#ensure(n, size);
      n.data!.fill(0, old, size);
    }
    n.size = size;
    this.#changed(n);
  }

  #attr(n: Node, size?: number): FsAttr {
    size ??= n.type === "file"
      ? (n.dynamic ? this.#bytes(n).length : n.size ?? 0)
      : n.type === "symlink"
        ? encoder.encode(n.target ?? "").length
        : 4096;
    return {
      type: n.type,
      mode: n.mode,
      size,
      uid: n.uid,
      gid: n.gid,
      nlink: n.nlink,
      ino: n.ino,
      atimeMs: n.atimeMs,
      mtimeMs: n.mtimeMs,
      ctimeMs: n.ctimeMs,
      version: n.dynamic ? 0 : n.version,
    };
  }

  #setattr(n: Node, attr: FsSetAttr): void {
    if (attr.size !== undefined) this.#truncate(n, attr.size);
    if (attr.mode !== undefined) n.mode = attr.mode & 0o7777;
    if (attr.uid !== undefined) n.uid = attr.uid;
    if (attr.gid !== undefined) n.gid = attr.gid;
    if (attr.atimeMs !== undefined) n.atimeMs = attr.atimeMs;
    if (attr.mtimeMs !== undefined) {
      n.mtimeMs = attr.mtimeMs;
      n.version++;
    }
    n.ctimeMs = Date.now();
  }

  #unlinkNode(dir: Node, name: string, n: Node): void {
    dir.children!.delete(name);
    if (n.type === "dir") dir.nlink--;
    n.nlink--;
    n.ctimeMs = Date.now();
    this.#touchDir(dir);
  }

  writeFile(path: string, content: FsTreeFile, opts: { mode?: number } = {}): void {
    const p = parts(path);
    if (p.length > 1) this.mkdirp(p.slice(0, -1).join("/"));
    const { dir, name } = this.#dirOf(path);
    const old = dir.children!.get(name);
    if (old?.type === "dir") throw new LocalFsError("EISDIR", path);
    const mode = opts.mode ?? old?.mode ?? 0o644;
    if (old && old.type === "file") {
      old.mode = mode;
      if (typeof content === "function") {
        old.dynamic = content;
        old.data = undefined;
        old.size = 0;
      } else {
        const data = typeof content === "string" ? encoder.encode(content) : content.slice();
        old.dynamic = undefined;
        old.data = data;
        old.size = data.length;
      }
      this.#changed(old);
      return;
    }
    const n = typeof content === "function"
      ? this.#node("file", mode, { dynamic: content })
      : (() => {
          const data = typeof content === "string" ? encoder.encode(content) : content.slice();
          return this.#node("file", mode, { data, size: data.length });
        })();
    if (old) this.#unlinkNode(dir, name, old);
    dir.children!.set(name, n);
    this.#touchDir(dir);
  }

  readFile(path: string): Uint8Array {
    const n = this.#lookup(path);
    if (n.type !== "file") throw new LocalFsError(n.type === "dir" ? "EISDIR" : "EINVAL", path);
    return this.#bytes(n).slice();
  }

  readText(path: string): string {
    return decoder.decode(this.readFile(path));
  }

  mkdirp(path: string, opts: { mode?: number } = {}): void {
    let n = this.#root;
    let cur = "";
    for (const part of parts(path)) {
      checkName(part, path);
      cur += `/${part}`;
      let c = n.children!.get(part);
      if (!c) {
        c = this.#node("dir", opts.mode ?? 0o755, { children: new Map() });
        n.children!.set(part, c);
        n.nlink++;
        this.#touchDir(n);
      } else if (c.type !== "dir") {
        throw new LocalFsError("ENOTDIR", cur);
      }
      n = c;
    }
  }

  writeLink(path: string, target: string): void {
    const p = parts(path);
    if (p.length > 1) this.mkdirp(p.slice(0, -1).join("/"));
    const { dir, name } = this.#dirOf(path);
    const old = dir.children!.get(name);
    if (old?.type === "dir") throw new LocalFsError("EISDIR", path);
    if (old) this.#unlinkNode(dir, name, old);
    dir.children!.set(name, this.#node("symlink", 0o777, { target }));
    this.#touchDir(dir);
  }

  rm(path: string, opts: { recursive?: boolean; force?: boolean } = {}): void {
    let d: { dir: Node; name: string };
    try {
      d = this.#dirOf(path);
    } catch (e) {
      if (opts.force && (e as { code?: string })?.code === "ENOENT") return;
      throw e;
    }
    const n = d.dir.children!.get(d.name);
    if (!n) {
      if (opts.force) return;
      throw new LocalFsError("ENOENT", path);
    }
    if (n.children?.size && !opts.recursive) throw new LocalFsError("ENOTEMPTY", path);
    this.#unlinkNode(d.dir, d.name, n);
  }

  move(from: string, to: string): void {
    this.#rename(from, to);
  }

  list(path = "/"): string[] {
    const n = this.#lookup(path);
    if (!n.children) throw new LocalFsError("ENOTDIR", path);
    return [...n.children.keys()];
  }

  stat(path: string): FsAttr | undefined {
    const n = this.#find(path);
    return n && this.#attr(n);
  }

  exists(path: string): boolean {
    return this.#find(path) !== undefined;
  }

  getattr(path: string): FsAttr {
    return this.#attr(this.#lookup(path));
  }

  readdir(path: string): FsDirEntry[] {
    const n = this.#lookup(path);
    if (!n.children) throw new LocalFsError("ENOTDIR", path);
    return [...n.children].map(([name, c]) => ({
      name,
      type: c.type,
      ino: c.ino,
    }));
  }

  readlink(path: string): string {
    const n = this.#lookup(path);
    if (n.type !== "symlink") throw new LocalFsError("EINVAL", path);
    return n.target!;
  }

  open(path: string, flags: FsOpenFlags): FsFile {
    const n = this.#lookup(path);
    if (n.type !== "file") throw new LocalFsError("EISDIR", path);
    if (flags.write && n.dynamic) throw new LocalFsError("EACCES", path);
    if (flags.truncate) {
      this.#truncate(n, 0);
      this.#emit("truncate", path);
    }
    return this.#file(n, path);
  }

  #file(n: Node, path: string): FsFile {
    if (n.dynamic) {
      const b = this.#bytes(n);
      return {
        read: (offset, length) => b.subarray(Math.min(offset, b.length), Math.min(offset + length, b.length)),
        getattr: () => this.#attr(n, b.length),
        setattr: (attr) => {
          this.#setattr(n, attr);
          this.#emit("setattr", path);
        },
      };
    }
    return {
      read: (offset, length) => {
        const b = this.#bytes(n);
        return b.subarray(Math.min(offset, b.length), Math.min(offset + length, b.length));
      },
      write: (offset, data) => {
        const r = this.#writeNode(n, offset, data);
        this.#emit("write", path);
        return r;
      },
      getattr: () => this.#attr(n),
      setattr: (attr) => {
        this.#setattr(n, attr);
        this.#emit(attr.size !== undefined ? "truncate" : "setattr", path);
      },
    };
  }

  create(path: string, mode: number): FsFile {
    const { dir, name } = this.#dirOf(path);
    if (dir.children!.has(name)) throw new LocalFsError("EEXIST", path);
    const n = this.#node("file", mode & 0o7777, {
      data: EMPTY,
      size: 0,
    });
    dir.children!.set(name, n);
    this.#touchDir(dir);
    this.#emit("create", path);
    return this.#file(n, path);
  }

  mkdir(path: string, mode: number): void {
    const { dir, name } = this.#dirOf(path);
    if (dir.children!.has(name)) throw new LocalFsError("EEXIST", path);
    dir.children!.set(name, this.#node("dir", mode & 0o7777, { children: new Map() }));
    dir.nlink++;
    this.#touchDir(dir);
    this.#emit("mkdir", path);
  }

  symlink(path: string, target: string): void {
    const { dir, name } = this.#dirOf(path);
    if (dir.children!.has(name)) throw new LocalFsError("EEXIST", path);
    dir.children!.set(name, this.#node("symlink", 0o777, { target }));
    this.#touchDir(dir);
    this.#emit("symlink", path, target);
  }

  remove(path: string, dir: boolean): void {
    const d = this.#dirOf(path);
    const n = d.dir.children!.get(d.name);
    if (!n) throw new LocalFsError("ENOENT", path);
    if (dir && n.type !== "dir") throw new LocalFsError("ENOTDIR", path);
    if (!dir && n.type === "dir") throw new LocalFsError("EISDIR", path);
    if (n.children?.size) throw new LocalFsError("ENOTEMPTY", path);
    this.#unlinkNode(d.dir, d.name, n);
    this.#emit("remove", path);
  }

  rename(from: string, to: string): void {
    this.#rename(from, to);
    this.#emit("rename", from, to);
  }

  #rename(from: string, to: string): void {
    const a = this.#dirOf(from);
    const b = this.#dirOf(to);
    const n = a.dir.children!.get(a.name);
    if (!n) throw new LocalFsError("ENOENT", from);
    if (n.type === "dir") {
      let p: Node | undefined = this.#root;
      for (const part of parts(to).slice(0, -1)) {
        if (p === n) break;
        p = p?.children?.get(part);
      }
      if (p === n) throw new LocalFsError("EINVAL", `${from} into itself`);
    }
    const old = b.dir.children!.get(b.name);
    if (old === n) return;
    if (old) {
      if (old.type === "dir" && n.type !== "dir") throw new LocalFsError("EISDIR", to);
      if (old.type !== "dir" && n.type === "dir") throw new LocalFsError("ENOTDIR", to);
      if (old.children?.size) throw new LocalFsError("ENOTEMPTY", to);
      this.#unlinkNode(b.dir, b.name, old);
    }
    a.dir.children!.delete(a.name);
    b.dir.children!.set(b.name, n);
    if (n.type === "dir" && a.dir !== b.dir) {
      a.dir.nlink--;
      b.dir.nlink++;
    }
    n.ctimeMs = Date.now();
    this.#touchDir(a.dir);
    if (b.dir !== a.dir) this.#touchDir(b.dir);
  }

  setattr(path: string, attr: FsSetAttr): void {
    this.#setattr(this.#lookup(path), attr);
    this.#emit(attr.size !== undefined ? "truncate" : "setattr", path);
  }

  statfs(): FsStatFs {
    let files = 0;
    let bytes = 0;
    const walk = (n: Node): void => {
      files++;
      bytes += n.data?.length ?? 0;
      if (n.children) for (const c of n.children.values()) walk(c);
    };
    walk(this.#root);
    const blocks = Math.max(1 << 18, Math.ceil(bytes / 4096) * 2);
    return {
      bsize: 4096,
      blocks,
      bfree: blocks - Math.ceil(bytes / 4096),
      files: Math.max(65536, files * 2),
      ffree: Math.max(65536, files * 2) - files,
    };
  }
}
