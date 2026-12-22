import { bytesToHex } from "@noble/hashes/utils.js";
import { activeArch, isLinuxEmu } from "../engine.ts";
import { trackDownload, type CvmfsActivity } from "../cvmfs/activity.ts";
import { ArchiveSource, WINDOW } from "./source.ts";
import { ArchiveRanges } from "./ranges.ts";
import { readBytes } from "../cvmfs/objects.ts";

import type { SifWorkerDescriptor } from "../linuxemu/io.worker.ts";

export interface Archive {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  workerDescriptor?(): SifWorkerDescriptor;
}

export const MIRROR_WINDOW = 128 * 1024;
export const LINUXEMU_MIRROR_WINDOW = 256 * 1024;

export function fileArchive(file: Blob): Archive {
  return {
    size: file.size,
    read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
    workerDescriptor: () => ({ kind: "blob", blob: file, size: file.size }),
  };
}

export async function systemPartition(image: Archive, arch: "arm64" | "x86_64" = activeArch()) {
  const sifArch = arch === "x86_64" ? "02\0" : "04\0";
  const head = await image.read(0, 128);
  const text = new TextDecoder();
  if (head.length !== 128 || text.decode(head.subarray(32, 48)) !== `SIF_MAGIC\x0001\x00${sifArch}`) {
    throw new Error(`Expected an ${arch} Apptainer SIF image.`);
  }
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const count = Number(view.getBigUint64(88, true));
  const start = Number(view.getBigUint64(96, true));
  const data = Number(view.getBigUint64(112, true));
  const dataSize = Number(view.getBigUint64(120, true));
  const stride = 585;
  if (!count || count > 4096 || start < 128 || start + count * stride > data || data + dataSize > image.size) {
    throw new Error("Invalid or truncated SIF descriptor table.");
  }
  const table = await image.read(start, count * stride);
  const descriptors = new DataView(table.buffer, table.byteOffset, table.byteLength);
  for (let pos = 0; pos < table.byteLength; pos += stride) {
    if (!table[pos + 4] || descriptors.getUint32(pos, true) !== 0x4004 ||
        descriptors.getUint32(pos + 201, true) !== 1 || descriptors.getUint32(pos + 205, true) !== 2 ||
        text.decode(table.subarray(pos + 209, pos + 212)) !== sifArch) continue;
    const offset = Number(descriptors.getBigUint64(pos + 17, true));
    const size = Number(descriptors.getBigUint64(pos + 25, true));
    if (offset < data || size < 96 || offset + size > image.size) break;
    const superblock = await image.read(offset, 96);
    const sb = new DataView(superblock.buffer, superblock.byteOffset, superblock.byteLength);
    if (sb.getUint32(0, true) !== 0x73717368 || sb.getUint16(28, true) !== 4 || sb.getBigUint64(40, true) > BigInt(size)) break;
    return { offset, size };
  }
  throw new Error(`Missing or invalid ${arch} SquashFS system partition.`);
}

async function windowFrom(source: ArchiveSource, start: number, length: number, signal?: AbortSignal, activity?: CvmfsActivity) {
  const name = decodeURIComponent(source.key.split("/").pop() || "archive.simg");
  const label = `simg/${name}`;
  return trackDownload(activity, label, async (receive) => {
    const deadline = AbortSignal.timeout(60_000);
    const { response: result, manifest } = await source.fetch(`bytes=${start}-${start + length - 1}`, signal ? AbortSignal.any([signal, deadline]) : deadline);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(result.headers.get("Content-Range") ?? "");
    const etag = manifest?.digest ?? result.headers.get("ETag");
    const size = Number(manifest?.size ?? range?.[3]);
    const end = Math.min(start + length, size) - 1;
    if (result.status !== 206 || !result.body || (!range && !manifest) || !etag || etag.startsWith("W/") ||
        !Number.isSafeInteger(size) || size <= start || (range && (Number(range[1]) !== start || Number(range[2]) !== end || Number(range[3]) !== size))) {
      await result.body?.cancel();
      throw new Error("The archive mirror must support byte ranges and expose Content-Range and a strong ETag.");
    }
    const bytes = await readBytes(result.body, end - start + 1, receive);
    if (bytes.length !== end - start + 1) throw new Error("Truncated archive range.");
    if (manifest && bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))) !== manifest.blocks[start / WINDOW]) {
      throw new Error("Archive range failed its published SHA-256 check.");
    }
    return { bytes, size, etag };
  });
}

/** A loop-device backing file. Nearby kernel reads share one compressed window. */
export class RemoteArchive implements Archive {
  private readonly pending = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();
  private readonly windows = new Map<number, Uint8Array<ArrayBuffer>>();
  readonly size: number;
  readonly etag: string;
  readonly source: ArchiveSource;
  readonly ranges: ArchiveRanges;
  private readonly windowSize: number;
  private readonly activity?: CvmfsActivity;

