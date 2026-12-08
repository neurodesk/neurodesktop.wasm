import type { Fs, KernelHandle } from "unkernel";
import { fileArchive, RemoteArchive, systemPartition, type Archive } from "../archives/image.ts";
import type { Mirror } from "../archives/mirrors.ts";
import { ArchiveSource, hasIndexedArchive, loadArchiveIndex } from "../archives/source.ts";
import { acquireArchiveReadLock, ArchiveStorage } from "../archives/storage.ts";
import { arm64Build } from "../cvmfs/filesystem.ts";

const ARCHIVE_9P_DIR = "/mnt/neurodesk-archives";
const SQUASHFS_BASE = "/run/archives";
const PROBE_TIMEOUT_MS = 8_000;
const FAILURE_COOLDOWN_MS = 5 * 60_000;

export type ResolvedArchiveSource = "local" | "stream";

export interface MountedArchive {
  lowerdir: string;
  source: ResolvedArchiveSource;
}

type LockReleaser = () => Promise<void> | void;

interface MountedRecord {
  fileName: string;
  mountPoint: string;
  source: ResolvedArchiveSource;
  releaseLock?: LockReleaser;
}

const missing = () => Object.assign(new Error("Archive file unavailable"), { code: "ENOENT" });

/**
 * Wraps a Web Locks release callback so it runs at most once and catches both
 * synchronous throws and asynchronous rejections without producing unhandled
 * rejections or double-releases.
 */
function makeOnceSafeRelease(rel: LockReleaser): () => Promise<void> {
  let released = false;
  return () => {
    if (released) return Promise.resolve();
    released = true;
    return Promise.resolve().then(() => rel()).catch(() => {});
  };
}

function safeRelease(rel?: LockReleaser): Promise<void> {
  if (!rel) return Promise.resolve();
  return Promise.resolve().then(() => rel()).catch(() => {});
}

/**
 * Lightweight `.simg` SquashFS archive mounter for `ContainerRuntime`.
 *
 * Design invariants:
 * - Mounts SquashFS at `/run/archives/<build>`, outside `/run/containers/<build>` so
 *   overlay tmpfs preparation never hides the lower mount.
 * - Serializes loop-mount allocation across builds to prevent BusyBox loop races.
 * - Prepare-time fallback only: any error/timeout during source acquisition or mount
 *   cleanly unmounts, removes the 9P backing entry, and returns `undefined` so
 *   `ContainerRuntime` falls back to CVMFS.
 * - Aborts all in-flight remote window fetches and releases shared locks on `close()`.
 */
export class RuntimeArchives {
  private readonly vm: KernelHandle;
  private readonly fetcher: typeof fetch;
  private readonly lifetime = new AbortController();
  private readonly files = new Map<string, Archive>();
  private readonly mounted = new Map<string, MountedRecord>();
  private readonly cooldownUntil = new Map<string, number>();
  private storagePromise?: Promise<ArchiveStorage | undefined>;
  private fsMounted?: Promise<void>;
  private mountChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(vm: KernelHandle, fetcher: typeof fetch = fetch) {
    this.vm = vm;
    this.fetcher = fetcher;
  }

  private getStorage(): Promise<ArchiveStorage | undefined> {
    if (!this.storagePromise) {
      if (typeof navigator === "undefined" || typeof navigator.storage?.getDirectory !== "function") {
        this.storagePromise = Promise.resolve(undefined);
      } else {
        this.storagePromise = ArchiveStorage.open().catch(() => undefined);
      }
    }
    return this.storagePromise;
  }

  private create9pFs(): Fs {
    const get = (path: string) => {
      const arch = this.files.get(path);
      if (!arch) throw missing();
      return arch;
    };
    return {
      getattr: async (path) =>
        path === "/"
          ? { type: "dir", mode: 0o555 }
          : { type: "file", mode: 0o444, size: get(path).size },
      readdir: async (path) => {
        if (path !== "/") throw missing();
        return [...this.files.keys()].map((p) => ({ type: "file", name: p.slice(1) }));
      },
      open: async (path) => {
        const arch = get(path);
        return { read: (offset, length) => arch.read(offset, length) };
      },
    };
  }

