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
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_WEBAPPS_CATALOG,
  CMD_PIN_NOTEBOOK_CONTAINER,
} from "./command-ids.ts";

const VERCEL_AI_SCHEMA_SYMBOL = Symbol.for("vercel.ai.schema");

export interface AiJsonSchema<T = Record<string, unknown>> {
  readonly [VERCEL_AI_SCHEMA_SYMBOL]: true;
  readonly _type?: T;
  readonly jsonSchema: Record<string, unknown>;
  readonly validate: undefined;
}

export interface AiToolExecuteOptions {
  abortSignal?: AbortSignal;
  toolCallId?: string;
  messages?: unknown[];
}

export interface AiToolDefinition<TArgs = Record<string, unknown>> {
  metadata?: Record<string, unknown>;
  description: string;
  inputSchema: AiJsonSchema<TArgs>;
  needsApproval?: boolean;
  execute: (args: TArgs, options?: AiToolExecuteOptions) => Promise<unknown>;
}

/**
 * Neuroimaging volume, surface, and tractography extensions registered by NiiVue
 * (`jupyter/src/niivue.ts`). Checked by `neurodesk_open_in_niivue` so unsupported
 * files like `.txt` return a structured error instead of opening a broken viewer.
 */
export const NIIVUE_SUPPORTED_EXTENSIONS: readonly string[] = [
  ".nii.gz",
  ".nii",
  ".mif.gz",
  ".mif",
  ".mgz",
  ".mgh",
  ".nrrd",
  ".mha",
  ".gii",
  ".trk",
  ".tck",
  ".trx",
  ".mz3",
  ".vtk",
  ".stl",
  ".ply",
  ".obj",
  ".pial",
  ".white",
  ".inflated",
  ".sphere",
  ".smoothwm",
];

export function isNiiVueSupportedPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return NIIVUE_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface AiSkillDefinitionInput {
  name: string;
  description: string;
  instructions: string;
  resources: string[];
}

export function makeAiJsonSchema<T = Record<string, unknown>>(
  jsonSchema: Record<string, unknown>,
): AiJsonSchema<T> {
  return {
    [VERCEL_AI_SCHEMA_SYMBOL]: true,
    _type: undefined,
    jsonSchema,
    validate: undefined,
  };
}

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

export const WORKBENCH_COMMANDS: Record<string, { command: string; label: string }> = {
  "qc-gallery": { command: CMD_OPEN_QC_GALLERY, label: "QC Slice Mosaic Gallery" },
  "pipeline-builder": { command: CMD_OPEN_PIPELINE_BUILDER, label: "Visual Pipeline Builder" },
  "tool-forms": { command: CMD_OPEN_TOOL_FORMS, label: "Boutiques Tool Runner" },
  "dicom-bids": { command: CMD_OPEN_DICOM_BIDS, label: "DICOM to BIDS Importer" },
  "cohort-workbench": { command: CMD_OPEN_COHORT_WORKBENCH, label: "BIDS Cohort Summary" },
  webapps: { command: CMD_OPEN_WEBAPPS_CATALOG, label: "Neurodesk Webapps" },
};

/**
 * Meta-command dispatchers that can invoke arbitrary nested command IDs and
 * therefore bypass per-command approval checks. Always blocked for AI agents,
 * even if manually added to `commandsRequiringApproval`.
 */
export const BLOCKED_META_COMMANDS: ReadonlySet<string> = new Set([
  "apputils:run-first-enabled",
  "apputils:run-all-enabled",
]);

/**
 * Read-only inspection commands that support a headless no-kernel path when
 * `args.createWidget` is omitted or `false`, but open a document widget (which
 * can start a kernel for `.ipynb` files) when `args.createWidget` is truthy.
 */
export const HEADLESS_INSPECTION_COMMANDS: ReadonlySet<string> = new Set([
  "jupyterlab-ai-commands:get-file-info",
  "jupyterlab-ai-commands:get-notebook-info",
  "jupyterlab-ai-commands:get-notebook-content",
  "jupyterlab-ai-commands:get-cell-info",
]);

/**
 * Tight, explicitly audited allowlist of strictly read-only, no-kernel, and
 * UI-navigation JupyterLab commands that the AI agent may invoke via
 * `execute_command` without requiring approval. Every document-opening,
 * mutating, file-writing, cell-editing, saving, deleting, kernel-lifecycle,
 * or code-executing command MUST be explicitly gated in
 * `commandsRequiringApproval` (and carry a verified per-toolCallId approval
 * proof at execution time), or it is denied by default.
 */
