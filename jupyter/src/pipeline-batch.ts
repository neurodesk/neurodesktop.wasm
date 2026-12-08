import type { BridgeResolvedOutput, BridgeToolDescriptor, BridgeToolValue } from "./bridge.ts";
import type { DraftPipelineStep } from "./pipeline-schema.ts";

export interface BidsBatchItem {
  id: string;
  /** Workspace-relative path under `/data` (no leading slash). */
  path: string;
  /** Path relative to the BIDS root directory. */
  relPath: string;
  subject: string;
  session?: string;
  modality?: string;
  stem: string;
  size?: number;
}

export interface CompiledBatchStep {
  stepId: string;
  descriptorId: string;
  descriptorName: string;
  image: string;
  effectiveValues: Record<string, BridgeToolValue>;
  argv: string[];
  outputs: BridgeResolvedOutput[];
}

export interface BatchOutputTarget {
  path: string;
  kind: "nifti" | "file" | "dir";
}

export interface CompiledBatchItemPlan {
  item: BidsBatchItem;
  steps: CompiledBatchStep[];
  allOutputPaths: string[];
  allOutputs: BatchOutputTarget[];
}

export interface CompiledBatchPlan {
  rootDir: string;
  pattern: string;
  derivativesRoot: string;
  items: CompiledBatchItemPlan[];
  errors: string[];
  warnings: string[];
}

const SUBJECT_RE = /^sub-[A-Za-z0-9]+$/;
const SESSION_RE = /^ses-[A-Za-z0-9]+$/;
const MODALITY_SET = new Set(["anat", "func", "dwi", "fmap", "perf", "eeg", "meg", "ieeg", "pet", "beh", "micr"]);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._+-]+$/;

function normalizeRelPath(path: string): string {
  return path.trim().replace(/^\/+|\/+$/g, "");
}

function stripImagingExt(filename: string): string {
  const lower = filename.toLowerCase();
  for (const ext of [".nii.gz", ".nii", ".vhdr", ".edf", ".bdf", ".set", ".fif", ".tsv", ".json"]) {
    if (lower.endsWith(ext)) return filename.slice(0, -ext.length);
  }
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(0, dot) : filename;
}

/**
 * Restricted iterative glob matcher for a single path segment (`*` and `?` only,
 * zero user regex compilation so catastrophic backtracking is impossible).
 */
export function matchGlobSegment(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi++;
      matchIdx = ti;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * Matches a `/`-separated relative path against a restricted per-segment glob.
 * Supports `*` and `?` within a segment and `**` as an entire segment matching
 * zero or more path segments.
 */
export function matchRelativeGlob(relPath: string, pattern: string): boolean {
  const cleanPath = normalizeRelPath(relPath);
  const cleanPat = normalizeRelPath(pattern);
  if (!cleanPath || !cleanPat) return false;
  const pathSegs = cleanPath.split("/");
  const patSegs = cleanPat.split("/");

  // Iterative DP over (patIdx, pathIdx) — O(P * N) worst case, immune to backtracking blowup.
  let reachable = new Array<boolean>(pathSegs.length + 1).fill(false);
  reachable[0] = true;
  for (const seg of patSegs) {
    const next = new Array<boolean>(pathSegs.length + 1).fill(false);
    if (seg === "**") {
      let seen = false;
      for (let j = 0; j <= pathSegs.length; j++) {
        if (reachable[j]) seen = true;
        if (seen) next[j] = true;
      }
    } else {
      for (let j = 0; j < pathSegs.length; j++) {
        if (reachable[j] && matchGlobSegment(pathSegs[j], seg)) {
          next[j + 1] = true;
        }
      }
    }
    reachable = next;
  }
  return reachable[pathSegs.length];
}

export function validateRelativeDir(raw: string, label: string): { clean?: string; error?: string } {
  const clean = normalizeRelPath(raw.trim());
  if (!clean) return { error: `${label} cannot be empty.` };
  if (clean.includes("\0") || clean.includes("\\")) return { error: `${label} contains invalid characters.` };
  for (const seg of clean.split("/")) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg)) {
      return { error: `${label} contains an invalid path segment "${seg}".` };
    }
  }
  return { clean };
}

/**
 * Discovers BIDS batch input items by matching workspace file paths under `rootDir`
 * against `pattern` (e.g. `sub-* /anat/*_T1w.nii.gz`). Validates strict `sub-[A-Za-z0-9]+`
 * entities and preserves leading zeros across sessions/runs.
 */
