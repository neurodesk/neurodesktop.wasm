/**
 * Built-in pipeline templates and pure step compilation / dependency-resolution logic
 * for the Neurodesk Visual Pipeline Builder.
 */

import {
  errorMessage,
  type BridgeResolvedOutput,
  type BridgeToolDescriptor,
  type BridgeToolValue,
} from "./bridge.ts";
import type { ProvenanceStepRecord } from "./provenance.ts";

export interface StepBinding {
  fromStepId: string;
  outputId: string;
}

export interface PipelineStep {
  stepId: string;
  descriptorId: string;
  values: Record<string, BridgeToolValue>;
  bindings: Record<string, StepBinding>;
  status: "idle" | "running" | "done" | "error" | "cancelled";
  lastBuild?: string;
  lastViaWasm?: boolean;
  lastSource?: string;
  /** Recorded execution provenance for this step while it remains `done` (cleared if invalidated). */
  lastProvenanceRecord?: ProvenanceStepRecord;
}

export interface PipelineTemplate {
  id: string;
  label: string;
  description: string;
  build: () => PipelineStep[];
}

export interface CompiledStep {
  step: PipelineStep;
  descriptor: BridgeToolDescriptor;
  effectiveValues: Record<string, BridgeToolValue>;
  argv: string[];
  outputs: BridgeResolvedOutput[];
  errors: string[];
}

export interface PipelineCompileBridge {
  buildToolArgv(descriptorId: string, values: Record<string, BridgeToolValue>): string[];
  resolveToolOutputs(descriptorId: string, values: Record<string, BridgeToolValue>): BridgeResolvedOutput[];
}

export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function makeTemplateStep(
  stepId: string,
  descriptorId: string,
  values: Record<string, string | number | boolean | undefined>,
  bindings: Record<string, StepBinding> = {},
): PipelineStep {
  return { stepId, descriptorId, values, bindings, status: "idle" };
}

export const PIPELINE_TEMPLATES: PipelineTemplate[] = [
  {
    id: "niimath-fslstats",
    label: "Smooth & Measure (niimath → fslstats)",
    description: "Smooth a NIfTI volume in WebAssembly, then compute intensity & volume summary stats in FSL.",
    build: () => [
      makeTemplateStep("step-1", "niimath", { operations: "-s 2", output: "pipe_smooth.nii.gz" }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "result" } },
      ),
    ],
  },
  {
    id: "bet-fast",
    label: "Structural Prep (FSL BET → FSL FAST)",
    description: "Extract brain with BET, then segment CSF/GM/WM tissues with FAST.",
    build: () => [
      makeTemplateStep("step-1", "fsl-bet", { output: "pipe_brain.nii.gz", fraction: 0.5, mask: true }),
      makeTemplateStep(
        "step-2",
        "fsl-fast",
        { out_prefix: "pipe_fast", image_type: 1, classes: 3, bias_corrected: true },
        { input: { fromStepId: "step-1", outputId: "brain" } },
      ),
    ],
  },
  {
    id: "n4-flirt",
    label: "Bias-Correct & Register (ANTs N4 → FSL FLIRT)",
    description: "Correct intensity non-uniformity with N4BiasFieldCorrection, then affine-register with FLIRT.",
    build: () => [
      makeTemplateStep("step-1", "ants-n4", { output: "pipe_n4.nii.gz", shrink: 4 }),
      makeTemplateStep(
        "step-2",
        "fsl-flirt",
        { output: "pipe_flirt.nii.gz", dof: 12, cost: "corratio", interp: "trilinear" },
        { input: { fromStepId: "step-1", outputId: "corrected" } },
      ),
    ],
  },
  {
    id: "reorient-synthstrip",
    label: "Reorient & Skull-Strip (fslreorient2std → SynthStrip)",
    description: "Reorient structural MRI to standard MNI orientation, then skull-strip with SynthStrip (arm64 CVMFS).",
    build: () => [
      makeTemplateStep("step-1", "fsl-fslreorient2std", { output: "pipe_reoriented.nii.gz" }),
      makeTemplateStep(
        "step-2",
        "synthstrip",
        { output: "pipe_synthstrip_brain.nii.gz", mask: "pipe_synthstrip_mask.nii.gz", border: 1, no_csf: false },
        { input: { fromStepId: "step-1", outputId: "reoriented" } },
      ),
    ],
  },
  {
    id: "aladin-stats",
    label: "NiftyReg Register & Stats (reg_aladin → fslstats)",
    description: "Register floating to reference with NiftyReg reg_aladin, then measure resampled stats.",
    build: () => [
      makeTemplateStep("step-1", "niftyreg-aladin", { output: "pipe_aladin.nii.gz", affine: "pipe_aladin.txt", rigid_only: false }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "resampled" } },
      ),
    ],
  },
  {
    id: "dwi-denoise-dtifit",
    label: "DWI Denoise & Tensor Fit (dwidenoise2 → fsl dtifit)",
    description: "MP-PCA denoise 4D DWI with dwidenoise2, then fit diffusion tensors (FA/MD/V1/L1) with FSL dtifit.",
    build: () => [
      makeTemplateStep("step-1", "dwidenoise2", { output: "pipe_dwi_denoised.nii.gz", extent: 5 }),
      makeTemplateStep(
        "step-2",
        "fsl-dtifit",
        { out_prefix: "pipe_dti", wls: false },
        { dwi: { fromStepId: "step-1", outputId: "denoised" } },
      ),
    ],
  },
  {
    id: "fmri-mcflirt-stats",
    label: "fMRI Motion Correction & Stats (fsl mcflirt → fslstats)",
    description: "Realign 4D BOLD fMRI with 6-DOF MCFLIRT (writing .par motion plots), then summarize intensity stats with fslstats.",
    build: () => [
      makeTemplateStep("step-1", "fsl-mcflirt", {
        out_base: "pipe_bold_mcf",
        cost: "normcorr",
        stages: 3,
        plots: true,
      }),
      makeTemplateStep(
        "step-2",
        "fsl-fslstats",
        { min_max: true, mean: true, std: true, volume: true },
        { input: { fromStepId: "step-1", outputId: "realigned" } },
      ),
    ],
  },
];

