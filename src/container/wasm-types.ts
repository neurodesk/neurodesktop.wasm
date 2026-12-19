import type { FsAttr } from "unkernel";

/** Exit status of `_wasm` when it cannot run a command, so the wrapper uses the container. */
export const WASM_UNSUPPORTED = 199;

/** The /data workspace as the page reads it (the containers page's Workspace). Paths are relative to /data. */
export interface WorkspaceFiles {
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  stat(path: string): Promise<FsAttr>;
  list(path: string): Promise<{ name: string; path: string; dir: boolean }[]>;
  mkdir(path: string): Promise<void>;
}

export interface WasmRun {
  args: string[];
  /** The guest's working directory. */
  cwd: string;
  files: WorkspaceFiles;
  stdout: (text: string) => Promise<void>;
  stderr: (text: string) => Promise<void>;
  signal: AbortSignal;
}

export interface WasmResult {
  exitCode: number;
  /** Files to write, by workspace path. */
  outputs: Map<string, Uint8Array>;
}

export interface WasmTool {
  /** The Neurodesk tool (container) it stands in for. */
  tool: string;
  /** The upstream version the WebAssembly build reports; only that container version uses it. */
  version: string;
  /** The package and version/commit it comes from. */
  package: string;
  commands: string[];
  /** Runs a command, or returns undefined when the WebAssembly build cannot (the container runs it). */
  run(run: WasmRun): Promise<WasmResult | undefined>;
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** The workspace path (relative to /data) of a guest path, or undefined outside /data. */
export function workspacePath(cwd: string, path: string): string | undefined {
  const absolute = normalize(path.startsWith("/") ? path : `${cwd}/${path}`);
  // The base system mounts the workspace at /work and binds it to /data.
  for (const root of ["/data", "/work"]) {
    if (absolute === root) return "";
    if (absolute.startsWith(`${root}/`)) return absolute.slice(root.length + 1);
  }
  return undefined;
}
