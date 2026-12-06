import type { BridgeToolDescriptor } from "./bridge";

export const PIPELINE_SCHEMA_VERSION = 1;
export const MAX_PIPELINE_JSON_BYTES = 256 * 1024;
export const MAX_PIPELINE_FRAGMENT_BYTES = 32 * 1024;
export const MAX_PIPELINE_STEPS = 32;

export interface DraftStepBinding {
  fromStepId: string;
  outputId: string;
}

export interface DraftPipelineStep {
  stepId: string;
  descriptorId: string;
  values: Record<string, string | number | boolean | undefined>;
  bindings: Record<string, DraftStepBinding>;
}

export interface SerializedPipelineDraft {
  schemaVersion: 1;
  name: string;
  steps: DraftPipelineStep[];
}

const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function hasUnsafeControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 && c !== 0x09) return true;
  }
  return false;
}

export function serializePipelineDraft(name: string, steps: DraftPipelineStep[]): string {
  const cleanName = (name.trim() || "neurodesk_pipeline").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
  const payload: SerializedPipelineDraft = {
    schemaVersion: PIPELINE_SCHEMA_VERSION,
    name: cleanName,
    steps: steps.map((s) => {
      const cleanValues: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(s.values)) {
        if (v !== undefined) cleanValues[k] = v;
      }
      const cleanBindings: Record<string, DraftStepBinding> = {};
      for (const [k, b] of Object.entries(s.bindings)) {
        cleanBindings[k] = { fromStepId: b.fromStepId, outputId: b.outputId };
      }
      return {
        stepId: s.stepId,
        descriptorId: s.descriptorId,
        values: cleanValues,
        bindings: cleanBindings,
      };
    }),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Strictly parses and whitelist-rebuilds a `.neurodesk-pipeline.json` editable draft.
 * Rejects unknown descriptors, unknown input keys, type mismatches, non-unique step IDs,
 * forward/cyclic bindings, incompatible binding targets, and oversized payloads.
 * Never imports saved `argv`, `outputs`, or execution state — callers always recompute them.
 */
export function parseAndValidatePipelineDraft(
  rawJson: string,
  descriptorsById: Map<string, BridgeToolDescriptor>,
): SerializedPipelineDraft {
  const byteLen = new TextEncoder().encode(rawJson).byteLength;
  if (byteLen > MAX_PIPELINE_JSON_BYTES) {
    throw new Error(`Pipeline JSON exceeds ${MAX_PIPELINE_JSON_BYTES / 1024} KiB size limit.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid pipeline JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Pipeline JSON must be an object.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== PIPELINE_SCHEMA_VERSION) {
    throw new Error(`Unsupported pipeline schemaVersion "${String(obj.schemaVersion)}" (expected ${PIPELINE_SCHEMA_VERSION}).`);
  }

  const rawName = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "imported_pipeline";
  if (hasUnsafeControlChars(rawName)) {
    throw new Error("Pipeline name contains unsupported control characters.");
  }
  const name = rawName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "imported_pipeline";

  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    throw new Error("Pipeline JSON must contain at least one step.");
  }
  if (obj.steps.length > MAX_PIPELINE_STEPS) {
    throw new Error(`Pipeline JSON exceeds maximum of ${MAX_PIPELINE_STEPS} steps.`);
  }

  const seenStepIds = new Set<string>();
  const earlierOutputsByStep = new Map<string, Map<string, string>>();
  const rebuiltSteps: DraftPipelineStep[] = [];

  for (let i = 0; i < obj.steps.length; i++) {
    const rawStep = obj.steps[i];
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      throw new Error(`Step ${i + 1} must be an object.`);
    }
    const s = rawStep as Record<string, unknown>;
    const stepId = typeof s.stepId === "string" ? s.stepId.trim() : "";
    if (!STEP_ID_RE.test(stepId)) {
      throw new Error(`Step ${i + 1} has invalid stepId "${stepId}".`);
    }
    if (seenStepIds.has(stepId)) {
      throw new Error(`Duplicate stepId "${stepId}" in pipeline.`);
    }
    seenStepIds.add(stepId);

    const descriptorId = typeof s.descriptorId === "string" ? s.descriptorId.trim() : "";
    const descriptor = descriptorsById.get(descriptorId);
    if (!descriptor) {
      throw new Error(`Step ${i + 1} ("${stepId}") references unknown tool descriptor "${descriptorId}".`);
    }

    const inputById = new Map(descriptor.inputs.map((inp) => [inp.id, inp]));
    const cleanValues: Record<string, string | number | boolean | undefined> = {};
    const rawValues = s.values;
    if (rawValues !== undefined) {
      if (!rawValues || typeof rawValues !== "object" || Array.isArray(rawValues)) {
        throw new Error(`Step ${i + 1} ("${stepId}") values must be an object.`);
      }
      for (const [key, val] of Object.entries(rawValues as Record<string, unknown>)) {
        if (val === undefined || val === null) continue;
        const inp = inputById.get(key);
        if (!inp) {
          throw new Error(`Step ${i + 1} ("${stepId}") has unknown input "${key}" for ${descriptor.name}.`);
        }
        if (inp.type === "Flag") {
          if (typeof val !== "boolean") {
            throw new Error(`Step ${i + 1} input "${key}" must be a boolean.`);
          }
          cleanValues[key] = val;
        } else if (inp.type === "Number") {
          if (typeof val !== "number" || !Number.isFinite(val)) {
            throw new Error(`Step ${i + 1} input "${key}" must be a finite number.`);
          }
          if (inp["value-choices"]?.length && !inp["value-choices"].includes(val)) {
            throw new Error(`Step ${i + 1} input "${key}" value ${val} is not an allowed choice.`);
          }
          cleanValues[key] = val;
        } else {
          if (typeof val !== "string" || hasUnsafeControlChars(val)) {
            throw new Error(`Step ${i + 1} input "${key}" must be a plain string without control characters.`);
          }
          if (inp["value-choices"]?.length && !inp["value-choices"].map(String).includes(val)) {
            throw new Error(`Step ${i + 1} input "${key}" value "${val}" is not an allowed choice.`);
          }
          cleanValues[key] = val;
        }
      }
    }

    const cleanBindings: Record<string, DraftStepBinding> = {};
    const rawBindings = s.bindings;
    if (rawBindings !== undefined) {
      if (!rawBindings || typeof rawBindings !== "object" || Array.isArray(rawBindings)) {
        throw new Error(`Step ${i + 1} ("${stepId}") bindings must be an object.`);
      }
      for (const [key, bVal] of Object.entries(rawBindings as Record<string, unknown>)) {
        const inp = inputById.get(key);
        if (!inp) {
          throw new Error(`Step ${i + 1} ("${stepId}") binding references unknown input "${key}".`);
        }
        if (inp.type !== "File" && inp.type !== "String") {
          throw new Error(`Step ${i + 1} input "${key}" (type ${inp.type}) cannot be bound to an upstream output.`);
        }
        if (!bVal || typeof bVal !== "object" || Array.isArray(bVal)) {
          throw new Error(`Step ${i + 1} binding for "${key}" must be an object.`);
        }
        const b = bVal as Record<string, unknown>;
        const fromStepId = typeof b.fromStepId === "string" ? b.fromStepId.trim() : "";
        const outputId = typeof b.outputId === "string" ? b.outputId.trim() : "";
        const upstreamOutputs = earlierOutputsByStep.get(fromStepId);
        if (!upstreamOutputs) {
          throw new Error(`Step ${i + 1} binding for "${key}" must reference an earlier step (got "${fromStepId}").`);
        }
        const outKind = upstreamOutputs.get(outputId);
        if (!outKind || outKind === "stdout") {
          throw new Error(`Step ${i + 1} binding for "${key}" references invalid/non-file output "${outputId}" on "${fromStepId}".`);
        }
        cleanBindings[key] = { fromStepId, outputId };
        delete cleanValues[key];
      }
    }

    const declaredOutputs = new Map<string, string>();
    for (const out of descriptor["output-files"]) {
      declaredOutputs.set(out.id, out.kind ?? "file");
    }
    earlierOutputsByStep.set(stepId, declaredOutputs);

    rebuiltSteps.push({
      stepId,
      descriptorId: descriptor.id ?? descriptor.name,
      values: cleanValues,
      bindings: cleanBindings,
    });
  }

  return {
    schemaVersion: PIPELINE_SCHEMA_VERSION,
    name,
    steps: rebuiltSteps,
  };
}

/** Encodes a pipeline JSON draft into a compact URL-safe base64url fragment string. */
export function encodePipelineFragment(rawJson: string): string {
  const bytes = new TextEncoder().encode(rawJson);
  if (bytes.byteLength > MAX_PIPELINE_FRAGMENT_BYTES) {
    throw new Error(`Pipeline draft is too large for an inline share link (${bytes.byteLength} > ${MAX_PIPELINE_FRAGMENT_BYTES} bytes). Export JSON and host via ?pipeline=<url> instead.`);
  }
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Decodes a base64url `#pipeline=<encoded>` fragment back into a UTF-8 JSON string. */
export function decodePipelineFragment(encoded: string): string {
  const trimmed = encoded.trim();
  if (!trimmed || trimmed.length > Math.ceil((MAX_PIPELINE_FRAGMENT_BYTES * 4) / 3) + 8) {
    throw new Error("Inline pipeline link fragment is empty or exceeds size limit.");
  }
  const padded = trimmed.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((trimmed.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (bytes.byteLength > MAX_PIPELINE_FRAGMENT_BYTES) {
    throw new Error("Decoded inline pipeline draft exceeds size limit.");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