export function compilePipelineSteps(
  steps: readonly PipelineStep[],
  byId: ReadonlyMap<string, BridgeToolDescriptor>,
  fallbackDescriptor: BridgeToolDescriptor,
  bridge: PipelineCompileBridge,
): { compiled: CompiledStep[]; globalErrors: string[] } {
  const compiled: CompiledStep[] = [];
  const globalErrors: string[] = [];
  const upstreamOutputs = new Map<string, BridgeResolvedOutput[]>();
  const claimedOutputPaths = new Map<string, string>();

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const descriptor = byId.get(step.descriptorId);
    const errors: string[] = [];
    if (!descriptor) {
      compiled.push({
        step,
        descriptor: fallbackDescriptor,
        effectiveValues: {},
        argv: [],
        outputs: [],
        errors: [`Unknown descriptor "${step.descriptorId}"`],
      });
      continue;
    }

    const effectiveValues: Record<string, BridgeToolValue> = { ...step.values };
    for (const inp of descriptor.inputs) {
      if (inp.list) {
        const baseList = Array.isArray(step.values[inp.id])
          ? [...(step.values[inp.id] as readonly string[])]
          : [];
        // Resolve indexed list bindings `"<inp.id>[<idx>]"` in exact slot order, rejecting non-canonical keys like `inputs[00]`.
        let maxSlot = baseList.length - 1;
        const escapedId = inp.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const anySlotRe = new RegExp(`^${escapedId}\\[(\\d+)\\]$`);
        for (const key of Object.keys(step.bindings)) {
          const m = anySlotRe.exec(key);
          if (!m) continue;
          const idx = Number(m[1]);
          if (m[1] !== String(idx)) {
            errors.push(`Input "${inp.name}" binding "${key}" must use canonical index "${inp.id}[${idx}]".`);
            continue;
          }
          maxSlot = Math.max(maxSlot, idx);
        }
        if (maxSlot >= 0) {
          const resolvedList: string[] = [];
          for (let slot = 0; slot <= maxSlot; slot++) {
            const slotBinding = step.bindings[`${inp.id}[${slot}]`];
            if (slotBinding) {
              const priorList = upstreamOutputs.get(slotBinding.fromStepId);
              const target = priorList?.find((o) => o.id === slotBinding.outputId && o.kind !== "stdout" && o.path);
              if (!target) {
                errors.push(`Input "${inp.name}[${slot + 1}]" references unavailable output (${slotBinding.fromStepId}.${slotBinding.outputId}).`);
              } else {
                resolvedList.push(target.path);
              }
            } else {
              const rawItem = (baseList[slot] ?? "").trim();
              if (rawItem) resolvedList.push(rawItem);
            }
          }
          effectiveValues[inp.id] = resolvedList;
        }
        continue;
      }
      const binding = step.bindings[inp.id];
      if (!binding) continue;
      const priorList = upstreamOutputs.get(binding.fromStepId);
      const target = priorList?.find((o) => o.id === binding.outputId && o.kind !== "stdout" && o.path);
      if (!target) {
        errors.push(`Input "${inp.name}" references unavailable output (${binding.fromStepId}.${binding.outputId}).`);
        effectiveValues[inp.id] = undefined;
      } else {
        effectiveValues[inp.id] = target.path;
      }
    }

    let argv: string[] = [];
    try {
      argv = bridge.buildToolArgv(step.descriptorId, effectiveValues);
    } catch (err) {
      errors.push(errorMessage(err));
    }

    let outputs: BridgeResolvedOutput[] = [];
    try {
      outputs = bridge.resolveToolOutputs(step.descriptorId, effectiveValues);
    } catch {}

    for (const out of outputs) {
      if (out.kind === "stdout" || !out.path) continue;
      const prev = claimedOutputPaths.get(out.path);
      if (prev) {
        globalErrors.push(`Output path collision: "${out.path}" is declared by both ${prev} and Step ${i + 1}.`);
      } else {
        claimedOutputPaths.set(out.path, `Step ${i + 1} (${descriptor.name})`);
      }
    }

    upstreamOutputs.set(step.stepId, outputs);
    compiled.push({ step, descriptor, effectiveValues, argv, outputs, errors });
  }

  if (steps.length === 0) {
    globalErrors.push("Add at least one step to the pipeline.");
  }
  return { compiled, globalErrors };
}

