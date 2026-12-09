import { deferred, type Deferred } from "./deferred.ts";

export type MemOpfsOp = "getFile" | "createWritable" | "write" | "close" | "abort" | "removeEntry";

interface GateHook {
  entered: Deferred<void>;
  release: Deferred<void>;
  remaining: number;
}

/**
 * In-memory OPFS `FileSystemDirectoryHandle` / `FileSystemFileHandle` simulator
 * with real `createWritable()` semantics (`keepExistingData`, atomic commit on `close()`,
 * discard on `abort()`), recursive `removeEntry`, `keys()` / `entries()`, plus `gate()`
 * and `failNext()` fault-injection hooks for deterministic async testing.
 */
export class MemDir {
  readonly kind = "directory" as const;
  readonly name: string;
  private readonly dirs = new Map<string, MemDir>();
  private readonly files = new Map<string, Uint8Array>();
  private readonly gates = new Map<string, GateHook[]>();
  private readonly failures = new Map<string, Error[]>();
  readonly stats = {
    writerOpens: new Map<string, number>(),
    writerAborts: new Map<string, number>(),
    writerCloses: new Map<string, number>(),
  };

  constructor(name = "root") {
    this.name = name;
  }

  private hookKey(name: string, op: MemOpfsOp): string {
    return `${name}::${op}`;
  }

  /** Pauses the N-th (default 1st) matching operation until `release()` is called. */
  gate(name: string, op: MemOpfsOp, onCall = 1): { entered: Promise<void>; release: () => void } {
    const key = this.hookKey(name, op);
    const list = this.gates.get(key) ?? [];
    const hook: GateHook = { entered: deferred<void>(), release: deferred<void>(), remaining: Math.max(1, onCall) };
    list.push(hook);
    this.gates.set(key, list);
    return {
      entered: hook.entered.promise,
      release: () => hook.release.resolve(),
    };
  }

  /** Fails the next matching operation with `error`. */
  failNext(name: string, op: MemOpfsOp, error: Error): void {
    const key = this.hookKey(name, op);
    const list = this.failures.get(key) ?? [];
    list.push(error);
    this.failures.set(key, list);
  }

  private async runHooks(name: string, op: MemOpfsOp): Promise<void> {
    const key = this.hookKey(name, op);
    const failList = this.failures.get(key);
    if (failList && failList.length > 0) {
      const err = failList.shift()!;
      throw err;
    }
    const gateList = this.gates.get(key);
    if (gateList && gateList.length > 0) {
      const hook = gateList[0]!;
      hook.remaining--;
      if (hook.remaining <= 0) {
        gateList.shift();
        hook.entered.resolve();
        await hook.release.promise;
      }
    }
  }

  seedFile(name: string, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.files.set(name, bytes);
  }

  readRaw(name: string): Uint8Array | undefined {
    return this.files.get(name)?.slice();
  }

  readText(name: string): string | undefined {
    const raw = this.files.get(name);
    return raw ? new TextDecoder().decode(raw) : undefined;
  }

  getSubdir(name: string): MemDir | undefined {
    return this.dirs.get(name);
  }

  hasEntry(name: string): boolean {
    return this.files.has(name) || this.dirs.has(name);
  }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<MemDir> {
    if (this.files.has(name)) {
      throw new DOMException(`TypeMismatch: "${name}" is a file`, "TypeMismatchError");
    }
    let sub = this.dirs.get(name);
    if (!sub) {
      if (!opts?.create) {
        throw new DOMException(`NotFound: "${name}"`, "NotFoundError");
      }
      sub = new MemDir(name);
      this.dirs.set(name, sub);
    }
    return sub;
  }