export const SAFE_AUTO_APPROVE_COMMANDS: ReadonlySet<string> = new Set([
  "jupyterlab-ai-commands:list-directory",
  "jupyterlab-ai-commands:get-file-info",
  "jupyterlab-ai-commands:get-notebook-info",
  "jupyterlab-ai-commands:get-notebook-content",
  "jupyterlab-ai-commands:get-cell-info",
  "jupyterlab-ai-commands:list-kernels",
  "jupyterlab-ai-commands:list-kernelspecs",
  "jupyterlab-ai-commands:navigate-to-directory",
  "filebrowser:refresh",
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_WEBAPPS_CATALOG,
]);

export type AgentCommandPolicyResult =
  | { allowed: true }
  | { allowed: false; reason: string };

function deepValueEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (depth > 20 || a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepValueEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepValueEqual(objA[key], objB[key], depth + 1)) return false;
  }
  return true;
}

/**
 * Verifies that Vercel AI SDK / Jupyternaut recorded an unambiguous, unconsumed
 * user approval bound to THIS exact `toolCallId`, `toolName`, and `input`:
 * - Exactly ONE `tool-call` with `toolCallId` exists in `messages` (rejects
 *   provider-reused duplicate `toolCallId`s) and its `toolName` + `input` deep-equal
 *   the call being executed.
 * - Exactly ONE `tool-approval-request` exists for `toolCallId`.
 * - No `tool-result` has already been recorded for `toolCallId`.
 * - Exactly ONE `tool-approval-response` for that `approvalId` appears in the
 *   trailing `tool` message, with `approved === true`.
 */
export function hasVerifiedToolCallApproval(
  options: unknown,
  expectedToolName: string,
  expectedInput: unknown,
): boolean {
  if (!options || typeof options !== "object") return false;
  const { toolCallId, messages } = options as { toolCallId?: unknown; messages?: unknown };
  if (typeof toolCallId !== "string" || !toolCallId || !Array.isArray(messages) || messages.length === 0) {
    return false;
  }
  const last = messages[messages.length - 1];
  if (!last || typeof last !== "object") return false;
  const lastMsg = last as { role?: unknown; content?: unknown };
  if (lastMsg.role !== "tool" || !Array.isArray(lastMsg.content)) return false;

  let matchedToolCall: { toolName?: unknown; input?: unknown } | null = null;
  let toolCallCount = 0;
  let matchedApprovalId: string | null = null;
  let approvalRequestCount = 0;

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const { role, content } = msg as { role?: unknown; content?: unknown };
    if (!Array.isArray(content)) continue;

    if (role === "assistant") {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as {
          type?: unknown;
          toolCallId?: unknown;
          toolName?: unknown;
          input?: unknown;
          approvalId?: unknown;
        };
        if (p.type === "tool-call" && p.toolCallId === toolCallId) {
          toolCallCount++;
          matchedToolCall = p;
        } else if (
          p.type === "tool-approval-request" &&
          p.toolCallId === toolCallId &&
          typeof p.approvalId === "string" &&
          p.approvalId
        ) {
          approvalRequestCount++;
          matchedApprovalId = p.approvalId;
        }
      }
    } else if (role === "tool") {
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "tool-result" &&
          (part as { toolCallId?: unknown }).toolCallId === toolCallId
        ) {
          return false;
        }
      }
    }
  }

  if (toolCallCount !== 1 || !matchedToolCall) return false;
  if (matchedToolCall.toolName !== expectedToolName) return false;
  if (!deepValueEqual(matchedToolCall.input, expectedInput)) return false;
  if (approvalRequestCount !== 1 || !matchedApprovalId) return false;

  let approvalResponseCount = 0;
  let allApproved = true;
  for (const part of lastMsg.content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "tool-approval-response" &&
      (part as { approvalId?: unknown }).approvalId === matchedApprovalId
    ) {
      approvalResponseCount++;
      if ((part as { approved?: unknown }).approved !== true) {
        allApproved = false;
      }
    }
  }
  return approvalResponseCount === 1 && allApproved;
}

export interface AgentCommandPolicyOptions {
  /**
   * When true (execution time), any non-allowlisted command MUST ALSO carry
   * a verified per-`toolCallId` user approval bound to `toolName` and `callInput`.
   */
  requireApprovalProof?: boolean;
  callOptions?: unknown;
  toolName?: string;
  callInput?: unknown;
}

function requestsWidgetCreation(callInput: unknown): boolean {
  if (!callInput || typeof callInput !== "object") return false;
  const args = (callInput as { args?: unknown }).args;
  if (!args || typeof args !== "object") return false;
  return Boolean((args as { createWidget?: unknown }).createWidget);
}