export interface PipelineResumeOutputTarget {
  path: string;
  kind: "file" | "dir";
}

export interface PipelineResumePlan {
  canResume: boolean;
  startIndex: number;
  priorCompletedStepIds: string[];
  requiredPriorOutputs: PipelineResumeOutputTarget[];
}

/**
 * Pure helper determining whether a partially completed single-pipeline run can resume
 * from its first failed or cancelled step (`startIndex > 0` with all preceding steps `"done"`).
 */
export function computePipelineResumePlan(compiled: readonly CompiledStep[]): PipelineResumePlan {
  if (compiled.length < 2) {
    return { canResume: false, startIndex: 0, priorCompletedStepIds: [], requiredPriorOutputs: [] };
  }
  let startIndex = -1;
  for (let i = 0; i < compiled.length; i++) {
    const st = compiled[i].step.status;
    if (st === "done") continue;
    if (st === "error" || st === "cancelled") {
      startIndex = i;
    }
    break;
  }
  if (startIndex <= 0) {
    return { canResume: false, startIndex: 0, priorCompletedStepIds: [], requiredPriorOutputs: [] };
  }
  const priorCompletedStepIds: string[] = [];
  const requiredPriorOutputs: PipelineResumeOutputTarget[] = [];
  for (let i = 0; i < startIndex; i++) {
    priorCompletedStepIds.push(compiled[i].step.stepId);
    for (const out of compiled[i].outputs) {
      if (out.kind === "stdout" || !out.path) continue;
      requiredPriorOutputs.push({
        path: out.path.replace(/^\/+|\/+$/g, ""),
        kind: out.kind === "dir" ? "dir" : "file",
      });
    }
  }
  return { canResume: true, startIndex, priorCompletedStepIds, requiredPriorOutputs };
}
