import type { CvmfsActivity } from "./activity.ts";
import { md5 } from "@noble/hashes/legacy.js";
import type { Database, SqlJsStatic, SqlValue } from "sql.js";
import type { Fs, FsAttr, FsDirEntry, FsFile, FsFileType, FsOpenFlags } from "unkernel";
import { verifiedSnapshotWithBundle, verifySnapshotBundle, type Snapshot } from "./manifest.ts";
import { parallel, type DiskCache } from "./cache.ts";
import { checkedHash, isCvmfsTransportError, MAX_OBJECT_BYTES, objectKey, ObjectStore } from "./objects.ts";

const NESTED_MOUNT = 2;
const NESTED_ROOT = 32;
const CHUNKED = 64;
const EXTERNAL = 128;
const BIND_MOUNT = 0x4000;
const HIDDEN = 0x8000;
const CATALOG_LIMIT = 64 * 1024 * 1024;
const encoder = new TextEncoder();

const ENTRY_COLUMNS = `name, mode, size, uid, gid, mtime, symlink, flags, lower(hex(hash)),
  hardlinks & 4294967295, (hardlinks >> 32) & 4294967295`;
const PATH_EQ = "md5path_1 = CAST(? AS INTEGER) AND md5path_2 = CAST(? AS INTEGER)";
const PARENT_EQ = "parent_1 = CAST(? AS INTEGER) AND parent_2 = CAST(? AS INTEGER)";

interface Entry {
  name: string;
  mode: number;
  size: number;
  uid: number;
  gid: number;
  mtime: number;
  link: string;
  flags: number;
  hash: string;
  links: number;
  group: number;
}

function integer(value: SqlValue): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Invalid integer in CVMFS catalog");
  return value;
}

function entry(row: SqlValue[]): Entry {
  const [name, mode, size, uid, gid, mtime, link, flags, hash, links, group] = row;
  if (typeof name !== "string" || typeof link !== "string" || typeof hash !== "string" || /[/\0]/.test(name)) {
    throw new Error("Invalid CVMFS directory entry");
  }
  return { name, mode: integer(mode), size: integer(size), uid: integer(uid), gid: integer(gid), mtime: integer(mtime),
    link, flags: integer(flags), hash, links: integer(links), group: integer(group) };
}

function fsError(code: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function fileType(mode: number): FsFileType | undefined {
  switch (mode & 0o170000) {
    case 0o100000: return "file";
    case 0o040000: return "dir";
    case 0o120000: return "symlink";
  }
}

function pathKey(path: string): [string, string] {
  // CVMFS stores its MD5 path index as two signed little-endian SQLite integers.
  // Decimal strings avoid losing bits at the JS/SQLite boundary.
  const hash = md5(encoder.encode(path === "/" ? "" : path));
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength);
  return [view.getBigInt64(0, true).toString(), view.getBigInt64(8, true).toString()];
}

function inode(hash: string, node: Entry): bigint | undefined {
  if (!node.group) return;
  return new DataView(md5(encoder.encode(`${hash}:${node.group}`)).buffer).getBigUint64(0, true);
}

function rows(db: Database, query: string, params: SqlValue[] = []): SqlValue[][] {
  return db.exec(query, params)[0]?.values ?? [];
}

interface Catalog { db: Database; bytes: number }

interface ResolvedEntry { hash: string; root: string; node: Entry }

interface Chunk { offset: number; size: number; hash: string }

function fileChunks(db: Database, path: string, node: Entry): Chunk[] {
  if (fileType(node.mode) !== "file" || node.flags & EXTERNAL || ((node.flags >> 8) & 7) !== 0) throw fsError("EOPNOTSUPP", path);
  if (node.size < 0) throw fsError("EIO", path);
  const chunked = (node.flags & CHUNKED) !== 0;
  let chunks: Chunk[] = [];
  if (chunked) {
    chunks = rows(db,
      `SELECT offset, size, lower(hex(hash)) FROM chunks WHERE ${PATH_EQ} ORDER BY offset`, pathKey(path)
    ).map(([offset, size, hash]) => ({ offset: integer(offset), size: integer(size), hash: checkedHash(String(hash)) }));
    let expectedOffset = 0;
    for (const chunk of chunks) {
      if (chunk.offset !== expectedOffset || chunk.size <= 0 || chunk.size > MAX_OBJECT_BYTES) throw fsError("EIO", path);
      expectedOffset += chunk.size;
    }
    if (expectedOffset !== node.size) throw fsError("EIO", path);
  } else if (node.size) {
    checkedHash(node.hash);
    if (node.size > MAX_OBJECT_BYTES) throw fsError("EFBIG", path);
    chunks = [{ offset: 0, size: node.size, hash: node.hash }];
  }
  return chunks;
}

