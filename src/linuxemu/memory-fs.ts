import type {
  Fs, FsAttr, FsDirEntry, FsFile, FsOpenFlags, FsSetAttr, FsStatFs, FsTree, FsTreeFile, MemoryFsChange,
} from "./types.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function err(code: string, path: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function norm(p: string): string {
  const parts = p.split("/").filter((s) => s && s !== ".");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

function splitParent(p: string): [string, string] {
  const n = norm(p);
  if (n === "/") return ["/", ""];
  const i = n.lastIndexOf("/");
  return [i <= 0 ? "/" : n.slice(0, i), n.slice(i + 1)];
}

interface NodeBase {
  type: "file" | "dir" | "symlink";
  mode: number;
  mtimeMs: number;
  ino: bigint;
}

interface FileNode extends NodeBase {
  type: "file";
  data: Uint8Array;
  lazy?: () => string | Uint8Array;
}

interface DirNode extends NodeBase {
  type: "dir";
  children: Map<string, MemNode>;
}

interface LinkNode extends NodeBase {
  type: "symlink";
  target: string;
}

type MemNode = FileNode | DirNode | LinkNode;

export class MemoryFs implements Fs {
  private nextIno = 2n;
  private readonly root: DirNode = { type: "dir", mode: 0o755, mtimeMs: Date.now(), ino: 1n, children: new Map() };
  private readonly listeners = new Set<(change: MemoryFsChange) => void>();

  constructor(tree?: FsTree) {
    if (tree) this.populate("/", tree);
  }

  private populate(base: string, tree: FsTree): void {
    for (const [name, val] of Object.entries(tree)) {
      const p = base === "/" ? `/${name}` : `${base}/${name}`;
      if (typeof val === "string" || val instanceof Uint8Array || typeof val === "function") {
        this.writeFile(p, val);
      } else if (val && typeof val === "object") {
        this.mkdirp(p);
        this.populate(p, val);
      }
    }
  }

  private emit(change: MemoryFsChange): void {
    for (const fn of this.listeners) {
      try { fn(change); } catch {}
    }
  }

