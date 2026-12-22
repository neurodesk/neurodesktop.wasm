export type MaybePromise<T> = T | Promise<T>;
export type FsFileType = "file" | "dir" | "symlink";

export interface FsAttr {
  type: FsFileType;
  mode: number;
  size?: number;
  mtimeMs?: number;
  uid?: number;
  gid?: number;
  ino?: bigint;
  nlink?: number;
  version?: number;
}

export interface FsDirEntry {
  name: string;
  type: FsFileType;
  ino?: bigint;
}

export interface FsOpenFlags {
  read: boolean;
  write: boolean;
  truncate: boolean;
  append: boolean;
}

export interface FsSetAttr {
  mode?: number;
  size?: number;
  mtimeMs?: number;
  atimeMs?: number;
  uid?: number;
  gid?: number;
}

export interface FsStatFs {
  blocks: number;
  bfree: number;
  bavail: number;
  bsize: number;
  files?: number;
  ffree?: number;
}

export interface FsFile {
  read(offset: number, length: number): MaybePromise<Uint8Array>;
  write?(offset: number, data: Uint8Array): MaybePromise<number>;
  getattr?(): MaybePromise<FsAttr>;
  setattr?(attr: FsSetAttr): MaybePromise<void>;
  fsync?(): MaybePromise<void>;
  close?(): MaybePromise<void>;
}

export interface Fs {
  getattr(path: string): MaybePromise<FsAttr>;
  readdir(path: string): MaybePromise<FsDirEntry[]>;
  open(path: string, flags: FsOpenFlags): MaybePromise<FsFile>;
  create?(path: string, mode: number): MaybePromise<FsFile>;
  mkdir?(path: string, mode: number): MaybePromise<void>;
  symlink?(path: string, target: string): MaybePromise<void>;
  readlink?(path: string): MaybePromise<string>;
  remove?(path: string, dir: boolean): MaybePromise<void>;
  rename?(from: string, to: string): MaybePromise<void>;
  link?(target: string, path: string): MaybePromise<void>;
  setattr?(path: string, attr: FsSetAttr): MaybePromise<void>;
  statfs?(): MaybePromise<FsStatFs>;
  close?(): MaybePromise<void>;
}

export type FsTreeFile = string | Uint8Array | (() => string | Uint8Array);
export interface FsTree {
  [name: string]: FsTreeFile | FsTree;
}
export type FsSource = Fs | FsTree;

export interface MemoryFsChange {
  type: "create" | "write" | "truncate" | "setattr" | "mkdir" | "symlink" | "remove" | "rename";
  path: string;
  to?: string;
}

export interface MountOptions {
  readOnly?: boolean;
  timeout?: number;
}

export interface Mount {
  readonly path: string;
  unmount(): Promise<void>;
}

export type PtyEnd =
  | { type: "exit"; exitCode: number; signal?: string }
  | { type: "closed" }
  | { type: "lost" };

