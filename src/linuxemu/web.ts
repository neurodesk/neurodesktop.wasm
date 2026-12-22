import { domButtonToLinux, domCodeToLinux, linuxKeyToKeysym, webCpuBlocker } from "./input-map.ts";
import { MemoryFs } from "./memory-fs.ts";
import type {
  CommandsOption, CreateKernelOptions, DisplayMode, DisplaySize, Evdev, ExecOptions, ExecResult,
  ExitResult, Fs, FsSource, FsTree, HostCommand, InstanceStats, KernelHandle, Mount, MountOptions,
  PipeOptions, Pty, PtyEnd, PtyOptions, SifArchive, SifMountHandle, Subprocess, WmWindowInfo, WorkerKernel,
} from "./types.ts";
import { WebGpuRenderer } from "./webgpu-renderer.ts";

export { domButtonToLinux, domCodeToLinux, MemoryFs, webCpuBlocker };
export type * from "./types.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const INPUT_RING_CAP = 256;

// Pure-Ren WM input event kinds (FD 23) matching gui_host_wasm.ren / wm.ren
const EV_MOUSE_MOVE = 1;
const EV_MOUSE_DOWN = 2;
const EV_MOUSE_UP = 3;
const EV_MOUSE_WHEEL = 4;
const EV_KEY_DOWN = 5;
const EV_KEY_UP = 6;
const EV_RESIZE = 7;

