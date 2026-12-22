import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isValidArchiveBuildId } from "../build-id.ts";
import type { ArchiveSource } from "./source.ts";
import { fileArchive, systemPartition, type RemoteArchive } from "./image.ts";

export { isValidArchiveBuildId };

export type SavedArchivePhase =
  | "complete"
  | "corrupt"
  | "unverified"
  | "partial-resumable"
  | "partial-restart";

export interface ArchiveRecord {
  url: string;
  resolvedUrl?: string;
  etag: string;
  size: number;
  complete: boolean;
  enabled: boolean;
}

export interface SavedArchiveEntry {
  build: string;
  complete: boolean;
  enabled: boolean;
  bytesOnDisk: number;
  expectedBytes: number;
  etag: string;
  url: string;
  corrupt: boolean;
  phase: SavedArchivePhase;
  error?: string;
}

export type RemoveArchiveResult =
  | { ok: true }
  | { ok: false; reason: "in-use" | "locks-unavailable" | "not-found" | "invalid-build"; error: string };

export interface SaveArchiveOptions {
  /** Atomically commit `enabled: true` inside the exclusive save lock (used by Desktop). */
  enableOnComplete?: boolean;
}

type Dir = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };

const LOCK_PREFIX = "neurodesk-archive:";

/** Whether Web Locks coordination is available in this environment (required for safe deletion). */
export function isArchiveLockSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
}

/**
 * Acquires a non-blocking shared Web Lock for reading/mounting a locally saved `.simg`.
 * Callers MUST acquire this lock BEFORE reading the OPFS `File` handle and hold it
 * until unmount or VM teardown so `remove()` cannot delete a file backing a live mount.
 * Awaiting `release()` waits until the Web Locks manager has fully released the lock.
 */
export async function acquireArchiveReadLock(
  build: string,
): Promise<{ ok: boolean; release?: () => Promise<void> }> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== "function") return { ok: true };
  return new Promise<{ ok: boolean; release?: () => Promise<void> }>((resolve) => {
    let settled = false;
    let releaseInner: (() => void) | undefined;
    const lockRequest = locks
      .request(LOCK_PREFIX + build, { mode: "shared", ifAvailable: true }, (lock) => {
        if (!lock) {
          if (!settled) {
            settled = true;
            resolve({ ok: false });
          }
          return;
        }
        return new Promise<void>((done) => {
          releaseInner = done;
          if (!settled) {
            settled = true;
            resolve({
              ok: true,
              release: () => {
                releaseInner?.();
                releaseInner = undefined;
                return lockRequest.then(() => {}, () => {});
              },
            });
          } else {
            done();
          }
        });
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          resolve({ ok: false });
        }
      });
  });
}

async function withExclusiveArchiveLock<T>(
  build: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks || typeof locks.request !== "function") {
    return { acquired: true, value: await fn() };
  }
  return locks.request(LOCK_PREFIX + build, { mode: "exclusive", ifAvailable: true }, async (lock) => {
    if (!lock) return { acquired: false as const };
    return { acquired: true as const, value: await fn() };
  });
}

async function metadata(dir: FileSystemDirectoryHandle): Promise<ArchiveRecord | undefined> {
  try {
    const raw = JSON.parse(await (await (await dir.getFileHandle("state.json")).getFile()).text());
    if (!raw || typeof raw !== "object") throw new Error("Corrupt archive metadata.");
    return raw as ArchiveRecord;
  } catch (e) {
    if (e instanceof DOMException && e.name === "NotFoundError") return;
    throw e;
  }
}

async function record(dir: FileSystemDirectoryHandle, data: ArchiveRecord, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const w = await (await dir.getFileHandle("state.json", { create: true })).createWritable();
  try {
    signal?.throwIfAborted();
    await w.write(JSON.stringify(data));
    signal?.throwIfAborted();
  } catch (err) {
    await w.abort().catch(() => {});
    throw err;
  }
  await w.close();
}

