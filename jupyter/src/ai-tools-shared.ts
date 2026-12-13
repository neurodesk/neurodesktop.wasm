import {
  DRIVE_NAME,
  errorMessage,
  type BridgeToolDescriptor,
  type BridgeToolValue,
  type CatalogTool,
  type NeurodeskBridge,
  type WorkspaceEntry,
} from "./bridge.ts";
import {
  CMD_COMPARE_IN_NIIVUE,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "./command-ids.ts";
export {
  BLOCKED_META_COMMANDS,
  HEADLESS_INSPECTION_COMMANDS,
  SAFE_AUTO_APPROVE_COMMANDS,
  evaluateAgentCommandPolicy,
  hasVerifiedToolCallApproval,
  isWrappedAgentTool,
  wrapDiscoverCommandsTool,
  wrapExecuteCommandTool,
  type AgentCommandPolicyOptions,
  type AgentCommandPolicyResult,
  type GenericAiToolLike,
} from "./ai-command-policy.ts";
import { NEURODESK_AI_SKILL } from "./ai-skill.ts";
import {
  EEG_SUPPORTED_EXTENSIONS,
  isEegSupportedPath,
  isNiiVueSupportedPath,
  isNiiVueVolumePath,
  makeAiJsonSchema,
  NIIVUE_SUPPORTED_EXTENSIONS,
  NIIVUE_VOLUME_EXTENSIONS,
  WORKBENCH_COMMANDS,
  type AiJsonSchema,
  type AiSkillDefinitionInput,
  type AiToolDefinition,
  type AiToolExecuteOptions,
} from "./ai-tool-specs.ts";
export {
  EEG_SUPPORTED_EXTENSIONS,
  isEegSupportedPath,
  isNiiVueSupportedPath,
  isNiiVueVolumePath,
  makeAiJsonSchema,
  NEURODESK_AI_SKILL,
  NIIVUE_SUPPORTED_EXTENSIONS,
  NIIVUE_VOLUME_EXTENSIONS,
  WORKBENCH_COMMANDS,
  type AiJsonSchema,
  type AiSkillDefinitionInput,
  type AiToolDefinition,
  type AiToolExecuteOptions,
};

/**
 * Validates and normalizes a workspace-relative path under `/data`.
 * Accepts `Neurodesk:foo/bar`, `/data/foo/bar`, or `foo/bar`; rejects traversal
 * (`..`), NUL bytes, backslashes, and non-`/data` absolute paths.
 */
export function sanitizeWorkspaceRelPath(
  raw: unknown,
  options: { allowRoot?: boolean } = {},
): string | null {
  const allowRoot = options.allowRoot === true;
  if (raw === undefined || raw === null) {
    return allowRoot ? "" : null;
  }
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return allowRoot ? "" : null;
  if (value.includes("\0") || value.includes("\\")) return null;

  const drivePrefix = `${DRIVE_NAME}:`.toLowerCase();
  if (value.toLowerCase().startsWith(drivePrefix)) {
    value = value.slice(drivePrefix.length);
  }
  if (value === "/data" || value === "/data/") {
    return allowRoot ? "" : null;
  }
  if (value.startsWith("/data/")) {
    value = value.slice("/data/".length);
  } else if (value.startsWith("/")) {
    return null;
  }

  value = value.replace(/\/+$/g, "");
  if (!value || value === ".") {
    return allowRoot ? "" : null;
  }

  const parts = value.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    clean.push(part);
  }
  if (clean.length === 0) {
    return allowRoot ? "" : null;
  }
  return clean.join("/");
}

export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

export interface WorkspaceWalkResult {
  entries: Array<{
    path: string;
    dir: boolean;
    size: number;
    mounted: boolean;
    readOnly: boolean;
  }>;
  truncated: boolean;
}

export async function walkWorkspaceEntries(
  listFn: (dir: string) => Promise<WorkspaceEntry[]>,
  rootPath: string,
  maxDepth: number,
  maxEntries: number,
): Promise<WorkspaceWalkResult> {
  const entries: WorkspaceWalkResult["entries"] = [];
  let truncated = false;

  const visit = async (dir: string, depth: number): Promise<void> => {
    const items = await listFn(dir);
    for (const item of items) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      entries.push({
        path: item.path,
        dir: item.dir,
        size: item.size,
        mounted: Boolean(item.mounted),
        readOnly: Boolean(item.readOnly),
      });
      if (item.dir && depth < maxDepth) {
        await visit(item.path, depth + 1);
        if (truncated) return;
      }
    }
  };

  await visit(rootPath, 1);
  return { entries, truncated };
}

export function filterNeurodeskTools(
  descriptors: BridgeToolDescriptor[],
  catalog: CatalogTool[] | undefined,
  query: string,
  limit: number,
): {
  boutiquesTools: Array<{
    id: string;
    name: string;
    description: string;
    containerImage: string;
    inputCount: number;
  }>;
  catalogContainers?: Array<{
    tool: string;
    latestBuild: string;
    latestVersion: string;
    description?: string;
    categories: string[];
  }>;
} {
  const q = query.trim().toLowerCase();
  const matchesQuery = (fields: Array<string | undefined>): boolean =>
    !q || fields.some((f) => typeof f === "string" && f.toLowerCase().includes(q));

  const boutiquesTools = descriptors
    .filter((d) =>
      matchesQuery([
        d.id,
        d.name,
        d.description,
        d["container-image"]?.image,
      ]),
    )
    .slice(0, limit)
    .map((d) => ({
      id: d.id ?? d.name,
      name: d.name,
      description: d.description,
      containerImage: d["container-image"]?.image ?? "",
      inputCount: d.inputs.length,
    }));

  if (!catalog) {
    return { boutiquesTools };
  }

  const catalogContainers = catalog
    .filter((c) => matchesQuery([c.tool, c.latestBuild, c.description, ...c.categories]))
    .slice(0, limit)
    .map((c) => ({
      tool: c.tool,
      latestBuild: c.latestBuild,
      latestVersion: c.latestVersion,
      description: c.description,
      categories: c.categories,
    }));

  return { boutiquesTools, catalogContainers };
}