function isFs(src: FsSource): src is Fs {
  return typeof (src as Fs).getattr === "function" && typeof (src as Fs).readdir === "function";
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
    str: (s: string) => { const u = enc.encode(s); api.u32(u.length); parts.push(u); },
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

function kindToVnode(type: string): number {
  if (type === "file") return 1;
  if (type === "dir") return 2;
  if (type === "symlink") return 3;
  return 1;
}

class LinuxEmuKernel implements WorkerKernel {
  readonly cmdline: string;
  readonly memoryMiB = 512;
  readonly memory64 = false;
  readonly exited: Promise<ExitResult>;
  readonly output: ReadableStream<Uint8Array>;
  readonly mounts = new Map<string, Mount>();
  readonly commands = new Map<string, HostCommand>();
  readonly gl = undefined;
  readonly frameSeq = 0;

  private readonly worker: Worker;
  private readonly ioWorker: Worker;
  private readonly cmdCtrl: Int32Array;
  private readonly cmdData: Uint8Array;
  private readonly vfsCtrl: Int32Array;
  private readonly vfsData: Uint8Array;
  private readonly inputHdr: Int32Array;
  private readonly inputData: Uint8Array;

  private readonly fsByMountId = new Map<number, Fs>();
  private readonly sifByMountId = new Map<number, SifArchive>();
  private readonly ptyOutHandlers = new Map<number, (bytes: Uint8Array) => void>();
  private readonly ptyEarlyBufs = new Map<number, Uint8Array[]>();
  private nextMountId = 1;
  private cmdChain: Promise<void> = Promise.resolve();
  private pendingReplyResolve: (() => void) | null = null;
  private resolveExit!: (r: ExitResult) => void;
  private stopped = false;
  private onlineCpus: number;
  private displayMode: DisplayMode;
  private renderer: WebGpuRenderer | null = null;
  private bufferedWire: Uint8Array[] = [];
  private outputListeners = new Set<(bytes: Uint8Array) => void>();
  private windowCountListeners = new Set<(count: number) => void>();
  private windowsListeners = new Set<(windows: WmWindowInfo[], activeId: number) => void>();
  private cursorListeners = new Set<(cursor: number) => void>();
  private lastWindows: WmWindowInfo[] = [];
  private lastActiveId = 0;
  private outputCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private keyMods = 0;

  readonly evdev: Evdev;

  constructor(
    worker: Worker,
    ioWorker: Worker,
    cmdCtrlSab: SharedArrayBuffer,
    cmdDataSab: SharedArrayBuffer,
    vfsCtrlSab: SharedArrayBuffer,
    vfsDataSab: SharedArrayBuffer,
    inputSab: SharedArrayBuffer,
    opts: CreateKernelOptions,
  ) {
    this.worker = worker;
    this.ioWorker = ioWorker;
    this.cmdline = opts.cmdline ?? "linuxemu x86_64";
    this.onlineCpus = opts.cpus ?? 1;
    this.displayMode = opts.display ?? { width: 1024, height: 640 };

    this.cmdCtrl = new Int32Array(cmdCtrlSab);
    this.cmdData = new Uint8Array(cmdDataSab);
    this.vfsCtrl = new Int32Array(vfsCtrlSab);
    this.vfsData = new Uint8Array(vfsDataSab);
    this.inputHdr = new Int32Array(inputSab, 0, 4);
    this.inputData = new Uint8Array(inputSab, 16);
    Atomics.store(this.inputHdr, 2, this.displayMode.width);
    Atomics.store(this.inputHdr, 3, this.displayMode.height);

    this.exited = new Promise<ExitResult>((resolve) => { this.resolveExit = resolve; });
    this.output = new ReadableStream<Uint8Array>({
      start: (c) => { this.outputCtrl = c; },
      cancel: () => { this.outputCtrl = null; },
    });

    const pushInput = (kind: number, a = 0, b = 0, c = 0, d = 0) => {
      const head = Atomics.load(this.inputHdr, 0);
      const tail = Atomics.load(this.inputHdr, 1);
      if (((head - tail) >>> 0) >= INPUT_RING_CAP - 1) return;
      const slot = (head % INPUT_RING_CAP) * 24;
      const dv = new DataView(this.inputData.buffer, this.inputData.byteOffset + slot, 24);
      dv.setUint32(0, kind >>> 0, true);
      dv.setUint32(4, a >>> 0, true);
      dv.setUint32(8, b >>> 0, true);
      dv.setUint32(12, c >>> 0, true);
      dv.setUint32(16, d >>> 0, true);
      dv.setUint32(20, 0, true);
      Atomics.store(this.inputHdr, 0, (head + 1) >>> 0);
      // Wake worker if sleeping
      Atomics.notify(this.cmdCtrl, 0, 1);
    };

    this.evdev = {
      moveTo: (nx, ny) => {
        const x = Math.max(0, Math.min(this.displayMode.width - 1, Math.round(nx * this.displayMode.width)));
        const y = Math.max(0, Math.min(this.displayMode.height - 1, Math.round(ny * this.displayMode.height)));
        this.lastPointerX = x;
        this.lastPointerY = y;
        pushInput(EV_MOUSE_MOVE, x, y, 0, this.keyMods);
      },
      tabletButton: (code, pressed) => {
        const btn = code === 0x110 ? 1 : code === 0x111 ? 3 : 2;
        pushInput(pressed ? EV_MOUSE_DOWN : EV_MOUSE_UP, this.lastPointerX, this.lastPointerY, btn, this.keyMods);
      },
      tabletWheel: (delta) => {
        // display.ts passes +1 for scroll up, -1 for scroll down; wm.ren expects <0 up, >0 down
        pushInput(EV_MOUSE_WHEEL, this.lastPointerX, this.lastPointerY, (-delta) | 0, this.keyMods);
      },
      key: (code, pressed) => {
        // Track shift/ctrl/alt modifier bits for pure-Ren WM (Alt+Tab, Alt+F4)
        if (code === 42 || code === 54) this.keyMods = pressed ? (this.keyMods | 1) : (this.keyMods & ~1);
        if (code === 29 || code === 97) this.keyMods = pressed ? (this.keyMods | 4) : (this.keyMods & ~4);
        if (code === 56 || code === 100) this.keyMods = pressed ? (this.keyMods | 8) : (this.keyMods & ~8);
        const sym = linuxKeyToKeysym(code, (this.keyMods & 1) !== 0);
        pushInput(pressed ? EV_KEY_DOWN : EV_KEY_UP, code + 8, sym, this.keyMods, 0);
      },
    };

    worker.addEventListener("message", (ev: MessageEvent) => {
      const m = ev.data;
      if (!m) return;
      if (m.type === "cmd-reply") {
        const fn = this.pendingReplyResolve;
        this.pendingReplyResolve = null;
        fn?.();
      } else if (m.type === "wgpu-wire") {
        const bytes = m.bytes as Uint8Array;
        if (this.renderer) this.renderer.feedWireBytes(bytes);
        else this.bufferedWire.push(bytes);
      } else if (m.type === "vfs-rpc") {
        void this.handleVfsRpc(m.req as Uint8Array);
      } else if (m.type === "sif-read") {
        void this.handleSifRead(m.mountId as number, m.offset as number, m.length as number);
      } else if (m.type === "pty-out") {
        const pid = m.pid as number;
        const bytes = m.bytes as Uint8Array;
        const handler = this.ptyOutHandlers.get(pid);
        if (handler) {
          handler(bytes);
        } else {
          let q = this.ptyEarlyBufs.get(pid);
          if (!q) { q = []; this.ptyEarlyBufs.set(pid, q); }
          q.push(bytes);
        }
      } else if (m.type === "console") {
        const bytes = m.bytes as Uint8Array;
        try { this.outputCtrl?.enqueue(bytes); } catch {}
        for (const l of this.outputListeners) { try { l(bytes); } catch {} }
      } else if (m.type === "window-count") {
        for (const l of this.windowCountListeners) { try { l(m.count as number); } catch {} }
      } else if (m.type === "windows") {
        this.lastWindows = m.windows as WmWindowInfo[];
        this.lastActiveId = m.activeId as number;
        for (const l of this.windowsListeners) { try { l(this.lastWindows, this.lastActiveId); } catch {} }
      } else if (m.type === "cursor") {
        const cur = m.cursor as number;
        if (this.renderer) {
          const css = cur === 1 ? "ew-resize" : cur === 2 ? "ns-resize" : cur === 3 ? "nwse-resize" : cur === 4 ? "nesw-resize" : "default";
          this.renderer.canvas.style.cursor = css;
        }
        for (const l of this.cursorListeners) { try { l(cur); } catch {} }
      } else if (m.type === "fatal") {
        opts.log?.(`[linuxemu] ${m.message}`);
        this.finishExit({ code: 255, kind: "fatal", reason: m.message });
      } else if (m.type === "exit") {
        this.finishExit({ code: m.code ?? 0, kind: "halt" });
      }
    });
  }

  get display() {
    return { mode: this.displayMode };
  }

  private finishExit(res: ExitResult): void {
    if (this.stopped) return;
    this.stopped = true;
    try { this.outputCtrl?.close(); } catch {}
    this.resolveExit(res);
  }

  onOutput(listener: (bytes: Uint8Array) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }

  onWindowCount(listener: (count: number) => void): () => void {
    this.windowCountListeners.add(listener);
    return () => this.windowCountListeners.delete(listener);
  }

  onWindows(listener: (windows: WmWindowInfo[], activeId: number) => void): () => void {
    this.windowsListeners.add(listener);
    listener(this.lastWindows, this.lastActiveId);
    return () => this.windowsListeners.delete(listener);
  }

  onCursor(listener: (cursor: number) => void): () => void {
    this.cursorListeners.add(listener);
    return () => this.cursorListeners.delete(listener);
  }

  async wmAction(action: "focus" | "toggle" | "minimize" | "close", winId: number): Promise<void> {
    const code = action === "focus" ? 1 : action === "toggle" ? 2 : action === "minimize" ? 3 : 4;
    await this.sendCmd(encodeCmd(22, (b) => { b.u32(code); b.u32(winId); }));
  }

  write(_data: Uint8Array | string): void {}
  resize(_cols: number, _rows: number): void {}
  frame(_out?: Uint8ClampedArray): null { return null; }
  requestFrame(): void {}

  async attachCanvas(canvas: HTMLCanvasElement): Promise<void> {
    if (this.renderer && this.renderer.canvas === canvas) return;
    const isMobile =
      (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) ||
      /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent ?? "");
    const maxDpr = isMobile ? 1 : 2;
    const r = await WebGpuRenderer.create(canvas, this.displayMode.width, this.displayMode.height, maxDpr);
    if (!r) throw new Error("WebGPU is unavailable in this browser. Enable WebGPU (Chrome/Edge/Safari 26+) to run the linuxemu WebGPU desktop.");
    this.renderer = r;
    for (const chunk of this.bufferedWire) r.feedWireBytes(chunk);
    this.bufferedWire.length = 0;
    const dpr = Math.min(Math.max(1, Math.round(r.dpr)), maxDpr);
    await this.sendCmd(encodeCmd(23, (b) => { b.u32(dpr); }));
    // Trigger initial WM composite
    await this.sendCmd(encodeCmd(21, (b) => { b.u32(this.displayMode.width); b.u32(this.displayMode.height); }));
  }

  updateDisplaySize(size?: DisplaySize): void {
    if (!size) return;
    const w = Math.max(320, Math.round(size.width));
    const h = Math.max(200, Math.round(size.height));
    if (w === this.displayMode.width && h === this.displayMode.height) return;
    this.displayMode = { width: w, height: h };
    Atomics.store(this.inputHdr, 2, w);
    Atomics.store(this.inputHdr, 3, h);
    this.renderer?.resize(w, h);
    void this.sendCmd(encodeCmd(21, (b) => { b.u32(w); b.u32(h); })).catch(() => {});
  }

  private sendCmd(pkt: Uint8Array): Promise<{ status: number; payload: Uint8Array }> {
    const run = async (): Promise<{ status: number; payload: Uint8Array }> => {
      if (this.stopped) throw new Error("linuxemu session has stopped.");
      if (pkt.byteLength > this.cmdData.byteLength) throw new Error("Command packet exceeds shared buffer size.");
      this.cmdData.set(pkt, 0);
      Atomics.store(this.cmdCtrl, 1, pkt.byteLength);
      const waitReply = new Promise<void>((resolve) => { this.pendingReplyResolve = resolve; });
      Atomics.store(this.cmdCtrl, 0, 1); // REQ_READY
      Atomics.notify(this.cmdCtrl, 0, 1);
      await waitReply;
      const rlen = Atomics.load(this.cmdCtrl, 1);
      const frame = this.cmdData.slice(0, rlen);
      Atomics.store(this.cmdCtrl, 0, 0); // IDLE
      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      return { status: dv.getUint16(2, true), payload: frame.slice(8) };
    };
    const p = this.cmdChain.then(run, run);
    this.cmdChain = p.then(() => {}, () => {});
    return p;
  }

  private async handleVfsRpc(req: Uint8Array): Promise<void> {
    const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
    const op = dv.getUint32(0, true);
    const mid = dv.getUint32(4, true);
    const fs = this.fsByMountId.get(mid);

    const parts: Uint8Array[] = [];
    const u32 = (v: number) => { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); parts.push(new Uint8Array(b)); };
    const i32 = (v: number) => { const b = new ArrayBuffer(4); new DataView(b).setInt32(0, v | 0, true); parts.push(new Uint8Array(b)); };
    const u64 = (v: number | bigint) => { const b = new ArrayBuffer(8); new DataView(b).setBigUint64(0, BigInt(v), true); parts.push(new Uint8Array(b)); };

    const normRel = (raw: string) => {
      if (!raw || raw === "/") return "/";
      return raw.startsWith("/") ? raw : "/" + raw;
    };

    try {
      if (!fs) {
        i32(-2);
      } else if (op === 1) { // STAT
        const plen = dv.getUint32(8, true);
        const p = normRel(dec.decode(req.subarray(12, 12 + plen)));
        const st = await fs.getattr(p);
        i32(0); u32(kindToVnode(st.type)); u32(st.mode ?? 0o644); u32(0); u64(st.size ?? 0);
      } else if (op === 2) { // READ
        const plen = dv.getUint32(8, true);
        const p = normRel(dec.decode(req.subarray(12, 12 + plen)));
        const st = await fs.getattr(p);
        const size = st.size ?? 0;
        const f = await fs.open(p, { read: true, write: false, truncate: false, append: false });
        try {
          const data = size > 0 ? await f.read(0, size) : new Uint8Array(0);
          i32(0); u32(data.byteLength); parts.push(data);
        } finally { await f.close?.(); }
      } else if (op === 3) { // PREAD
        const off = Number(dv.getBigUint64(8, true));
        const cnt = dv.getUint32(16, true);
        const plen = dv.getUint32(20, true);
        const p = normRel(dec.decode(req.subarray(24, 24 + plen)));
        const f = await fs.open(p, { read: true, write: false, truncate: false, append: false });
        try {
          const data = await f.read(off, cnt);
          i32(0); u32(data.byteLength); parts.push(data);
        } finally { await f.close?.(); }
      } else if (op === 4) { // READLINK
        const plen = dv.getUint32(8, true);
        const p = normRel(dec.decode(req.subarray(12, 12 + plen)));
        if (!fs.readlink) i32(-22);
        else {
          const tgt = await fs.readlink(p);
          const u = enc.encode(tgt);
          i32(0); u32(u.byteLength); parts.push(u);
        }
      } else if (op === 5) { // READDIR
        const plen = dv.getUint32(8, true);
        const p = normRel(dec.decode(req.subarray(12, 12 + plen)));
        const ents = await fs.readdir(p);
        i32(0); u32(ents.length);
        for (const e of ents) { const u = enc.encode(e.name); u32(u.byteLength); parts.push(u); }
      } else {
        i32(-38);
      }
    } catch {
      parts.length = 0;
      i32(-2);
    }

    let len = 0;
    for (const p of parts) len += p.byteLength;
    if (4 + len > this.vfsData.byteLength) {
      // Truncate safely with error if exceeds shared buffer
      new DataView(this.vfsData.buffer).setUint32(0, 4, true);
      new DataView(this.vfsData.buffer).setInt32(4, -12, true);
      Atomics.store(this.vfsCtrl, 1, 8);
    } else {
      new DataView(this.vfsData.buffer).setUint32(0, len, true);
      let o = 4;
      for (const p of parts) { this.vfsData.set(p, o); o += p.byteLength; }
      Atomics.store(this.vfsCtrl, 1, 4 + len);
    }
    Atomics.store(this.vfsCtrl, 0, 1);
    Atomics.notify(this.vfsCtrl, 0, 1);
  }

  private async handleSifRead(mountId: number, offset: number, length: number): Promise<void> {
    const archive = this.sifByMountId.get(mountId);
    let got = 0;
    try {
      if (archive && length > 0 && offset >= 0 && offset < archive.size) {
        const want = Math.min(length, this.vfsData.byteLength, archive.size - offset);
        const bytes = await archive.read(offset, want);
        got = Math.min(bytes.byteLength, want);
        if (got > 0) this.vfsData.set(bytes.subarray(0, got), 0);
      }
    } catch {
      got = -1;
    }
    Atomics.store(this.vfsCtrl, 1, got);
    Atomics.store(this.vfsCtrl, 0, 1);
    Atomics.notify(this.vfsCtrl, 0, 1);
  }

  async mountSif(path: string, archive: SifArchive): Promise<SifMountHandle> {
    const mid = this.nextMountId++;
    this.sifByMountId.set(mid, archive);
    const registerInIoWorker = (src: SifArchive) => {
      const desc = src.workerDescriptor?.();
      if (desc) {
        const transfer = desc.kind === "remote" && desc.initialWindow0 ? [desc.initialWindow0.buffer] : [];
        this.ioWorker.postMessage({ type: "register-sif", mountId: mid, desc }, transfer as unknown as StructuredSerializeOptions);
      } else {
        this.ioWorker.postMessage({ type: "unregister-sif", mountId: mid });
      }
    };
    registerInIoWorker(archive);
    const { status } = await this.sendCmd(encodeCmd(3, (b) => {
      b.u32(mid);
      b.u64(archive.size);
      b.str(path);
    }));
    if (status !== 0) {
      this.sifByMountId.delete(mid);
      this.ioWorker.postMessage({ type: "unregister-sif", mountId: mid });
      throw new Error(`Failed to mount SIF archive at ${path}.`);
    }
    return {
      path,
      setSource: (next: SifArchive) => {
        if (this.sifByMountId.has(mid)) {
          this.sifByMountId.set(mid, next);
          registerInIoWorker(next);
        }
      },
      unmount: async () => {
        this.sifByMountId.delete(mid);
        this.ioWorker.postMessage({ type: "unregister-sif", mountId: mid });
      },
    };
  }

  async writeGuestFile(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    await this.sendCmd(encodeCmd(14, (b) => { b.str(path); b.u32(mode); b.bytes(data); }));
  }

  async symlinkGuest(linkPath: string, target: string): Promise<void> {
    await this.sendCmd(encodeCmd(20, (b) => { b.str(linkPath); b.str(target); }));
  }

  async mount(path: string, source: FsSource, opts?: MountOptions): Promise<Mount> {
    const fs: Fs = isFs(source) ? source : new MemoryFs(source as FsTree);
    const mid = this.nextMountId++;
    this.fsByMountId.set(mid, fs);
    await this.sendCmd(encodeCmd(2, (b) => {
      b.u32(mid);
      b.u32(opts?.readOnly ? 1 : 0);
      b.str(path);
    }));
    const m: Mount = {
      path,
      unmount: async () => {
        this.fsByMountId.delete(mid);
        this.mounts.delete(path);
        await fs.close?.();
      },
    };
    this.mounts.set(path, m);
    return m;
  }

  async addCommand(name: string, handler: HostCommand): Promise<void> {
    this.commands.set(name, handler);
  }

  async removeCommand(name: string): Promise<void> {
    this.commands.delete(name);
  }

  async stats(): Promise<InstanceStats> {
    const { payload } = await this.sendCmd(encodeCmd(16));
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return {
      cpus: this.onlineCpus,
      steps: payload.length >= 8 ? Number(dv.getBigUint64(0, true)) : 0,
      syscalls: payload.length >= 16 ? Number(dv.getBigUint64(8, true)) : 0,
      aliveProcs: payload.length >= 20 ? dv.getUint32(16, true) : 0,
      windows: payload.length >= 24 ? dv.getUint32(20, true) : 0,
      glDraws: payload.length >= 28 ? dv.getUint32(24, true) : 0,
      vkCalls: payload.length >= 32 ? dv.getUint32(28, true) : 0,
      jitBlocks: 0,
    };
  }

  async listPorts(): Promise<number[]> {
    const { payload } = await this.sendCmd(encodeCmd(9));
    if (payload.length < 4) return [];
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const n = dv.getUint32(0, true);
    const ports: number[] = [];
    for (let i = 0; i < n && 4 + (i + 1) * 4 <= payload.length; i++) {
      ports.push(dv.getUint32(4 + i * 4, true));
    }
    return ports.sort((a, b) => a - b);
  }

  private buildEnvList(env?: Record<string, string>, user?: string): string[] {
    const base: Record<string, string> = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: user === "root" ? "/root" : "/home/user",
      TERM: "xterm-256color",
      DISPLAY: ":0",
      LANG: "C.UTF-8",
      USER: user ?? "user",
      ...env,
    };
    return Object.entries(base).map(([k, v]) => `${k}=${v}`);
  }

  spawn(file: string | undefined, args: readonly string[] | undefined, opts: PipeOptions): Promise<Subprocess>;
  spawn(file?: string, args?: readonly string[], opts?: PtyOptions): Promise<Pty>;
  async spawn(file = "/bin/sh", args: readonly string[] = [], opts?: PtyOptions | PipeOptions): Promise<Pty | Subprocess> {
    const isPty = opts?.pty !== false;
    const cols = isPty ? ((opts as PtyOptions)?.cols ?? 80) : 80;
    const rows = isPty ? ((opts as PtyOptions)?.rows ?? 24) : 24;
    const argv = [file, ...args];
    const envList = this.buildEnvList(opts?.env, opts?.user);
    const croot = opts?.containerRoot ?? "";

    const { status, payload } = await this.sendCmd(encodeCmd(4, (b) => {
      b.u32(isPty ? 1 : 0);
      b.u32(cols);
      b.u32(rows);
      b.str(croot);
      b.u32(argv.length);
      for (const a of argv) b.str(a);
      b.u32(envList.length);
      for (const e of envList) b.str(e);
    }));
    if (status !== 0 || payload.length < 4) {
      throw new Error(`Failed to spawn ${file} in linuxemu.`);
    }
    const pid = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);

    let exitCode: number | null = null;
    let closed = false;
    let resolveEnded!: (e: PtyEnd) => void;
    const ended = new Promise<PtyEnd>((r) => { resolveEnded = r; });

    const finish = (end: PtyEnd) => {
      if (closed) return;
      closed = true;
      if (end.type === "exit") exitCode = end.exitCode;
      resolveEnded(end);
    };

    opts?.signal?.addEventListener("abort", () => {
      void this.sendCmd(encodeCmd(17, (b) => b.u32(pid))).catch(() => {});
      finish({ type: "closed" });
    }, { once: true });

    if (isPty) {
      let curCols = cols, curRows = rows;
      const output = new ReadableStream<Uint8Array>({
        start: (ctrl) => {
          const push = (bytes: Uint8Array) => {
            if (!closed && bytes.byteLength > 0) {
              try { ctrl.enqueue(bytes); } catch {}
            }
          };
          this.ptyOutHandlers.set(pid, push);
          const early = this.ptyEarlyBufs.get(pid);
          if (early) {
            this.ptyEarlyBufs.delete(pid);
            for (const c of early) push(c);
          }
          const poll = async () => {
            while (!closed && !this.stopped) {
              try {
                const pr = await this.sendCmd(encodeCmd(18, (b) => b.u32(pid)));
                const dv = new DataView(pr.payload.buffer, pr.payload.byteOffset, pr.payload.byteLength);
                const alive = pr.payload.length >= 4 ? dv.getUint32(0, true) : 0;
                const ec = pr.payload.length >= 8 ? dv.getInt32(4, true) : 0;
                if (!alive) {
                  const rd2 = await this.sendCmd(encodeCmd(7, (b) => { b.u32(pid); b.u32(16384); }));
                  if (rd2.payload.length > 0) push(rd2.payload);
                  this.ptyOutHandlers.delete(pid);
                  try { ctrl.close(); } catch {}
                  finish({ type: "exit", exitCode: ec });
                  return;
                }
              } catch {
                this.ptyOutHandlers.delete(pid);
                try { ctrl.close(); } catch {}
                finish({ type: "lost" });
                return;
              }
              await new Promise((r) => setTimeout(r, 120));
            }
            this.ptyOutHandlers.delete(pid);
            try { ctrl.close(); } catch {}
          };
          void poll();
        },
      });
      const pty: Pty = {
        pid,
        pts: pid,
        get cols() { return curCols; },
        get rows() { return curRows; },
        get exitCode() { return exitCode; },
        version: 1,
        features: 0,
        sessionId: undefined,
        output,
        ended,
        write: async (data) => {
          const u = typeof data === "string" ? enc.encode(data) : data;
          if (u.byteLength === 0 || closed) return;
          await this.sendCmd(encodeCmd(6, (b) => { b.u32(pid); b.bytes(u); }));
        },
        resize: (c, r) => {
          curCols = c; curRows = r;
          void this.sendCmd(encodeCmd(8, (b) => { b.u32(pid); b.u32(c); b.u32(r); })).catch(() => {});
        },
        kill: () => { void this.sendCmd(encodeCmd(17, (b) => b.u32(pid))).catch(() => {}); },
        close: async () => {
          if (!closed) {
            await this.sendCmd(encodeCmd(17, (b) => b.u32(pid))).catch(() => {});
            finish({ type: "closed" });
          }
        },
        [Symbol.asyncDispose]: async () => { await pty.close(); },
      };
      return pty;
    }

    // Subprocess (pipes)
    let outCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let errCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stdout = new ReadableStream<Uint8Array>({ start: (c) => { outCtrl = c; } });
    const stderr = new ReadableStream<Uint8Array>({ start: (c) => { errCtrl = c; } });
    const stdin = new WritableStream<Uint8Array | string>({
      write: async (chunk) => {
        const u = typeof chunk === "string" ? enc.encode(chunk) : chunk;
        if (u.byteLength > 0 && !closed) {
          await this.sendCmd(encodeCmd(19, (b) => { b.u32(pid); b.bytes(u); }));
        }
      },
    });
    const pollPipe = async () => {
      while (!closed && !this.stopped) {
        try {
          const pr = await this.sendCmd(encodeCmd(18, (b) => b.u32(pid)));
          if (pr.payload.length >= 16) {
            const dv = new DataView(pr.payload.buffer, pr.payload.byteOffset, pr.payload.byteLength);
            const alive = dv.getUint32(0, true);
            const ec = dv.getInt32(4, true);
            const slen = dv.getUint32(8, true);
            const elen = dv.getUint32(12, true);
            if (slen > 0) outCtrl?.enqueue(pr.payload.slice(16, 16 + slen));
            if (elen > 0) errCtrl?.enqueue(pr.payload.slice(16 + slen, 16 + slen + elen));
            if (!alive) {
              try { outCtrl?.close(); } catch {}
              try { errCtrl?.close(); } catch {}
              finish({ type: "exit", exitCode: ec });
              return;
            }
          }
        } catch {
          try { outCtrl?.close(); } catch {}
          try { errCtrl?.close(); } catch {}
          finish({ type: "lost" });
          return;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    void pollPipe();

    const sub: Subprocess = {
      pid,
      get exitCode() { return exitCode; },
      version: 1,
      features: 0,
      stdin,
      stdout,
      stderr,
      ended,
      kill: () => { void this.sendCmd(encodeCmd(17, (b) => b.u32(pid))).catch(() => {}); },
      close: async () => {
        if (!closed) {
          await this.sendCmd(encodeCmd(17, (b) => b.u32(pid))).catch(() => {});
          finish({ type: "closed" });
        }
      },
      [Symbol.asyncDispose]: async () => { await sub.close(); },
    };
    return sub;
  }

  exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
  exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
  async exec(file: string, args: readonly string[] = [], opts?: ExecOptions): Promise<ExecResult<string> | ExecResult<Uint8Array>> {
    const sub = await this.spawn(file, args, {
      pty: false,
      env: opts?.env,
      cwd: opts?.cwd,
      user: opts?.user,
      signal: opts?.signal,
      containerRoot: opts?.containerRoot,
    });
    if (opts?.input !== undefined) {
      const w = sub.stdin.getWriter();
      await w.write(opts.input);
      await w.close();
    }
    const readAll = async (s: ReadableStream<Uint8Array>) => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      const r = s.getReader();
      for (;;) {
        const { done, value } = await r.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { out.set(c, o); o += c.byteLength; }
      return out;
    };
    const [outBytes, errBytes, end] = await Promise.all([readAll(sub.stdout), readAll(sub.stderr), sub.ended]);
    const exitCode = end.type === "exit" ? end.exitCode : null;
    if (opts?.encoding === "buffer") {
      return { exitCode, stdout: outBytes, stderr: errBytes };
    }
    return { exitCode, stdout: dec.decode(outBytes), stderr: dec.decode(errBytes) };
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const open = await this.sendCmd(encodeCmd(10, (b) => b.u32(port)));
    if (open.status !== 0 || open.payload.length < 4) {
      throw new Error(`Connection refused on guest localhost:${port}`);
    }
    const cid = new DataView(open.payload.buffer, open.payload.byteOffset, 4).getUint32(0, true);
    try {
      const body = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
      let head = `${req.method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n`;
      req.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "host" && k.toLowerCase() !== "connection") head += `${k}: ${v}\r\n`;
      });
      if (body.byteLength > 0) head += `Content-Length: ${body.byteLength}\r\n`;
      head += "\r\n";
      const hb = enc.encode(head);
      const full = new Uint8Array(hb.byteLength + body.byteLength);
      full.set(hb, 0);
      full.set(body, hb.byteLength);
      await this.sendCmd(encodeCmd(11, (b) => { b.u32(cid); b.bytes(full); }));

      const chunks: Uint8Array[] = [];
      let total = 0;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const rv = await this.sendCmd(encodeCmd(12, (b) => { b.u32(cid); b.u32(32768); }));
        if (rv.payload.length < 4) break;
        const eof = new DataView(rv.payload.buffer, rv.payload.byteOffset, 4).getUint32(0, true);
        if (rv.payload.length > 4) {
          const data = rv.payload.slice(4);
          chunks.push(data);
          total += data.byteLength;
        }
        if (eof) break;
        if (rv.payload.length <= 4) await new Promise((r) => setTimeout(r, 15));
      }
      const raw = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { raw.set(c, o); o += c.byteLength; }
      // Parse HTTP/1.x status line + headers
      let sep = -1;
      for (let i = 0; i + 3 < raw.length; i++) {
        if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) { sep = i; break; }
      }
      if (sep < 0) return new Response(raw, { status: 200 });
      const hdrText = dec.decode(raw.subarray(0, sep));
      const lines = hdrText.split("\r\n");
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)\s*(.*)$/.exec(lines[0] || "");
      const statusCode = statusMatch ? Number(statusMatch[1]) : 200;
      const headers = new Headers();
      for (let i = 1; i < lines.length; i++) {
        const col = lines[i].indexOf(":");
        if (col > 0) headers.append(lines[i].slice(0, col).trim(), lines[i].slice(col + 1).trim());
      }
      return new Response(raw.slice(sep + 4), { status: statusCode, headers });
    } finally {
      await this.sendCmd(encodeCmd(13, (b) => b.u32(cid))).catch(() => {});
    }
  }

  async stop(res?: { code?: number; reason?: string }): Promise<ExitResult> {
    if (!this.stopped) {
      await this.sendCmd(encodeCmd(99)).catch(() => {});
      this.worker.terminate();
      this.ioWorker.terminate();
      this.finishExit({ code: res?.code ?? 0, kind: "stop", reason: res?.reason });
    }
    return this.exited;
  }
}