export const arm64Build = /^[a-z0-9][a-z0-9_.+-]*_(?:arm64_[a-z0-9][a-z0-9.+-]*|[a-z0-9][a-z0-9.+-]*_arm64)_\d{8}$/i;

export interface CvmfsOptions {
  repository: string;
  /** Full HTTPS URLs to the repository root on each mirror. */
  mirrors: string[];
  /** Trusted CVMFS repository master public key in PEM form. */
  masterKey: string;
  sqlite: SqlJsStatic;
  fetch?: typeof fetch;
  activity?: CvmfsActivity;
  disk?: DiskCache;
  onContainerLoading?: (build: string) => void;
}

/** Read-only CVMFS revision served through Unkernel's host filesystem interface. */
export class Cvmfs implements Fs {
  readonly snapshot: Snapshot;
  readonly offline: boolean;
  private readonly sqlite: SqlJsStatic;
  private readonly store: ObjectStore;
  private readonly catalogs = new Map<string, Catalog>();
  // The mount pins one signed revision, so a resolved path stays valid even
  // if the underlying SQLite catalog is evicted and opened again.
  private readonly paths = new Map<string, ResolvedEntry>();
  private catalogBytes = 0;
  private closed = false;
  private speculativeReads = 0;
  private readonly notifiedBuilds = new Set<string>();
  private readonly onContainerLoading?: (build: string) => void;

  private constructor(
    snapshot: Snapshot,
    sqlite: SqlJsStatic,
    store: ObjectStore,
    onContainerLoading?: (build: string) => void,
    offline = false,
  ) {
    this.snapshot = snapshot;
    this.offline = offline;
    this.sqlite = sqlite;
    this.store = store;
    this.onContainerLoading = onContainerLoading;
  }

  private readonly onDemandMiss = (path: string) => {
    if (!this.onContainerLoading || !path.startsWith("/containers/")) return;
    const [, , build, image] = path.split("/", 4);
    if (image !== build + ".simg" || this.notifiedBuilds.has(build) || !arm64Build.test(build)) return;
    this.notifiedBuilds.add(build);
    this.onContainerLoading(build);
  };

  static async open(options: CvmfsOptions): Promise<Cvmfs> {
    const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    const mirrors = options.mirrors.map((mirror) => {
      const url = new URL(mirror);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("CVMFS mirrors must be HTTPS repository URLs");
      }
      return url.href.replace(/\/+$/, "");
    });
    if (!mirrors.length) throw new Error("Specify at least one CVMFS mirror");
    const failures: Error[] = [];
    let allTransportErrors = true;
    for (const mirror of mirrors) {
      let filesystem: Cvmfs | undefined;
      try {
        const { snapshot, bundle } = await verifiedSnapshotWithBundle(
          mirror,
          options.repository,
          options.masterKey,
          fetcher,
          options.activity,
        );
        const store = new ObjectStore([mirror, ...mirrors.filter((url) => url !== mirror)], fetcher, options.activity, options.disk);
        filesystem = new Cvmfs(snapshot, options.sqlite, store, options.onContainerLoading, false);
        const root = await filesystem.getattr("/");
        if (root.type !== "dir") throw new Error("CVMFS root is not a directory");
        if (options.disk) {
          await options.disk.writeSnapshot(
            {
              revision: snapshot.revision,
              savedAt: Date.now(),
              manifestBytes: bundle.manifestBytes,
              whitelistBytes: bundle.whitelistBytes,
              certificateObjectBytes: bundle.certificateObjectBytes,
            },
            objectKey(snapshot.rootCatalog, "C", 0),
            { requirePinStored: true },
          ).catch(() => {});
        }
        return filesystem;
      } catch (error) {
        filesystem?.close();
        if (!isCvmfsTransportError(error)) allTransportErrors = false;
        failures.push(new Error(`${mirror}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      }
    }

    // Mirror-unreachable offline fallback: ONLY when every mirror failed due to
    // transport/network errors, and ONLY after re-verifying the raw signed
    // snapshot bundle (including whitelist expiry & certificate hash).
    if (allTransportErrors && options.disk) {
      const stored = await options.disk.readSnapshot().catch(() => undefined);
      if (stored) {
        let offlineFs: Cvmfs | undefined;
        try {
          const snapshot = await verifySnapshotBundle(stored, options.repository, options.masterKey);
          const store = new ObjectStore([], fetcher, options.activity, options.disk);
          offlineFs = new Cvmfs(snapshot, options.sqlite, store, options.onContainerLoading, true);
          const root = await offlineFs.getattr("/");
          if (root.type !== "dir") throw new Error("Cached CVMFS root is not a directory");
          return offlineFs;
        } catch (error) {
          offlineFs?.close();
          failures.push(new Error(`offline cache: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
        }
      }
    }

    throw new AggregateError(failures, `Could not open ${options.repository}. ${failures.map((error) => error.message).join(". ")}`);
  }