  private async ensure9pMount(): Promise<void> {
    if (!this.fsMounted) {
      this.fsMounted = this.vm
        .mount(ARCHIVE_9P_DIR, this.create9pFs(), { readOnly: true, timeout: 30_000 })
        .then(() => {})
        .catch((err) => {
          this.fsMounted = undefined;
          throw err;
        });
    }
    return this.fsMounted;
  }

  private async openArchive(build: string, allowRemoteStream: boolean): Promise<{
    archive: Archive;
    source: ResolvedArchiveSource;
    releaseLock?: () => Promise<void> | void;
  } | undefined> {
    // 1. Prefer any locally saved, complete `.simg` in OPFS (used under both `cvmfs` and `auto` policies).
    const storage = await this.getStorage();
    if (storage && !this.closed) {
      let releaseLock: (() => Promise<void>) | undefined;
      try {
        const lock = await acquireArchiveReadLock(build);
        if (lock.ok) {
          releaseLock = lock.release ? makeOnceSafeRelease(lock.release) : undefined;
          const info = await storage.info(build);
          if (info && info.state.complete) {
            return { archive: fileArchive(info.file), source: "local", releaseLock };
          }
          await safeRelease(releaseLock);
        }
      } catch {
        await safeRelease(releaseLock);
      }
    }

    if (this.closed || !allowRemoteStream) return undefined;
    const until = this.cooldownUntil.get(build) ?? 0;
    if (Date.now() < until) return undefined;

    // 2. Try Indexed (verified) mirror first if configured, then S3 mirror with bounded probe timeout.
    await loadArchiveIndex(this.fetcher).catch(() => {});
    const mirrors: Mirror[] = hasIndexedArchive(build) ? ["Indexed", "S3"] : ["S3"];
    for (const mirror of mirrors) {
      if (this.closed) return undefined;
      try {
        const probeSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
        const src = new ArchiveSource(build, mirror, this.fetcher);
        const remote = await RemoteArchive.open(src, probeSignal, this.lifetime.signal);
        this.cooldownUntil.delete(build);
        return { archive: remote, source: "stream" };
      } catch {
        // Try next mirror or fall back to CVMFS.
      }
    }

    this.cooldownUntil.set(build, Date.now() + FAILURE_COOLDOWN_MS);
    return undefined;
  }