export async function createKernel(options: CreateKernelOptions = {}): Promise<WorkerKernel> {
  if (typeof SharedArrayBuffer === "undefined") {
    throw new Error("linuxemu requires cross-origin isolation (SharedArrayBuffer). Reload the page so the isolation headers take effect.");
  }
  const mobile =
    (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) ||
    /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent ?? "");
  const explicitCpus = Number(new URLSearchParams(location.search).get("cpus"));
  const base = new URL("./linuxemu/", document.baseURI);
  const worker = new Worker(new URL("./kernel.worker.ts", import.meta.url), { type: "module" });
  const ioWorker = new Worker(new URL("./io.worker.ts", import.meta.url), { type: "module" });
  const ioChannel = new MessageChannel();
  const cmdCtrlSab = new SharedArrayBuffer(16);
  const cmdDataSab = new SharedArrayBuffer((mobile ? 2 : 16) * 1024 * 1024);
  const vfsCtrlSab = new SharedArrayBuffer(16);
  const vfsDataSab = new SharedArrayBuffer((mobile ? 2 : 16) * 1024 * 1024);
  const inputSab = new SharedArrayBuffer(16 + INPUT_RING_CAP * 24);

  ioWorker.addEventListener("message", (ev: MessageEvent) => {
    const m = ev.data;
    if (!m || !options.ioActivity) return;
    if (m.type === "io-start") options.ioActivity.beginExternal(m.reqId, m.label);
    else if (m.type === "io-bytes") options.ioActivity.receiveExternal(m.reqId, m.bytes);
    else if (m.type === "io-end") options.ioActivity.endExternal(m.reqId, m.label, m.totalBytes);
  });
  ioWorker.postMessage(
    { type: "init", vfsCtrlSab, vfsDataSab, origin: location.origin, kernelPort: ioChannel.port2, mobile },
    [ioChannel.port2],
  );

  const width = options.display?.width ?? 1024;
  const height = options.display?.height ?? 640;
  // On mobile/iOS WebKit, default to 1 vCPU (unshared lazily-growing 16 MiB -> 512 MiB WASM memory,
  // zero nested vCPU workers) to stay well within iOS WKWebView Jetsam limits unless ?cpus=N is requested.
  const defaultCpus = mobile && !(Number.isInteger(explicitCpus) && explicitCpus > 0) ? 1 : (options.cpus ?? 1);
  const cpus = Math.max(1, Math.min(8, defaultCpus));

  const kernel = new LinuxEmuKernel(worker, ioWorker, cmdCtrlSab, cmdDataSab, vfsCtrlSab, vfsDataSab, inputSab, {
    ...options,
    cpus,
    display: { width, height },
  });

  await new Promise<void>((resolve, reject) => {
    const onMsg = (ev: MessageEvent) => {
      const m = ev.data;
      if (m?.type === "progress") {
        options.onProgress?.(m.event);
      } else if (m?.type === "ready") {
        worker.removeEventListener("message", onMsg);
        resolve();
      } else if (m?.type === "fatal") {
        worker.removeEventListener("message", onMsg);
        reject(new Error(m.message || "linuxemu worker failed to start"));
      }
    };
    worker.addEventListener("message", onMsg);
    worker.addEventListener("error", (e) => reject(new Error(e.message || "linuxemu worker error")), { once: true });
    options.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new Error("Aborted")), { once: true });
    worker.postMessage({
      type: "init",
      wasmUrl: new URL("linuxemu.wasm", base).href,
      smpWasmUrl: new URL("linuxemu-smp.wasm", base).href,
      vcpuWorkerUrl: new URL("vcpu.worker.mjs", base).href,
      busyboxUrl: new URL("busybox", base).href,
      neuroTermUrl: new URL("neuro-term", base).href,
      neuroFilesUrl: new URL("neuro-files", base).href,
      straceUrl: new URL("strace", base).href,
      cpus,
      mobile,
      // On iOS/mobile WebKit, disable dynamic WASM-JIT by default: Apple JSC's OMG tier-up of the
      // 48 KiB `_translate_block` function spikes WebContent RSS by +150-216 MiB (triggering iOS
      // Jetsam when the first app opens). Desktop keeps full WASM-JIT; mobile can opt in with ?jit=1.
      noJit: new URLSearchParams(location.search).get("nojit") === "1" || (mobile && new URLSearchParams(location.search).get("jit") !== "1"),
      width,
      height,
      cmdCtrlSab,
      cmdDataSab,
      vfsCtrlSab,
      vfsDataSab,
      inputSab,
      ioPort: ioChannel.port1,
    }, [ioChannel.port1]);
  });

  if (options.mounts) {
    for (const [path, fs] of Object.entries(options.mounts)) {
      await kernel.mount(path, fs);
    }
  }
  if (options.commands) {
    for (const [name, handler] of Object.entries(options.commands)) {
      await kernel.addCommand(name, handler);
    }
  }
  options.log?.(`linuxemu x86_64 ready (${cpus} vCPU${cpus === 1 ? "" : "s"}, pure-Ren WebGPU WM + OpenGL + Vulkan)\n`);
  return kernel;
}