function isStrongEtagValue(etag: string | null | undefined): etag is string {
  if (!etag) return false;
  const trimmed = etag.trim();
  return trimmed.length > 0 && !trimmed.startsWith("W/") && !trimmed.startsWith("w/");
}

function classifySavedPhase(params: {
  complete: boolean;
  corrupt: boolean;
  bytesOnDisk: number;
  expectedBytes: number;
  etag: string;
  resolvedUrl?: string;
}): SavedArchivePhase {
  if (params.corrupt) return "corrupt";
  if (params.complete) return "complete";
  // Require either content-addressed SHA-256 proof or explicit resolvedUrl provenance;
  // legacy unindexed S3 records without resolvedUrl cannot distinguish primary vs alternate URLs.
  const hasProof =
    isStrongEtagValue(params.etag) &&
    (params.etag.startsWith("sha256:") || Boolean(params.resolvedUrl));
  if (hasProof && params.expectedBytes > 0) {
    if (params.bytesOnDisk === params.expectedBytes) return "unverified";
    if (params.bytesOnDisk > 0 && params.bytesOnDisk < params.expectedBytes) return "partial-resumable";
  }
  return "partial-restart";
}

class ArchiveIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveIntegrityError";
  }
}

function isQuotaError(err: unknown): boolean {
  return (
    (err instanceof DOMException && (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED")) ||
    (err instanceof Error && /quota/i.test(err.message))
  );
}

export class ArchiveStorage {
  static async open() {
    const root = await navigator.storage.getDirectory();
    return new ArchiveStorage((await root.getDirectoryHandle("neurodesk-archives-v1", { create: true })) as Dir);
  }
  private readonly root: Dir;
  constructor(root: Dir) {
    this.root = root;
  }
  builds() {
    return this.root.keys();
  }

  async info(build: string) {
    const dir = await this.root.getDirectoryHandle(build);
    const state = await metadata(dir);
    if (!state) return;
    const file = await (await dir.getFileHandle("image.simg")).getFile();
    if (!state.complete) return { state, file };
    if (file.size !== state.size) throw new Error("The saved archive is incomplete.");
    return { state, file };
  }

  /**
   * Lists every directory under `neurodesk-archives-v1`, isolating per-entry errors so a single
   * partial or corrupt entry never prevents inspecting or deleting other saved images.
   */
  async listSaved(): Promise<SavedArchiveEntry[]> {
    const entries: SavedArchiveEntry[] = [];
    for await (const build of this.root.keys()) {
      let bytesOnDisk = 0;
      let expectedBytes = 0;
      let etag = "";
      let url = "";
      try {
        const dir = await this.root.getDirectoryHandle(build);
        let state: ArchiveRecord | undefined;
        let stateErr: string | undefined;
        try {
          state = await metadata(dir);
        } catch (err) {
          stateErr = err instanceof Error ? err.message : String(err);
        }
        try {
          const fh = await dir.getFileHandle("image.simg");
          bytesOnDisk = (await fh.getFile()).size;
        } catch (err) {
          if (!(err instanceof DOMException && err.name === "NotFoundError")) {
            stateErr = stateErr ?? (err instanceof Error ? err.message : String(err));
          }
        }
        if (stateErr || !state) {
          entries.push({
            build,
            complete: false,
            enabled: false,
            bytesOnDisk,
            expectedBytes: state?.size ?? 0,
            etag: state?.etag ?? "",
            url: state?.url ?? "",
            corrupt: true,
            phase: "corrupt",
            error: stateErr ?? "Missing archive state.json metadata",
          });
          continue;
        }
        expectedBytes = Number.isFinite(state.size) ? state.size : 0;
        etag = typeof state.etag === "string" ? state.etag : "";
        url = typeof state.url === "string" ? state.url : "";
        const sizeMismatch = Boolean(state.complete) && bytesOnDisk !== expectedBytes;
        const complete = Boolean(state.complete) && !sizeMismatch;
        entries.push({
          build,
          complete,
          enabled: Boolean(state.enabled) && complete,
          bytesOnDisk,
          expectedBytes,
          etag,
          url,
          corrupt: sizeMismatch,
          phase: classifySavedPhase({
            complete,
            corrupt: sizeMismatch,
            bytesOnDisk,
            expectedBytes,
            etag,
            resolvedUrl: state.resolvedUrl,
          }),
          error: sizeMismatch
            ? `Size mismatch on disk (${bytesOnDisk.toLocaleString()} vs ${expectedBytes.toLocaleString()} bytes)`
            : undefined,
        });
      } catch (err) {
        entries.push({
          build,
          complete: false,
          enabled: false,
          bytesOnDisk,
          expectedBytes,
          etag,
          url,
          corrupt: true,
          phase: "corrupt",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    entries.sort((a, b) => a.build.localeCompare(b.build));
    return entries;
  }

  /**
   * Updates the Desktop auto-mount `enabled` flag under an exclusive non-blocking lock.
   * Throws if the archive is currently mounted or being saved.
   */
  async enable(build: string, enabled: boolean): Promise<boolean> {
    const res = await withExclusiveArchiveLock(build, async () => {
      const dir = await this.root.getDirectoryHandle(build);
      const state = await metadata(dir);
      if (state?.complete) {
        await record(dir, { ...state, enabled });
        return true;
      }
      return false;
    });
    if (!res.acquired) {
      throw new Error(`Archive ${build} is currently mounted or being updated.`);
    }
    return res.value;
  }

  /**
   * Deletes a saved or partial archive from OPFS under a non-blocking exclusive Web Lock.
   * Returns `{ ok: false, reason: "in-use" }` immediately if any tab (including this tab)
   * currently holds a shared mount lock or an in-flight save lock for `build`.
   */
  async remove(build: string): Promise<RemoveArchiveResult> {
    if (!build || /[/\\\0]/.test(build) || build === "." || build === "..") {
      return { ok: false, reason: "invalid-build", error: `Invalid build identifier: ${build}` };
    }
    if (!isArchiveLockSupported()) {
      return {
        ok: false,
        reason: "locks-unavailable",
        error: "Cannot safely delete saved archives because Web Locks are unavailable in this browser.",
      };
    }
    const locked = await withExclusiveArchiveLock(build, async () => {
      try {
        await this.root.removeEntry(build, { recursive: true });
        return { ok: true as const };
      } catch (err) {
        if (err instanceof DOMException && err.name === "NotFoundError") {
          return { ok: false as const, reason: "not-found" as const, error: `Archive ${build} was not found.` };
        }
        throw err;
      }
    });
    if (!locked.acquired) {
      return {
        ok: false,
        reason: "in-use",
        error: `Archive ${build} is currently in use (mounted by a running VM or being saved). Stop the runtime or cancel the download first.`,
      };
    }
    return locked.value;
  }

  private async adoptDownloaded(params: {
    dir: FileSystemDirectoryHandle;
    state: ArchiveRecord;
    existing: File;
    source: ArchiveSource;
    pinned?: RemoteArchive;
    url: string;
    signal: AbortSignal;
    progress: (n: number, total: number) => void;
    enableOnComplete: boolean;
  }): Promise<"adopted" | "invalid" | "not-applicable"> {
    const { dir, state, existing, source, pinned, url, signal, progress, enableOnComplete } = params;
    signal.throwIfAborted();

    let validator: { size: number; etag: string; digest?: string; resolvedUrl?: string } | undefined;
    // Unindexed S3 records require explicit `state.resolvedUrl` provenance (never fall back to
    // `state.url`, because pre-Wave-Z records stored the primary URL even for alternate-URL downloads).
    const stateResolvedUrl = state.resolvedUrl;
    if (pinned) {
      validator = {
        size: pinned.size,
        etag: pinned.etag,
        digest: pinned.source.manifest?.digest,
        resolvedUrl: pinned.resolvedUrl,
      };
    } else if (source.manifest) {
      validator = {
        size: source.manifest.size,
        etag: source.manifest.digest,
        digest: source.manifest.digest,
        resolvedUrl: source.key,
      };
    } else if (
      state.url === url &&
      isStrongEtagValue(state.etag) &&
      Boolean(stateResolvedUrl) &&
      state.size === existing.size
    ) {
      const lastByte = existing.size - 1;
      const probed = await source.fetch(`bytes=${lastByte}-${lastByte}`, signal);
      try {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(probed.response.headers.get("Content-Range") ?? "");
        const probeEtag = probed.response.headers.get("ETag");
        if (
          probed.response.status !== 206 ||
          !range ||
          Number(range[1]) !== lastByte ||
          Number(range[2]) !== lastByte ||
          Number(range[3]) !== existing.size ||
          !isStrongEtagValue(probeEtag) ||
          probed.resolvedUrl !== stateResolvedUrl
        ) {
          return "not-applicable";
        }
        validator = {
          size: existing.size,
          etag: probeEtag,
          resolvedUrl: probed.resolvedUrl,
        };
      } finally {
        await probed.response.body?.cancel().catch(() => {});
      }
    }

    if (!validator || !Number.isSafeInteger(validator.size) || validator.size <= 0) {
      return "not-applicable";
    }
    const ruleA = Boolean(validator.digest) && existing.size === validator.size;
    const ruleB =
      !validator.digest &&
      state.url === url &&
      Boolean(stateResolvedUrl) &&
      validator.resolvedUrl === stateResolvedUrl &&
      state.etag === validator.etag &&
      state.size === validator.size &&
      existing.size === validator.size;
    if (!ruleA && !ruleB) {
      return "not-applicable";
    }

    if (ruleA) {
      const hash = sha256.create();
      const reader = existing.stream().getReader();
      let hashed = 0;
      // Report incremental hashing progress (< total) so multi-GB Rule A verification
      // remains cancellable in the UI until the final SIF + metadata commit begins.
      progress(0, validator.size);
      try {
        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          hash.update(value);
          hashed += value.byteLength;
          if (hashed < validator.size) {
            progress(hashed, validator.size);
          }
        }
      } finally {
        reader.releaseLock();
      }
      if ("sha256:" + bytesToHex(hash.digest()) !== validator.digest) {
        return "invalid";
      }
    }
    signal.throwIfAborted();
    progress(validator.size, validator.size);
    try {
      await systemPartition(fileArchive(existing));
    } catch (err) {
      if (signal.aborted) throw err;
      return "invalid";
    }
    signal.throwIfAborted();
    await record(
      dir,
      {
        url,
        resolvedUrl: validator.resolvedUrl,
        etag: validator.etag,
        size: validator.size,
        complete: true,
        enabled: enableOnComplete,
      },
      signal,
    );
    return "adopted";
  }

  async save(
    build: string,
    source: ArchiveSource,
    signal: AbortSignal,
    progress: (n: number, total: number) => void,
    file?: File,
    pinned?: RemoteArchive,
    options?: SaveArchiveOptions,
  ) {
    if (!isValidArchiveBuildId(build)) {
      throw new Error(`Invalid arm64 container build ID: ${build}`);
    }
    const url = source.key;
    const enableOnComplete = Boolean(options?.enableOnComplete);

    // Best-effort durable storage request so multi-GB local images are less likely to be evicted.
    if (typeof navigator !== "undefined" && typeof navigator.storage?.persist === "function") {
      void navigator.storage.persist().catch(() => false);
    }

    const locked = await withExclusiveArchiveLock(build, async () => {
      signal.throwIfAborted();
      const dir = await this.root.getDirectoryHandle(build, { create: true });
      let state = await metadata(dir).catch(() => undefined);
      const handle = await dir.getFileHandle("image.simg", { create: true });
      const existing = await handle.getFile();
      if (state?.complete && state.size === existing.size) {
        if (
          pinned &&
          (state.url !== url ||
            state.etag !== pinned.etag ||
            pinned.size !== existing.size ||
            (!pinned.source.manifest &&
              (!state.resolvedUrl || state.resolvedUrl !== pinned.resolvedUrl)))
        ) {
          throw new Error("A different copy is already saved. Delete the saved copy or switch to CVMFS first.");
        }
        signal.throwIfAborted();
        if (enableOnComplete && !state.enabled) {
          await record(dir, { ...state, enabled: true }, signal);
        }
        progress(existing.size, existing.size);
        return existing;
      }

      if (!file && state && !state.complete && existing.size > 0) {
        const outcome = await this.adoptDownloaded({
          dir,
          state,
          existing,
          source,
          pinned,
          url,
          signal,
          progress,
          enableOnComplete,
        });
        if (outcome === "adopted") return existing;
        if (outcome === "invalid") {
          state = { ...state, etag: "", resolvedUrl: undefined };
          await record(dir, state);
          progress(0, state.size);
        }
      }

      const stateResolvedUrl = state?.resolvedUrl;
      let offset =
        !file &&
        state?.url === url &&
        isStrongEtagValue(state.etag) &&
        (state.etag.startsWith("sha256:") || Boolean(stateResolvedUrl)) &&
        existing.size < state.size
          ? existing.size
          : 0;
      let stream: ReadableStream<Uint8Array>;
      let size: number;
      let etag: string;
      let digest: string | undefined;
      let resolvedUrl: string | undefined;
      if (file) {
        await systemPartition(fileArchive(file));
        size = file.size;
        etag = "";
        stream = file.stream();
      } else if (pinned) {
        size = pinned.size;
        etag = pinned.etag;
        digest = pinned.source.manifest?.digest;
        resolvedUrl = pinned.resolvedUrl;
        if (state?.etag !== etag || state.size !== size || (!digest && stateResolvedUrl !== resolvedUrl)) {
          offset = 0;
        }
        stream = pinned.streamFrom(offset, signal);
      } else {
        const { response, manifest, resolvedUrl: fetchedUrl } = await source.fetch(
          offset ? `bytes=${offset}-` : undefined,
          signal,
        );
        digest = manifest?.digest;
        resolvedUrl = fetchedUrl;
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
        etag = digest ?? response.headers.get("ETag") ?? "";
        size = Number(manifest?.size ?? range?.[3] ?? response.headers.get("Content-Length"));
        if (response.status === 200) offset = 0;
        if (
          !response.body ||
          !Number.isSafeInteger(size) ||
          size <= 0 ||
          !(
            response.status === 200 ||
            (response.status === 206 &&
              offset &&
              ((range && Number(range[1]) === offset && Number(range[2]) === size - 1) || (manifest && !range)) &&
              state?.size === size &&
              state.etag === etag &&
              (Boolean(digest) || stateResolvedUrl === resolvedUrl))
          )
        ) {
          await response.body?.cancel();
          if (offset && response.ok && state) {
            await record(dir, { ...state, etag: "", resolvedUrl: undefined });
          }
          throw new Error("The mirror returned an incomplete or changed archive. Retry or select another mirror.");
        }
        stream = response.body;
      }

      // Pre-check remaining browser storage quota before writing multi-GB images.
      const neededBytes = Math.max(0, size - offset);
      if (neededBytes > 0 && typeof navigator !== "undefined" && typeof navigator.storage?.estimate === "function") {
        try {
          const est = await navigator.storage.estimate();
          if (typeof est.quota === "number" && typeof est.usage === "number") {
            const avail = Math.max(0, est.quota - est.usage);
            if (neededBytes > avail) {
              await stream.cancel().catch(() => {});
              throw new Error(
                `Not enough browser storage quota (${Math.round(avail / (1024 * 1024))} MB available, ${Math.round(neededBytes / (1024 * 1024))} MB needed). Clear caches or delete unused saved images first.`,
              );
            }
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("Not enough browser storage quota")) throw err;
        }
      }

      // Check cancellation BEFORE any destructive truncation or metadata overwrite so
      // cancelling during quota check never destroys a resumable existing prefix.
      if (signal.aborted) {
        await stream.cancel().catch(() => {});
        signal.throwIfAborted();
      }

      state = {
        url,
        resolvedUrl,
        etag: isStrongEtagValue(etag) ? etag : "",
        size,
        complete: false,
        enabled: false,
      };
      // Discard an obsolete prefix before advertising the new validator.
      // Re-check abort after opening the truncate writer so cancellation arriving while
      // `createWritable()` settles aborts the writer instead of truncating the existing partial.
      if (!offset && existing.size) {
        const truncate = await handle.createWritable();
        if (signal.aborted) {
          await truncate.abort().catch(() => {});
          await stream.cancel().catch(() => {});
          signal.throwIfAborted();
        }
        await truncate.close();
      }
      await record(dir, state);
      const writer = await handle.createWritable({ keepExistingData: Boolean(offset) });
      const reader = stream.getReader();
      const hash = digest ? sha256.create() : undefined;
      try {
        if (hash && offset) {
          const prefix = existing.stream().getReader();
          try {
            for (;;) {
              signal.throwIfAborted();
              const r = await prefix.read();
              if (r.done) break;
              hash.update(r.value);
            }
          } finally {
            prefix.releaseLock();
          }
        }
        await writer.seek(offset);
        progress(offset, size);
        let sliceStart = performance.now();
        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.byteLength > size) {
            throw new ArchiveIntegrityError("Archive exceeded its advertised length.");
          }
          await writer.write(value as Uint8Array<ArrayBuffer>);
          hash?.update(value);
          offset += value.byteLength;
          progress(offset, size);
          // Yield periodically so large archive saves & SHA-256 never block main-thread animation frames.
          if (performance.now() - sliceStart >= 10) {
            await new Promise<void>((r) => setTimeout(r, 0));
            sliceStart = performance.now();
          }
        }
        if (size !== offset) throw new Error("Incomplete archive download.");
        if (hash && "sha256:" + bytesToHex(hash.digest()) !== digest) {
          throw new ArchiveIntegrityError("The archive failed its SHA-256 check.");
        }
        await writer.close();
      } catch (error) {
        await reader.cancel().catch(() => {});
        if (error instanceof ArchiveIntegrityError) {
          await writer.abort().catch(() => {});
          await record(dir, { ...state, etag: "", resolvedUrl: undefined }).catch(() => {});
        } else if (state.etag && !file) {
          await writer.close().catch(() => {});
        } else {
          await writer.abort().catch(() => {});
        }
        if (isQuotaError(error)) {
          throw new Error(
            "Browser storage quota exceeded while saving archive. Clear caches or delete unused saved images, then resume.",
          );
        }
        throw error;
      } finally {
        reader.releaseLock();
      }
      signal.throwIfAborted();
      const saved = await handle.getFile();
      signal.throwIfAborted();
      try {
        await systemPartition(fileArchive(saved));
      } catch (err) {
        if (!signal.aborted) {
          await record(dir, { ...state, etag: "", resolvedUrl: undefined }).catch(() => {});
        }
        throw err;
      }
      signal.throwIfAborted();
      // Commit completion and enablement atomically before releasing the exclusive lock.
      await record(dir, { ...state, complete: true, enabled: enableOnComplete }, signal);
      return saved;
    });

    if (!locked.acquired) {
      throw new Error(
        `Archive ${build} is currently mounted or being saved in another operation. Stop the container runtime first.`,
      );
    }
    return locked.value;
  }
}