  /**
   * Best-effort pre-warm and pin of lightweight CVMFS metadata objects
   * (root catalog, `/containers` catalog, optional `commands.txt`) so a locally
   * saved `.simg` image can still be discovered and launched when CVMFS mirrors
   * are unreachable.
   */
  async warmOfflineMetadata(build?: string): Promise<void> {
    if (this.closed || !this.store.disk) return;
    const keysToPin = new Set<string>([objectKey(this.snapshot.rootCatalog, "C", 0)]);
    const pinCatalogFor = async (path: string) => {
      try {
        const resolved = await this.lookup(path);
        keysToPin.add(objectKey(resolved.hash, "C", 0));
      } catch {}
    };
    const warmAndPinFile = async (path: string) => {
      try {
        const resolved = await this.lookup(path);
        keysToPin.add(objectKey(resolved.hash, "C", 0));
        if (fileType(resolved.node.mode) !== "file") return;
        const compression = (resolved.node.flags >> 11) & 7;
        const chunked = (resolved.node.flags & CHUNKED) !== 0;
        const chunks = await this.catalog(resolved.hash, resolved.root, (db) => fileChunks(db, path, resolved.node));
        for (const chunk of chunks) {
          await this.store.get(path, chunk.hash, chunked ? "P" : "", compression);
          keysToPin.add(objectKey(chunk.hash, chunked ? "P" : "", compression));
        }
      } catch {}
    };
    await pinCatalogFor("/containers");
    await this.readdir("/containers").catch(() => {});
    await warmAndPinFile("/neurocommand/neurodesk/apps.json");
    if (build && arm64Build.test(build)) {
      await warmAndPinFile(`/containers/${build}/commands.txt`);
    }
    await this.store.disk.pin([...keysToPin]).catch(() => {});
  }

