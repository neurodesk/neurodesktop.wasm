import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ArchiveSource } from "./source.ts";
import { fileArchive, systemPartition, type RemoteArchive } from "./image.ts";

interface Record { url: string; etag: string; size: number; complete: boolean; enabled: boolean }
type Dir = FileSystemDirectoryHandle & { keys(): AsyncIterable<string> };

async function metadata(dir: FileSystemDirectoryHandle): Promise<Record | undefined> {
  try { return JSON.parse(await (await (await dir.getFileHandle("state.json")).getFile()).text()); }
  catch (e) { if (e instanceof DOMException && e.name === "NotFoundError") return; throw e; }
}
async function record(dir: FileSystemDirectoryHandle, data: Record) {
  const w = await (await dir.getFileHandle("state.json", { create: true })).createWritable();
  await w.write(JSON.stringify(data));
  await w.close();
}
export class ArchiveStorage {
  static async open() {
    const root = await navigator.storage.getDirectory();
    return new ArchiveStorage(await root.getDirectoryHandle("neurodesk-archives-v1", { create: true }) as Dir);
  }
  private readonly root: Dir;
  constructor(root: Dir) { this.root = root; }
  builds() { return this.root.keys(); }
  async info(build: string) {
    const dir = await this.root.getDirectoryHandle(build);
    const state = await metadata(dir);
    if (!state) return;
    const file = await (await dir.getFileHandle("image.simg")).getFile();
    if (!state.complete) return { state, file };
    if (file.size !== state.size) throw new Error("The saved archive is incomplete.");
    return { state, file };
  }
  async enable(build: string, enabled: boolean) {
    const dir = await this.root.getDirectoryHandle(build);
    const state = await metadata(dir);
    if (state?.complete) await record(dir, { ...state, enabled });
  }

  async save(build: string, source: ArchiveSource, signal: AbortSignal, progress: (n: number, total: number) => void,
      file?: File, pinned?: RemoteArchive) {
    const url = source.key;
    return navigator.locks.request("neurodesk-archive:" + build, { signal }, async () => {
      const dir = await this.root.getDirectoryHandle(build, { create: true });
      let state = await metadata(dir);
      const handle = await dir.getFileHandle("image.simg", { create: true });
      const existing = await handle.getFile();
      if (state?.complete && state.size === existing.size) {
        if (pinned && (state.url !== url || state.etag !== pinned.etag || pinned.size !== existing.size)) {
          throw new Error("A different copy is already saved. Switch to CVMFS to use the saved archive.");
        }
        return existing;
      }
      let offset = !file && state?.url === url && state.etag && existing.size < state.size ? existing.size : 0;
      let stream: ReadableStream<Uint8Array>;
      let size: number, etag: string;
      let digest: string | undefined;
      if (file) {
        await systemPartition(fileArchive(file));
        size = file.size; etag = ""; stream = file.stream();
      } else if (pinned) {
        size = pinned.size;
        etag = pinned.etag;
        digest = pinned.source.manifest?.digest;
        if (state?.etag !== etag || state.size !== size) offset = 0;
        stream = pinned.streamFrom(offset, signal);
      } else {
        const { response, manifest } = await source.fetch(offset ? `bytes=${offset}-` : undefined, signal);
        digest = manifest?.digest;
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "");
        etag = digest ?? response.headers.get("ETag") ?? "";
        size = Number(manifest?.size ?? range?.[3] ?? response.headers.get("Content-Length"));
        if (response.status === 200) offset = 0;
        if (!response.body || !Number.isSafeInteger(size) || size <= 0 ||
            !(response.status === 200 || (response.status === 206 && offset && ((range && Number(range[1]) === offset && Number(range[2]) === size - 1) || (manifest && !range)) && state?.size === size && state.etag === etag))) {
          await response.body?.cancel();
          if (offset && response.ok) await record(dir, { ...state!, etag: "" });
          throw new Error("The mirror returned an incomplete or changed archive. Retry or select another mirror.");
        }
        stream = response.body;
      }
      state = { url, etag: etag.startsWith("W/") ? "" : etag, size, complete: false, enabled: false };
      // Discard an obsolete prefix before advertising the new validator.
      // A tab closed between metadata and data writes must never mix versions.
      if (!offset && existing.size) {
        const truncate = await handle.createWritable();
        await truncate.close();
      }
      await record(dir, state);
      const writer = await handle.createWritable({ keepExistingData: Boolean(offset) });
      const reader = stream.getReader();
      const hash = digest ? sha256.create() : undefined;
      try {
        if (hash && offset) {
          const prefix = existing.stream().getReader();
          try { for (;;) { signal.throwIfAborted(); const r = await prefix.read(); if (r.done) break; hash.update(r.value); } }
          finally { prefix.releaseLock(); }
        }
        await writer.seek(offset);
        progress(offset, size);
        let sliceStart = performance.now();
        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (offset + value.byteLength > size) throw new Error("Archive exceeded its advertised length.");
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
        if (hash && "sha256:" + bytesToHex(hash.digest()) !== digest) throw new Error("The archive failed its SHA-256 check.");
        await writer.close();
      } catch (error) {
        await reader.cancel().catch(() => {});
        if (state.etag && !file) await writer.close().catch(() => {});
        else await writer.abort().catch(() => {});
        throw error;
      } finally { reader.releaseLock(); }
      const saved = await handle.getFile();
      await systemPartition(fileArchive(saved));
      await record(dir, { ...state, complete: true, enabled: false });
      return saved;
    });
  }
}