export interface Pty extends AsyncDisposable {
  readonly pid: number;
  readonly pts: number;
  readonly cols: number;
  readonly rows: number;
  readonly exitCode: number | null;
  readonly version: number;
  readonly features: number;
  readonly sessionId: string | undefined;
  readonly output: ReadableStream<Uint8Array>;
  write(data: Uint8Array | string): Promise<void>;
  resize(cols: number, rows: number, xpixel?: number, ypixel?: number): void;
  kill(signal?: string): void;
  close(): Promise<void>;
  readonly ended: Promise<PtyEnd>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface Subprocess extends AsyncDisposable {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly version: number;
  readonly features: number;
  readonly stdin: WritableStream<Uint8Array | string>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  kill(signal?: string): void;
  close(): Promise<void>;
  readonly ended: Promise<PtyEnd>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface PtyOptions {
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  cwd?: string;
  user?: string;
  signal?: AbortSignal;
  pty?: true;
  containerRoot?: string;
}

export interface PipeOptions {
  env?: Record<string, string>;
  cwd?: string;
  user?: string;
  signal?: AbortSignal;
  pty: false;
  containerRoot?: string;
}

export interface ExecOptions {
  env?: Record<string, string>;
  cwd?: string;
  user?: string;
  input?: string | Uint8Array;
  signal?: AbortSignal;
  timeout?: number;
  encoding?: "utf8" | "buffer";
  containerRoot?: string;
}

export interface ExecResult<T = string> {
  exitCode: number | null;
  stdout: T;
  stderr: T;
  signal?: string;
}

export interface HostCommandContext {
  readonly name: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly stdin: ReadableStream<Uint8Array>;
  readonly stdout: WritableStream<Uint8Array | string>;
  readonly stderr: WritableStream<Uint8Array | string>;
  readonly signal: AbortSignal;
}

export type HostCommandResult =
  | number
  | string
  | Uint8Array
  | { exitCode?: number; signal?: string }
  | void;

export type HostCommand = (ctx: HostCommandContext) => HostCommandResult | Promise<HostCommandResult>;
export type CommandsOption = Record<string, HostCommand>;

export interface BootProgress {
  stage: "download" | "compiled" | "start" | "ready";
  what?: string;
  loaded: number;
  total: number;
  done?: boolean;
}

export interface DisplaySize {
  width: number;
  height: number;
}

export interface DisplayMode {
  width: number;
  height: number;
}

export interface Evdev {
  moveTo(nx: number, ny: number): void;
  tabletButton(code: number, pressed: boolean): void;
  tabletWheel(delta: number): void;
  key(code: number, pressed: boolean): void;
}

export interface ExitResult {
  code: number;
  kind: string;
  reason?: string;
}

export interface InstanceStats {
  cpus: number;
  steps: number;
  syscalls: number;
  aliveProcs: number;
  windows: number;
  glDraws: number;
  vkCalls: number;
  jitBlocks: number;
}

export interface CreateKernelOptions {
  cpus?: number;
  cmdline?: string;
  kernel?: string;
  distro?: unknown;
  onProgress?: (event: BootProgress) => void;
  worker?: boolean;
  memoryMiB?: number;
  memoryFallbackMiB?: number[];
  display?: DisplaySize;
  gpu?: boolean;
  gl?: unknown;
  vk?: boolean;
  mounts?: Record<string, FsSource>;
  commands?: CommandsOption;
  signal?: AbortSignal;
  log?: (message: string) => void;
  ioActivity?: {
    beginExternal(id: number, path: string): void;
    receiveExternal(id: number, count: number): void;
    endExternal(id: number, path: string, totalBytes: number): void;
  };
}

import type { SifWorkerDescriptor } from "./io.worker.ts";

export interface SifArchive {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  workerDescriptor?(): SifWorkerDescriptor;
}

export interface SifMountHandle {
  readonly path: string;
  setSource(archive: SifArchive): void;
  unmount(): Promise<void>;
}

export interface WmWindowInfo {
  id: number;
  active: boolean;
  minimized: boolean;
  maximized: boolean;
  iconId: number;
  title: string;
}

export interface KernelHandle {
  readonly cmdline: string;
  readonly exited: Promise<ExitResult>;
  readonly output: ReadableStream<Uint8Array>;
  readonly memoryMiB: number;
  readonly memory64: boolean;
  readonly display: { readonly mode: DisplayMode | null } | undefined;
  readonly evdev: Evdev | undefined;
  readonly gl: { readonly gpu: { batchScanout: boolean; drawFrame: (ctx: CanvasRenderingContext2D, changed: boolean) => boolean | null } } | undefined;
  readonly mounts: ReadonlyMap<string, Mount>;
  readonly commands: ReadonlyMap<string, HostCommand>;
  onOutput(listener: (bytes: Uint8Array) => void): () => void;
  write(data: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  stop(res?: { code?: number; reason?: string }): Promise<ExitResult>;
  stats(): InstanceStats | Promise<InstanceStats>;
  updateDisplaySize(size?: DisplaySize): void;
  frame(out?: Uint8ClampedArray): unknown | null;
  requestFrame(): void;
  readonly frameSeq: number;
  spawn(file: string | undefined, args: readonly string[] | undefined, opts: PipeOptions): Promise<Subprocess>;
  spawn(file?: string, args?: readonly string[], opts?: PtyOptions): Promise<Pty>;
  exec(file: string, args?: readonly string[], opts?: ExecOptions & { encoding?: "utf8" }): Promise<ExecResult<string>>;
  exec(file: string, args: readonly string[] | undefined, opts: ExecOptions & { encoding: "buffer" }): Promise<ExecResult<Uint8Array>>;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  mount(path: string, fs: FsSource, opts?: MountOptions): Promise<Mount>;
  addCommand(name: string, handler: HostCommand, opts?: { timeout?: number }): Promise<void>;
  removeCommand(name: string, opts?: { timeout?: number }): Promise<void>;
  // LinuxEmu WebGPU Desktop extensions
  attachCanvas?(canvas: HTMLCanvasElement): Promise<void>;
  mountSif?(path: string, archive: SifArchive): Promise<SifMountHandle>;
  listPorts?(): Promise<number[]>;
  onWindowCount?(listener: (count: number) => void): () => void;
  onWindows?(listener: (windows: WmWindowInfo[], activeId: number) => void): () => void;
  onCursor?(listener: (cursor: number) => void): () => void;
  wmAction?(action: "focus" | "toggle" | "minimize" | "close", winId: number): Promise<void>;
  writeGuestFile?(path: string, data: Uint8Array, mode?: number): Promise<void>;
  symlinkGuest?(linkPath: string, target: string): Promise<void>;
}

export type WorkerKernel = KernelHandle;
