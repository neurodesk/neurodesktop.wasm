import type { Workspace } from "../app/files.ts";

export type NiimathQuickOpId = "smooth2mm" | "otsuMask" | "inm1000";

export interface NiimathQuickOpSpec {
  id: NiimathQuickOpId;
  label: string;
  suffix: string;
  /** Verified `@niivue/niimath` CLI flags placed between `<input>` and `<output>`. */
  args: string[];
  /** Output datatype passed after `<output>` via `-odt <type>`. */
  odt: "float" | "char";
  recommendedColormap: string;
  recommendedOpacity: number;
}

export const MAX_NIIMATH_QUICK_OP_BYTES = 128 * 1024 * 1024;

export const NIIMATH_QUICK_OPS: Record<NiimathQuickOpId, NiimathQuickOpSpec> = {
  smooth2mm: {
    id: "smooth2mm",
    label: "Smooth 2mm (Gaussian)",
    suffix: "_smooth2mm",
    args: ["-s", "2"],
    odt: "float",
    recommendedColormap: "gray",
    recommendedOpacity: 0.7,
  },
  otsuMask: {
    id: "otsuMask",
    label: "Otsu Binary Mask",
    suffix: "_otsu_mask",
    args: ["-otsu", "2", "-bin"],
    odt: "char",
    recommendedColormap: "red",
    recommendedOpacity: 0.45,
  },
  inm1000: {
    id: "inm1000",
    label: "Intensity Normalize (inm 1000)",
    suffix: "_inm1000",
    args: ["-inm", "1000"],
    odt: "float",
    recommendedColormap: "viridis",
    recommendedOpacity: 0.65,
  },
};

export interface NiimathQuickOpResult {
  op: NiimathQuickOpId;
  inputPath: string;
  outputPath: string;
  bytes: number;
  colormap: string;
  opacity: number;
}

function normalizeWorkspaceRelPath(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^\/+/, "");
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\\")) return undefined;
  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part) continue;
    if (part === "." || part === "..") return undefined;
    parts.push(part);
  }
  return parts.length ? parts.join("/") : undefined;
}

/**
 * Validates that a quick-op input is a real in-memory `/data` NIfTI file (never a mounted
 * host folder, symlink, directory, or >128 MiB volume) and that the tab holds write permission.
 */
