// Dedicated Web Worker hosting `linuxemu.wasm` (or multi-vCPU `linuxemu-smp.wasm`)
// in persistent FD 24 Desktop mode with:
//   - FD 20: dynamic WASM-JIT block compiler & executor
//   - FD 22: binary WebGPU command wire stream forwarded to main-thread WebGpuRenderer
//   - FD 23: lock-free SharedArrayBuffer input ring buffer (pointer/key/wheel -> pure-Ren WM)
//   - FD 24: persistent Desktop control commands (SharedArrayBuffer + Atomics.wait mailbox)
//   - FD 25: lazy Host VFS RPCs bridged synchronously via SharedArrayBuffer to main-thread async Fs
//   - FD 26/27: multi-vCPU SharedArrayBuffer memory.grow + pre-warmed vCPU worker pool (SMP mode)

const INPUT_RING_CAP = 256; // 256 x 24-byte input packets

interface InitMessage {
  type: "init";
  wasmUrl: string;
  smpWasmUrl: string;
  vcpuWorkerUrl: string;
  busyboxUrl: string;
  neuroTermUrl: string;
  neuroFilesUrl: string;
  straceUrl?: string;
  cpus: number;
  mobile?: boolean;
  noJit?: boolean;
  jitMode?: "auto" | "compact" | "table" | "full";
  width: number;
  height: number;
  cmdCtrlSab: SharedArrayBuffer;
  cmdDataSab: SharedArrayBuffer;
  vfsCtrlSab: SharedArrayBuffer;
  vfsDataSab: SharedArrayBuffer;
  inputSab: SharedArrayBuffer;
  ioPort?: MessagePort;
}

function parseRosMemorySection(wasmBytes: Uint8Array) {
  let pos = 8;
  const readUleb = () => {
    let val = 0, shift = 0;
    while (pos < wasmBytes.length) {
      const b = wasmBytes[pos++];
      val |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return val >>> 0;
  };
  while (pos < wasmBytes.length) {
    const secId = wasmBytes[pos++];
    const secLen = readUleb();
    const end = pos + secLen;
    if (secId === 0) {
      const nameLen = readUleb();
      const name = new TextDecoder().decode(wasmBytes.subarray(pos, pos + nameLen));
      pos += nameLen;
      if (name === "ros.memory" && pos + 16 <= end) {
        const dv = new DataView(wasmBytes.buffer, wasmBytes.byteOffset + pos, 16);
        return {
          initialPages: dv.getUint32(0, true),
          maxPages: dv.getUint32(4, true),
          arenaHdr: dv.getUint32(8, true),
          tableSize: dv.getUint32(12, true),
        };
      }
    }
    pos = end;
  }
  return null;
}

function encodeCmd(cmd: number, build?: (b: {
  u32: (v: number) => void;
  u64: (v: number | bigint) => void;
  str: (s: string) => void;
  bytes: (u: Uint8Array) => void;
}) => void): Uint8Array {
  const parts: Uint8Array[] = [];
  const api = {
    u32: (v: number) => { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); parts.push(new Uint8Array(b)); },
    u64: (v: number | bigint) => { const b = new ArrayBuffer(8); new DataView(b).setBigUint64(0, BigInt(v), true); parts.push(new Uint8Array(b)); },
    str: (s: string) => { const u = new TextEncoder().encode(s); api.u32(u.length); parts.push(u); },
    bytes: (u: Uint8Array) => { api.u32(u.length); parts.push(u); },
  };
  if (build) build(api);
  let plen = 0;
  for (const p of parts) plen += p.length;
  const out = new Uint8Array(8 + plen);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, cmd & 0xffff, true);
  dv.setUint16(2, 0, true);
  dv.setUint32(4, plen >>> 0, true);
  let off = 8;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

const BUSYBOX_APPLETS = [
  "sh", "ash", "ls", "cat", "echo", "mkdir", "rmdir", "cp", "mv", "rm", "ln", "chmod", "chown",
  "touch", "pwd", "env", "uname", "id", "whoami", "hostname", "date", "sleep", "seq", "true", "false",
  "test", "[", "printf", "head", "tail", "wc", "sort", "uniq", "tr", "cut", "paste", "tee", "xargs",
  "grep", "egrep", "fgrep", "sed", "awk", "find", "which", "dirname", "basename", "readlink", "realpath",
  "mktemp", "tar", "gzip", "gunzip", "zcat", "dd", "od", "hexdump", "xxd", "sha256sum", "md5sum",
  "diff", "cmp", "stat", "du", "df", "free", "ps", "kill", "chroot", "nc", "httpd", "vi", "less", "more",
  "clear", "reset", "stty", "expr", "bc", "base64", "yes", "nproc", "uptime",
];

