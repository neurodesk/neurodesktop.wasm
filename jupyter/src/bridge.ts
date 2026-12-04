export const DRIVE_NAME = "Neurodesk";

export interface WorkspaceEntry {
  name: string;
  path: string;
  dir: boolean;
  symlink?: boolean;
  size: number;
  mtimeMs: number;
  mounted?: boolean;
}

export interface WorkspaceStat {
  dir: boolean;
  symlink?: boolean;
  size: number;
  mtimeMs: number;
}

export interface CatalogTool {
  tool: string;
  latestBuild: string;
  latestVersion: string;
  builds: { id: string; version: string; date: string }[];
  description?: string;
  categories: string[];
}

export interface ExportWorkspaceResult {
  files: number;
  bytes: number;
  skippedMounted: string[];
}

export type BridgeKernelMessage =
  | { type: "stream"; name: "stdout" | "stderr"; text: string }
  | { type: "display" | "result"; data: Record<string, string> }
  | { type: "error"; ename: string; evalue: string; traceback: string[] };

export interface BridgeKernelHandle {
  readonly build: string;
  readonly python: string;
  readonly ipython: boolean;
  isDead(): boolean;
  execute(code: string, onMessage: (msg: BridgeKernelMessage) => void): Promise<"ok" | "error" | "aborted">;
  interrupt(): void;
  shutdown(): void;
}

export interface BridgeTerminalHandle {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface NeurodeskBridge {
  list(path: string): Promise<WorkspaceEntry[]>;
  stat(path: string): Promise<WorkspaceStat>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unique(dir: string, name: string): Promise<string>;
  selectedContainer(): string;
  selectContainer(id: string): void;
  resolveBuild(requested?: string): Promise<string>;
  catalog(): Promise<CatalogTool[]>;
  runtimeStatus(): string;
  git(argv: string[], cwd?: string, onOutput?: (text: string) => void): Promise<number>;
  loadSampleVolume(): Promise<string>;
  exportWorkspace(): Promise<ExportWorkspaceResult>;
  startKernel(build: string, cwd: string): Promise<BridgeKernelHandle>;
  startTerminal(
    cols: number,
    rows: number,
    cwd: string,
    onData: (text: string) => void,
    onExit: (code: number | null) => void,
    isCancelled?: () => boolean,
  ): Promise<BridgeTerminalHandle>;
  onMountChange(listener: (folderName: string) => void): () => void;
}

/**
 * Returns the parent shell's Neurodesk bridge.
 */
export function getBridge(): NeurodeskBridge {
  const parent = window.parent as (Window & { __neurodesk?: NeurodeskBridge }) | null;
  const bridge = parent?.__neurodesk;
  if (!bridge) {
    throw new Error("Neurodesk host bridge is unavailable. Open JupyterLite through jupyter.html.");
  }
  return bridge;
}

/**
 * Extracts an error message safely across iframe realms (where `instanceof Error` is false).
 */
export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

/**
 * Extracts a POSIX-style error code if present across iframe realms.
 */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