const MAX_BIDS_SIDECAR_CHARS = 4096;

/**
 * Extracts repetition time (TR) in seconds from a NIfTI-1 or NIfTI-2 header,
 * honoring `xyzt_units` temporal bits (`xyzt_units & 0x38`):
 * - `8`  (NIFTI_UNITS_SEC)  -> seconds
 * - `16` (NIFTI_UNITS_MSEC) -> milliseconds / 1000
 * - `24` (NIFTI_UNITS_USEC) -> microseconds / 1e6
 * Unknown (`0`) or non-temporal units (Hz/ppm/rad/s) return `undefined` so
 * unscaled raw `pixdim[4]` values are never misreported as seconds.
 */
export function extractNiftiTrSec(
  headBytes: Uint8Array,
  version: 1 | 2,
  littleEndian: boolean,
  nt: number,
): number | undefined {
  if (nt <= 1) return undefined;
  const dv = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);
  let rawTr: number;
  let xyztUnits: number;
  if (version === 1) {
    if (headBytes.byteLength < 124) return undefined;
    rawTr = dv.getFloat32(92, littleEndian);
    xyztUnits = dv.getUint8(123);
  } else {
    if (headBytes.byteLength < 504) return undefined;
    rawTr = dv.getFloat64(136, littleEndian);
    xyztUnits = dv.getInt32(500, littleEndian);
  }
  if (!Number.isFinite(rawTr) || rawTr <= 0) return undefined;
  const timeUnits = xyztUnits & 0x38;
  if (timeUnits === 8) return rawTr;
  if (timeUnits === 16) return rawTr / 1000;
  if (timeUnits === 24) return rawTr / 1_000_000;
  return undefined;
}

export function summarizeBidsSidecar(
  raw: Record<string, unknown>,
  maxChars: number = MAX_BIDS_SIDECAR_CHARS,
): { sidecar: Record<string, unknown>; truncated: boolean } {
  const full = JSON.stringify(raw);
  if (full.length <= maxChars) {
    return { sidecar: raw, truncated: false };
  }
  const out: Record<string, unknown> = {};
  let used = 2;
  for (const [k, v] of Object.entries(raw)) {
    const entryJson = `${JSON.stringify(k)}:${JSON.stringify(v)},`;
    if (used + entryJson.length <= maxChars) {
      out[k] = v;
      used += entryJson.length;
    } else if (Array.isArray(v)) {
      const placeholder = `[array(${v.length}) omitted]`;
      const pJson = `${JSON.stringify(k)}:${JSON.stringify(placeholder)},`;
      if (used + pJson.length <= maxChars) {
        out[k] = placeholder;
        used += pJson.length;
      }
    }
  }
  return { sidecar: out, truncated: true };
}

export function validateBoutiquesPaths(
  descriptor: BridgeToolDescriptor,
  values: Record<string, BridgeToolValue>,
  bridge: NeurodeskBridge,
  options: { stepPrefix?: string; boundInputIds?: ReadonlySet<string> } = {},
): string | null {
  const prefix = options.stepPrefix ? `${options.stepPrefix} ` : "";
  const bound = options.boundInputIds;
  for (const inp of descriptor.inputs) {
    if (inp.type !== "File" && !inp.output) continue;
    if (bound?.has(inp.id)) continue;
    const val = values[inp.id];
    const paths = typeof val === "string" ? [val] : Array.isArray(val) ? val : [];
    for (const p of paths) {
      if (typeof p !== "string" || !p.trim()) continue;
      const clean = sanitizeWorkspaceRelPath(p);
      if (!clean) {
        return `${prefix}Input "${inp.id}" has unsafe path "${p}" (must be relative to /data).`;
      }
      if (inp.output && bridge.isReadOnly(clean)) {
        const redir = bridge.outputPathFor(clean);
        return `${prefix}Output "${inp.id}" targets read-only mount "${clean}". Redirect to "${redir.path}".`;
      }
    }
  }

  // `dcm2niix` writes NIfTI outputs beside `input` whenever `outdir` is omitted/empty
  // (see `src/container/wasm.ts`). Reject when that implicit destination is read-only.
  const canonicalId = (descriptor.id ?? descriptor.name).toLowerCase();
  if (canonicalId === "dcm2niix" && !bound?.has("outdir")) {
    const rawOutdir = values.outdir;
    const hasExplicitOutdir = typeof rawOutdir === "string" && rawOutdir.trim().length > 0;
    if (!hasExplicitOutdir && !bound?.has("input")) {
      const rawInput = values.input;
      if (typeof rawInput === "string" && rawInput.trim()) {
        const cleanInput = sanitizeWorkspaceRelPath(rawInput);
        if (cleanInput && bridge.isReadOnly(cleanInput)) {
          const redir = bridge.outputPathFor(cleanInput);
          return `${prefix}dcm2niix without an explicit "outdir" writes beside read-only input "${cleanInput}". Specify a writable "outdir" such as "${redir.path}".`;
        }
      }
    }
  }
  return null;
}

export interface NeurodeskAiToolDeps {
  getBridge: () => NeurodeskBridge;
  executeCommand: (id: string, args?: Record<string, string | number | boolean | null>) => Promise<unknown>;
  hasCommand?: (id: string) => boolean;
}
