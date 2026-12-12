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
import {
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

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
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

function summarizeBidsSidecar(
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

function validateBoutiquesPaths(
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

export function createNeurodeskAiTools(
  deps: NeurodeskAiToolDeps,
): Array<{ name: string; tool: AiToolDefinition<any> }> {
  const { getBridge: resolveBridge, executeCommand, hasCommand } = deps;

  return [
    {
      name: "neurodesk_workspace_summary",
      tool: {
        metadata: { title: "Neurodesk Workspace Summary" },
        description:
          "Inspect the Neurodesk `/data` workspace: bounded file listing, mounted local folders (with read-only/readwrite mode and derivatives redirect paths), selected container, and OPFS persistence status.",
        inputSchema: makeAiJsonSchema<{
          path?: string;
          maxDepth?: number;
          maxEntries?: number;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Optional subdirectory relative to `/data` (default: workspace root).",
            },
            maxDepth: {
              type: "integer",
              minimum: 1,
              maximum: 4,
              description: "Maximum directory recursion depth (default: 2, max: 4).",
            },
            maxEntries: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Maximum entries to return (default: 80, max: 200).",
            },
          },
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path, { allowRoot: true });
            if (relPath === null) {
              return { success: false, error: "Invalid path: must be relative to /data without '..'." };
            }
            const bridge = resolveBridge();
            const maxDepth = clampInt(args?.maxDepth, 2, 1, 4);
            const maxEntries = clampInt(args?.maxEntries, 80, 1, 200);
            const walk = await walkWorkspaceEntries(
              (dir) => bridge.list(dir),
              relPath,
              maxDepth,
              maxEntries,
            );
            const mounts = bridge.listLocalMounts().map((m) => ({
              name: m.name,
              label: m.label,
              access: m.access,
              kind: m.kind,
              outputRedirectPrefix: m.access === "read" ? `derivatives/${m.name}/` : undefined,
            }));
            const storage = await bridge.storageInfo().catch(() => undefined);
            return {
              success: true,
              root: relPath ? `/data/${relPath}` : "/data",
              selectedContainer: bridge.selectedContainer(),
              opfsPersistEnabled: storage?.persistEnabled ?? false,
              opfsState: storage?.opfsState ?? "disabled",
              mounts,
              entries: walk.entries,
              truncated: walk.truncated,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_inspect_bids",
      tool: {
        metadata: { title: "Inspect BIDS Dataset" },
        description:
          "Inspect a BIDS dataset directory under `/data` (including read-only mounted local BIDS folders) and return subjects, modalities, dataset metadata, and BIDS health findings.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "BIDS root directory path relative to `/data` (e.g. `my-bids` or `/data/my-bids`).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            if (typeof args?.path !== "string" || !args.path.trim()) {
              return {
                success: false,
                error: "Provide a BIDS directory `path` under `/data` (use `/data` or `.` explicitly to inspect the workspace root).",
              };
            }
            const relPath = sanitizeWorkspaceRelPath(args.path, { allowRoot: true });
            if (relPath === null) {
              return { success: false, error: "Invalid BIDS path: must be under /data without '..'." };
            }
            const bridge = resolveBridge();
            const report = await bridge.inspectLocalBids(relPath);
            return {
              success: true,
              path: relPath ? `/data/${relPath}` : "/data",
              readOnly: relPath ? bridge.isReadOnly(relPath) : false,
              datasetName: report.datasetName,
              bidsVersion: report.bidsVersion,
              fileCount: report.fileCount,
              imagingCount: report.imagingCount,
              eegCount: report.eegCount ?? 0,
              subjectCount: report.subjects.length,
              subjects: report.subjects.slice(0, 30),
              subjectsTruncated: report.subjects.length > 30,
              modalities: report.modalities,
              partialWorkspace: report.partialWorkspace,
              findings: report.findings.slice(0, 25),
              findingsTruncated: report.findings.length > 25,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_search_containers",
      tool: {
        metadata: { title: "Search Neurodesk Containers & Tools" },
        description:
          "Search Neurodesk's curated Boutiques neuroimaging tool descriptors (FSL, ANTs, niimath, dcm2niix, SynthStrip, etc.) and optionally the live CVMFS arm64 container catalog.",
        inputSchema: makeAiJsonSchema<{
          query?: string;
          includeCatalog?: boolean;
          limit?: number;
        }>({
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional search substring (e.g. `bet`, `flirt`, `niimath`, `ants`, `dcm2niix`). Leave empty to list curated tools.",
            },
            includeCatalog: {
              type: "boolean",
              description: "When true, also query the live CVMFS arm64 container catalog (may take a few seconds on first call).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 40,
              description: "Maximum matching items per list (default: 15, max: 40).",
            },
          },
        }),
        execute: async (args) => {
          try {
            const bridge = resolveBridge();
            const query = typeof args?.query === "string" ? args.query : "";
            const limit = clampInt(args?.limit, 15, 1, 40);
            const descriptors = await bridge.loadToolDescriptors();
            let catalog: CatalogTool[] | undefined;
            let catalogError: string | undefined;
            if (args?.includeCatalog === true) {
              try {
                catalog = await bridge.catalog();
              } catch (err) {
                catalogError = errorMessage(err);
              }
            }
            const filtered = filterNeurodeskTools(descriptors, catalog, query, limit);
            return {
              success: true,
              query,
              selectedContainer: bridge.selectedContainer(),
              ...filtered,
              ...(catalogError ? { catalogError } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_get_tool_descriptor",
      tool: {
        metadata: { title: "Get Boutiques Tool Descriptor" },
        description:
          "Fetch the full CLI template, container image, and input parameter schema for a Neurodesk Boutiques tool descriptor by ID or name.",
        inputSchema: makeAiJsonSchema<{ id: string }>({
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "Boutiques tool descriptor ID or name (e.g. `fsl-bet`, `fsl-flirt`, `niimath`, `dcm2niix`).",
            },
          },
          required: ["id"],
        }),
        execute: async (args) => {
          try {
            const id = typeof args?.id === "string" ? args.id.trim() : "";
            if (!id) {
              return { success: false, error: "Provide a non-empty Boutiques tool descriptor `id`." };
            }
            const descriptors = await resolveBridge().loadToolDescriptors();
            const needle = id.toLowerCase();
            const match = descriptors.find(
              (d) => (d.id ?? "").toLowerCase() === needle || d.name.toLowerCase() === needle,
            );
            if (!match) {
              return {
                success: false,
                error: `Unknown Boutiques descriptor "${id}". Call neurodesk_search_containers to list available descriptors.`,
              };
            }
            return {
              success: true,
              id: match.id ?? match.name,
              name: match.name,
              toolVersion: match["tool-version"],
              description: match.description,
              containerImage: match["container-image"]?.image ?? "",
              commandLine: match["command-line"],
              inputs: match.inputs.map((inp) => ({
                id: inp.id,
                name: inp.name,
                type: inp.type,
                valueKey: inp["value-key"],
                flag: inp["command-line-flag"],
                ...(inp["command-line-flag-separator"] !== undefined
                  ? { flagSeparator: inp["command-line-flag-separator"] }
                  : {}),
                optional: Boolean(inp.optional),
                ...(inp.list ? { list: true } : {}),
                ...(inp["min-list-entries"] !== undefined ? { minListEntries: inp["min-list-entries"] } : {}),
                ...(inp["max-list-entries"] !== undefined ? { maxListEntries: inp["max-list-entries"] } : {}),
                ...(inp.minimum !== undefined ? { minimum: inp.minimum } : {}),
                ...(inp.maximum !== undefined ? { maximum: inp.maximum } : {}),
                ...(inp.integer ? { integer: true } : {}),
                ...(inp["default-value"] !== undefined ? { defaultValue: inp["default-value"] } : {}),
                ...(inp["value-choices"] !== undefined ? { choices: inp["value-choices"] } : {}),
                ...(inp.accept !== undefined ? { accept: inp.accept } : {}),
                ...(inp.output ? { output: true } : {}),
                description: inp.description,
              })),
              outputFiles: match["output-files"].map((out) => ({
                id: out.id,
                name: out.name,
                pathTemplate: out["path-template"],
                ...(out.kind ? { kind: out.kind } : {}),
                ...(out.when ? { when: out.when } : {}),
              })),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_open_in_niivue",
      tool: {
        metadata: { title: "Open Volume in NiiVue" },
        description:
          "Open a neuroimaging volume or mesh file under `/data` (e.g. `.nii`, `.nii.gz`, `.mz3`, `.gii`) directly in Neurodesk's embedded NiiVue 3D viewer.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "File path relative to `/data` (e.g. `mni152.nii.gz` or `derivatives/sub-01/brain.nii.gz`).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath) {
              return { success: false, error: "Invalid file path: must be a file relative to /data." };
            }
            if (!isNiiVueSupportedPath(relPath)) {
              return {
                success: false,
                error: `Unsupported file type for NiiVue: ${relPath}. Expected a neuroimaging volume, surface, or tractography file (e.g. .nii, .nii.gz, .mgz, .gii, .mz3).`,
              };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `File not found in /data: ${relPath}` };
            }
            if (hasCommand && !hasCommand("docmanager:open")) {
              return { success: false, error: "Command docmanager:open is not registered." };
            }
            await executeCommand("docmanager:open", {
              path: relPath,
              factory: "NiiVue",
            });
            return { success: true, opened: `/data/${relPath}`, viewer: "NiiVue" };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_open_in_eeg",
      tool: {
        metadata: { title: "Open Recording in EEG Viewer" },
        description:
          "Open an EEG recording under `/data` (`.edf`, `.bdf`, `.vhdr`, `.fif`, `.set`) directly in Neurodesk's embedded EEG Viewer.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "EEG file path relative to `/data` (e.g. `sub-01/eeg/sub-01_task-rest_eeg.edf`).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath) {
              return { success: false, error: "Invalid file path: must be a file relative to /data." };
            }
            if (!isEegSupportedPath(relPath)) {
              return {
                success: false,
                error: `Unsupported file type for EEG Viewer: ${relPath}. Expected one of: ${EEG_SUPPORTED_EXTENSIONS.join(", ")}.`,
              };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `File not found in /data: ${relPath}` };
            }
            if (hasCommand && !hasCommand("docmanager:open")) {
              return { success: false, error: "Command docmanager:open is not registered." };
            }
            await executeCommand("docmanager:open", {
              path: relPath,
              factory: "Neurodesk EEG Viewer",
            });
            return { success: true, opened: `/data/${relPath}`, viewer: "Neurodesk EEG Viewer" };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_compare_volumes",
      tool: {
        metadata: { title: "Compare Volumes in NiiVue Registration QC" },
        description:
          "Open two neuroimaging volumes under `/data` together in NiiVue Registration QC (`wipe`, `checkerboard`, `blink`, or `blend`) for visual alignment inspection.",
        inputSchema: makeAiJsonSchema<{
          basePath: string;
          overlayPath: string;
          mode?: "wipe" | "checkerboard" | "blink" | "blend";
          colormap?: string;
        }>({
          type: "object",
          properties: {
            basePath: {
              type: "string",
              description: "Background/reference volume path relative to `/data` (e.g. `mni152.nii.gz`).",
            },
            overlayPath: {
              type: "string",
              description: "Overlay/moving volume path relative to `/data` (e.g. `derivatives/sub-01/T1w_reg.nii.gz`).",
            },
            mode: {
              type: "string",
              enum: ["wipe", "checkerboard", "blink", "blend"],
              description: "Initial Registration QC comparison mode (default: `wipe`).",
            },
            colormap: {
              type: "string",
              description: "Optional colormap for the overlay volume (default: `hot`).",
            },
          },
          required: ["basePath", "overlayPath"],
        }),
        execute: async (args) => {
          try {
            const baseRel = sanitizeWorkspaceRelPath(args?.basePath);
            const overlayRel = sanitizeWorkspaceRelPath(args?.overlayPath);
            if (!baseRel || !overlayRel) {
              return { success: false, error: "Both basePath and overlayPath must be valid file paths relative to /data." };
            }
            if (!isNiiVueVolumePath(baseRel) || !isNiiVueVolumePath(overlayRel)) {
              return {
                success: false,
                error: `Both paths must be neuroimaging volumes (${NIIVUE_VOLUME_EXTENSIONS.join(", ")}).`,
              };
            }
            const bridge = resolveBridge();
            const [baseStat, overlayStat] = await Promise.all([
              bridge.stat(baseRel).catch(() => undefined),
              bridge.stat(overlayRel).catch(() => undefined),
            ]);
            if (!baseStat || baseStat.dir) {
              return { success: false, error: `Base volume not found in /data: ${baseRel}` };
            }
            if (!overlayStat || overlayStat.dir) {
              return { success: false, error: `Overlay volume not found in /data: ${overlayRel}` };
            }
            const rawMode = typeof args?.mode === "string" ? args.mode.trim() : "wipe";
            const mode: "wipe" | "checkerboard" | "blink" | "blend" =
              rawMode === "wipe" || rawMode === "checkerboard" || rawMode === "blink" || rawMode === "blend"
                ? rawMode
                : "wipe";
            const colormap = typeof args?.colormap === "string" && args.colormap.trim() ? args.colormap.trim() : "hot";
            if (hasCommand && !hasCommand(CMD_COMPARE_IN_NIIVUE)) {
              return { success: false, error: `Command ${CMD_COMPARE_IN_NIIVUE} is not registered.` };
            }
            await executeCommand(CMD_COMPARE_IN_NIIVUE, {
              basePath: baseRel,
              overlayPath: overlayRel,
              mode,
              colormap,
            });
            return {
              success: true,
              base: `/data/${baseRel}`,
              overlay: `/data/${overlayRel}`,
              mode,
              colormap,
              viewer: "NiiVue Registration QC",
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_run_brain_mask",
      tool: {
        metadata: { title: "Zero-VM 3D Brain Mask" },
        needsApproval: true,
        description:
          "Compute an instant Zero-VM 3D brain mask (Otsu + 3D largest connected component + interior hole fill) for a `.nii`/`.nii.gz` volume under `/data`, save `*_brainmask.nii.gz` to in-memory `/data` (when `outputPath` is omitted, mounted inputs automatically redirect to `derivatives/<mount>/<subpath>/`; explicit mounted host destinations are refused), and optionally open base + mask in NiiVue. Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          path: string;
          outputPath?: string;
          openInNiivue?: boolean;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Input `.nii` or `.nii.gz` volume path relative to `/data`.",
            },
            outputPath: {
              type: "string",
              description: "Optional non-mounted in-memory `.nii`/`.nii.gz` path relative to `/data` (when omitted, defaults to `<stem>_brainmask.nii.gz`, automatically redirected to `derivatives/<mount>/<subpath>/` if the input is mounted).",
            },
            openInNiivue: {
              type: "boolean",
              description: "When true (default), open the input volume and generated brain mask together in NiiVue.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Input `path` must be a `.nii` or `.nii.gz` file relative to /data." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `Volume not found in /data: ${relPath}` };
            }
            let outRel: string | undefined;
            if (args?.outputPath !== undefined && args.outputPath !== "") {
              const cleanOut = sanitizeWorkspaceRelPath(args.outputPath);
              if (!cleanOut || !/\.nii(\.gz)?$/i.test(cleanOut)) {
                return { success: false, error: "Optional `outputPath` must be a `.nii` or `.nii.gz` file relative to /data." };
              }
              if (bridge.isReadOnly(cleanOut)) {
                const redirect = bridge.outputPathFor(cleanOut);
                return {
                  success: false,
                  error: `Destination /data/${cleanOut} is inside a read-only mounted folder. Use /data/${redirect.path} instead.`,
                  suggestedOutputPath: redirect.path,
                };
              }
              outRel = cleanOut;
            }
            if (typeof bridge.runBrainMask !== "function") {
              return { success: false, error: "Host bridge does not expose Zero-VM brain mask extraction." };
            }
            const res = await bridge.runBrainMask(relPath, outRel);
            let openedInNiivue = false;
            if (args?.openInNiivue !== false && (!hasCommand || hasCommand(CMD_COMPARE_IN_NIIVUE))) {
              try {
                await executeCommand(CMD_COMPARE_IN_NIIVUE, {
                  basePath: relPath,
                  overlayPath: res.maskPath,
                  mode: "blend",
                  colormap: "red",
                });
                openedInNiivue = true;
              } catch {
                openedInNiivue = false;
              }
            }
            return {
              success: true,
              inputPath: `/data/${relPath}`,
              maskPath: `/data/${res.maskPath}`,
              threshold: Number(res.threshold.toPrecision(4)),
              brainVoxels: res.brainVoxels,
              holesFilled: res.holesFilled,
              brainVolumeMl: Number(res.brainVolumeMl.toFixed(2)),
              bytes: res.bytes,
              geometryPreservedFromRawHeader: res.geometryPreservedFromRawHeader,
              openedInNiivue,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_offline_status",
      tool: {
        metadata: { title: "Inspect Offline Workshop Readiness" },
        description:
          "Inspect Neurodesk's 5 browser-local offline/air-gapped caching layers (App Shell & Service Worker, Pyodide Runtime, Offline Tutorials 1–12, OPFS Containers & CVMFS, and Browser-Local AI Weights).",
        inputSchema: makeAiJsonSchema<Record<string, never>>({
          type: "object",
          properties: {},
        }),
        execute: async () => {
          try {
            const bridge = resolveBridge();
            if (typeof bridge.offlineReadiness !== "function") {
              return { success: false, error: "Host bridge does not expose offline readiness inspection." };
            }
            const report = await bridge.offlineReadiness();
            return {
              success: true,
              overall: report.overall,
              online: report.online,
              storagePersisted: report.storagePersisted,
              tutorialsInstalled: report.tutorialsInstalled,
              tutorialsTotal: report.tutorialsTotal,
              savedContainers: report.savedContainers,
              savedContainerBytes: report.savedContainerBytes,
              cvmfsObjects: report.cvmfsObjects,
              localAiModelsCached: report.localAiModelsCached ?? [],
              checks: report.checks,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_open_tool",
      tool: {
        metadata: { title: "Open Neurodesk Workbench" },
        description:
          "Open one of Neurodesk's built-in browser neuroimaging workbenches in JupyterLab (`qc-gallery`, `pipeline-builder`, `tool-forms`, `dicom-bids`, `cohort-workbench`, `webapps`).",
        inputSchema: makeAiJsonSchema<{ tool: string }>({
          type: "object",
          properties: {
            tool: {
              type: "string",
              enum: Object.keys(WORKBENCH_COMMANDS),
              description: "Which Neurodesk workbench to open.",
            },
          },
          required: ["tool"],
        }),
        execute: async (args) => {
          try {
            const key = typeof args?.tool === "string" ? args.tool.trim() : "";
            const entry = Object.prototype.hasOwnProperty.call(WORKBENCH_COMMANDS, key)
              ? WORKBENCH_COMMANDS[key]
              : undefined;
            if (!entry) {
              return {
                success: false,
                error: `Unknown tool "${key}". Allowed values: ${Object.keys(WORKBENCH_COMMANDS).join(", ")}.`,
              };
            }
            if (hasCommand && !hasCommand(entry.command)) {
              return { success: false, error: `Command ${entry.command} is not registered.` };
            }
            await executeCommand(entry.command);
            return { success: true, tool: key, label: entry.label };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_pin_container",
      tool: {
        metadata: { title: "Pin Container to Notebook" },
        needsApproval: true,
        description:
          "Pin a Neurodesk arm64 container tool, version, or exact build ID into a `.ipynb` notebook's `metadata.neurodesk` (or clear an existing pin) for reproducible execution. Requires user approval because it saves notebook changes to `/data` (or a read-write host mount).",
        inputSchema: makeAiJsonSchema<{
          path: string;
          tool?: string;
          version?: string;
          build?: string;
          clear?: boolean;
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to the `.ipynb` notebook relative to `/data`.",
            },
            tool: {
              type: "string",
              description: "Container tool name (e.g. `fsl`, `niimath`, `ants`).",
            },
            version: {
              type: "string",
              description: "Optional container version (e.g. `6.0.7.16`).",
            },
            build: {
              type: "string",
              description: "Optional exact arm64 build ID (e.g. `fsl_arm64_6.0.7.16_20250101`).",
            },
            clear: {
              type: "boolean",
              description: "When true, remove the existing container pin from the notebook.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !relPath.toLowerCase().endsWith(".ipynb")) {
              return { success: false, error: "Notebook `path` must be a `.ipynb` file relative to /data." };
            }
            const bridge = resolveBridge();
            if (bridge.isReadOnly(relPath)) {
              const redirect = bridge.outputPathFor(relPath);
              return {
                success: false,
                error: `Cannot pin metadata in read-only mounted path "${relPath}". Copy it to "${redirect.path}" first.`,
              };
            }
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `Notebook not found in /data: ${relPath}` };
            }
            const clear = args?.clear === true;
            const tool = typeof args?.tool === "string" ? args.tool.trim() : "";
            const version = typeof args?.version === "string" ? args.version.trim() : "";
            const build = typeof args?.build === "string" ? args.build.trim() : "";
            if (!clear && !tool && !build) {
              return {
                success: false,
                error: "Specify at least `tool` or `build` (or set `clear: true`).",
              };
            }
            if (hasCommand && !hasCommand(CMD_PIN_NOTEBOOK_CONTAINER)) {
              return { success: false, error: `Command ${CMD_PIN_NOTEBOOK_CONTAINER} is not registered.` };
            }
            const result = await executeCommand(
              CMD_PIN_NOTEBOOK_CONTAINER,
              clear
                ? { path: relPath, clear: true }
                : {
                    path: relPath,
                    ...(tool ? { tool } : {}),
                    ...(version ? { version } : {}),
                    ...(build ? { build } : {}),
                  },
            );
            return {
              success: true,
              path: `/data/${relPath}`,
              cleared: clear,
              result: result ?? null,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_inspect_nifti_header",
      tool: {
        metadata: { title: "Inspect NIfTI Header & BIDS Sidecars" },
        description:
          "Read a `.nii` or `.nii.gz` volume header under `/data` (zero VM boot) and return dimensions, voxel spacing, datatype, TR, qform/sform affine & coordinate space, plus sibling BIDS `.json` sidecar and DWI `.bval`/`.bvec` shell summary if present.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a `.nii` or `.nii.gz` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Path must point to a `.nii` or `.nii.gz` file relative to `/data`." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `File not found in /data: ${relPath}` };
            }

            const readHead = async (): Promise<Uint8Array> => {
              const rawChunk =
                typeof bridge.readRange === "function"
                  ? await bridge.readRange(relPath, 0, Math.min(stat.size, 32 * 1024))
                  : await bridge.read(relPath);
              const isGzip = rawChunk.byteLength >= 2 && rawChunk[0] === 0x1f && rawChunk[1] === 0x8b;
              if (!isGzip) return rawChunk.subarray(0, Math.min(rawChunk.byteLength, 2048));
              if (typeof DecompressionStream === "undefined") {
                throw new Error("DecompressionStream('gzip') is unavailable in this environment.");
              }
              const copy = new Uint8Array(rawChunk.byteLength);
              copy.set(rawChunk);
              const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
              const reader = stream.getReader();
              const chunks: Uint8Array[] = [];
              let total = 0;
              try {
                while (total < 1024) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (!value) continue;
                  chunks.push(value);
                  total += value.byteLength;
                }
              } catch (err) {
                // Reading a truncated prefix of a huge .nii.gz triggers EOF/CRC error after header bytes are already decoded.
                if (total < 540) throw err;
              } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
              }
              const out = new Uint8Array(Math.min(total, 2048));
              let off = 0;
              for (const c of chunks) {
                const take = Math.min(c.byteLength, out.byteLength - off);
                if (take <= 0) break;
                out.set(c.subarray(0, take), off);
                off += take;
              }
              return out;
            };

            const headBytes = await readHead();
            const [{ parseNiftiHeader }, dwiMod] = await Promise.all([
              import("./nifti-header.ts"),
              import("./dwi-core.ts"),
            ]);
            const hdr = parseNiftiHeader(headBytes);
            const trSec = extractNiftiTrSec(headBytes, hdr.version, hdr.littleEndian, hdr.nt);

            const xformSpace =
              hdr.xformCode === 4
                ? "MNI-152"
                : hdr.xformCode === 3
                  ? "Talairach"
                  : hdr.xformCode === 2
                    ? "Aligned"
                    : hdr.xformCode === 1
                      ? "Scanner/Native"
                      : hdr.xformCode === 5
                        ? "Template"
                        : "Unknown";

            // Optional sibling BIDS JSON sidecar (<= 256 KiB on disk, bounded summary returned to LLM)
            let bidsSidecar: Record<string, unknown> | undefined;
            let bidsSidecarTruncated = false;
            const jsonPath = relPath.replace(/\.nii(\.gz)?$/i, ".json");
            const jsonStat = await bridge.stat(jsonPath).catch(() => undefined);
            if (jsonStat && !jsonStat.dir && jsonStat.size > 0 && jsonStat.size <= 256 * 1024) {
              try {
                const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bridge.read(jsonPath)));
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  const summarized = summarizeBidsSidecar(parsed as Record<string, unknown>);
                  bidsSidecar = summarized.sidecar;
                  bidsSidecarTruncated = summarized.truncated;
                }
              } catch {
                // Ignore invalid optional sidecar
              }
            }

            // Optional sibling DWI .bval / .bvec inspection
            let dwiSummary: Record<string, unknown> | undefined;
            const dwiPaths = dwiMod.deriveDwiSidecarPaths(relPath);
            if (dwiPaths) {
              const [bvalStat, bvecStat] = await Promise.all([
                bridge.stat(dwiPaths.bvalPath).catch(() => undefined),
                bridge.stat(dwiPaths.bvecPath).catch(() => undefined),
              ]);
              if (
                bvalStat &&
                !bvalStat.dir &&
                bvalStat.size <= dwiMod.MAX_DWI_SIDECAR_BYTES
              ) {
                try {
                  const bvalText = new TextDecoder("utf-8").decode(await bridge.read(dwiPaths.bvalPath));
                  const bvecText =
                    bvecStat && !bvecStat.dir && bvecStat.size <= dwiMod.MAX_DWI_SIDECAR_BYTES
                      ? new TextDecoder("utf-8").decode(await bridge.read(dwiPaths.bvecPath))
                      : undefined;
                  const dwi = dwiMod.inspectDwiSidecars({
                    bvalText,
                    bvecText,
                    niftiFrames: hdr.nt,
                  });
                  dwiSummary = {
                    bvalPath: `/data/${dwiPaths.bvalPath}`,
                    ...(bvecText ? { bvecPath: `/data/${dwiPaths.bvecPath}` } : {}),
                    volumeCount: dwi.volumeCount,
                    b0Count: dwi.b0Count,
                    shells: dwi.shells,
                    warnings: dwi.warnings.slice(0, 10),
                  };
                } catch {
                  // Ignore malformed optional DWI sidecar
                }
              }
            }

            return {
              success: true,
              path: `/data/${relPath}`,
              fileSizeBytes: stat.size,
              version: hdr.version,
              dims: [hdr.nx, hdr.ny, hdr.nz, hdr.nt],
              pixdim: hdr.pixdim,
              datatype: hdr.datatype,
              ...(trSec !== undefined ? { tr: trSec } : {}),
              qformCode: hdr.qformCode,
              sformCode: hdr.sformCode,
              affineSource: hdr.affineSource,
              xformCode: hdr.xformCode,
              coordinateSpace: xformSpace,
              affine: hdr.affine,
              ...(hdr.qformSformDiscrepancy ? { affineDiscrepancy: hdr.qformSformDiscrepancy } : {}),
              ...(bidsSidecar ? { bidsSidecar } : {}),
              ...(bidsSidecarTruncated ? { bidsSidecarTruncated: true } : {}),
              ...(dwiSummary ? { dwi: dwiSummary } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_inspect_eeg_header",
      tool: {
        metadata: { title: "Inspect EEG Header & BIDS Sidecars" },
        description:
          "Read an `.edf`, `.bdf`, or BrainVision `.vhdr` EEG header under `/data` (zero VM boot, O(1) bounded header probe) and return channel count, channel labels, sample rate, duration, plus sibling BIDS `*_channels.tsv`, `*_events.tsv`, and `.json` sidecar summaries if present.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to an `.edf`, `.bdf`, or `.vhdr` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.(edf|bdf|vhdr)$/i.test(relPath)) {
              return { success: false, error: "Path must point to an `.edf`, `.bdf`, or `.vhdr` file relative to `/data`." };
            }
            const bridge = resolveBridge();
            const stat = await bridge.stat(relPath).catch(() => undefined);
            if (!stat || stat.dir) {
              return { success: false, error: `EEG file not found in /data: ${relPath}` };
            }

            const [{ probeEegHeaderSummary }, bidsModels] = await Promise.all([
              import("./eeg-parsers.ts"),
              import("./eeg-bids-models.ts"),
            ]);
            const probeFs = {
              stat: async (p: string) => {
                const s = await bridge.stat(p);
                if (!s) throw new Error(`File not found: ${p}`);
                return s;
              },
              read: (p: string) => bridge.read(p),
              readRange: (p: string, off: number, len: number) =>
                typeof bridge.readRange === "function"
                  ? bridge.readRange(p, off, len)
                  : bridge.read(p).then((b) => b.subarray(off, off + len)),
            };
            const summary = await probeEegHeaderSummary(probeFs, relPath, stat.size);

            // Optional sibling BIDS *_channels.tsv
            let bidsChannels: { path: string; rowCount: number; badChannels: string[] } | undefined;
            const chPath = bidsModels.deriveBidsChannelsPath(relPath);
            if (chPath) {
              const chStat = await bridge.stat(chPath).catch(() => undefined);
              if (chStat && !chStat.dir && chStat.size > 0 && chStat.size <= bidsModels.MAX_BIDS_CHANNELS_BYTES) {
                try {
                  const text = new TextDecoder("utf-8").decode(await bridge.read(chPath));
                  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
                  if (lines.length >= 2) {
                    const hdrs = lines[0].split("\t").map((h) => h.trim().toLowerCase());
                    const nameIdx = hdrs.indexOf("name");
                    const statusIdx = hdrs.indexOf("status");
                    const badChannels: string[] = [];
                    for (let i = 1; i < lines.length; i++) {
                      const cols = lines[i].split("\t");
                      if (statusIdx >= 0 && (cols[statusIdx] ?? "").trim().toLowerCase() === "bad") {
                        badChannels.push((nameIdx >= 0 ? cols[nameIdx] : `ch${i}`)?.trim() || `ch${i}`);
                      }
                    }
                    bidsChannels = {
                      path: `/data/${chPath}`,
                      rowCount: lines.length - 1,
                      badChannels: badChannels.slice(0, 64),
                    };
                  }
                } catch {
                  // Ignore malformed optional sidecar
                }
              }
            }

            // Optional sibling BIDS *_events.tsv
            let bidsEvents: { path: string; eventCount: number; trialTypes: string[]; truncated: boolean } | undefined;
            const evPath = bidsModels.deriveBidsEventsPath(relPath);
            if (evPath) {
              const evStat = await bridge.stat(evPath).catch(() => undefined);
              if (evStat && !evStat.dir && evStat.size > 0 && evStat.size <= bidsModels.MAX_BIDS_EVENTS_BYTES) {
                try {
                  const text = new TextDecoder("utf-8").decode(await bridge.read(evPath));
                  const parsed = bidsModels.parseBidsEventsTsv(text);
                  const types = [...new Set(parsed.events.map((e) => e.label).filter(Boolean))].slice(0, 32);
                  bidsEvents = {
                    path: `/data/${evPath}`,
                    eventCount: parsed.events.length,
                    trialTypes: types,
                    truncated: parsed.truncated,
                  };
                } catch {
                  // Ignore malformed optional sidecar
                }
              }
            }

            // Optional sibling BIDS .json sidecar
            let bidsSidecar: Record<string, unknown> | undefined;
            let bidsSidecarTruncated = false;
            const jsonPath = relPath.replace(/\.(edf|bdf|vhdr)$/i, ".json");
            const jsonStat = await bridge.stat(jsonPath).catch(() => undefined);
            if (jsonStat && !jsonStat.dir && jsonStat.size > 0 && jsonStat.size <= 256 * 1024) {
              try {
                const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bridge.read(jsonPath)));
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  const summarized = summarizeBidsSidecar(parsed as Record<string, unknown>);
                  bidsSidecar = summarized.sidecar;
                  bidsSidecarTruncated = summarized.truncated;
                }
              } catch {
                // Ignore malformed optional sidecar
              }
            }

            return {
              success: true,
              path: `/data/${relPath}`,
              fileSizeBytes: stat.size,
              format: summary.format,
              discontinuous: summary.discontinuous,
              channelCount: summary.channelCount,
              eegChannelCount: summary.eegChannelCount,
              channelLabels: summary.channelLabels.slice(0, 64),
              channelsTruncated: summary.channelLabels.length > 64,
              sampleRateHz: summary.sampleRateHz,
              mixedSampleRates: summary.mixedSampleRates,
              recordedDurationSec: summary.recordedDurationSec,
              totalSpanSec: summary.totalSpanSec,
              warnings: summary.warnings,
              ...(bidsChannels ? { bidsChannels } : {}),
              ...(bidsEvents ? { bidsEvents } : {}),
              ...(bidsSidecar ? { bidsSidecar } : {}),
              ...(bidsSidecarTruncated ? { bidsSidecarTruncated: true } : {}),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_create_pipeline",
      tool: {
        metadata: { title: "Create Validated Neurodesk Pipeline" },
        needsApproval: true,
        description:
          "Validate a multi-step neuroimaging pipeline against Neurodesk Boutiques descriptors and write a `.neurodesk-pipeline.json` file into `/data` (never writes to read-only mounts). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          name: string;
          outputPath?: string;
          steps: Array<{
            stepId?: string;
            descriptorId: string;
            values?: Record<string, BridgeToolValue>;
            bindings?: Record<string, { fromStepId: string; outputId: string }>;
          }>;
        }>({
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Human-readable pipeline name (e.g. `t1_smooth_bet`).",
            },
            outputPath: {
              type: "string",
              description: "Optional destination path under `/data` ending in `.neurodesk-pipeline.json`.",
            },
            steps: {
              type: "array",
              minItems: 1,
              maxItems: 32,
              description: "Ordered list of Boutiques pipeline steps with descriptorId, input values, and optional step output bindings.",
              items: {
                type: "object",
                properties: {
                  stepId: { type: "string" },
                  descriptorId: { type: "string" },
                  values: { type: "object" },
                  bindings: { type: "object" },
                },
                required: ["descriptorId"],
              },
            },
          },
          required: ["name", "steps"],
        }),
        execute: async (args) => {
          try {
            const rawName = typeof args?.name === "string" ? args.name.trim() : "";
            if (!rawName) {
              return { success: false, error: "Provide a non-empty pipeline `name`." };
            }
            if (!Array.isArray(args?.steps) || args.steps.length === 0) {
              return { success: false, error: "Provide at least one pipeline step in `steps`." };
            }
            const cleanBase = rawName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "neurodesk_pipeline";
            const rawDest =
              typeof args?.outputPath === "string" && args.outputPath.trim()
                ? args.outputPath.trim()
                : `${cleanBase}.neurodesk-pipeline.json`;
            const destPath = sanitizeWorkspaceRelPath(rawDest);
            if (!destPath || !destPath.toLowerCase().endsWith(".neurodesk-pipeline.json")) {
              return {
                success: false,
                error: "Pipeline `outputPath` must be relative to `/data` and end in `.neurodesk-pipeline.json`.",
              };
            }
            const bridge = resolveBridge();
            if (bridge.isReadOnly(destPath)) {
              const redirect = bridge.outputPathFor(destPath);
              return {
                success: false,
                error: `Cannot write pipeline inside read-only mount "${destPath}". Use "${redirect.path}" instead.`,
              };
            }

            const [descriptors, schemaMod, compileMod] = await Promise.all([
              bridge.loadToolDescriptors(),
              import("./pipeline-schema.ts"),
              import("./pipeline-compile.ts"),
            ]);
            const byId = new Map<string, BridgeToolDescriptor>();
            for (const d of descriptors) {
              byId.set(d.id ?? d.name, d);
              if (d.name && !byId.has(d.name)) byId.set(d.name, d);
            }

            const normalizedSteps = args.steps.map(
              (
                s: {
                  stepId?: string;
                  descriptorId: string;
                  values?: Record<string, BridgeToolValue>;
                  bindings?: Record<string, { fromStepId: string; outputId: string }>;
                },
                idx: number,
              ) => {
                const desc = byId.get(String(s?.descriptorId ?? "").trim());
                const canonicalDescId = desc ? (desc.id ?? desc.name) : String(s?.descriptorId ?? "");
                return {
                  stepId: typeof s?.stepId === "string" && s.stepId.trim() ? s.stepId.trim() : `step_${idx + 1}`,
                  descriptorId: canonicalDescId,
                  values: s?.values && typeof s.values === "object" && !Array.isArray(s.values) ? s.values : {},
                  bindings: s?.bindings && typeof s.bindings === "object" && !Array.isArray(s.bindings) ? s.bindings : {},
                };
              },
            );

            const draftRaw = JSON.stringify({
              schemaVersion: schemaMod.PIPELINE_SCHEMA_VERSION,
              name: cleanBase,
              steps: normalizedSteps,
            });
            const validated = schemaMod.parseAndValidatePipelineDraft(draftRaw, byId);

            // Compile the full pipeline with upstream binding resolution so EVERY step (bound or
            // unbound) undergoes argv validation, output-collision checks, and effective-value path
            // & read-only mount validation before the file is written.
            const fallbackDesc = descriptors[0];
            if (!fallbackDesc) {
              return { success: false, error: "No Boutiques tool descriptors are available." };
            }
            const { compiled, globalErrors } = compileMod.compilePipelineSteps(
              validated.steps.map((s) => ({ ...s, status: "idle" as const })),
              byId,
              fallbackDesc,
              {
                buildToolArgv: (id, vals) => bridge.buildToolArgv(id, vals),
                resolveToolOutputs: (id, vals) => bridge.resolveToolOutputs(id, vals),
              },
            );
            if (globalErrors.length > 0) {
              return { success: false, error: globalErrors.join(" ") };
            }
            for (const cs of compiled) {
              if (cs.errors.length > 0) {
                return {
                  success: false,
                  error: `Step "${cs.step.stepId}" (${cs.step.descriptorId}) failed validation: ${cs.errors.join("; ")}`,
                };
              }
              const pathErr = validateBoutiquesPaths(cs.descriptor, cs.effectiveValues, bridge, {
                stepPrefix: `Step "${cs.step.stepId}"`,
              });
              if (pathErr) {
                return { success: false, error: pathErr };
              }
              for (const out of cs.outputs) {
                if (out.kind === "stdout" || !out.path || out.path.includes("[")) continue;
                const clean = sanitizeWorkspaceRelPath(out.path);
                if (!clean) {
                  return {
                    success: false,
                    error: `Step "${cs.step.stepId}" resolved output "${out.path}" escapes /data.`,
                  };
                }
                if (bridge.isReadOnly(clean)) {
                  const redir = bridge.outputPathFor(clean);
                  return {
                    success: false,
                    error: `Step "${cs.step.stepId}" resolved output "${clean}" targets read-only mount. Redirect to "${redir.path}".`,
                  };
                }
              }
            }

            const canonicalJson = schemaMod.serializePipelineDraft(validated.name, validated.steps) + "\n";
            await bridge.write(destPath, new TextEncoder().encode(canonicalJson));
            return {
              success: true,
              path: `/data/${destPath}`,
              name: validated.name,
              stepCount: validated.steps.length,
              steps: validated.steps.map((s) => ({ stepId: s.stepId, descriptorId: s.descriptorId })),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_run_boutiques_tool",
      tool: {
        metadata: { title: "Run Boutiques Neuroimaging Tool" },
        needsApproval: true,
        description:
          "Validate inputs against a Neurodesk Boutiques tool descriptor and run the neuroimaging CLI (using zero-VM WebAssembly fast paths when available, or the arm64 container runtime). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          descriptorId: string;
          values: Record<string, BridgeToolValue>;
        }>({
          type: "object",
          properties: {
            descriptorId: {
              type: "string",
              description: "Boutiques descriptor ID or name (e.g. `niimath`, `fsl-bet`, `fsl-flirt`, `dcm2niix`).",
            },
            values: {
              type: "object",
              description: "Input parameter values keyed by Boutiques input `id`.",
            },
          },
          required: ["descriptorId", "values"],
        }),
        execute: async (args, options) => {
          try {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run aborted before launch." };
            }
            const rawId = typeof args?.descriptorId === "string" ? args.descriptorId.trim() : "";
            if (!rawId) {
              return { success: false, error: "Provide a non-empty Boutiques `descriptorId`." };
            }
            if (!args?.values || typeof args.values !== "object" || Array.isArray(args.values)) {
              return { success: false, error: "Provide a `values` object mapping Boutiques input IDs to values." };
            }
            const bridge = resolveBridge();
            const descriptors = await bridge.loadToolDescriptors();
            const needle = rawId.toLowerCase();
            const descriptor = descriptors.find(
              (d) => (d.id ?? "").toLowerCase() === needle || d.name.toLowerCase() === needle,
            );
            if (!descriptor) {
              return {
                success: false,
                error: `Unknown Boutiques descriptor "${rawId}". Call neurodesk_search_containers to list available descriptors.`,
              };
            }

            // Validate File inputs, all output inputs (File + String), and implicit destinations.
            const pathErr = validateBoutiquesPaths(descriptor, args.values, bridge);
            if (pathErr) {
              return { success: false, error: pathErr };
            }

            const canonicalId = descriptor.id ?? descriptor.name;
            bridge.buildToolArgv(canonicalId, args.values);

            const resolvedOutputs = bridge.resolveToolOutputs(canonicalId, args.values);
            for (const out of resolvedOutputs) {
              if (out.kind === "stdout") continue;
              const clean = sanitizeWorkspaceRelPath(out.path);
              if (!clean) {
                return {
                  success: false,
                  error: `Resolved output "${out.path}" escapes /data.`,
                };
              }
              if (bridge.isReadOnly(clean)) {
                const redir = bridge.outputPathFor(clean);
                return {
                  success: false,
                  error: `Resolved output "${clean}" targets read-only mount. Redirect output to "${redir.path}".`,
                };
              }
            }

            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run aborted before launch." };
            }

            let outputLog = "";
            let cancelRun: (() => void) | undefined;
            const onAbort = () => {
              cancelRun?.();
            };
            options?.abortSignal?.addEventListener("abort", onAbort, { once: true });
            try {
              const res = await bridge.runToolDescriptor(
                canonicalId,
                args.values,
                (chunk) => {
                  outputLog = (outputLog + chunk).slice(-4000);
                },
                (cancel) => {
                  cancelRun = cancel;
                  if (options?.abortSignal?.aborted) cancel();
                },
              );
              if (options?.abortSignal?.aborted) {
                return {
                  success: false,
                  cancelled: true,
                  descriptorId: canonicalId,
                  exitCode: res.exitCode,
                  outputTail: outputLog.slice(-2000),
                  error: "Tool run cancelled.",
                };
              }
              return {
                success: res.exitCode === 0,
                descriptorId: canonicalId,
                exitCode: res.exitCode,
                argv: res.argv,
                viaWasm: Boolean(res.viaWasm),
                ...(res.build ? { build: res.build } : {}),
                outputs: res.outputs,
                outputTail: outputLog.slice(-2000),
              };
            } finally {
              options?.abortSignal?.removeEventListener("abort", onAbort);
            }
          } catch (error) {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Tool run cancelled." };
            }
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_atlas_volumetry",
      tool: {
        metadata: { title: "Zero-VM Multi-Label Atlas Volumetry" },
        description:
          "Compute Zero-VM per-label volumetry (voxel count, volume in mm³ and mL, mean, std, median, min, max) over a scalar `.nii`/`.nii.gz` volume and a label atlas or multi-label segmentation mask under `/data` (auto-discovers sibling BIDS `*_dseg.tsv`/`.lut` labels).",
        inputSchema: makeAiJsonSchema<{
          volumePath: string;
          labelPath: string;
          lutPath?: string;
          frame?: number;
          maxRows?: number;
        }>({
          type: "object",
          properties: {
            volumePath: {
              type: "string",
              description: "Scalar `.nii` or `.nii.gz` volume path relative to `/data`.",
            },
            labelPath: {
              type: "string",
              description: "Multi-label atlas or segmentation mask `.nii`/`.nii.gz` path relative to `/data`.",
            },
            lutPath: {
              type: "string",
              description: "Optional BIDS `*_dseg.tsv` or FreeSurfer `.lut`/`.txt` label lookup table path relative to `/data`.",
            },
            frame: {
              type: "integer",
              minimum: 0,
              description: "Optional 0-based 4D volume frame index (default: 0).",
            },
            maxRows: {
              type: "integer",
              minimum: 1,
              maximum: 200,
              description: "Maximum label rows returned in the summary (default: 50, max: 200).",
            },
          },
          required: ["volumePath", "labelPath"],
        }),
        execute: async (args) => {
          try {
            const volRel = sanitizeWorkspaceRelPath(args?.volumePath);
            const labelRel = sanitizeWorkspaceRelPath(args?.labelPath);
            if (!volRel || !labelRel) {
              return { success: false, error: "Both volumePath and labelPath must be valid paths relative to /data." };
            }
            if (!/\.nii(\.gz)?$/i.test(volRel) || !/\.nii(\.gz)?$/i.test(labelRel)) {
              return { success: false, error: "Both volumePath and labelPath must be .nii or .nii.gz files." };
            }
            let lutRel: string | undefined;
            if (typeof args?.lutPath === "string" && args.lutPath.trim()) {
              const cleanLut = sanitizeWorkspaceRelPath(args.lutPath);
              if (!cleanLut) {
                return { success: false, error: "Invalid lutPath: must be relative to /data without '..'." };
              }
              lutRel = cleanLut;
            }
            const bridge = resolveBridge();
            if (!bridge.runAtlasVolumetry) {
              return { success: false, error: "Host bridge does not expose Zero-VM atlas volumetry." };
            }
            const maxRows = clampInt(args?.maxRows, 50, 1, 200);
            const frame = typeof args?.frame === "number" && Number.isFinite(args.frame)
              ? Math.max(0, Math.trunc(args.frame))
              : undefined;
            const out = await bridge.runAtlasVolumetry({
              volumePath: volRel,
              labelPath: labelRel,
              lutPath: lutRel,
              frame,
            });
            return {
              success: true,
              volumePath: `/data/${out.volumePath}`,
              labelPath: `/data/${out.labelPath}`,
              ...(out.lutPath ? { lutPath: `/data/${out.lutPath}` } : {}),
              volumeDims: out.result.volumeDims,
              labelDims: out.result.labelDims,
              voxelVolumeMm3: Number(out.result.voxelVolumeMm3.toFixed(4)),
              gridMatched: out.result.gridMatched,
              usedWorldAffine: out.result.usedWorldAffine,
              totalLabeledVoxels: out.result.totalLabeledVoxels,
              totalLabeledVolumeMl: Number(out.result.totalLabeledVolumeMl.toFixed(4)),
              labelCount: out.result.labelCount,
              rowsTruncated: out.result.truncated || out.result.rows.length > maxRows,
              rows: out.result.rows.slice(0, maxRows),
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_volume_math",
      tool: {
        metadata: { title: "Zero-VM 3D Volume & Mask Math" },
        needsApproval: true,
        description:
          "Execute Zero-VM 3D volume/mask algebra (`erode`, `dilate`, `intersect`, `union`, `subtract`, `apply-mask`, `zscore`, `minmax`) on `.nii`/`.nii.gz` files under `/data`, saving a geometry-preserving NIfTI-1 output atomically into non-mounted in-memory `/data` (mounted inputs auto-redirect to `derivatives/<mount>/<subpath>/`; explicit mounted destinations are refused). Requires user approval.",
        inputSchema: makeAiJsonSchema<{
          op: string;
          inputPath: string;
          secondPath?: string;
          outputPath?: string;
          radius?: number;
          maskNonZero?: boolean;
          openInNiivue?: boolean;
        }>({
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["erode", "dilate", "intersect", "union", "subtract", "apply-mask", "zscore", "minmax"],
              description: "3D volume/mask operation to run.",
            },
            inputPath: {
              type: "string",
              description: "Primary input `.nii` or `.nii.gz` path relative to `/data`.",
            },
            secondPath: {
              type: "string",
              description: "Secondary mask/volume `.nii` or `.nii.gz` path (required for `intersect`, `union`, `subtract`, `apply-mask`).",
            },
            outputPath: {
              type: "string",
              description: "Optional non-mounted in-memory `.nii`/`.nii.gz` destination path relative to `/data`.",
            },
            radius: {
              type: "integer",
              minimum: 1,
              maximum: 5,
              description: "Spherical morphological radius in voxels for `erode`/`dilate` (default: 1, max: 5).",
            },
            maskNonZero: {
              type: "boolean",
              description: "For `zscore`, compute mean/std only over non-zero voxels (default: true).",
            },
            openInNiivue: {
              type: "boolean",
              description: "When true (default), open the resulting volume in NiiVue.",
            },
          },
          required: ["op", "inputPath"],
        }),
        execute: async (args, options) => {
          try {
            if (options?.abortSignal?.aborted) {
              return { success: false, cancelled: true, error: "Volume math operation aborted." };
            }
            const op = typeof args?.op === "string" ? args.op.trim() : "";
            const inRel = sanitizeWorkspaceRelPath(args?.inputPath);
            if (!inRel || !/\.nii(\.gz)?$/i.test(inRel)) {
              return { success: false, error: "inputPath must be a valid .nii or .nii.gz path relative to /data." };
            }
            let secondRel: string | undefined;
            if (typeof args?.secondPath === "string" && args.secondPath.trim()) {
              const clean = sanitizeWorkspaceRelPath(args.secondPath);
              if (!clean || !/\.nii(\.gz)?$/i.test(clean)) {
                return { success: false, error: "secondPath must be a valid .nii or .nii.gz path relative to /data." };
              }
              secondRel = clean;
            }
            let outRel: string | undefined;
            if (typeof args?.outputPath === "string" && args.outputPath.trim()) {
              const clean = sanitizeWorkspaceRelPath(args.outputPath);
              if (!clean || !/\.nii(\.gz)?$/i.test(clean)) {
                return { success: false, error: "outputPath must be a valid .nii or .nii.gz path relative to /data." };
              }
              outRel = clean;
            }
            const bridge = resolveBridge();
            if (!bridge.runVolumeMath) {
              return { success: false, error: "Host bridge does not expose Zero-VM volume math." };
            }
            const res = await bridge.runVolumeMath({
              op,
              inputPath: inRel,
              secondPath: secondRel,
              outputPath: outRel,
              radius: typeof args?.radius === "number" ? clampInt(args.radius, 1, 1, 5) : undefined,
              maskNonZero: typeof args?.maskNonZero === "boolean" ? args.maskNonZero : undefined,
              signal: options?.abortSignal,
            });
            let openedInNiivue = false;
            if (
              !options?.abortSignal?.aborted &&
              args?.openInNiivue !== false &&
              (!hasCommand || hasCommand("docmanager:open"))
            ) {
              try {
                await executeCommand("docmanager:open", { path: res.outputPath, factory: "NiiVue" });
                openedInNiivue = true;
              } catch {
                // Non-fatal if NiiVue cannot be opened in headless tests
              }
            }
            return {
              success: true,
              op: res.op,
              inputPath: `/data/${inRel}`,
              ...(secondRel ? { secondPath: `/data/${secondRel}` } : {}),
              outputPath: `/data/${res.outputPath}`,
              dims: res.dims,
              datatype: res.datatype,
              nonzeroVoxels: res.nonzeroVoxels,
              nonzeroVolumeMl: Number(res.nonzeroVolumeMl.toFixed(4)),
              min: res.min,
              max: res.max,
              mean: res.mean,
              std: res.std,
              bytes: res.bytes,
              geometryPreservedFromRawHeader: res.geometryPreservedFromRawHeader,
              openedInNiivue,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_fmri_qc",
      tool: {
        metadata: { title: "Zero-VM 4D fMRI QC (tSNR & DVARS)" },
        description:
          "Run Zero-VM streaming 4D fMRI quality control on a `.nii`/`.nii.gz` BOLD series under `/data`, returning foreground tSNR (mean/median), frame-to-frame DVARS median & IQR, and outlier spike frames.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a 4D `.nii` or `.nii.gz` BOLD volume relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args, options) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.nii(\.gz)?$/i.test(relPath)) {
              return { success: false, error: "Provide a valid 4D .nii or .nii.gz path relative to /data." };
            }
            const bridge = resolveBridge();
            const st = await bridge.stat(relPath).catch(() => undefined);
            if (!st || st.dir) {
              return { success: false, error: `Volume not found in /data: ${relPath}` };
            }
            const [{ computeFmriQcFromFrameStream }, { streamNiftiFrames }] = await Promise.all([
              import("./fmri-qc-core.ts"),
              import("./nifti-stream.ts"),
            ]);
            const isCancelled = () => Boolean(options?.abortSignal?.aborted);
            const probe = await streamNiftiFrames(
              bridge,
              relPath,
              st.size,
              { validateOnly: true, isCancelled },
              () => {},
            );
            const hdr = probe.header;
            if (hdr.nt < 3) {
              return {
                success: false,
                error: `4D fMRI QC requires at least 3 time frames (found ${hdr.nt} in ${relPath}).`,
              };
            }
            const nVox3D = hdr.nx * hdr.ny * hdr.nz;
            const qc = await computeFmriQcFromFrameStream({
              volumeId: relPath,
              nVox3D,
              frames: hdr.nt,
              shouldCancel: isCancelled,
              streamPass: async (onFrame) => {
                const passRes = await streamNiftiFrames(
                  bridge,
                  relPath,
                  st.size,
                  { isCancelled },
                  (t, scaled) => onFrame(t, scaled),
                );
                return passRes.framesRead;
              },
            });
            if (qc.cancelled) {
              return { success: false, cancelled: true, error: "fMRI QC aborted." };
            }
            if (qc.error) {
              return { success: false, error: qc.error };
            }
            return {
              success: true,
              path: `/data/${relPath}`,
              dims: [hdr.nx, hdr.ny, hdr.nz, hdr.nt],
              frames: qc.frames,
              foregroundRule: qc.foregroundRule,
              foregroundThreshold: qc.foregroundThreshold,
              foregroundVoxels: qc.foregroundVoxels,
              validTsnrVoxels: qc.validTsnrVoxels,
              meanTsnr: qc.meanTsnr,
              medianTsnr: qc.medianTsnr,
              dvarsMedian: qc.dvarsMedian,
              dvarsIqr: qc.dvarsIqr,
              spikeRule: qc.spikeRule,
              spikeThreshold: qc.spikeThreshold,
              spikeCount: qc.spikeFrames.length,
              spikeFrames: qc.spikeFrames.slice(0, 50),
              spikeFramesTruncated: qc.spikeFrames.length > 50,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_dwi_inspect",
      tool: {
        metadata: { title: "Zero-VM DWI Shell & Gradient Inspection" },
        description:
          "Inspect a diffusion MRI volume (`.nii`/`.nii.gz`) or `.bval` sidecar under `/data` together with its paired `.bval`/`.bvec` files, auditing b-value shell clusters, b=0 count, 4D frame alignment, and gradient unit-norm integrity.",
        inputSchema: makeAiJsonSchema<{ path: string }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to a DWI `.nii`, `.nii.gz`, or `.bval` file relative to `/data`.",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath) {
              return { success: false, error: "Provide a valid DWI .nii, .nii.gz, or .bval path relative to /data." };
            }
            const lower = relPath.toLowerCase();
            const isNifti = lower.endsWith(".nii") || lower.endsWith(".nii.gz");
            const isBval = lower.endsWith(".bval");
            if (!isNifti && !isBval) {
              return {
                success: false,
                error: `Expected a DWI .nii, .nii.gz, or .bval path (got ${relPath}).`,
              };
            }
            const bridge = resolveBridge();
            const { deriveDwiSidecarPaths, inspectDwiSidecars, MAX_DWI_SIDECAR_BYTES } = await import("./dwi-core.ts");
            const bvalPath = isNifti ? deriveDwiSidecarPaths(relPath)?.bvalPath : relPath;
            const bvecPath = isNifti
              ? deriveDwiSidecarPaths(relPath)?.bvecPath
              : `${relPath.slice(0, -".bval".length)}.bvec`;
            if (!bvalPath) {
              return { success: false, error: `Could not derive .bval sidecar path for ${relPath}.` };
            }

            let niftiFrames: number | undefined;
            if (isNifti) {
              const st = await bridge.stat(relPath).catch(() => undefined);
              if (!st || st.dir) {
                return { success: false, error: `DWI volume not found in /data: ${relPath}` };
              }
              const { parseNiftiHeader } = await import("./nifti-slices.ts");
              const head = await bridge.readRange(relPath, 0, Math.min(544, st.size));
              const isGzip = head.byteLength >= 2 && head[0] === 0x1f && head[1] === 0x8b;
              let hdrBytes = head;
              if (isGzip && typeof DecompressionStream === "function") {
                const ds = new DecompressionStream("gzip");
                const writer = ds.writable.getWriter();
                const reader = ds.readable.getReader();
                const copy = new Uint8Array(Math.min(st.size, 8192));
                const chunk = await bridge.readRange(relPath, 0, copy.byteLength);
                copy.set(chunk.subarray(0, copy.byteLength));
                void writer.write(copy.subarray(0, chunk.byteLength)).then(() => writer.close()).catch(() => {});
                const parts: Uint8Array[] = [];
                let got = 0;
                try {
                  while (got < 544) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    if (value) {
                      parts.push(value);
                      got += value.byteLength;
                    }
                  }
                } catch {
                  // Ignore trailing truncated gzip bytes after header probe
                } finally {
                  await reader.cancel().catch(() => {});
                  reader.releaseLock();
                }
                const merged = new Uint8Array(got);
                let off = 0;
                for (const p of parts) {
                  merged.set(p, off);
                  off += p.byteLength;
                }
                hdrBytes = merged;
              }
              if (hdrBytes.byteLength < 348) {
                return {
                  success: false,
                  error: `Invalid or truncated NIfTI header in /data/${relPath} (got ${hdrBytes.byteLength} uncompressed bytes, expected >= 348).`,
                };
              }
              let parsedHdr: ReturnType<typeof parseNiftiHeader>;
              try {
                parsedHdr = parseNiftiHeader(hdrBytes);
              } catch (err) {
                return {
                  success: false,
                  error: `Unreadable NIfTI header in /data/${relPath}: ${errorMessage(err)}`,
                };
              }
              if (!isGzip) {
                const totalVox =
                  parsedHdr.totalVoxels ??
                  BigInt(parsedHdr.nx) * BigInt(parsedHdr.ny) * BigInt(parsedHdr.nz) * BigInt(parsedHdr.nt);
                const expectedMinBytes = BigInt(parsedHdr.voxOffset) + totalVox * BigInt(parsedHdr.bytesPerVoxel);
                if (BigInt(st.size) < expectedMinBytes) {
                  return {
                    success: false,
                    error: `Truncated DWI NIfTI payload in /data/${relPath} (file size ${st.size} bytes < expected ${expectedMinBytes.toString()} bytes).`,
                  };
                }
              }
              niftiFrames = parsedHdr.nt;
            }

            const bvalStat = await bridge.stat(bvalPath).catch(() => undefined);
            if (!bvalStat || bvalStat.dir) {
              return { success: false, error: `Missing DWI .bval sidecar in /data: ${bvalPath}` };
            }
            if (bvalStat.size > MAX_DWI_SIDECAR_BYTES) {
              return { success: false, error: `.bval file exceeds ${MAX_DWI_SIDECAR_BYTES} byte limit.` };
            }
            const bvalBytes = await bridge.read(bvalPath);
            const bvalText = new TextDecoder("utf-8").decode(bvalBytes);

            let bvecText: string | undefined;
            let bvecBytesLen: number | undefined;
            let resolvedBvecPath: string | undefined;
            if (bvecPath) {
              const bvecStat = await bridge.stat(bvecPath).catch(() => undefined);
              if (bvecStat && !bvecStat.dir) {
                if (bvecStat.size > MAX_DWI_SIDECAR_BYTES) {
                  return { success: false, error: `.bvec file exceeds ${MAX_DWI_SIDECAR_BYTES} byte limit.` };
                }
                const bvecRaw = await bridge.read(bvecPath);
                bvecText = new TextDecoder("utf-8").decode(bvecRaw);
                bvecBytesLen = bvecRaw.byteLength;
                resolvedBvecPath = bvecPath;
              }
            }

            const result = inspectDwiSidecars({
              bvalText,
              bvecText,
              bvalBytes: bvalBytes.byteLength,
              bvecBytes: bvecBytesLen,
              niftiFrames,
            });
            return {
              success: true,
              path: `/data/${relPath}`,
              bvalPath: `/data/${bvalPath}`,
              ...(resolvedBvecPath ? { bvecPath: `/data/${resolvedBvecPath}` } : {}),
              ...result,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
    {
      name: "neurodesk_eeg_bandpower",
      tool: {
        metadata: { title: "Zero-VM EEG Welch Band Power" },
        description:
          "Compute Zero-VM Welch PSD canonical EEG band power (Delta 0.5–4 Hz, Theta 4–8 Hz, Alpha 8–13 Hz, Beta 13–30 Hz, Gamma 30–45 Hz) and Peak Alpha Frequency across EEG channels of an `.edf`, `.bdf`, or BrainVision `.vhdr` file under `/data`.",
        inputSchema: makeAiJsonSchema<{
          path: string;
          startSec?: number;
          durationSec?: number;
          channels?: string[];
        }>({
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Path to an `.edf`, `.bdf`, or `.vhdr` recording relative to `/data`.",
            },
            startSec: {
              type: "number",
              minimum: 0,
              description: "Window start offset in seconds (default: 0).",
            },
            durationSec: {
              type: "number",
              minimum: 1,
              maximum: 60,
              description: "Window duration in seconds (default: 10, clamped to [1, 60]).",
            },
            channels: {
              type: "array",
              items: { type: "string" },
              description: "Optional list of channel labels to analyze (defaults to first 8 EEG-eligible channels, max 16).",
            },
          },
          required: ["path"],
        }),
        execute: async (args) => {
          try {
            const relPath = sanitizeWorkspaceRelPath(args?.path);
            if (!relPath || !/\.(edf|bdf|vhdr)$/i.test(relPath)) {
              return { success: false, error: "Provide a valid .edf, .bdf, or .vhdr path relative to /data." };
            }
            const bridge = resolveBridge();
            const [{ openEegRecording }, { computeEegBandPowerFromPsd, computeWelchPsd }] = await Promise.all([
              import("./eeg-parsers.ts"),
              import("./eeg-spectral.ts"),
            ]);
            const rec = await openEegRecording(bridge, relPath);
            if (rec.channels.length === 0) {
              return { success: false, error: `No signal channels found in ${relPath}.` };
            }

            let selectedChannels = rec.channels.filter((ch) => ch.isEegEligible);
            if (selectedChannels.length === 0) selectedChannels = [...rec.channels];
            if (Array.isArray(args?.channels) && args.channels.length > 0) {
              const wanted = new Set(
                (args.channels as unknown[])
                  .filter((c: unknown): c is string => typeof c === "string" && c.trim().length > 0)
                  .map((c: string) => c.trim().toLowerCase()),
              );
              selectedChannels = rec.channels.filter((ch) => wanted.has(ch.label.toLowerCase()));
              if (selectedChannels.length === 0) {
                return {
                  success: false,
                  error: `None of the requested channels matched ${relPath}. Available: ${rec.channels.slice(0, 16).map((c) => c.label).join(", ")}`,
                };
              }
              selectedChannels = selectedChannels.slice(0, 16);
            } else {
              selectedChannels = selectedChannels.slice(0, 8);
            }

            const startSec =
              typeof args?.startSec === "number" && Number.isFinite(args.startSec) && args.startSec >= 0
                ? Math.min(args.startSec, Math.max(0, rec.durationSec - 1))
                : 0;
            const rawDur =
              typeof args?.durationSec === "number" && Number.isFinite(args.durationSec)
                ? Math.max(1, Math.min(60, args.durationSec))
                : 10;
            const durationSec = Math.min(rawDur, Math.max(1, rec.durationSec - startSec));

            const resolveVoltageScaleToUv = (
              rawUnit: string | undefined,
            ): { scale: number; isVoltage: boolean; assumedUv: boolean; powerUnit: string } => {
              const u = (rawUnit ?? "").trim().toLowerCase().replace(/\s+/g, "");
              if (u === "") {
                return { scale: 1, isVoltage: true, assumedUv: true, powerUnit: "uV^2" };
              }
              if (u === "uv" || u === "µv" || u === "μv" || u === "microvolt" || u === "microvolts") {
                return { scale: 1, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "mv" || u === "millivolt" || u === "millivolts") {
                return { scale: 1e3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "v" || u === "volt" || u === "volts") {
                return { scale: 1e6, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              if (u === "nv" || u === "nanovolt" || u === "nanovolts") {
                return { scale: 1e-3, isVoltage: true, assumedUv: false, powerUnit: "uV^2" };
              }
              return { scale: 1, isVoltage: false, assumedUv: false, powerUnit: `(${rawUnit ?? "native"})^2` };
            };

            const win = await rec.readWindow(
              startSec,
              durationSec,
              selectedChannels.map((c) => c.index),
            );
            const channelResults = selectedChannels.map((ch) => {
              const segs = win.segments.get(ch.index) ?? [];
              const declaredUnit = ch.rawUnit !== undefined ? ch.rawUnit : ch.unit;
              const unitInfo = resolveVoltageScaleToUv(declaredUnit);
              const scaledSegs =
                unitInfo.scale === 1
                  ? segs.map((s) => s.values)
                  : segs.map((s) => {
                      const out = new Float64Array(s.values.length);
                      for (let i = 0; i < s.values.length; i++) {
                        out[i] = s.values[i] * unitInfo.scale;
                      }
                      return out;
                    });
              const psd = computeWelchPsd(scaledSegs, ch.sampleRate);
              if (psd.insufficientData) {
                return {
                  label: ch.label,
                  sampleRateHz: ch.sampleRate,
                  unit: ch.unit,
                  insufficientData: true,
                  reason: psd.reason,
                };
              }
              const bp = computeEegBandPowerFromPsd(psd);
              if (!unitInfo.isVoltage) {
                return {
                  label: ch.label,
                  sampleRateHz: ch.sampleRate,
                  unit: ch.unit,
                  unitNormalizedToUv: false,
                  powerUnit: unitInfo.powerUnit,
                  nperseg: psd.nperseg,
                  dfHz: psd.df,
                  segmentCount: psd.segmentCount,
                  totalPowerNative: Number(bp.totalPowerUv2.toFixed(4)),
                  peakAlphaHz: bp.peakAlphaHz !== null ? Number(bp.peakAlphaHz.toFixed(3)) : null,
                  bands: {
                    delta: { powerNative: Number(bp.bands.delta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.delta.relativePct.toFixed(2)) },
                    theta: { powerNative: Number(bp.bands.theta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.theta.relativePct.toFixed(2)) },
                    alpha: { powerNative: Number(bp.bands.alpha.powerUv2.toFixed(4)), relativePct: Number(bp.bands.alpha.relativePct.toFixed(2)) },
                    beta: { powerNative: Number(bp.bands.beta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.beta.relativePct.toFixed(2)) },
                    gamma: { powerNative: Number(bp.bands.gamma.powerUv2.toFixed(4)), relativePct: Number(bp.bands.gamma.relativePct.toFixed(2)) },
                  },
                };
              }
              return {
                label: ch.label,
                sampleRateHz: ch.sampleRate,
                unit: ch.unit,
                unitNormalizedToUv: !unitInfo.assumedUv,
                ...(unitInfo.assumedUv ? { unitAssumedUv: true } : {}),
                powerUnit: unitInfo.powerUnit,
                nperseg: psd.nperseg,
                dfHz: psd.df,
                segmentCount: psd.segmentCount,
                totalPowerUv2: Number(bp.totalPowerUv2.toFixed(4)),
                peakAlphaHz: bp.peakAlphaHz !== null ? Number(bp.peakAlphaHz.toFixed(3)) : null,
                bands: {
                  delta: { powerUv2: Number(bp.bands.delta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.delta.relativePct.toFixed(2)) },
                  theta: { powerUv2: Number(bp.bands.theta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.theta.relativePct.toFixed(2)) },
                  alpha: { powerUv2: Number(bp.bands.alpha.powerUv2.toFixed(4)), relativePct: Number(bp.bands.alpha.relativePct.toFixed(2)) },
                  beta: { powerUv2: Number(bp.bands.beta.powerUv2.toFixed(4)), relativePct: Number(bp.bands.beta.relativePct.toFixed(2)) },
                  gamma: { powerUv2: Number(bp.bands.gamma.powerUv2.toFixed(4)), relativePct: Number(bp.bands.gamma.relativePct.toFixed(2)) },
                },
              };
            });

            return {
              success: true,
              path: `/data/${relPath}`,
              format: rec.format,
              recordingDurationSec: rec.durationSec,
              windowStartSec: startSec,
              windowDurationSec: durationSec,
              analyzedChannels: channelResults.length,
              totalChannels: rec.channels.length,
              channels: channelResults,
            };
          } catch (error) {
            return { success: false, error: errorMessage(error) };
          }
        },
      },
    },
  ];
}
