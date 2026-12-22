// Dedicated Streaming I/O Worker for linuxemu `.simg` (SIF/SquashFS) archives.
//
// Communicates directly with `kernel.worker.ts` over a transferred MessagePort + SharedArrayBuffer
// (`vfsCtrlSab` / `vfsDataSab`) so S3 byte-range fetches, Cache Storage reads/writes, SHA-256
// verification, and local OPFS Blob reads NEVER touch or block the browser main UI thread.

import { bytesToHex } from "@noble/hashes/utils.js";

export type SifWorkerDescriptor =
  | {
      kind: "remote";
      key: string;
      resolved?: string;
      alternate?: string;
      size: number;
      etag: string;
      windowSize: number;
      manifestBlocks?: string[];
      cacheVersion: string;
      label: string;
      initialWindow0?: Uint8Array;
    }
  | {
      kind: "blob";
      blob: Blob;
      size: number;
    };

interface RemoteSlot {
  desc: Extract<SifWorkerDescriptor, { kind: "remote" }>;
  resolved?: string;
  windows: Map<number, Uint8Array>;
  pending: Map<number, Promise<Uint8Array>>;
  cacheBase: string;
  cachePromise: Promise<Cache | undefined>;
}

interface BlobSlot {
  desc: Extract<SifWorkerDescriptor, { kind: "blob" }>;
}

type Slot = RemoteSlot | BlobSlot;

let vfsCtrl: Int32Array | null = null;
let vfsData: Uint8Array | null = null;
let originBase = "";
const slots = new Map<number, Slot>();
let maxRamWindows = 512; // Up to 128 MiB on desktop, 8 MiB on mobile/iOS
const MAX_PREFETCH_INFLIGHT = 4;

let nextReqId = 1;

function openRangeCache(): Promise<Cache | undefined> {
  try {
    return caches.open("neurodesk-archive-ranges-v1").catch(() => undefined);
  } catch {
    return Promise.resolve(undefined);
  }
}

async function readCachedRange(slot: RemoteSlot, start: number, expectedLen: number): Promise<Uint8Array | undefined> {
  try {
    const cache = await slot.cachePromise;
    if (!cache) return undefined;
    const resp = await cache.match(`${slot.cacheBase}?offset=${start}`);
    if (!resp) return undefined;
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.byteLength === expectedLen) return bytes;
  } catch {}
  return undefined;
}

function writeCachedRangeBg(slot: RemoteSlot, start: number, bytes: Uint8Array): void {
  // Fire-and-forget background persistence: never block guest I/O waiting for Cache Storage disk commit!
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  void slot.cachePromise.then((cache) => cache?.put(`${slot.cacheBase}?offset=${start}`, new Response(copy))).catch(() => {});
}