  onChange(listener: (change: MemoryFsChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private resolve(path: string): MemNode | undefined {
    const n = norm(path);
    if (n === "/") return this.root;
    let cur: MemNode = this.root;
    for (const part of n.slice(1).split("/")) {
      if (cur.type !== "dir") return undefined;
      const next = cur.children.get(part);
      if (!next) return undefined;
      cur = next;
    }
    return cur;
  }

  private materialize(node: FileNode): Uint8Array {
    if (node.lazy) {
      const v = node.lazy();
      node.data = typeof v === "string" ? enc.encode(v) : new Uint8Array(v);
      node.lazy = undefined;
    }
    return node.data;
  }

  private attrOf(node: MemNode): FsAttr {
    if (node.type === "file") {
      const data = this.materialize(node);
      return { type: "file", mode: node.mode, size: data.byteLength, mtimeMs: node.mtimeMs, ino: node.ino };
    }
    if (node.type === "symlink") {
      return { type: "symlink", mode: node.mode, size: node.target.length, mtimeMs: node.mtimeMs, ino: node.ino };
    }
    return { type: "dir", mode: node.mode, size: node.children.size, mtimeMs: node.mtimeMs, ino: node.ino };
  }

  mkdirp(path: string, opts?: { mode?: number }): void {
    const n = norm(path);
    if (n === "/") return;
    let cur = this.root;
    const mode = opts?.mode ?? 0o755;
    for (const part of n.slice(1).split("/")) {
      const existing = cur.children.get(part);
      if (!existing) {
        const d: DirNode = { type: "dir", mode, mtimeMs: Date.now(), ino: this.nextIno++, children: new Map() };
        cur.children.set(part, d);
        cur = d;
      } else if (existing.type === "dir") {
        cur = existing;
      } else {
        throw err("ENOTDIR", n);
      }
    }
  }

  writeFile(path: string, content: FsTreeFile, opts?: { mode?: number }): void {
    const n = norm(path);
    const [parent, name] = splitParent(n);
    if (!name) throw err("EISDIR", n);
    this.mkdirp(parent);
    const dir = this.resolve(parent) as DirNode;
    const existed = dir.children.has(name);
    const node: FileNode = {
      type: "file",
      mode: opts?.mode ?? 0o644,
      mtimeMs: Date.now(),
      ino: this.nextIno++,
      data: typeof content === "string" ? enc.encode(content) : content instanceof Uint8Array ? new Uint8Array(content) : new Uint8Array(0),
      lazy: typeof content === "function" ? content : undefined,
    };
    dir.children.set(name, node);
    this.emit({ type: existed ? "write" : "create", path: n });
  }

  readFile(path: string): Uint8Array {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    if (node.type !== "file") throw err("EISDIR", n);
    return new Uint8Array(this.materialize(node));
  }

  readText(path: string): string {
    return dec.decode(this.readFile(path));
  }

  writeLink(path: string, target: string): void {
    const n = norm(path);
    const [parent, name] = splitParent(n);
    if (!name) throw err("EEXIST", n);
    this.mkdirp(parent);
    const dir = this.resolve(parent) as DirNode;
    dir.children.set(name, { type: "symlink", mode: 0o777, mtimeMs: Date.now(), ino: this.nextIno++, target });
    this.emit({ type: "symlink", path: n, to: target });
  }

  rm(path: string, opts?: { recursive?: boolean; force?: boolean }): void {
    const n = norm(path);
    if (n === "/") throw err("EBUSY", n);
    const [parent, name] = splitParent(n);
    const dir = this.resolve(parent);
    if (!dir || dir.type !== "dir") {
      if (opts?.force) return;
      throw err("ENOENT", n);
    }
    const node = dir.children.get(name);
    if (!node) {
      if (opts?.force) return;
      throw err("ENOENT", n);
    }
    if (node.type === "dir" && node.children.size > 0 && !opts?.recursive) {
      throw err("ENOTEMPTY", n);
    }
    dir.children.delete(name);
    this.emit({ type: "remove", path: n });
  }

  move(from: string, to: string): void {
    this.rename(from, to);
  }

  list(path = "/"): string[] {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node || node.type !== "dir") return [];
    return [...node.children.keys()].sort();
  }

  stat(path: string): FsAttr | undefined {
    const node = this.resolve(path);
    return node ? this.attrOf(node) : undefined;
  }

  exists(path: string): boolean {
    return this.resolve(path) !== undefined;
  }

  getattr(path: string): FsAttr {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    return this.attrOf(node);
  }

  readdir(path: string): FsDirEntry[] {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    if (node.type !== "dir") throw err("ENOTDIR", n);
    return [...node.children.entries()].map(([name, child]) => ({ name, type: child.type, ino: child.ino }));
  }

  readlink(path: string): string {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    if (node.type !== "symlink") throw err("EINVAL", n);
    return node.target;
  }

  private openNode(path: string, node: FileNode, flags: FsOpenFlags): FsFile {
    if (flags.truncate && flags.write) {
      node.data = new Uint8Array(0);
      node.lazy = undefined;
      node.mtimeMs = Date.now();
      this.emit({ type: "truncate", path });
    }
    return {
      getattr: () => this.attrOf(node),
      read: (offset, length) => {
        const data = this.materialize(node);
        if (offset >= data.byteLength || length <= 0) return new Uint8Array(0);
        return new Uint8Array(data.subarray(offset, Math.min(data.byteLength, offset + length)));
      },
      write: flags.write ? (offset, chunk) => {
        const cur = this.materialize(node);
        const start = flags.append ? cur.byteLength : offset;
        const end = start + chunk.byteLength;
        let next = cur;
        if (end > cur.byteLength) {
          next = new Uint8Array(end);
          next.set(cur, 0);
        }
        next.set(chunk, start);
        node.data = next;
        node.mtimeMs = Date.now();
        this.emit({ type: "write", path });
        return chunk.byteLength;
      } : undefined,
      setattr: (attr) => {
        if (attr.size !== undefined) {
          const cur = this.materialize(node);
          const next = new Uint8Array(attr.size);
          next.set(cur.subarray(0, Math.min(cur.byteLength, attr.size)));
          node.data = next;
          this.emit({ type: "truncate", path });
        }
        if (attr.mode !== undefined) node.mode = attr.mode;
        if (attr.mtimeMs !== undefined) node.mtimeMs = attr.mtimeMs;
      },
    };
  }

  open(path: string, flags: FsOpenFlags): FsFile {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    if (node.type !== "file") throw err("EISDIR", n);
    return this.openNode(n, node, flags);
  }

  create(path: string, mode: number): FsFile {
    const n = norm(path);
    const [parent, name] = splitParent(n);
    const dir = this.resolve(parent);
    if (!dir || dir.type !== "dir") throw err("ENOENT", n);
    if (dir.children.has(name)) throw err("EEXIST", n);
    const node: FileNode = { type: "file", mode: mode || 0o644, mtimeMs: Date.now(), ino: this.nextIno++, data: new Uint8Array(0) };
    dir.children.set(name, node);
    this.emit({ type: "create", path: n });
    return this.openNode(n, node, { read: true, write: true, truncate: false, append: false });
  }

  mkdir(path: string, mode: number): void {
    const n = norm(path);
    const [parent, name] = splitParent(n);
    const dir = this.resolve(parent);
    if (!dir || dir.type !== "dir") throw err("ENOENT", n);
    if (dir.children.has(name)) throw err("EEXIST", n);
    dir.children.set(name, { type: "dir", mode: mode || 0o755, mtimeMs: Date.now(), ino: this.nextIno++, children: new Map() });
    this.emit({ type: "mkdir", path: n });
  }

  symlink(path: string, target: string): void {
    this.writeLink(path, target);
  }

  remove(path: string, isDir: boolean): void {
    const n = norm(path);
    const [parent, name] = splitParent(n);
    const dir = this.resolve(parent);
    if (!dir || dir.type !== "dir") throw err("ENOENT", n);
    const node = dir.children.get(name);
    if (!node) throw err("ENOENT", n);
    if (isDir && node.type !== "dir") throw err("ENOTDIR", n);
    if (!isDir && node.type === "dir") throw err("EISDIR", n);
    if (node.type === "dir" && node.children.size > 0) throw err("ENOTEMPTY", n);
    dir.children.delete(name);
    this.emit({ type: "remove", path: n });
  }

  rename(from: string, to: string): void {
    const nf = norm(from);
    const nt = norm(to);
    if (nf === nt) return;
    const [fp, fn] = splitParent(nf);
    const [tp, tn] = splitParent(nt);
    const fdir = this.resolve(fp);
    const tdir = this.resolve(tp);
    if (!fdir || fdir.type !== "dir" || !tdir || tdir.type !== "dir") throw err("ENOENT", nf);
    const node = fdir.children.get(fn);
    if (!node) throw err("ENOENT", nf);
    fdir.children.delete(fn);
    tdir.children.set(tn, node);
    this.emit({ type: "rename", path: nf, to: nt });
  }

  setattr(path: string, attr: FsSetAttr): void {
    const n = norm(path);
    const node = this.resolve(n);
    if (!node) throw err("ENOENT", n);
    if (attr.mode !== undefined) node.mode = attr.mode;
    if (attr.mtimeMs !== undefined) node.mtimeMs = attr.mtimeMs;
    if (attr.size !== undefined && node.type === "file") {
      const cur = this.materialize(node);
      const next = new Uint8Array(attr.size);
      next.set(cur.subarray(0, Math.min(cur.byteLength, attr.size)));
      node.data = next;
    }
    this.emit({ type: "setattr", path: n });
  }

  statfs(): FsStatFs {
    return { blocks: 1048576, bfree: 900000, bavail: 900000, bsize: 4096 };
  }
}