export function validateNiimathQuickOpInput(
  workspace: Workspace,
  rawPath: string,
  options: { isReadonlyTab?: boolean } = {},
): { cleanPath: string; dir: string; stem: string; size: number } {
  if (options.isReadonlyTab) {
    throw new Error("Refusing to write WASM niimath output while another tab holds the /data write lock.");
  }
  const cleanPath = normalizeWorkspaceRelPath(rawPath);
  if (!cleanPath) {
    throw new Error(`Invalid /data NIfTI path: "${rawPath}"`);
  }
  if (!/\.nii(\.gz)?$/i.test(cleanPath)) {
    throw new Error(`WASM quick ops only support .nii or .nii.gz volumes (got "${cleanPath}").`);
  }
  const topDir = cleanPath.split("/")[0];
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to run WASM quick op inside mounted host folder "/data/${topDir}".`);
  }
  const st = workspace.memory.stat(`/${cleanPath}`);
  if (!st || st.type !== "file") {
    throw new Error(`Volume "/data/${cleanPath}" is not a regular file in /data.`);
  }
  const size = st.size ?? 0;
  if (size <= 0) {
    throw new Error(`Volume "/data/${cleanPath}" is empty.`);
  }
  if (size > MAX_NIIMATH_QUICK_OP_BYTES) {
    throw new Error(
      `Volume "/data/${cleanPath}" (${(size / (1024 * 1024)).toFixed(1)} MiB) exceeds the 128 MiB WASM quick-op limit.`,
    );
  }
  const slash = cleanPath.lastIndexOf("/");
  const dir = slash >= 0 ? cleanPath.slice(0, slash) : "";
  const leaf = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath;
  const stem = leaf.replace(/\.nii(\.gz)?$/i, "") || "volume";
  return { cleanPath, dir, stem, size };
}

/**
 * Synchronously allocates a collision-free filename in `workspace.memory` and commits
 * `outputBytes` in one atomic turn (zero `await` between collision check and write),
 * preventing concurrent quick ops from ever picking the same filename and overwriting each other.
 */
export function commitUniqueMemoryOutput(
  workspace: Workspace,
  dir: string,
  stemWithSuffix: string,
  ext: string,
  outputBytes: Uint8Array,
): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  const topDir = (cleanDir ? cleanDir.split("/")[0] : `${stemWithSuffix}${ext}`);
  if (workspace.folders.has(topDir)) {
    throw new Error(`Refusing to commit WASM output inside mounted host folder "/data/${topDir}".`);
  }
  let candidate = cleanDir ? `${cleanDir}/${stemWithSuffix}${ext}` : `${stemWithSuffix}${ext}`;
  let suffixIdx = 1;
  while (
    workspace.memory.stat(`/${candidate}`) !== undefined ||
    (!cleanDir && workspace.folders.has(candidate))
  ) {
    candidate = cleanDir
      ? `${cleanDir}/${stemWithSuffix}_${suffixIdx}${ext}`
      : `${stemWithSuffix}_${suffixIdx}${ext}`;
    suffixIdx++;
    if (suffixIdx > 10_000) {
      throw new Error(`Could not allocate a unique filename for "${stemWithSuffix}${ext}".`);
    }
  }
  workspace.commitStagedMemoryFiles(new Map<string, Uint8Array>([[candidate, outputBytes]]));
  return candidate;
}

/**
 * Runs a zero-VM in-browser `@niivue/niimath` WebAssembly quick operation on a workspace NIfTI
 * and commits the collision-free output `.nii.gz` atomically into `/data`.
 */
export async function runNiimathQuickOp(
  workspace: Workspace,
  srcPath: string,
  op: NiimathQuickOpId,
  options: { isReadonlyTab?: boolean; signal?: AbortSignal } = {},
): Promise<NiimathQuickOpResult> {
  const spec = NIIMATH_QUICK_OPS[op];
  if (!spec) {
    throw new Error(`Unknown niimath quick op: "${String(op)}"`);
  }
  const { cleanPath, dir, stem } = validateNiimathQuickOpInput(workspace, srcPath, options);

  const { wasmTools } = await import("../container/wasm.ts");
  const niimathTool = wasmTools.find((t) => t.commands.includes("niimath"));
  if (!niimathTool) {
    throw new Error("In-browser WASM niimath worker is not available.");
  }

  const targetPath = await workspace.unique(dir, `${stem}${spec.suffix}.nii.gz`);
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  const logs: string[] = [];

  const result = await niimathTool.run({
    args: [`/data/${cleanPath}`, ...spec.args, `/data/${targetPath}`, "-odt", spec.odt],
    cwd: "/data",
    files: workspace,
    stdout: async (t) => { logs.push(t); },
    stderr: async (t) => { logs.push(t); },
    signal,
  });

  if (!result || result.exitCode !== 0) {
    const detail = logs.join("").trim().slice(0, 240);
    throw new Error(
      `WASM niimath ${spec.label} failed (exit ${result?.exitCode ?? "unknown"})${detail ? `: ${detail}` : ""}`,
    );
  }

  let outputBytes: Uint8Array | undefined;
  for (const [outKey, bytes] of result.outputs) {
    if (outKey.replace(/^\/+/, "") === targetPath || result.outputs.size === 1) {
      outputBytes = bytes;
      break;
    }
  }
  if (!outputBytes || outputBytes.byteLength === 0) {
    throw new Error(`WASM niimath ${spec.label} produced no output bytes.`);
  }

  // Synchronously allocate a collision-free filename and commit atomically (no await gap).
  const finalPath = commitUniqueMemoryOutput(workspace, dir, `${stem}${spec.suffix}`, ".nii.gz", outputBytes);

  return {
    op,
    inputPath: cleanPath,
    outputPath: finalPath,
    bytes: outputBytes.byteLength,
    colormap: spec.recommendedColormap,
    opacity: spec.recommendedOpacity,
  };
}