async function fetchRemoteWindow(slot: RemoteSlot, start: number): Promise<Uint8Array> {
  const { desc } = slot;
  const length = Math.min(desc.windowSize, desc.size - start);
  const cached = await readCachedRange(slot, start, length);
  if (cached) return cached;

  const reqId = nextReqId++;
  self.postMessage({ type: "io-start", reqId, label: desc.label });
  let bytesReceived = 0;
  let lastReport = performance.now();
  let unreported = 0;

  try {
    const end = start + length - 1;
    const rangeHeader = `bytes=${start}-${end}`;
    const init: RequestInit = {
      credentials: "omit",
      cache: "no-store",
      headers: { Range: rangeHeader },
      signal: AbortSignal.timeout(60_000),
    };
    let url = slot.resolved ?? desc.resolved ?? desc.key;
    let resp = await fetch(url, init);
    if (!slot.resolved && desc.alternate && (resp.status === 403 || resp.status === 404)) {
      await resp.body?.cancel();
      url = desc.alternate;
      resp = await fetch(url, init);
    }
    if (resp.ok) slot.resolved = url;

    const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(resp.headers.get("Content-Range") ?? "");
    const etag = desc.manifestBlocks ? desc.etag : resp.headers.get("ETag");
    const size = desc.manifestBlocks ? desc.size : Number(cr?.[3]);
    if (
      resp.status !== 206 ||
      !resp.body ||
      (!cr && !desc.manifestBlocks) ||
      !etag ||
      etag.startsWith("W/") ||
      size !== desc.size ||
      etag !== desc.etag ||
      (cr && (Number(cr[1]) !== start || Number(cr[2]) !== end))
    ) {
      await resp.body?.cancel();
      throw new Error(`Invalid range response for ${desc.label}`);
    }

    const reader = resp.body.getReader();
    const out = new Uint8Array(length);
    let pos = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (pos + value.byteLength > length) throw new Error("Range exceeded requested length");
        out.set(value, pos);
        pos += value.byteLength;
        bytesReceived += value.byteLength;
        unreported += value.byteLength;
        const now = performance.now();
        if (now - lastReport >= 120) {
          self.postMessage({ type: "io-bytes", reqId, bytes: unreported });
          unreported = 0;
          lastReport = now;
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (unreported > 0) self.postMessage({ type: "io-bytes", reqId, bytes: unreported });
    if (pos !== length) throw new Error("Truncated archive range");

    if (desc.manifestBlocks) {
      const idx = Math.floor(start / desc.windowSize);
      const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", out)));
      if (digest !== desc.manifestBlocks[idx]) {
        throw new Error("Archive range failed SHA-256 verification");
      }
    }

    writeCachedRangeBg(slot, start, out);
    return out;
  } finally {
    self.postMessage({ type: "io-end", reqId, label: desc.label, totalBytes: bytesReceived });
  }
}

function maybePrefetchAdjacent(slot: RemoteSlot, start: number): void {
  const winSz = slot.desc.windowSize;
  const size = slot.desc.size;
  if (winSz > 512 * 1024 || slot.pending.size >= MAX_PREFETCH_INFLIGHT) return;
  // Only prefetch ahead on verified sequential streams so scattered SquashFS seeks never clog S3!
  const isSeq = start >= winSz && (slot.windows.has(start - winSz) || slot.pending.has(start - winSz));
  if (!isSeq) return;
  for (let i = 1; i <= 2 && slot.pending.size < MAX_PREFETCH_INFLIGHT; i++) {
    const next = start + winSz * i;
    if (next < size && !slot.windows.has(next) && !slot.pending.has(next)) {
      void getRemoteWindow(slot, next, false).catch(() => {});
    }
  }
}

async function getRemoteWindow(slot: RemoteSlot, start: number, allowPrefetch = true): Promise<Uint8Array> {
  const hit = slot.windows.get(start);
  if (hit) {
    slot.windows.delete(start);
    slot.windows.set(start, hit);
    if (allowPrefetch) maybePrefetchAdjacent(slot, start);
    return hit;
  }
  let p = slot.pending.get(start);
  if (!p) {
    p = fetchRemoteWindow(slot, start)
      .then((bytes) => {
        slot.windows.set(start, bytes);
        while (slot.windows.size > maxRamWindows) {
          slot.windows.delete(slot.windows.keys().next().value!);
        }
        return bytes;
      })
      .finally(() => {
        slot.pending.delete(start);
      });
    slot.pending.set(start, p);
  }
  if (allowPrefetch) maybePrefetchAdjacent(slot, start);
  return p;
}

async function handleKernelSifRequest(mountId: number, offset: number, length: number): Promise<void> {
  if (!vfsCtrl || !vfsData) return;
  const slot = slots.get(mountId);
  if (!slot) {
    // Signal fallback to main-thread custom SifArchive
    Atomics.store(vfsCtrl, 1, -2);
    Atomics.store(vfsCtrl, 0, 1);
    Atomics.notify(vfsCtrl, 0, 1);
    return;
  }
  let got = 0;
  try {
    if (length > 0 && offset >= 0 && offset < slot.desc.size) {
      const want = Math.min(length, vfsData.byteLength, slot.desc.size - offset);
      if (slot.desc.kind === "blob") {
        const ab = await slot.desc.blob.slice(offset, offset + want).arrayBuffer();
        const bytes = new Uint8Array(ab);
        got = Math.min(bytes.byteLength, want);
        if (got > 0) vfsData.set(bytes.subarray(0, got), 0);
      } else {
        const rslot = slot as RemoteSlot;
        const winSz = rslot.desc.windowSize;
        let written = 0;
        while (written < want) {
          const pos = offset + written;
          const start = Math.floor(pos / winSz) * winSz;
          const win = await getRemoteWindow(rslot, start);
          const slice = win.subarray(pos - start, pos - start + (want - written));
          vfsData.set(slice, written);
          written += slice.byteLength;
        }
        got = written;
      }
    }
  } catch {
    got = -1;
  }
  Atomics.store(vfsCtrl, 1, got);
  Atomics.store(vfsCtrl, 0, 1);
  Atomics.notify(vfsCtrl, 0, 1);
}

self.onmessage = (ev: MessageEvent) => {
  const m = ev.data;
  if (!m) return;
  if (m.type === "init") {
    vfsCtrl = new Int32Array(m.vfsCtrlSab as SharedArrayBuffer);
    vfsData = new Uint8Array(m.vfsDataSab as SharedArrayBuffer);
    originBase = String(m.origin || "");
    if (m.mobile) maxRamWindows = 32;
    const kernelPort = m.kernelPort as MessagePort;
    kernelPort.onmessage = (kev: MessageEvent) => {
      const km = kev.data;
      if (km?.type === "sif-read") {
        void handleKernelSifRequest(km.mountId as number, km.offset as number, km.length as number);
      }
    };
  } else if (m.type === "register-sif") {
    const mountId = m.mountId as number;
    const desc = m.desc as SifWorkerDescriptor;
    if (desc.kind === "blob") {
      slots.set(mountId, { desc });
    } else {
      const windows = new Map<number, Uint8Array>();
      if (desc.initialWindow0) windows.set(0, desc.initialWindow0);
      const base = `${originBase}/.neurodesk-ranges/${encodeURIComponent(desc.key)}/${encodeURIComponent(desc.cacheVersion)}`;
      slots.set(mountId, {
        desc,
        resolved: desc.resolved,
        windows,
        pending: new Map(),
        cacheBase: base,
        cachePromise: openRangeCache(),
      });
    }
  } else if (m.type === "unregister-sif") {
    slots.delete(m.mountId as number);
  }
};