self.onmessage = (ev: MessageEvent<InitMessage>) => {
  if (ev.data?.type === "init") {
    void bootWorker(ev.data).catch((err) => {
      self.postMessage({ type: "fatal", message: err instanceof Error ? err.stack || err.message : String(err) });
    });
  }
};

async function fetchWithProgress(url: string, what: string): Promise<Uint8Array> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch ${url} (${resp.status})`);
  const total = Number(resp.headers.get("content-length") || 0);
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    self.postMessage({ type: "progress", event: { stage: "download", what, loaded: buf.byteLength, total: buf.byteLength, done: true } });
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    self.postMessage({ type: "progress", event: { stage: "download", what, loaded, total: total || loaded, done: false } });
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  self.postMessage({ type: "progress", event: { stage: "download", what, loaded, total: loaded, done: true } });
  return out;
}

async function bootWorker(cfg: InitMessage): Promise<void> {
  const isMobile = !!cfg.mobile;
  let useSmp = cfg.cpus >= 2 && typeof SharedArrayBuffer !== "undefined";
  const targetUrl = useSmp ? cfg.smpWasmUrl : cfg.wasmUrl;

  let [wasmBytes, busyboxBytes, neuroTermBytes, neuroFilesBytes, straceBytes] = await Promise.all([
    fetchWithProgress(targetUrl, "kernel"),
    fetch(cfg.busyboxUrl).then((r) => r.ok ? r.arrayBuffer().then((b) => new Uint8Array(b)) : new Uint8Array(0)).catch(() => new Uint8Array(0)),
    fetch(cfg.neuroTermUrl).then((r) => r.ok ? r.arrayBuffer().then((b) => new Uint8Array(b)) : new Uint8Array(0)).catch(() => new Uint8Array(0)),
    fetch(cfg.neuroFilesUrl).then((r) => r.ok ? r.arrayBuffer().then((b) => new Uint8Array(b)) : new Uint8Array(0)).catch(() => new Uint8Array(0)),
    cfg.straceUrl ? fetch(cfg.straceUrl).then((r) => r.ok ? r.arrayBuffer().then((b) => new Uint8Array(b)) : new Uint8Array(0)).catch(() => new Uint8Array(0)) : Promise.resolve(new Uint8Array(0)),
  ]);

  self.postMessage({ type: "progress", event: { stage: "compiled", loaded: wasmBytes.byteLength, total: wasmBytes.byteLength, done: true } });

  const cmdCtrl = new Int32Array(cfg.cmdCtrlSab);
  const cmdData = new Uint8Array(cfg.cmdDataSab);
  const vfsCtrl = new Int32Array(cfg.vfsCtrlSab);
  const vfsData = new Uint8Array(cfg.vfsDataSab);
  const inputHdr = new Int32Array(cfg.inputSab, 0, 4); // [head, tail, screenW, screenH]
  const inputData = new Uint8Array(cfg.inputSab, 16);

  // Build boot provisioning command queue (BusyBox + applets + GPU demo) executed before main-thread loop!
  const bootQueue: Uint8Array[] = [];
  if (busyboxBytes.byteLength > 0) {
    bootQueue.push(encodeCmd(14, (b) => { b.str("/bin/busybox"); b.u32(0o755); b.bytes(busyboxBytes); }));
    for (const app of BUSYBOX_APPLETS) {
      bootQueue.push(encodeCmd(20, (b) => { b.str(`/bin/${app}`); b.str("/bin/busybox"); }));
    }
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/bin/env"); b.str("/bin/busybox"); }));
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/bin/sh"); b.str("/bin/busybox"); }));
  }
  if (neuroTermBytes.byteLength > 0) {
    bootQueue.push(encodeCmd(14, (b) => { b.str("/run/ren-apps/neuro-term"); b.u32(0o755); b.bytes(neuroTermBytes); }));
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/local/bin/neuro-term"); b.str("/run/ren-apps/neuro-term"); }));
  }
  if (neuroFilesBytes.byteLength > 0) {
    bootQueue.push(encodeCmd(14, (b) => { b.str("/run/ren-apps/neuro-files"); b.u32(0o755); b.bytes(neuroFilesBytes); }));
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/local/bin/neuro-files"); b.str("/run/ren-apps/neuro-files"); }));
  }
  if (straceBytes.byteLength > 0) {
    bootQueue.push(encodeCmd(14, (b) => { b.str("/run/ren-apps/strace"); b.u32(0o755); b.bytes(straceBytes); }));
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/bin/strace"); b.str("/run/ren-apps/strace"); }));
    bootQueue.push(encodeCmd(20, (b) => { b.str("/usr/local/bin/strace"); b.str("/run/ren-apps/strace"); }));
  }
  let bootIdx = 0;
  let bootDone = bootQueue.length === 0;
  let bootSkipReplies = bootQueue.length;

  // Active command read/reply buffers for FD 24
  let curReq: Uint8Array = new Uint8Array(0);
  let curReqPos = 0;
  let curReply = new Uint8Array(0);
  let inMainCmd = false;
  let idleStepPending = false;
  let lastAliveProcs = 0;
  let lastWindowCount = 0;
  let jitBlocks = 0;

  // FD 28 instant PTY output push buffer: [u32 pid, u32 len, bytes...]
  let ptyPushPending = new Uint8Array(0);

  // FD 25 Host VFS RPC buffers
  let hvfsPending = new Uint8Array(0);
  let hvfsReply = new Uint8Array(0);
  let hvfsReplyPos = 0;

  // FD 10 lazy SIF (.simg) range-read state + 12 MiB aligned read-through window cache
  // (avoids bouncing tiny 2B/4KB SquashFS metadata reads to io.worker or the main thread!)
  const ioPort = cfg.ioPort ?? null;
  let sifHdrPending = new Uint8Array(0);
  let sifMountId = 0;
  let sifOffset = 0;
  const SIF_CACHE_WIN = 256 * 1024;
  const SIF_CACHE_MAX_WINS = isMobile ? 32 : 384; // 8 MiB on mobile/iOS, 96 MiB on desktop
  const sifMountSizes = new Map<number, number>();
  const sifWinCache = new Map<string, Uint8Array>();

  const fetchSifRangeDirect = (mountId: number, offset: number, want: number): number => {
    if (wireLen > 0) flushWire();
    if (ioPort) {
      Atomics.store(vfsCtrl, 0, 0);
      ioPort.postMessage({ type: "sif-read", mountId, offset, length: want });
      Atomics.wait(vfsCtrl, 0, 0);
      const got = Atomics.load(vfsCtrl, 1);
      if (got !== -2) return got;
    }
    Atomics.store(vfsCtrl, 0, 0);
    self.postMessage({ type: "sif-read", mountId, offset, length: want });
    Atomics.wait(vfsCtrl, 0, 0);
    return Atomics.load(vfsCtrl, 1);
  };

  const getSifWindow = (mountId: number, winStart: number): Uint8Array | null => {
    const key = `${mountId}:${winStart}`;
    const hit = sifWinCache.get(key);
    if (hit) {
      sifWinCache.delete(key);
      sifWinCache.set(key, hit);
      return hit;
    }
    const msize = sifMountSizes.get(mountId);
    const want = msize !== undefined ? Math.min(SIF_CACHE_WIN, Math.max(0, msize - winStart)) : SIF_CACHE_WIN;
    if (want <= 0) return null;
    const got = fetchSifRangeDirect(mountId, winStart, want);
    if (got <= 0) return null;
    const copy = vfsData.slice(0, got);
    sifWinCache.set(key, copy);
    while (sifWinCache.size > SIF_CACHE_MAX_WINS) {
      sifWinCache.delete(sifWinCache.keys().next().value!);
    }
    return copy;
  };

  // FD 22 WebGPU wire batch buffer (flushed to main thread on SUBMIT/PRESENT or when > 256 KiB)
  const wireChunks: Uint8Array[] = [];
  let wireLen = 0;
  const flushWire = () => {
    if (wireLen === 0) return;
    const merged = new Uint8Array(wireLen);
    let o = 0;
    for (const c of wireChunks) { merged.set(c, o); o += c.length; }
    wireChunks.length = 0;
    wireLen = 0;
    self.postMessage({ type: "wgpu-wire", bytes: merged }, [merged.buffer] as unknown as StructuredSerializeOptions);
  };

  // Multi-vCPU SMP setup (when using linuxemu-smp.wasm)
  let sharedMemory: WebAssembly.Memory | null = null;
  let sharedMaxPages = 0;
  const vcpuWorkers: Array<{ w: Worker; ctrlBuf: SharedArrayBuffer }> = [];
  const readyVcpus: Array<{ w: Worker; ctrlBuf: SharedArrayBuffer }> = [];
  let wasmModule: WebAssembly.Module | null = null;

  if (useSmp) {
    const meta = parseRosMemorySection(wasmBytes);
    if (meta) {
      try {
        sharedMaxPages = meta.maxPages;
        const initPages = Math.max(meta.initialPages, 512); // 32 MiB initial, grows on demand in 4 MiB chunks
        sharedMemory = new WebAssembly.Memory({ initial: initPages, maximum: meta.maxPages, shared: true });
        wasmModule = await WebAssembly.compile(wasmBytes as BufferSource);
        const warm: Promise<void>[] = [];
        for (let i = 1; i < cfg.cpus; i++) {
          warm.push(new Promise<void>((resolve, reject) => {
            const ctrlBuf = new SharedArrayBuffer(64);
            const w = new Worker(cfg.vcpuWorkerUrl, { type: "module" });
            w.onmessage = (e) => {
              if (e.data?.type === "ready") {
                w.onmessage = null;
                readyVcpus.push({ w, ctrlBuf });
                resolve();
              }
            };
            w.onerror = (e) => reject(new Error(e.message || "vCPU worker failed"));
            vcpuWorkers.push({ w, ctrlBuf });
            w.postMessage({ type: "init", wasmModule, memory: sharedMemory, ctrlBuf });
          }));
        }
        await Promise.all(warm);
      } catch {
        // Low-memory or nested-worker fallback: cleanly drop to unshared single-vCPU linuxemu.wasm (16 MiB initial).
        for (const e of vcpuWorkers) { try { e.w.terminate(); } catch {} }
        vcpuWorkers.length = 0;
        readyVcpus.length = 0;
        sharedMemory = null;
        sharedMaxPages = 0;
        wasmModule = null;
        useSmp = false;
        wasmBytes = await fetchWithProgress(cfg.wasmUrl, "kernel");
      }
    }
  }

  let memory: WebAssembly.Memory | null = sharedMemory;
  let cachedMemBuf: ArrayBufferLike | null = null;
  let cachedU8 = new Uint8Array(0);
  let cachedDv = new DataView(cachedU8.buffer);
  const syncMemViews = () => {
    const buf = memory!.buffer;
    if (buf !== cachedMemBuf) {
      cachedMemBuf = buf;
      cachedU8 = new Uint8Array(buf);
      cachedDv = new DataView(buf);
    }
  };
  const jitEnabled = !cfg.noJit;
  const jitCompact = jitEnabled && (cfg.jitMode === "compact" || (isMobile && cfg.jitMode !== "full"));
  const jitUseTable = jitEnabled && (cfg.jitMode === "table" || cfg.jitMode === "full" || !isMobile);
  const jitTableMax = jitCompact ? 640 : 131072;
  const jitHashCap = jitCompact ? 256 : 120000;
  const jitTable = jitUseTable
    ? new WebAssembly.Table({ initial: jitCompact ? 128 : 2048, maximum: jitTableMax, element: "anyfunc" })
    : null;
  const jitFns: Array<((r: number, x: number, t: number, p: number, b: bigint) => bigint | number) | null> = [null];
  const jitByHash = new Map<string, { id: number; bytes: Uint8Array }>();
  const hashWasmBytes = (bytes: Uint8Array): string => {
    let h1 = 0x811c9dc5 | 0;
    let h2 = 0x01000193 | 0;
    for (let i = 0; i < bytes.length; i++) {
      h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
      h2 = Math.imul(h2 ^ bytes[i], 0x85ebca6b);
    }
    return `${bytes.length}:${h1 >>> 0}:${h2 >>> 0}`;
  };

  const nextFd24Command = (): Uint8Array => {
    // 1. Drain boot provisioning commands first
    if (!bootDone) {
      if (bootIdx < bootQueue.length) return bootQueue[bootIdx++];
      bootDone = true;
      self.postMessage({ type: "ready", cpus: useSmp ? cfg.cpus : 1 });
    }

    // 2. Wait for a main-thread command OR wake up every 16ms to pump guest processes / WM / input!
    for (;;) {
      const st = Atomics.load(cmdCtrl, 0);
      if (st === 1) {
        const len = Atomics.load(cmdCtrl, 1);
        inMainCmd = true;
        idleStepPending = false;
        const pkt = cmdData.slice(0, len);
        // Track SIF mount sizes on DCMD_MOUNT_SIF (cmd=3) for aligned 512 KiB window caching
        if (pkt.byteLength >= 20) {
          const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
          if (dv.getUint16(0, true) === 3) {
            const mid = dv.getUint32(8, true);
            const sz = Number(dv.getBigUint64(12, true));
            if (mid > 0 && sz > 0) sifMountSizes.set(mid, sz);
          }
        }
        return pkt;
      }
      // Check if input events are queued or processes/windows are active
      const head = Atomics.load(inputHdr, 0);
      const tail = Atomics.load(inputHdr, 1);
      if (head !== tail || lastAliveProcs > 0 || lastWindowCount > 0) {
        idleStepPending = true;
        inMainCmd = false;
        // 500k-step quantum (~3-6ms under warm WASM-JIT): keeps WM compositing at 120+ fps
        // during compute while finishing app startups in 1-2 turns!
        return encodeCmd(5, (b) => b.u64(500_000));
      }
      // Completely idle: sleep cleanly up to 25ms until main thread sends a command or input
      if (Atomics.load(inputHdr, 0) === Atomics.load(inputHdr, 1)) {
        Atomics.wait(cmdCtrl, 0, st, 25);
      }
    }
  };

  let lastCursor = -1;
  const decodeWinSnap = (bytes: Uint8Array, startOff: number) => {
    if (startOff + 12 > bytes.length) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset + startOff, bytes.length - startOff);
    const activeId = dv.getUint32(4, true);
    const cnt = dv.getUint32(8, true);
    const dec = new TextDecoder();
    const windows: Array<{ id: number; active: boolean; minimized: boolean; maximized: boolean; iconId: number; title: string }> = [];
    let p = 12;
    for (let i = 0; i < cnt && p + 8 <= dv.byteLength; i++) {
      const id = dv.getUint32(p, true);
      const flags = dv.getUint8(p + 4);
      const iconId = dv.getUint8(p + 5);
      const tlen = dv.getUint16(p + 6, true);
      p += 8;
      if (p + tlen > dv.byteLength) break;
      const title = dec.decode(bytes.subarray(startOff + p, startOff + p + tlen));
      p += tlen;
      windows.push({
        id,
        active: (flags & 1) !== 0,
        minimized: (flags & 2) !== 0,
        maximized: (flags & 4) !== 0,
        iconId,
        title,
      });
    }
    return { activeId, windows };
  };

  let lastRanSteps = 0;
  const deliverFd24Reply = (frame: Uint8Array) => {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const cmd = dv.getUint16(0, true);
    if (bootSkipReplies > 0) {
      bootSkipReplies--;
      return;
    }
    if (cmd === 4 && dv.getUint16(2, true) === 0) {
      // A new guest process was just spawned: ensure the step loop pumps immediately!
      lastAliveProcs = Math.max(1, lastAliveProcs);
    }
    if (cmd === 5 && frame.length >= 24) {
      lastRanSteps = Number(dv.getBigUint64(8, true));
      lastAliveProcs = dv.getUint32(16, true);
      const wcnt = dv.getUint32(20, true);
      if (wcnt !== lastWindowCount) {
        lastWindowCount = wcnt;
        self.postMessage({ type: "window-count", count: wcnt });
      }
      if (frame.length >= 32) {
        const cur = dv.getUint32(24, true);
        if (cur !== lastCursor) {
          lastCursor = cur;
          self.postMessage({ type: "cursor", cursor: cur });
        }
        const hasSnap = dv.getUint32(28, true);
        if (hasSnap === 1) {
          const snap = decodeWinSnap(frame, 32);
          if (snap) self.postMessage({ type: "windows", windows: snap.windows, activeId: snap.activeId });
        }
      }
      flushWire();
    } else if (cmd === 22 && frame.length >= 20) {
      const snap = decodeWinSnap(frame, 8);
      if (snap) {
        const wcnt = snap.windows.length;
        if (wcnt !== lastWindowCount) {
          lastWindowCount = wcnt;
          self.postMessage({ type: "window-count", count: wcnt });
        }
        self.postMessage({ type: "windows", windows: snap.windows, activeId: snap.activeId });
      }
    }
    if (inMainCmd) {
      inMainCmd = false;
      cmdData.set(frame, 0);
      Atomics.store(cmdCtrl, 1, frame.length);
      Atomics.store(cmdCtrl, 0, 2); // REPLY_READY
      Atomics.notify(cmdCtrl, 0, 1);
      self.postMessage({ type: "cmd-reply" });
      flushWire();
    } else if (idleStepPending) {
      idleStepPending = false;
      // Only sleep when guest processes yielded/blocked AND no new input or command arrived!
      if (
        lastRanSteps < 150_000 &&
        Atomics.load(inputHdr, 0) === Atomics.load(inputHdr, 1) &&
        Atomics.load(cmdCtrl, 0) === 0
      ) {
        Atomics.wait(cmdCtrl, 0, 0, 3);
      }
    }
  };

  const imports: WebAssembly.Imports = {
    ...(sharedMemory ? { ros: { memory: sharedMemory } } : {}),
    r2: {
      exit: (code: bigint) => { throw { __r2Exit: Number(code) }; },
      read: (fdBig: bigint, ptrBig: bigint, lenBig: bigint): bigint => {
        const fd = Number(fdBig), ptr = Number(ptrBig), len = Number(lenBig);
        syncMemViews();
        const u8 = cachedU8;
        if (fd === 20) {
          if (cfg.noJit) return 0n;
          if (len === 0) {
            let caps = 1; // bit0=enabled
            if (jitUseTable) caps |= 2; // bit1=table (return_call_indirect)
            if (sharedMemory && sharedMaxPages > 0) {
              if (ptr !== 0) {
                cachedDv.setBigUint64(ptr + 80, BigInt(sharedMaxPages), true);
              }
              caps |= 4; // bit2=shared_mem
            }
            if (jitCompact) caps |= 8; // bit3=compact mobile JIT (higher hot threshold, smaller CFGs)
            return BigInt(caps);
          }
          const fn = jitFns[len];
          if (!fn) return 0n;
          return BigInt(fn(
            Number(cachedDv.getBigUint64(ptr + 32, true)),
            Number(cachedDv.getBigUint64(ptr + 40, true)),
            Number(cachedDv.getBigUint64(ptr + 48, true)),
            ptr,
            cachedDv.getBigInt64(ptr + 56, true),
          ));
        }
        if (fd === 10) {
          const want = Math.min(len, vfsData.byteLength);
          if (want <= 0) return 0n;
          let written = 0;
          while (written < want) {
            const pos = sifOffset + written;
            const winStart = Math.floor(pos / SIF_CACHE_WIN) * SIF_CACHE_WIN;
            const win = getSifWindow(sifMountId, winStart);
            if (!win) break;
            const rel = pos - winStart;
            if (rel >= win.byteLength) break;
            const take = Math.min(want - written, win.byteLength - rel);
            u8.set(win.subarray(rel, rel + take), ptr + written);
            written += take;
          }
          sifOffset += written;
          return BigInt(written);
        }
        if (fd === 12) {
          cachedDv.setBigUint64(ptr, BigInt(Math.floor(performance.now() * 1e6)), true);
          return 8n;
        }
        if (fd === 22) {
          if (len === 0) return BigInt((((cfg.width & 0xffff) << 16) | (cfg.height & 0xffff)) >>> 0);
          return 0n;
        }
        if (fd === 23) {
          const head = Atomics.load(inputHdr, 0);
          const tail = Atomics.load(inputHdr, 1);
          if (head === tail || len < 24) return 0n;
          const slot = (tail % INPUT_RING_CAP) * 24;
          u8.set(inputData.subarray(slot, slot + 24), ptr);
          Atomics.store(inputHdr, 1, (tail + 1) >>> 0);
          return 24n;
        }
        if (fd === 24) {
          if (len === 0) return 1n; // Persistent Desktop loop mode!
          if (curReqPos >= curReq.length) {
            curReq = nextFd24Command();
            curReqPos = 0;
          }
          const n = Math.min(len, curReq.length - curReqPos);
          u8.set(curReq.subarray(curReqPos, curReqPos + n), ptr);
          curReqPos += n;
          return BigInt(n);
        }
        if (fd === 25) {
          if (hvfsReplyPos >= hvfsReply.length) return 0n;
          const n = Math.min(len, hvfsReply.length - hvfsReplyPos);
          u8.set(hvfsReply.subarray(hvfsReplyPos, hvfsReplyPos + n), ptr);
          hvfsReplyPos += n;
          return BigInt(n);
        }
        if (fd === 27 && useSmp) {
          return len === 0 ? BigInt(cfg.cpus) : 0n;
        }
        return 0n;
      },
      write: (fdBig: bigint, ptrBig: bigint, lenBig: bigint): bigint => {
        const fd = Number(fdBig), ptr = Number(ptrBig), len = Number(lenBig);
        if (fd === 26) {
          const targetMem = sharedMemory ?? memory;
          if (!targetMem) return 0n;
          const wantEnd = ptr;
          const cur = targetMem.buffer.byteLength;
          if (wantEnd > cur) {
            try { targetMem.grow(Math.ceil((wantEnd - cur) / 65536)); } catch {}
          }
          return BigInt(targetMem.buffer.byteLength);
        }
        syncMemViews();
        const u8 = cachedU8;
        if (fd === 10) {
          const chunk = u8.slice(ptr, ptr + len);
          const merged = new Uint8Array(sifHdrPending.length + chunk.length);
          merged.set(sifHdrPending, 0);
          merged.set(chunk, sifHdrPending.length);
          sifHdrPending = merged;
          if (sifHdrPending.length >= 12) {
            const dv = new DataView(sifHdrPending.buffer, sifHdrPending.byteOffset, 12);
            sifMountId = dv.getUint32(0, true);
            sifOffset = Number(dv.getBigUint64(4, true));
            sifHdrPending = sifHdrPending.slice(12);
          }
          return BigInt(len);
        }
        if (fd === 1 || fd === 2) {
          const chunk = u8.slice(ptr, ptr + len);
          self.postMessage({ type: "console", bytes: chunk }, [chunk.buffer] as unknown as StructuredSerializeOptions);
          return BigInt(len);
        }
        if (fd === 20) {
          if (cfg.noJit) return 0n;
          if (len === 0) { jitFns.length = 1; jitByHash.clear(); return 0n; }
          try {
            const raw = u8.slice(ptr, ptr + len);
            const hkey = hashWasmBytes(raw);
            const cached = jitByHash.get(hkey);
            if (cached && cached.bytes.length === raw.length) {
              let eq = true;
              for (let i = 0; i < raw.length; i++) {
                if (cached.bytes[i] !== raw[i]) { eq = false; break; }
              }
              if (eq) return BigInt(cached.id);
            }
            const mod = new WebAssembly.Module(raw);
            const envObj: WebAssembly.ModuleImports = jitTable ? { mem: memory!, tbl: jitTable } : { mem: memory! };
            const inst = new WebAssembly.Instance(mod, { env: envObj });
            const id = jitFns.length;
            if (id >= jitTableMax) return 0n;
            if (jitTable && id >= jitTable.length) jitTable.grow(Math.min(1024, jitTableMax - jitTable.length));
            const execFn = inst.exports.exec as (r: number, x: number, t: number, p: number, b: bigint) => bigint | number;
            jitFns.push(execFn);
            if (jitTable) jitTable.set(id, inst.exports.exec as Function);
            if (!cached && jitByHash.size < jitHashCap) jitByHash.set(hkey, { id, bytes: raw });
            jitBlocks++;
            return BigInt(id);
          } catch {
            return 0n;
          }
        }
        if (fd === 22) {
          const chunk = u8.slice(ptr, ptr + len);
          if (wireLen === 0 && chunk.byteLength >= 262144) {
            // Transfer large texture uploads directly with 1 copy instead of 2!
            self.postMessage({ type: "wgpu-wire", bytes: chunk }, [chunk.buffer] as unknown as StructuredSerializeOptions);
            return BigInt(len);
          }
          wireChunks.push(chunk);
          wireLen += chunk.length;
          if (wireLen >= 262144) flushWire();
          return BigInt(len);
        }
        if (fd === 24) {
          const chunk = u8.slice(ptr, ptr + len);
          const merged = new Uint8Array(curReply.length + chunk.length);
          merged.set(curReply, 0);
          merged.set(chunk, curReply.length);
          curReply = merged;
          while (curReply.length >= 8) {
            const dv = new DataView(curReply.buffer, curReply.byteOffset, curReply.byteLength);
            const plen = dv.getUint32(4, true);
            if (curReply.length < 8 + plen) break;
            const frame = curReply.slice(0, 8 + plen);
            curReply = curReply.slice(8 + plen);
            deliverFd24Reply(frame);
          }
          return BigInt(len);
        }
        if (fd === 25) {
          const chunk = u8.slice(ptr, ptr + len);
          const merged = new Uint8Array(hvfsPending.length + chunk.length);
          merged.set(hvfsPending, 0);
          merged.set(chunk, hvfsPending.length);
          hvfsPending = merged;
          if (hvfsPending.length >= 4) {
            const rlen = new DataView(hvfsPending.buffer, hvfsPending.byteOffset, 4).getUint32(0, true);
            if (hvfsPending.length >= 4 + rlen) {
              const req = hvfsPending.slice(4, 4 + rlen);
              hvfsPending = hvfsPending.slice(4 + rlen);
              // Synchronous RPC to Main Thread async Fs (Cvmfs / MemoryFs / FolderFs)!
              if (wireLen > 0) flushWire();
              Atomics.store(vfsCtrl, 0, 0);
              self.postMessage({ type: "vfs-rpc", req }, [req.buffer] as unknown as StructuredSerializeOptions);
              Atomics.wait(vfsCtrl, 0, 0);
              const respLen = Atomics.load(vfsCtrl, 1);
              hvfsReply = vfsData.slice(0, respLen);
              hvfsReplyPos = 0;
            }
          }
          return BigInt(len);
        }
        if (fd === 28) {
          const chunk = u8.slice(ptr, ptr + len);
          const merged = new Uint8Array(ptyPushPending.length + chunk.length);
          merged.set(ptyPushPending, 0);
          merged.set(chunk, ptyPushPending.length);
          ptyPushPending = merged;
          while (ptyPushPending.length >= 8) {
            const dv = new DataView(ptyPushPending.buffer, ptyPushPending.byteOffset, 8);
            const pid = dv.getUint32(0, true);
            const dlen = dv.getUint32(4, true);
            if (ptyPushPending.length < 8 + dlen) break;
            const bytes = ptyPushPending.slice(8, 8 + dlen);
            ptyPushPending = ptyPushPending.slice(8 + dlen);
            self.postMessage({ type: "pty-out", pid, bytes }, [bytes.buffer] as unknown as StructuredSerializeOptions);
          }
          return BigInt(len);
        }
        if (fd === 27 && useSmp && sharedMemory) {
          const dv = new DataView(sharedMemory.buffer, ptr, len);
          const op = dv.getUint32(0, true);
          if (op === 1 && len >= 40) {
            const entry = readyVcpus.shift();
            if (!entry) return -1n;
            const ctrl = new Int32Array(entry.ctrlBuf);
            const ctrl64 = new BigInt64Array(entry.ctrlBuf);
            ctrl64[1] = dv.getBigUint64(8, true);
            ctrl64[2] = dv.getBigUint64(16, true);
            ctrl64[3] = dv.getBigUint64(24, true);
            ctrl64[4] = dv.getBigUint64(32, true);
            Atomics.store(ctrl, 0, 1);
            Atomics.notify(ctrl, 0, 1);
            return 0n;
          }
          if ((op === 2 || op === 5) && len >= 16) {
            return BigInt(Atomics.notify(new Int32Array(sharedMemory.buffer), Number(dv.getBigUint64(8, true)) >>> 2, dv.getUint32(4, true)));
          }
          if ((op === 3 || op === 4) && len >= 24) {
            const ms = Number(dv.getBigUint64(16, true)) / 1e6;
            const r = Atomics.wait(new Int32Array(sharedMemory.buffer), Number(dv.getBigUint64(8, true)) >>> 2, dv.getInt32(4, true), ms > 0 ? ms : undefined);
            return r === "timed-out" ? -110n : 0n;
          }
          if (op === 6) {
            for (const e of vcpuWorkers) {
              try {
                const c = new Int32Array(e.ctrlBuf);
                Atomics.store(c, 0, 2); Atomics.notify(c, 0, 1);
                e.w.terminate();
              } catch {}
            }
            vcpuWorkers.length = 0;
            return 0n;
          }
        }
        return BigInt(len);
      },
    },
  };

  self.postMessage({ type: "progress", event: { stage: "start", loaded: 1, total: 1, done: true } });

  let instance: WebAssembly.Instance;
  if (wasmModule && sharedMemory) {
    instance = await WebAssembly.instantiate(wasmModule, imports);
  } else {
    const res = await WebAssembly.instantiate(wasmBytes as BufferSource, imports);
    instance = res.instance;
    memory = instance.exports.memory as WebAssembly.Memory;
  }

  try {
    (instance.exports.run as () => void)();
  } catch (e: unknown) {
    const exitCode = (e as { __r2Exit?: number })?.__r2Exit;
    if (exitCode === undefined) {
      self.postMessage({ type: "fatal", message: e instanceof Error ? e.stack || e.message : String(e) });
    } else {
      self.postMessage({ type: "exit", code: exitCode, jitBlocks });
    }
  } finally {
    flushWire();
    for (const e of vcpuWorkers) { try { e.w.terminate(); } catch {} }
  }
}