  /**
   * Attempts to mount `build`'s `.simg` SquashFS partition at `/run/archives/<build>`.
   * Always checks locally saved OPFS archives first; only streams remotely when `allowRemoteStream` is true.
   * Returns `undefined` on any error/timeout so `ContainerRuntime` can cleanly fall back to CVMFS.
   */
  async mount(build: string, options?: { allowRemoteStream?: boolean }): Promise<MountedArchive | undefined> {
    if (this.closed || !arm64Build.test(build)) return undefined;
    const existing = this.mounted.get(build);
    if (existing) {
      return { lowerdir: existing.mountPoint, source: existing.source };
    }

    const allowRemoteStream = options?.allowRemoteStream ?? true;
    const opened = await this.openArchive(build, allowRemoteStream);
    if (!opened || this.closed) {
      await safeRelease(opened?.releaseLock);
      return undefined;
    }

    let part: { offset: number; size: number };
    try {
      part = await systemPartition(opened.archive);
    } catch {
      await safeRelease(opened.releaseLock);
      this.cooldownUntil.set(build, Date.now() + FAILURE_COOLDOWN_MS);
      return undefined;
    }

    // Serialize loop mount allocation across builds to prevent BusyBox loop-control races.
    let result: MountedArchive | undefined;
    const step = this.mountChain.then(async () => {
      if (this.closed) {
        await safeRelease(opened.releaseLock);
        return;
      }
      const already = this.mounted.get(build);
      if (already) {
        await safeRelease(opened.releaseLock);
        result = { lowerdir: already.mountPoint, source: already.source };
        return;
      }

      let fileName: string | undefined;
      const mountPoint = `${SQUASHFS_BASE}/${build}`;
      let lockHandled = false;
      try {
        await this.ensure9pMount();
        if (this.closed) return;
        const id = typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        fileName = `/${id}.simg`;
        this.files.set(fileName, opened.archive);

        const res = await this.vm.exec(
          "/bin/sh",
          [
            "-ec",
            `
              opts=$1 src=$2 dst=$3
              mkdir -p -- "$dst"
              mount -t squashfs -o "$opts" -- "$src" "$dst"
              if [ ! -x "$dst/.singularity.d/actions/exec" ]; then
                umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true
                exit 1
              fi
            `,
            "neurodesk-archive",
            `ro,nodev,nosuid,loop,offset=${part.offset},sizelimit=${part.size}`,
            ARCHIVE_9P_DIR + fileName,
            mountPoint,
          ],
          { timeout: 30_000 },
        );
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim() || `SquashFS mount exited ${res.exitCode}`);
        }
        if (this.closed) {
          throw new Error("Archive runtime closed during mount.");
        }
        this.mounted.set(build, {
          fileName,
          mountPoint,
          source: opened.source,
          releaseLock: opened.releaseLock,
        });
        lockHandled = true;
        result = { lowerdir: mountPoint, source: opened.source };
      } catch {
        this.cooldownUntil.set(build, Date.now() + FAILURE_COOLDOWN_MS);
        const unmounted = fileName ? await this.ensureUnmounted(mountPoint) : true;
        if (unmounted) {
          if (fileName) this.files.delete(fileName);
          await safeRelease(opened.releaseLock);
          lockHandled = true;
        } else {
          // Mount is still live in the guest; keep its 9P backing entry and any shared lock until close().
          if (opened.releaseLock) this.retainedLocks.push(opened.releaseLock);
          lockHandled = true;
        }
      } finally {
        if (!lockHandled) {
          if (fileName) this.files.delete(fileName);
          await safeRelease(opened.releaseLock);
        }
      }
    });
    this.mountChain = step.catch(() => {});
    await step.catch(() => {});
    return result;
  }

  private readonly retainedLocks: (() => Promise<void> | void)[] = [];

  private async ensureUnmounted(mountPoint: string): Promise<boolean> {
    if (this.closed) return true;
    try {
      const res = await this.vm.exec(
        "/bin/sh",
        [
          "-c",
          `
            dst=$1
            if grep -Fq " $dst " /proc/mounts 2>/dev/null; then
              umount "$dst" 2>/dev/null || umount -l "$dst" 2>/dev/null || true
            fi
            ! grep -Fq " $dst " /proc/mounts 2>/dev/null
          `,
          "neurodesk-archive-umount",
          mountPoint,
        ],
        { timeout: 15_000 },
      );
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Releases a mounted archive (used if overlay preparation fails before the root is exposed). */
  async release(build: string): Promise<void> {
    const rec = this.mounted.get(build);
    if (!rec) return;
    this.mounted.delete(build);
    const unmounted = await this.ensureUnmounted(rec.mountPoint);
    if (unmounted) {
      this.files.delete(rec.fileName);
      await safeRelease(rec.releaseLock);
    } else if (rec.releaseLock) {
      // Keep the 9P backing file and shared lock alive while the kernel mount persists.
      this.retainedLocks.push(rec.releaseLock);
    }
  }

  close(): void {
    this.closed = true;
    this.lifetime.abort();
    for (const rec of this.mounted.values()) {
      void safeRelease(rec.releaseLock);
    }
    this.mounted.clear();
    for (const rel of this.retainedLocks.splice(0)) {
      void safeRelease(rel);
    }
    this.files.clear();
  }
}