export function discoverBidsBatchItems(
  files: { path: string; size?: number }[],
  rootDir: string,
  pattern: string,
): BidsBatchItem[] {
  const cleanRoot = normalizeRelPath(rootDir);
  const prefix = cleanRoot ? `${cleanRoot}/` : "";
  const items: BidsBatchItem[] = [];
  const seen = new Set<string>();

  for (const f of files) {
    const cleanPath = normalizeRelPath(f.path);
    if (!cleanPath || seen.has(cleanPath)) continue;
    if (prefix && !cleanPath.startsWith(prefix)) continue;
    const relPath = prefix ? cleanPath.slice(prefix.length) : cleanPath;
    if (!relPath || relPath.startsWith("derivatives/")) continue;
    if (!matchRelativeGlob(relPath, pattern)) continue;

    const segs = relPath.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || s.includes("\0"))) continue;

    const subSeg = segs.find((s) => SUBJECT_RE.test(s));
    const filename = segs[segs.length - 1];
    const subFromName = /^(sub-[A-Za-z0-9]+)_/.exec(filename)?.[1];
    const subject = subSeg ?? subFromName;
    if (!subject || !SUBJECT_RE.test(subject)) continue;

    const sesSeg = segs.find((s) => SESSION_RE.test(s));
    const sesFromName = /(?:^|_)(ses-[A-Za-z0-9]+)_/.exec(filename)?.[1];
    const session = sesSeg ?? sesFromName;

    const modality = segs.find((s) => MODALITY_SET.has(s));
    const stem = stripImagingExt(filename);

    seen.add(cleanPath);
    items.push({
      id: cleanPath,
      path: cleanPath,
      relPath,
      subject,
      session,
      modality,
      stem,
      size: f.size,
    });
  }

  return items.sort((a, b) => a.path.localeCompare(b.path));
}

function isPerSubjectSidecarInput(inp: { id: string; accept?: string[] }): boolean {
  if (inp.id === "bvals" || inp.id === "bvecs" || inp.id === "mask") return true;
  if (inp.accept?.some((ext) => ext === ".bval" || ext === ".bvec")) return true;
  return false;
}

function resolvePerSubjectSibling(
  inp: { id: string; accept?: string[] },
  item: BidsBatchItem,
  existing: Set<string>,
): string | undefined {
  const cleanItemPath = normalizeRelPath(item.path);
  const slashIdx = cleanItemPath.lastIndexOf("/");
  const dirPrefix = slashIdx >= 0 ? `${cleanItemPath.slice(0, slashIdx)}/` : "";
  const candidates: string[] = [];
  if (inp.id === "bvals" || inp.accept?.includes(".bval")) {
    candidates.push(`${dirPrefix}${item.stem}.bval`);
  } else if (inp.id === "bvecs" || inp.accept?.includes(".bvec")) {
    candidates.push(`${dirPrefix}${item.stem}.bvec`);
  } else if (inp.id === "mask") {
    const sesPart = item.session ? `_${item.session}` : "";
    const subPrefix = item.subject ? `${item.subject}${sesPart}` : "";
    candidates.push(
      `${dirPrefix}${item.stem}_mask.nii.gz`,
      `${dirPrefix}${item.stem}_mask.nii`,
      `${dirPrefix}${item.stem}_desc-brain_mask.nii.gz`,
      `${dirPrefix}${item.stem}_desc-brain_mask.nii`,
      ...(subPrefix
        ? [
            `${dirPrefix}${subPrefix}_desc-brain_mask.nii.gz`,
            `${dirPrefix}${subPrefix}_desc-brain_mask.nii`,
          ]
        : []),
    );
  }
  for (const cand of candidates) {
    if (existing.has(cand)) return cand;
  }
  return undefined;
}

function rewriteOutputValue(rawValue: string, itemDir: string, itemStem: string): string {
  const trimmed = rawValue.trim();
  const base = (trimmed.split("/").pop() || "output").replace(/[^A-Za-z0-9._+-]+/g, "_");
  const prefixed = base.startsWith(`${itemStem}_`) ? base : `${itemStem}_${base}`;
  return `${itemDir}/${prefixed}`;
}