  private async catalog<T>(hash: string, root: string, query: (db: Database) => T): Promise<T> {
    if (this.closed) throw fsError("ESTALE", root || "/");
    let catalog = this.catalogs.get(hash);
    if (!catalog) {
      const bytes = await this.store.get(`Catalog · ${root || "/"}`, hash, "C");
      if (this.closed) throw fsError("ESTALE", root || "/");
      catalog = this.catalogs.get(hash);
      if (!catalog) {
        const db = new this.sqlite.Database(bytes);
        try {
          db.run("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
          if (rows(db, "SELECT value FROM properties WHERE key = 'schema'")[0]?.[0] !== "2.5" ||
            (rows(db, "SELECT value FROM properties WHERE key = 'root_prefix'")[0]?.[0] ?? "") !== root) {
            throw new Error(`Unexpected CVMFS catalog schema or mount path at ${root || "/"}`);
          }
        } catch (error) {
          db.close();
          throw error;
        }
        catalog = { db, bytes: bytes.length };
        this.catalogBytes += catalog.bytes;
      }
    }
    this.catalogs.delete(hash);
    this.catalogs.set(hash, catalog);
    for (const [oldHash, old] of this.catalogs) {
      if (this.catalogBytes <= CATALOG_LIMIT || oldHash === hash) break;
      old.db.close();
      this.catalogBytes -= old.bytes;
      this.catalogs.delete(oldHash);
    }
    return query(catalog.db);
  }

  private remember(path: string, entry: ResolvedEntry) {
    this.paths.set(path, entry);
    if (this.paths.size > 16_384) this.paths.delete(this.paths.keys().next().value!);
  }

  private async lookup(path: string): Promise<ResolvedEntry> {
    if (this.closed) throw fsError("ESTALE", path);
    const cached = this.paths.get(path);
    if (cached) return cached;
    if (path !== "/" && (!path.startsWith("/") || path.slice(1).split("/").some((part) => !part || part === "." || part === ".." || part.includes("\0")))) {
      throw fsError("EINVAL", path);
    }
    let hash = this.snapshot.rootCatalog;
    let root = "";
    let prefix = "";
    const parts = path === "/" ? [""] : path.slice(1).split("/");
    for (const [index, part] of parts.entries()) {
      prefix += `/${part}`;
      const parent = this.paths.get(prefix);
      if (parent) {
        if (index === parts.length - 1) return parent;
        if (fileType(parent.node.mode) !== "dir") throw fsError("ENOTDIR", prefix);
        ({ hash, root } = parent);
        continue;
      }
      const { node, nested } = await this.catalog(hash, root, (db) => {
        const row = rows(db, `SELECT ${ENTRY_COLUMNS} FROM catalog WHERE ${PATH_EQ}`, pathKey(prefix))[0];
        if (!row) throw fsError("ENOENT", prefix);
        const node = entry(row);
        if (node.flags & BIND_MOUNT) throw fsError("EOPNOTSUPP", prefix);
        const nested = node.flags & NESTED_MOUNT ? rows(db, "SELECT sha1 FROM nested_catalogs WHERE path = ?", [prefix])[0]?.[0] : undefined;
        return { node, nested };
      });
      if (node.flags & NESTED_MOUNT) {
        if (typeof nested !== "string") throw new Error(`Missing CVMFS nested catalog for ${prefix}`);
        hash = checkedHash(nested);
        root = prefix;
      }
      const resolved = { hash, root, node };
      this.remember(prefix, resolved);
      if (index === parts.length - 1) return resolved;
      if (fileType(node.mode) !== "dir") throw fsError("ENOTDIR", prefix);
    }
    throw fsError("ENOENT", path);
  }

  async getattr(path: string): Promise<FsAttr> {
    const { hash, node } = await this.lookup(path);
    const type = fileType(node.mode);
    if (!type) throw fsError("EOPNOTSUPP", path);
    return { type, mode: node.mode & 0o7777, size: type === "symlink" ? encoder.encode(node.link).length : node.size,
      uid: node.uid, gid: node.gid, nlink: node.links, mtimeMs: node.mtime * 1000, ino: inode(hash, node) };
  }

  async readdir(path: string): Promise<FsDirEntry[]> {
    const { hash, root, node } = await this.lookup(path);
    if (fileType(node.mode) !== "dir") throw fsError("ENOTDIR", path);
    return this.catalog(hash, root, (db) => {
      const files: FsDirEntry[] = [];
      for (const row of rows(db, `SELECT ${ENTRY_COLUMNS} FROM catalog WHERE ${PARENT_EQ}
        AND (flags & ?) = 0 AND name <> '' ORDER BY name`, [...pathKey(path), NESTED_ROOT | HIDDEN])) {
        const child = entry(row);
        const type = fileType(child.mode);
        if (type) files.push({ name: child.name, type, ino: inode(hash, child) });
      }
      return files;
    });
  }

  async readlink(path: string): Promise<string> {
    const { node } = await this.lookup(path);
    if (fileType(node.mode) !== "symlink") throw fsError("EINVAL", path);
    return node.link;
  }

  async open(path: string, flags: FsOpenFlags): Promise<FsFile> {
    if (flags.write || flags.truncate || flags.append) throw fsError("EROFS", path);
    const { hash, root, node } = await this.lookup(path);
    const type = fileType(node.mode);
    if (type === "dir") throw fsError("EISDIR", path);
    if (type === "symlink") throw fsError("ELOOP", path);
    const compression = (node.flags >> 11) & 7;
    const chunked = (node.flags & CHUNKED) !== 0;
    const chunks = await this.catalog(hash, root, db => fileChunks(db, path, node));
    let previousEnd = -1;
    let prefetched = -1;
    return { read: async (offset, length) => {
      if (this.closed) throw fsError("ESTALE", path);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) throw fsError("EINVAL", path);
      const count = Math.min(length, Math.max(0, node.size - offset));
      if (count > MAX_OBJECT_BYTES) throw fsError("EFBIG", path);
      const result = new Uint8Array(count);
      if (!count) return result;
      const end = offset + count;
      const first = chunks.findIndex(chunk => chunk.offset + chunk.size > offset);
      let next = first;
      while (next < chunks.length && chunks[next].offset < end) next++;
      await parallel(chunks.slice(first, next), async chunk => {
        const start = Math.max(offset, chunk.offset);
        const stop = Math.min(end, chunk.offset + chunk.size);
        const bytes = await this.store.get(path, chunk.hash, chunked ? "P" : "", compression, false, this.onDemandMiss);
        if (bytes.length !== chunk.size) throw fsError("EIO", path);
        result.set(bytes.subarray(start - chunk.offset, stop - chunk.offset), start - offset);
      });
      // Small sequential guest reads cannot themselves span a chunk boundary.
      // Warm the next chunk as the reader approaches it, without prefetching seeks.
      if (offset === previousEnd && next < chunks.length && next !== prefetched &&
          chunks[next].offset - end <= 128 * 1024 && this.speculativeReads < 2) {
        prefetched = next;
        this.speculativeReads++;
        void this.store.get(path, chunks[next].hash, "P", compression).catch(() => {}).finally(() => this.speculativeReads--);
      }
      previousEnd = end;
      return result;
    } };
  }

  close(): void {
    this.closed = true;
    for (const { db } of this.catalogs.values()) db.close();
    this.catalogs.clear();
    this.paths.clear();
    this.catalogBytes = 0;
    this.store.close();
  }
}