/**
 * Default-deny policy for Jupyternaut's generic `execute_command` tool:
 * - Meta-command dispatchers are unconditionally blocked.
 * - Audited strictly read-only / no-kernel commands in `SAFE_AUTO_APPROVE_COMMANDS`
 *   are allowed (with `HEADLESS_INSPECTION_COMMANDS` constrained to `createWidget`
 *   omitted/falsy so they never open a notebook widget or start a kernel).
 * - Any other command is allowed ONLY when listed in `commandsRequiringApproval`
 *   and (at execution time) paired with a verified user approval bound to the
 *   unique `toolCallId`, `toolName`, and exact `input`.
 */
export function evaluateAgentCommandPolicy(
  commandId: unknown,
  commandsRequiringApproval: readonly string[],
  policyOptions: AgentCommandPolicyOptions = {},
): AgentCommandPolicyResult {
  if (typeof commandId !== "string" || !commandId || commandId !== commandId.trim()) {
    return { allowed: false, reason: "Invalid commandId: expected a non-empty trimmed string." };
  }
  const id = commandId;
  if (BLOCKED_META_COMMANDS.has(id)) {
    return {
      allowed: false,
      reason: `Command '${id}' is a meta-command dispatcher and is blocked for AI execution.`,
    };
  }
  if (SAFE_AUTO_APPROVE_COMMANDS.has(id)) {
    if (HEADLESS_INSPECTION_COMMANDS.has(id) && requestsWidgetCreation(policyOptions.callInput)) {
      if (!commandsRequiringApproval.includes(id)) {
        return {
          allowed: false,
          reason: `Command '${id}' with createWidget enabled can open a notebook widget and start a kernel; omit createWidget (or set createWidget: false) for headless read-only inspection.`,
        };
      }
      if (
        policyOptions.requireApprovalProof &&
        !hasVerifiedToolCallApproval(
          policyOptions.callOptions,
          policyOptions.toolName ?? "execute_command",
          policyOptions.callInput,
        )
      ) {
        return {
          allowed: false,
          reason: `Command '${id}' with createWidget enabled requires verified user approval for this tool call before execution.`,
        };
      }
    }
    return { allowed: true };
  }
  if (!commandsRequiringApproval.includes(id)) {
    return {
      allowed: false,
      reason: `Command '${id}' is blocked because it is neither in the safe AI command allowlist nor gated by commandsRequiringApproval.`,
    };
  }
  if (
    policyOptions.requireApprovalProof &&
    !hasVerifiedToolCallApproval(
      policyOptions.callOptions,
      policyOptions.toolName ?? "execute_command",
      policyOptions.callInput,
    )
  ) {
    return {
      allowed: false,
      reason: `Command '${id}' requires verified user approval for this tool call before execution.`,
    };
  }
  return { allowed: true };
}

export interface GenericAiToolLike {
  metadata?: Record<string, unknown>;
  description?: unknown;
  inputSchema: unknown;
  execute?: (input: any, options?: any) => any;
}

const NEURODESK_WRAPPED_TOOL = Symbol("neurodesk.aiToolWrapped");

export function isWrappedAgentTool(tool: unknown): boolean {
  return Boolean(tool && typeof tool === "object" && (tool as Record<symbol, unknown>)[NEURODESK_WRAPPED_TOOL]);
}

/**
 * Wraps `@jupyter-ai/agent-lite`'s `execute_command` tool with our default-deny
 * command policy and per-toolCallId approval verification so unlisted commands,
 * meta-dispatchers, duplicate toolCallIds, and settings-load races cannot bypass
 * user approval.
 */
export function wrapExecuteCommandTool<T extends GenericAiToolLike>(
  original: T,
  getCommandsRequiringApprovalSync: () => readonly string[],
): T {
  const origExecute = original.execute;
  if (!origExecute) return original;
  const wrapped: T = {
    ...original,
    [NEURODESK_WRAPPED_TOOL]: true,
    execute: async (input: { commandId?: unknown; args?: unknown }, options?: unknown) => {
      const gated = getCommandsRequiringApprovalSync();
      const policy = evaluateAgentCommandPolicy(input?.commandId, gated, {
        requireApprovalProof: true,
        callOptions: options,
        toolName: "execute_command",
        callInput: input,
      });
      if (!policy.allowed) {
        return { success: false, error: policy.reason };
      }
      return origExecute.call(original, input, options);
    },
  };
  return wrapped;
}

/**
 * Wraps `@jupyter-ai/agent-lite`'s `discover_commands` tool so blocked
 * meta-dispatchers and non-allowlisted/ungated commands are filtered out of
 * discovery results.
 */