  private constructor(source: ArchiveSource, first: Awaited<ReturnType<typeof windowFrom>>, windowSize: number, activity?: CvmfsActivity) {
    this.source = source;
    this.size = first.size;
    this.etag = first.etag;
    this.windowSize = windowSize;
    this.activity = activity;
    // Different window sizes must not overwrite each other's saved ranges.
    const layout = windowSize === WINDOW ? "" : "/" + windowSize;
    this.ranges = new ArchiveRanges(source.key, this.etag + "/" + this.size + layout);
    this.windows.set(0, first.bytes);
  }

  static async open(source: ArchiveSource, signal: AbortSignal, activity?: CvmfsActivity) {
    // Indexed archives are verified against their published 4 MiB hashes.
    // Smaller windows cut overfetch for sparse reads from a direct mirror.
    const windowSize = source.manifest ? WINDOW : (isLinuxEmu() ? LINUXEMU_MIRROR_WINDOW : MIRROR_WINDOW);
    const first = await windowFrom(source, 0, windowSize, signal, activity);
    const archive = new RemoteArchive(source, first, windowSize, activity);
    void archive.ranges.write(0, first.bytes);
    return archive;
  }

  workerDescriptor(): SifWorkerDescriptor {
    const layout = this.windowSize === WINDOW ? "" : "/" + this.windowSize;
    const name = decodeURIComponent(this.source.key.split("/").pop() || "archive.simg");
    const win0 = this.windows.get(0);
    const { resolved, alternate } = ArchiveSource.urls(this.source);
    return {
      kind: "remote",
      key: this.source.key,
      resolved,
      alternate,
      size: this.size,
      etag: this.etag,
      windowSize: this.windowSize,
      manifestBlocks: this.source.manifest?.blocks,
      cacheVersion: this.etag + "/" + this.size + layout,
      label: `simg/${name}`,
      initialWindow0: win0 ? win0.slice() : undefined,
    };
  }

  private async window(start: number) {
    const cached = this.windows.get(start);
    if (cached) {
      this.windows.delete(start);
      this.windows.set(start, cached);
      return cached;
    }
    let fetching = this.pending.get(start);
    if (!fetching) {
      fetching = (async () => {
        const length = Math.min(this.windowSize, this.size - start);
        let bytes = await this.ranges.read(start, length);
        if (!bytes) {
          const result = await windowFrom(this.source, start, this.windowSize, undefined, this.activity);
          if (result.size !== this.size || result.etag !== this.etag) throw new Error("Archive changed on the mirror. Reopen the image.");
          bytes = result.bytes;
          void this.ranges.write(start, bytes);
        }
        this.windows.set(start, bytes);
        if (this.windows.size * this.windowSize > 6 * WINDOW) this.windows.delete(this.windows.keys().next().value!);
        return bytes;
      })().finally(() => this.pending.delete(start));
      this.pending.set(start, fetching);
    }
    return fetching;
  }

  // Snapshot resident windows before a bulk save. One streamed request fills each
  // contiguous gap. Large images never need to fit in browser memory.
  streamFrom(offset: number, signal: AbortSignal): ReadableStream<Uint8Array> {
    const retained = new Map(this.windows);
    const { source, size, etag, ranges, windowSize } = this;
    async function* remaining() {
      let position = offset;
      const stored = (await ranges.offsets()).filter(n => Number.isSafeInteger(n) && n >= 0 && n < size && n % windowSize === 0);
      const boundaries = new Set([...retained.keys(), ...stored, size]);
      for (const boundary of [...boundaries].sort((a, b) => a - b)) {
        signal.throwIfAborted();
        const length = Math.min(windowSize, size - boundary);
        if (boundary < size && boundary + length <= position) continue;
        const bytes = retained.get(boundary) ?? (length && await ranges.read(boundary, length));
        if (boundary !== size && !bytes) continue;

        if (position < boundary) {
          const { response, manifest } = await source.fetch(`bytes=${position}-${boundary - 1}`, signal);
          const range = response.headers.get("Content-Range");
          if (!response.body || response.status !== 206 || (manifest?.digest ?? response.headers.get("ETag")) !== etag ||
              (range !== `bytes ${position}-${boundary - 1}/${size}` && (range !== null || !manifest))) {
            await response.body?.cancel();
            throw new Error("The archive mirror returned a different image or byte range.");
          }
          const reader = response.body.getReader();
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              position += chunk.value.length;
              if (position > boundary) throw new Error("Archive range exceeded its requested length.");
              yield chunk.value;
            }
            if (position !== boundary) throw new Error("Incomplete archive range.");
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        if (bytes && position < boundary + bytes.length) {
          yield bytes.subarray(position - boundary);
          position = boundary + bytes.length;
        }
      }
    }
    const chunks = remaining();
    return new ReadableStream({
      async pull(controller) {
        const chunk = await chunks.next();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      async cancel() { await chunks.return(); },
    });
  }

  async read(offset: number, length: number) {
    const result = new Uint8Array(Math.min(length, Math.max(0, this.size - offset)));
    for (let written = 0; written < result.length;) {
      const position = offset + written, start = Math.floor(position / this.windowSize) * this.windowSize;
      const bytes = await this.window(start);
      const slice = bytes.subarray(position - start, position - start + result.length - written);
      result.set(slice, written);
      written += slice.length;
    }
    return result;
  }
}
