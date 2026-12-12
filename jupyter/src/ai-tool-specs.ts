/**
 * Lightweight, zero-runtime-dependency metadata, JSON schemas, and skill definitions
 * for Neurodesk's Jupyter AI Lite tools.
 *
 * Kept separate from `ai-tools-core.ts` so `ai-tools.ts` can register exact tool schemas
 * and approval flags synchronously at JupyterLab startup while lazily loading the heavy
 * tool execution handlers (`ai-tools-core.ts`) on first invocation.
 */
import {
  CMD_OPEN_COHORT_WORKBENCH,
  CMD_OPEN_DICOM_BIDS,
  CMD_OPEN_PIPELINE_BUILDER,
  CMD_OPEN_QC_GALLERY,
  CMD_OPEN_TOOL_FORMS,
  CMD_OPEN_WEBAPPS_CATALOG,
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

export interface AiToolSpec {
  readonly name: string;
  readonly metadata: Record<string, unknown>;
  readonly description: string;
  readonly inputSchema: AiJsonSchema<any>;
  readonly needsApproval?: boolean;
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
 * Neuroimaging volume, surface, and tractography extensions registered by NiiVue
 * (`jupyter/src/niivue.ts`).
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

export const NIIVUE_VOLUME_EXTENSIONS: readonly string[] = [
  ".nii.gz",
  ".nii",
  ".mif.gz",
  ".mif",
  ".mgz",
  ".mgh",
  ".nrrd",
  ".mha",
];

export const EEG_SUPPORTED_EXTENSIONS: readonly string[] = [
  ".edf",
  ".bdf",
  ".vhdr",
  ".fif",
  ".set",
];

export function isNiiVueSupportedPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return NIIVUE_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isNiiVueVolumePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return NIIVUE_VOLUME_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function isEegSupportedPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return EEG_SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export const WORKBENCH_COMMANDS: Record<string, { command: string; label: string }> = {
  "qc-gallery": { command: CMD_OPEN_QC_GALLERY, label: "QC Slice Mosaic Gallery" },
  "pipeline-builder": { command: CMD_OPEN_PIPELINE_BUILDER, label: "Visual Pipeline Builder" },
  "tool-forms": { command: CMD_OPEN_TOOL_FORMS, label: "Boutiques Tool Runner" },
  "dicom-bids": { command: CMD_OPEN_DICOM_BIDS, label: "DICOM to BIDS Importer" },
  "cohort-workbench": { command: CMD_OPEN_COHORT_WORKBENCH, label: "BIDS Cohort Summary" },
  webapps: { command: CMD_OPEN_WEBAPPS_CATALOG, label: "Neurodesk Webapps" },
};

export const NEURODESK_AI_SKILL: AiSkillDefinitionInput = {
  name: "neurodesk-neuroimaging",
  description:
    "How to work with Neurodesk in the browser: /data workspace, read-only local BIDS folders, arm64 neuroimaging containers, NiiVue 3D visualization & Registration QC, EEG viewer, Zero-VM brain mask, offline workshop readiness, and reproducible notebook container pinning.",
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
    "Visualization, Zero-VM Analysis, Header Inspection & Offline Readiness:",
    "- Use `neurodesk_inspect_bids` to inspect BIDS datasets under `/data`.",
    "- Use `neurodesk_inspect_nifti_header` to inspect `.nii`/`.nii.gz` dimensions, voxel spacing, TR, affine/coordinate space, BIDS JSON sidecars, and DWI `.bval`/`.bvec` shells without booting a VM.",
    "- Use `neurodesk_inspect_eeg_header` to inspect `.edf`/`.bdf`/`.vhdr` EEG channels, sampling rate, duration, and BIDS `*_channels.tsv` / `*_events.tsv` sidecars without booting a VM.",
    "- Use `neurodesk_run_brain_mask` (approval-gated) to compute an instant Zero-VM 3D Otsu + LCC + hole-fill brain mask (`*_brainmask.nii.gz`) and optionally overlay it in NiiVue.",
    "- Use `neurodesk_atlas_volumetry` to compute Zero-VM per-label volumetry (voxel count, mm³, mL, mean, std, median, min, max) from a scalar volume and an atlas or multi-label segmentation mask.",
    "- Use `neurodesk_cohort_volumetry` to run Zero-VM multi-subject BIDS batch atlas volumetry across `/data` and return group ROI mean ± SD (mm³), min/max, and leave-one-out |z|>2.5 outlier flags.",
    "- Use `neurodesk_volume_math` (approval-gated) to run Zero-VM 3D morphological `erode`/`dilate`, mask `intersect`/`union`/`subtract`/`apply-mask`, or `zscore`/`minmax` normalization saved atomically to non-mounted `/data`.",
    "- Use `neurodesk_fmri_qc` to compute Zero-VM streaming 4D fMRI tSNR, DVARS, and spike-frame QC without booting a VM.",
    "- Use `neurodesk_dwi_inspect` to audit DWI `.bval`/`.bvec` shell structure, b0 counts, frame count alignment, and gradient unit-norm integrity.",
    "- Use `neurodesk_eeg_bandpower` to compute Zero-VM Welch PSD canonical EEG band power (Delta/Theta/Alpha/Beta/Gamma) and Peak Alpha Frequency from `.edf`/`.bdf`/`.vhdr` recordings.",
    "- Use `neurodesk_cohort_eeg_bandpower` to run Zero-VM multi-subject BIDS EEG Welch bandpower & Peak Alpha Frequency aggregation across `.edf`/`.bdf`/`.vhdr` recordings under `/data` with per-subject group mean ± SD and outlier flags.",
    "- Use `neurodesk_compare_volumes` to open two volumes side-by-side in NiiVue Registration QC (`wipe`, `checkerboard`, `blink`, or `blend`).",
    "- Use `neurodesk_open_in_niivue` to open `.nii`/`.nii.gz` volumes, cortical surfaces (`.gii`, `.mz3`, `.pial`), or tractograms (`.trk`, `.tck`, `.trx`) directly in the embedded NiiVue 3D viewer, or generate `ipyniivue` cells inside notebooks.",
    "- Use `neurodesk_open_in_eeg` to open `.edf`, `.bdf`, `.vhdr`, `.fif`, or `.set` recordings in the embedded Neurodesk EEG Viewer.",
    "- Use `neurodesk_offline_status` to check air-gapped / offline workshop readiness across all 5 browser cache layers (App Shell, Pyodide, Tutorials, Containers, and Local AI weights).",
    "- Use `neurodesk_create_pipeline` (approval-gated) to write a validated `.neurodesk-pipeline.json` multi-step neuroimaging pipeline to `/data`.",
    "- Use `neurodesk_run_boutiques_tool` (approval-gated) to execute a validated Boutiques neuroimaging tool (uses zero-VM WebAssembly fast paths when available).",
    "- Use `neurodesk_open_tool` to open the QC Slice Mosaic Gallery, Visual Pipeline Builder, Boutiques Tool Runner, DICOM->BIDS Importer, BIDS Cohort Summary, or Neurodesk Webapps.",
    "- For zero-egress privacy, users can choose the built-in **Neurodesk Local (WebGPU/WASM — Zero Egress)** provider in Jupyternaut AI Settings so prompts never leave the browser.",
  ].join("\n"),
};

export const NEURODESK_AI_TOOL_SPECS: readonly AiToolSpec[] = [
  {
    name: "neurodesk_workspace_summary",
    metadata: { title: "Neurodesk Workspace Summary" },
    description:
      "Inspect the Neurodesk `/data` workspace: bounded file listing, mounted local folders (with read-only/readwrite mode and derivatives redirect paths), selected container, and OPFS persistence status.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_inspect_bids",
    metadata: { title: "Inspect BIDS Dataset" },
    description:
      "Inspect a BIDS dataset directory under `/data` (including read-only mounted local BIDS folders) and return subjects, modalities, dataset metadata, and BIDS health findings.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "BIDS root directory path relative to `/data` (e.g. `my-bids` or `/data/my-bids`).",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_search_containers",
    metadata: { title: "Search Neurodesk Containers & Tools" },
    description:
      "Search Neurodesk's curated Boutiques neuroimaging tool descriptors (FSL, ANTs, niimath, dcm2niix, SynthStrip, etc.) and optionally the live CVMFS arm64 container catalog.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_get_tool_descriptor",
    metadata: { title: "Get Boutiques Tool Descriptor" },
    description:
      "Fetch the full CLI template, container image, and input parameter schema for a Neurodesk Boutiques tool descriptor by ID or name.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Boutiques tool descriptor ID or name (e.g. `fsl-bet`, `fsl-flirt`, `niimath`, `dcm2niix`).",
        },
      },
      required: ["id"],
    }),
  },
  {
    name: "neurodesk_open_in_niivue",
    metadata: { title: "Open Volume in NiiVue" },
    description:
      "Open a neuroimaging volume or mesh file under `/data` (e.g. `.nii`, `.nii.gz`, `.mz3`, `.gii`) directly in Neurodesk's embedded NiiVue 3D viewer.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path relative to `/data` (e.g. `mni152.nii.gz` or `derivatives/sub-01/brain.nii.gz`).",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_open_in_eeg",
    metadata: { title: "Open Recording in EEG Viewer" },
    description:
      "Open an EEG recording under `/data` (`.edf`, `.bdf`, `.vhdr`, `.fif`, `.set`) directly in Neurodesk's embedded EEG Viewer.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "EEG file path relative to `/data` (e.g. `sub-01/eeg/sub-01_task-rest_eeg.edf`).",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_compare_volumes",
    metadata: { title: "Compare Volumes in NiiVue Registration QC" },
    description:
      "Open two neuroimaging volumes under `/data` together in NiiVue Registration QC (`wipe`, `checkerboard`, `blink`, or `blend`) for visual alignment inspection.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_run_brain_mask",
    metadata: { title: "Zero-VM 3D Brain Mask" },
    needsApproval: true,
    description:
      "Compute an instant Zero-VM 3D brain mask (Otsu + 3D largest connected component + interior hole fill) for a `.nii`/`.nii.gz` volume under `/data`, save `*_brainmask.nii.gz` to in-memory `/data` (when `outputPath` is omitted, mounted inputs automatically redirect to `derivatives/<mount>/<subpath>/`; explicit mounted host destinations are refused), and optionally open base + mask in NiiVue. Requires user approval.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_offline_status",
    metadata: { title: "Inspect Offline Workshop Readiness" },
    description:
      "Inspect Neurodesk's 5 browser-local offline/air-gapped caching layers (App Shell & Service Worker, Pyodide Runtime, Offline Tutorials 1–12, OPFS Containers & CVMFS, and Browser-Local AI Weights).",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {},
    }),
  },
  {
    name: "neurodesk_open_tool",
    metadata: { title: "Open Neurodesk Workbench" },
    description:
      "Open one of Neurodesk's built-in browser neuroimaging workbenches in JupyterLab (`qc-gallery`, `pipeline-builder`, `tool-forms`, `dicom-bids`, `cohort-workbench`, `webapps`).",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_pin_container",
    metadata: { title: "Pin Container to Notebook" },
    needsApproval: true,
    description:
      "Pin a Neurodesk arm64 container tool, version, or exact build ID into a `.ipynb` notebook's `metadata.neurodesk` (or clear an existing pin) for reproducible execution. Requires user approval because it saves notebook changes to `/data` (or a read-write host mount).",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_inspect_nifti_header",
    metadata: { title: "Inspect NIfTI Header & BIDS Sidecars" },
    description:
      "Read a `.nii` or `.nii.gz` volume header under `/data` (zero VM boot) and return dimensions, voxel spacing, datatype, TR, qform/sform affine & coordinate space, plus sibling BIDS `.json` sidecar and DWI `.bval`/`.bvec` shell summary if present.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to a `.nii` or `.nii.gz` file relative to `/data`.",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_inspect_eeg_header",
    metadata: { title: "Inspect EEG Header & BIDS Sidecars" },
    description:
      "Read an `.edf`, `.bdf`, or BrainVision `.vhdr` EEG header under `/data` (zero VM boot, O(1) bounded header probe) and return channel count, channel labels, sample rate, duration, plus sibling BIDS `*_channels.tsv`, `*_events.tsv`, and `.json` sidecar summaries if present.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to an `.edf`, `.bdf`, or `.vhdr` file relative to `/data`.",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_create_pipeline",
    metadata: { title: "Create Validated Neurodesk Pipeline" },
    needsApproval: true,
    description:
      "Validate a multi-step neuroimaging pipeline against Neurodesk Boutiques descriptors and write a `.neurodesk-pipeline.json` file into `/data` (never writes to read-only mounts). Requires user approval.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_run_boutiques_tool",
    metadata: { title: "Run Boutiques Neuroimaging Tool" },
    needsApproval: true,
    description:
      "Validate inputs against a Neurodesk Boutiques tool descriptor and run the neuroimaging CLI (using zero-VM WebAssembly fast paths when available, or the arm64 container runtime). Requires user approval.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_atlas_volumetry",
    metadata: { title: "Zero-VM Multi-Label Atlas Volumetry" },
    description:
      "Compute Zero-VM per-label volumetry (voxel count, volume in mm³ and mL, mean, std, median, min, max) over a scalar `.nii`/`.nii.gz` volume and a label atlas or multi-label segmentation mask under `/data` (auto-discovers sibling BIDS `*_dseg.tsv`/`.lut` labels).",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_volume_math",
    metadata: { title: "Zero-VM 3D Volume & Mask Math" },
    needsApproval: true,
    description:
      "Execute Zero-VM 3D volume/mask algebra (`threshold`, `binarize`, `erode`, `dilate`, `intersect`, `union`, `subtract`, `apply-mask`, `zscore`, `minmax`) on `.nii`/`.nii.gz` files under `/data`, saving a geometry-preserving NIfTI-1 output atomically into non-mounted in-memory `/data` (mounted inputs auto-redirect to `derivatives/<mount>/<subpath>/`; explicit mounted destinations are refused). Requires user approval.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [
            "threshold",
            "binarize",
            "erode",
            "dilate",
            "intersect",
            "union",
            "subtract",
            "apply-mask",
            "zscore",
            "minmax",
          ],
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
        minThreshold: {
          type: "number",
          description: "Lower intensity bound for `threshold` or `binarize`.",
        },
        maxThreshold: {
          type: "number",
          description: "Upper intensity bound for `threshold` or `binarize`.",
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
  },
  {
    name: "neurodesk_fmri_qc",
    metadata: { title: "Zero-VM 4D fMRI QC (tSNR & DVARS)" },
    description:
      "Run Zero-VM streaming 4D fMRI quality control on a `.nii`/`.nii.gz` BOLD series under `/data`, returning foreground tSNR (mean/median), frame-to-frame DVARS median & IQR, and outlier spike frames.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to a 4D `.nii` or `.nii.gz` BOLD volume relative to `/data`.",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_dwi_inspect",
    metadata: { title: "Zero-VM DWI Shell & Gradient Inspection" },
    description:
      "Inspect a diffusion MRI volume (`.nii`/`.nii.gz`) or `.bval` sidecar under `/data` together with its paired `.bval`/`.bvec` files, auditing b-value shell clusters, b=0 count, 4D frame alignment, and gradient unit-norm integrity.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to a DWI `.nii`, `.nii.gz`, or `.bval` file relative to `/data`.",
        },
      },
      required: ["path"],
    }),
  },
  {
    name: "neurodesk_eeg_bandpower",
    metadata: { title: "Zero-VM EEG Welch Band Power" },
    description:
      "Compute Zero-VM Welch PSD canonical EEG band power (Delta 0.5–4 Hz, Theta 4–8 Hz, Alpha 8–13 Hz, Beta 13–30 Hz, Gamma 30–45 Hz) and Peak Alpha Frequency across EEG channels of an `.edf`, `.bdf`, or BrainVision `.vhdr` file under `/data`.",
    inputSchema: makeAiJsonSchema({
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
  },
  {
    name: "neurodesk_cohort_volumetry",
    metadata: { title: "Zero-VM BIDS Cohort Atlas Volumetry" },
    description:
      "Run Zero-VM multi-subject BIDS batch atlas volumetry across NIfTI scans under `/data` using a shared label atlas, returning equal-weight per-subject group ROI statistics (mean ± SD volume mm³, min/max, and leave-one-out |z|>2.5 outlier flags).",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        root: {
          type: "string",
          description: "Cohort directory relative to `/data` (default: workspace root).",
        },
        atlasPath: {
          type: "string",
          description: "Path to the shared multi-label atlas `.nii` or `.nii.gz` file relative to `/data`.",
        },
        lutPath: {
          type: "string",
          description: "Optional path to a label LUT `.txt`/`.tsv`/`.json` file relative to `/data`.",
        },
        suffixFilter: {
          type: "string",
          description: "Optional BIDS suffix filter (e.g. `T1w`).",
        },
        maxScans: {
          type: "number",
          minimum: 1,
          maximum: 200,
          description: "Optional maximum number of scans to analyze (default: 50, max: 200).",
        },
      },
      required: ["atlasPath"],
    }),
  },
  {
    name: "neurodesk_cohort_eeg_bandpower",
    metadata: { title: "Zero-VM BIDS Cohort EEG Bandpower" },
    description:
      "Run Zero-VM multi-subject BIDS EEG Welch PSD canonical bandpower (Delta/Theta/Alpha/Beta/Gamma) and Peak Alpha Frequency across `.edf`, `.bdf`, or `.vhdr` recordings under `/data`, returning equal-weight per-subject group statistics and leave-one-out |z|>2.5 outlier flags.",
    inputSchema: makeAiJsonSchema({
      type: "object",
      properties: {
        root: {
          type: "string",
          description: "Cohort directory relative to `/data` (default: workspace root).",
        },
        suffixFilter: {
          type: "string",
          description: "Optional filename/BIDS suffix filter (e.g. `eeg` or `rest`).",
        },
        channels: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of EEG channel labels to analyze (defaults to first 16 EEG-eligible channels).",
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
        maxScans: {
          type: "number",
          minimum: 1,
          maximum: 200,
          description: "Optional maximum number of EEG recordings to analyze (default: 50, max: 200).",
        },
      },
    }),
  },
];

export const NEURODESK_AI_TOOL_SPEC_BY_NAME: ReadonlyMap<string, AiToolSpec> = new Map(
  NEURODESK_AI_TOOL_SPECS.map((s) => [s.name, s]),
);