export interface CompileBatchOptions {
  steps: DraftPipelineStep[];
  descriptorsById: Map<string, BridgeToolDescriptor>;
  items: BidsBatchItem[];
  rootDir: string;
  pattern: string;
  derivativesRoot: string;
  mountedRoots?: Set<string>;
  existingFiles?: Set<string>;
  buildToolArgv: (
    descriptorId: string,
    values: Record<string, BridgeToolValue>,
  ) => string[];
  resolveToolOutputs: (
    descriptorId: string,
    values: Record<string, BridgeToolValue>,
  ) => BridgeResolvedOutput[];
}

/**
 * Compiles and freezes ONE complete multi-subject/multi-file BIDS batch plan
 * before execution starts, verifying every step through the Boutiques compiler
 * and rejecting input/output, duplicate-output, and mounted-folder collisions.
 */
export function compileBidsBatchPlan(opts: CompileBatchOptions): CompiledBatchPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cleanRoot = normalizeRelPath(opts.rootDir);
  const derivCheck = validateRelativeDir(opts.derivativesRoot, "Derivatives output directory");
  const derivativesRoot = derivCheck.clean ?? "derivatives/pipeline";
  if (derivCheck.error) errors.push(derivCheck.error);

  if (!opts.steps.length) errors.push("Add at least one pipeline step before running a batch.");
  if (!opts.items.length) errors.push("No BIDS input files matched the current root and glob pattern.");

  const mounted = opts.mountedRoots ?? new Set<string>();
  const derivTop = derivativesRoot.split("/")[0];
  if (mounted.has(derivTop)) {
    errors.push(`Derivatives directory "/data/${derivativesRoot}" cannot target mounted host folder "${derivTop}". Choose a path inside /data/derivatives.`);
  }

  const firstStep = opts.steps[0];
  const firstDesc = firstStep ? opts.descriptorsById.get(firstStep.descriptorId) : undefined;
  const primaryInput = firstDesc?.inputs.find((inp) => inp.type === "File" && !inp.output && !inp.list);
  const primaryListInput = !primaryInput
    ? firstDesc?.inputs.find((inp) => inp.type === "File" && !inp.output && inp.list)
    : undefined;
  if (firstStep && !primaryInput && !primaryListInput) {
    errors.push(`Step 1 (${firstDesc?.name ?? firstStep.descriptorId}) has no File input to bind BIDS batch inputs to.`);
  }

  const allInputPaths = new Set(opts.items.map((item) => normalizeRelPath(item.path)));
  for (let sIdx = 0; sIdx < opts.steps.length; sIdx++) {
    const step = opts.steps[sIdx];
    const desc = opts.descriptorsById.get(step.descriptorId);
    if (!desc) continue;
    for (const inp of desc.inputs) {
      if (inp.type === "File" && !inp.output && !step.bindings[inp.id]) {
        const val = step.values[inp.id];
        if (typeof val === "string" && val.trim()) {
          if (sIdx === 0 && primaryInput && inp.id === primaryInput.id) continue;
          allInputPaths.add(normalizeRelPath(val));
        } else if (Array.isArray(val)) {
          const skipSlot0 = sIdx === 0 && primaryListInput && inp.id === primaryListInput.id && val.length >= 2;
          for (let j = 0; j < val.length; j++) {
            if (skipSlot0 && j === 0) continue;
            if (step.bindings[`${inp.id}[${j}]`]) continue;
            const itemPath = val[j];
            if (typeof itemPath === "string" && itemPath.trim()) {
              allInputPaths.add(normalizeRelPath(itemPath));
            }
          }
        }
      }
    }
  }
  const seenOutputs = new Map<string, string>();
  const existing = opts.existingFiles ?? new Set<string>();
  let existingOutputCount = 0;

  const itemPlans: CompiledBatchItemPlan[] = [];

  for (const item of opts.items) {
    const dirParts = [derivativesRoot, item.subject];
    if (item.session) dirParts.push(item.session);
    if (item.modality) dirParts.push(item.modality);
    const itemDir = dirParts.join("/");

    const resolvedByStep = new Map<string, BridgeResolvedOutput[]>();
    const compiledSteps: CompiledBatchStep[] = [];
    const itemOutputPaths: string[] = [];
    const itemOutputs: BatchOutputTarget[] = [];

    for (let sIdx = 0; sIdx < opts.steps.length; sIdx++) {
      const step = opts.steps[sIdx];
      const desc = opts.descriptorsById.get(step.descriptorId);
      if (!desc) {
        errors.push(`Item ${item.relPath} step ${sIdx + 1}: unknown tool "${step.descriptorId}".`);
        continue;
      }

      const effective: Record<string, BridgeToolValue> = { ...step.values };
      // Normalize literal File paths (scalar and list) once so argv, collision checks, and staging agree.
      for (const inp of desc.inputs) {
        if (inp.type !== "File" || inp.output) continue;
        const v = effective[inp.id];
        if (typeof v === "string") {
          effective[inp.id] = normalizeRelPath(v);
        } else if (Array.isArray(v)) {
          effective[inp.id] = v.map((entry) => (typeof entry === "string" ? normalizeRelPath(entry) : entry));
        }
      }

      // Step 1 receives the matched BIDS file on its primary File input (or slot 0 of a primary list File input,
      // preserving backward compatibility for migrated `fsl-fslmerge` batches where `input1` was the batch slot).
      if (sIdx === 0 && primaryInput) {
        effective[primaryInput.id] = normalizeRelPath(item.path);
      } else if (sIdx === 0 && primaryListInput) {
        const curList = Array.isArray(effective[primaryListInput.id])
          ? [...(effective[primaryListInput.id] as readonly string[])]
          : [];
        const cleanItem = normalizeRelPath(item.path);
        if (curList.length === 0) {
          curList.push(cleanItem);
        } else if (curList.length === 1 && curList[0].trim()) {
          // Single reference entry configured: prepend batch item instead of erasing the reference!
          curList.unshift(cleanItem);
        } else {
          curList[0] = cleanItem;
        }
        effective[primaryListInput.id] = curList;
      }

      // Resolve upstream bindings (scalar and indexed list slots) using this item's rewritten outputs.
      for (const [inpKey, binding] of Object.entries(step.bindings)) {
        const upstream = resolvedByStep.get(binding.fromStepId);
        const match = upstream?.find((o) => o.id === binding.outputId);
        const idxMatch = /^([A-Za-z0-9_-]+)\[(\d+)\]$/.exec(inpKey);
        if (!match || !match.path) {
          errors.push(`Item ${item.relPath} step ${sIdx + 1}: missing upstream output ${binding.fromStepId}.${binding.outputId}.`);
        } else if (idxMatch) {
          const baseId = idxMatch[1];
          const slot = Number(idxMatch[2]);
          const arr = Array.isArray(effective[baseId]) ? [...(effective[baseId] as readonly string[])] : [];
          while (arr.length <= slot) arr.push("");
          arr[slot] = normalizeRelPath(match.path);
          effective[baseId] = arr;
        } else {
          effective[inpKey] = normalizeRelPath(match.path);
        }
      }

      // Guard per-subject sidecar / mask File inputs (e.g. dtifit bvals/bvecs/mask) so
      // multi-subject batches NEVER silently reuse one subject's gradients or mask for all subjects.
      for (const inp of desc.inputs) {
        if (inp.type !== "File" || inp.output || inp.list) continue;
        if (sIdx === 0 && primaryInput && inp.id === primaryInput.id) continue;
        if (step.bindings[inp.id]) continue;
        if (!isPerSubjectSidecarInput(inp)) continue;

        const rawFixed = typeof effective[inp.id] === "string" ? effective[inp.id]!.toString().trim() : "";
        if (inp.optional && !rawFixed) continue;
        // In single-subject mode, preserve an explicit user-selected file instead of overriding it.
        if (opts.items.length === 1 && rawFixed) continue;

        const sibling = resolvePerSubjectSibling(inp, item, existing);
        if (sibling) {
          effective[inp.id] = sibling;
          allInputPaths.add(normalizeRelPath(sibling));
        } else if (opts.items.length > 1) {
          errors.push(
            `Item ${item.relPath} step ${sIdx + 1} (${desc.name}): per-subject "${inp.id}" cannot reuse a single fixed file across ${opts.items.length} subjects. Provide per-subject sibling files matching "${item.stem}" or wire "${inp.id}" from an upstream step.`,
          );
        }
      }

      const hasNonStdoutSpec = desc["output-files"].some((o) => o.kind !== "stdout");
      const hasRequiredNonStdoutSpec = desc["output-files"].some((o) => o.kind !== "stdout" && !o.when);
      const hasStdoutSpec = desc["output-files"].some((o) => o.kind === "stdout");
      const outputInputs = desc.inputs.filter((i) => i.output);
      // Rewrite all output-marked inputs into the per-item derivatives path.
      // When a tool declares a required non-stdout output and has a single output input (e.g. dcm2niix's
      // optional `outdir`), ALWAYS populate a derivatives path even if the user cleared it so
      // execution can never bypass staging or default to writing beside the source input.
      for (const inp of outputInputs) {
        const rawVal = effective[inp.id];
        if (typeof rawVal === "string" && rawVal.trim()) {
          effective[inp.id] = rewriteOutputValue(rawVal, itemDir, item.stem);
        } else if (!inp.optional || (hasRequiredNonStdoutSpec && outputInputs.length === 1)) {
          const isDirOut = desc["output-files"].some(
            (o) => o.kind === "dir" && o["path-template"].includes(inp["value-key"]),
          );
          const defVal = typeof inp["default-value"] === "string" ? inp["default-value"].trim() : "";
          const fallback =
            defVal && defVal !== "." && defVal !== ".."
              ? defVal
              : isDirOut
                ? `${desc.id ?? desc.name}_${inp.id}`
                : `${desc.id ?? desc.name}_${inp.id}.nii.gz`;
          effective[inp.id] = rewriteOutputValue(fallback, itemDir, item.stem);
        }
      }

      let argv: string[] = [];
      let outputs: BridgeResolvedOutput[] = [];
      try {
        argv = opts.buildToolArgv(step.descriptorId, effective);
        outputs = opts.resolveToolOutputs(step.descriptorId, effective);
      } catch (err) {
        errors.push(`Item ${item.relPath} step ${sIdx + 1} (${desc.name}): ${err instanceof Error ? err.message : String(err)}`);
      }

      // Allow stdout-only runs (e.g. default `fsl-cluster`) when all declared file outputs are
      // conditional (`when`) and none resolved, matching `src/jupyter/main.ts` staged execution.
      if (
        hasNonStdoutSpec
        && !outputs.some((o) => o.kind !== "stdout" && Boolean(o.path))
        && (hasRequiredNonStdoutSpec || !hasStdoutSpec)
      ) {
        errors.push(`Item ${item.relPath} step ${sIdx + 1} (${desc.name}): no output path resolved; configure an output under /data/${derivativesRoot}.`);
      }

      resolvedByStep.set(step.stepId, outputs);
      for (const out of outputs) {
        if (out.kind === "stdout" || !out.path) continue;
        const cleanOut = normalizeRelPath(out.path);
        const outSegs = cleanOut.split("/");
        if (outSegs.some((seg) => !seg || seg === "." || seg === "..") || !cleanOut.startsWith(`${derivativesRoot}/`)) {
          errors.push(`Output "/data/${cleanOut}" escapes derivatives directory "/data/${derivativesRoot}".`);
        }
        if (allInputPaths.has(cleanOut)) {
          errors.push(`Collision: output "/data/${cleanOut}" overwrites an input file.`);
        }
        const prior = seenOutputs.get(cleanOut);
        if (prior) {
          errors.push(`Collision: duplicate output "/data/${cleanOut}" (${prior} and ${item.relPath} step ${sIdx + 1}).`);
        } else {
          seenOutputs.set(cleanOut, `${item.relPath} step ${sIdx + 1}`);
        }
        if (existing.has(cleanOut)) existingOutputCount++;
        itemOutputPaths.push(cleanOut);
        itemOutputs.push({ path: cleanOut, kind: out.kind });
      }

      compiledSteps.push({
        stepId: step.stepId,
        descriptorId: step.descriptorId,
        descriptorName: desc.name,
        image: desc["container-image"].image,
        effectiveValues: effective,
        argv,
        outputs,
      });
    }

    itemPlans.push({
      item,
      steps: compiledSteps,
      allOutputPaths: itemOutputPaths,
      allOutputs: itemOutputs,
    });
  }

  const totalInputBytes = opts.items.reduce((sum, it) => sum + (it.size ?? 0), 0);
  if (opts.items.length >= 10 || totalInputBytes > 256 * 1024 * 1024) {
    const mb = (totalInputBytes / (1024 * 1024)).toFixed(1);
    warnings.push(
      `Large batch (${opts.items.length} file(s), ~${mb} MB inputs). Runs sequentially to limit browser RAM; enable OPFS persistence to protect outputs.`,
    );
  }
  if (existingOutputCount > 0) {
    warnings.push(`${existingOutputCount} output path(s) already exist in /data (enable "Skip existing outputs" to resume).`);
  }

  return {
    rootDir: cleanRoot,
    pattern: opts.pattern,
    derivativesRoot,
    items: itemPlans,
    errors,
    warnings,
  };
}