export function wrapDiscoverCommandsTool<T extends GenericAiToolLike>(
  original: T,
  getCommandsRequiringApproval: () => Promise<readonly string[]>,
): T {
  const origExecute = original.execute;
  if (!origExecute) return original;
  const wrapped: T = {
    ...original,
    [NEURODESK_WRAPPED_TOOL]: true,
    execute: async (input: unknown, options?: unknown) => {
      const res = await origExecute.call(original, input, options);
      if (!res || typeof res !== "object" || !Array.isArray((res as { commands?: unknown }).commands)) {
        return res;
      }
      const gated = await getCommandsRequiringApproval();
      const filtered = (res as { commands: Array<{ id?: unknown }> }).commands.filter(
        (cmd) => evaluateAgentCommandPolicy(cmd?.id, gated).allowed,
      );
      return {
        ...res,
        commandCount: filtered.length,
        commands: filtered,
      };
    },
  };
  return wrapped;
}

export const NEURODESK_AI_SKILL: AiSkillDefinitionInput = {
  name: "neurodesk-neuroimaging",
  description:
    "How to work with Neurodesk in the browser: /data workspace, read-only local BIDS folders, arm64 neuroimaging containers, NiiVue 3D visualization, and reproducible notebook container pinning.",
  resources: [],
  instructions: [
    "You are assisting a researcher inside Neurodesk JupyterLite running entirely in the browser.",
    "",
    "Workspace & storage rules:",
    "- All shared files live under `/data` (JupyterLab's default workspace drive; use relative paths like `sub-01/anat/T1w.nii.gz`).",
    "- Local host folders mounted under `/data/<mount-name>` are read-only by default. NEVER attempt to write into a read-only mount; write derived outputs to `derivatives/<mount-name>/...` instead.",
    "- Use `neurodesk_workspace_summary` first to see `/data` files, active local mounts, selected container, and OPFS persistence status.",
    "",
    "Kernels & neuroimaging containers:",
    "- Use `Python (Pyodide)` for lightweight pure-Python / NumPy / SciPy / nibabel / lmLite analysis.",
    "- Use `Neurodesk Container (Python)` to run real Linux arm64 neuroimaging CLIs (such as `fslmaths`, `bet`, `flirt`, `niimath`, `dcm2niix`, `antsRegistrationSyNQuick.sh`, `mri_synthstrip`) via `!command` or `subprocess.run(...)`.",
    "- Use `neurodesk_search_containers` and `neurodesk_get_tool_descriptor` to look up exact Boutiques parameters and container names before writing code.",
    "- Use `neurodesk_pin_container` to pin a container tool/build into a `.ipynb` notebook's `metadata.neurodesk` for reproducibility.",
    "",
    "Visualization, Header Inspection & BIDS QC:",
    "- Use `neurodesk_inspect_bids` to inspect BIDS datasets under `/data`.",
    "- Use `neurodesk_inspect_nifti_header` to inspect `.nii`/`.nii.gz` dimensions, voxel spacing, TR, affine/coordinate space, BIDS JSON sidecars, and DWI `.bval`/`.bvec` shells without booting a VM.",
    "- Use `neurodesk_inspect_eeg_header` to inspect `.edf`/`.bdf`/`.vhdr` EEG channels, sampling rate, duration, and BIDS `*_channels.tsv` / `*_events.tsv` sidecars without booting a VM.",
    "- Use `neurodesk_create_pipeline` (approval-gated) to write a validated `.neurodesk-pipeline.json` multi-step neuroimaging pipeline to `/data`.",
    "- Use `neurodesk_run_boutiques_tool` (approval-gated) to execute a validated Boutiques neuroimaging tool (uses zero-VM WebAssembly fast paths when available).",
    "- Use `neurodesk_open_in_niivue` to open `.nii`/`.nii.gz` volumes, cortical surfaces (`.gii`, `.mz3`, `.pial`), or tractograms (`.trk`, `.tck`, `.trx`) directly in the embedded NiiVue 3D viewer, or generate `ipyniivue` cells inside notebooks.",
    "- Use `neurodesk_open_tool` to open the QC Slice Mosaic Gallery, Visual Pipeline Builder, Boutiques Tool Runner, DICOM->BIDS Importer, BIDS Cohort Summary, or Neurodesk Webapps.",
    "- For zero-egress privacy, users can choose the built-in **Neurodesk Local (WebGPU/WASM — Zero Egress)** provider in Jupyternaut AI Settings so prompts never leave the browser.",
  ].join("\n"),
};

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
  ];
}