  async getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemFileHandle> {
    if (this.dirs.has(name)) {
      throw new DOMException(`TypeMismatch: "${name}" is a directory`, "TypeMismatchError");
    }
    if (!this.files.has(name)) {
      if (!opts?.create) {
        throw new DOMException(`NotFound: "${name}"`, "NotFoundError");
      }
      this.files.set(name, new Uint8Array());
    }
    const dir = this;
    const handle = {
      kind: "file" as const,
      name,
      async getFile(): Promise<File> {
        await dir.runHooks(name, "getFile");
        const bytes = dir.files.get(name);
        if (!bytes) throw new DOMException(`NotFound: "${name}"`, "NotFoundError");
        return new File([bytes.slice()], name);
      },
      async createWritable(options?: { keepExistingData?: boolean }) {
        await dir.runHooks(name, "createWritable");
        dir.stats.writerOpens.set(name, (dir.stats.writerOpens.get(name) ?? 0) + 1);
        let buf = options?.keepExistingData ? (dir.files.get(name) ?? new Uint8Array()).slice() : new Uint8Array();
        let pos = 0;
        let closed = false;
        return {
          async seek(offset: number) {
            if (closed) throw new Error("Writable stream is closed");
            pos = Math.max(0, offset);
          },
          async truncate(size: number) {
            if (closed) throw new Error("Writable stream is closed");
            const next = new Uint8Array(Math.max(0, size));
            next.set(buf.subarray(0, Math.min(buf.byteLength, next.byteLength)));
            buf = next;
            if (pos > buf.byteLength) pos = buf.byteLength;
          },
          async write(data: Uint8Array | ArrayBuffer | Blob | string | { type?: string; position?: number; data?: unknown }) {
            if (closed) throw new Error("Writable stream is closed");
            await dir.runHooks(name, "write");
            let payload: unknown = data;
            if (payload && typeof payload === "object" && "type" in payload) {
              const cmd = payload as { type?: string; position?: number; size?: number; data?: unknown };
              if (cmd.type === "seek" && typeof cmd.position === "number") {
                pos = cmd.position;
                return;
              }
              if (cmd.type === "truncate" && typeof cmd.size === "number") {
                const next = new Uint8Array(Math.max(0, cmd.size));
                next.set(buf.subarray(0, Math.min(buf.byteLength, next.byteLength)));
                buf = next;
                return;
              }
              if (cmd.type === "write") {
                if (typeof cmd.position === "number") pos = cmd.position;
                payload = cmd.data;
              }
            }
            let chunk: Uint8Array;
            if (typeof payload === "string") {
              chunk = new TextEncoder().encode(payload);
            } else if (payload instanceof Uint8Array) {
              chunk = payload;
            } else if (payload instanceof ArrayBuffer) {
              chunk = new Uint8Array(payload);
            } else if (payload instanceof Blob) {
              chunk = new Uint8Array(await payload.arrayBuffer());
            } else if (ArrayBuffer.isView(payload)) {
              chunk = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
            } else {
              throw new TypeError("Unsupported write payload");
            }
            const next = new Uint8Array(Math.max(buf.byteLength, pos + chunk.byteLength));
            next.set(buf);
            next.set(chunk, pos);
            buf = next;
            pos += chunk.byteLength;
          },
          async close() {
            if (closed) return;
            await dir.runHooks(name, "close");
            closed = true;
            dir.files.set(name, buf);
            dir.stats.writerCloses.set(name, (dir.stats.writerCloses.get(name) ?? 0) + 1);
          },
          async abort() {
            if (closed) return;
            await dir.runHooks(name, "abort");
            closed = true;
            dir.stats.writerAborts.set(name, (dir.stats.writerAborts.get(name) ?? 0) + 1);
          },
        };
      },
      async isSameEntry(other: unknown): Promise<boolean> {
        return other === handle;
      },
    };
    return handle as unknown as FileSystemFileHandle;
  }

  async removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void> {
    await this.runHooks(name, "removeEntry");
    if (this.files.has(name)) {
      this.files.delete(name);
      return;
    }
    const sub = this.dirs.get(name);
    if (sub) {
      if (!opts?.recursive && (sub.files.size > 0 || sub.dirs.size > 0)) {
        throw new DOMException(`Directory "${name}" is not empty`, "InvalidModificationError");
      }
      this.dirs.delete(name);
      return;
    }
    throw new DOMException(`NotFound: "${name}"`, "NotFoundError");
  }

  async *keys(): AsyncIterableIterator<string> {
    for (const k of [...this.dirs.keys(), ...this.files.keys()]) {
      yield k;
    }
  }

  async *entries(): AsyncIterableIterator<[string, FileSystemFileHandle | MemDir]> {
    for (const [k, d] of this.dirs.entries()) {
      yield [k, d];
    }
    for (const k of this.files.keys()) {
      yield [k, await this.getFileHandle(k)];
    }
  }

  async *values(): AsyncIterableIterator<FileSystemFileHandle | MemDir> {
    for await (const [, v] of this.entries()) {
      yield v;
    }
  }

  async isSameEntry(other: unknown): Promise<boolean> {
    return other === this;
  }

  asDirectoryHandle(): FileSystemDirectoryHandle & { keys(): AsyncIterable<string> } {
    return this as unknown as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };
  }
}

/** Builds a minimal valid arm64 Apptainer SIF image (1120 bytes) with a SquashFS v4 system partition. */
export function makeMinimalArm64Sif(extraTailBytes = 0): Uint8Array<ArrayBuffer> {
  const start = 128;
  const data = 1024;
  const sqSize = 96 + Math.max(0, extraTailBytes);
  const buf = new Uint8Array(data + sqSize);
  const view = new DataView(buf.buffer);
  const magic = new TextEncoder().encode("SIF_MAGIC\x0001\x0004\x00");
  buf.set(magic, 32);
  view.setBigUint64(88, 1n, true);
  view.setBigUint64(96, BigInt(start), true);
  view.setBigUint64(112, BigInt(data), true);
  view.setBigUint64(120, BigInt(sqSize), true);

  view.setUint32(start, 0x4004, true); // DataPartition
  buf[start + 4] = 1; // used
  view.setBigUint64(start + 17, BigInt(data), true);
  view.setBigUint64(start + 25, BigInt(sqSize), true);
  view.setUint32(start + 201, 1, true); // SquashFS
  view.setUint32(start + 205, 2, true); // System partition
  buf.set(new TextEncoder().encode("04\0"), start + 209); // arm64

  view.setUint32(data, 0x73717368, true); // hsqs
  view.setUint16(data + 28, 4, true); // v4
  view.setBigUint64(data + 40, BigInt(sqSize), true);
  return buf;
}
