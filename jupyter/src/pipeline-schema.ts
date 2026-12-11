import type { BridgeToolDescriptor, BridgeToolValue } from "./bridge.ts";

export const PIPELINE_SCHEMA_VERSION = 1;
export const MAX_PIPELINE_JSON_BYTES = 256 * 1024;
export const MAX_PIPELINE_FRAGMENT_BYTES = 32 * 1024;
export const MAX_PIPELINE_STEPS = 32;
const MAX_LIST_ENTRIES = 64;

export interface DraftStepBinding {
  fromStepId: string;
  outputId: string;
}

export interface DraftPipelineStep {
  stepId: string;
  descriptorId: string;
  values: Record<string, BridgeToolValue>;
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
      const cleanValues: Record<string, Exclude<BridgeToolValue, undefined>> = {};
      for (const [k, v] of Object.entries(s.values)) {
        if (v !== undefined) {
          cleanValues[k] = Array.isArray(v) ? [...v] : v;
        }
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
    const cleanValues: Record<string, BridgeToolValue> = {};
    const cleanBindings: Record<string, DraftStepBinding> = {};
    const rawValues = s.values;
    const rawBindings = s.bindings;
    if (rawValues !== undefined && (!rawValues || typeof rawValues !== "object" || Array.isArray(rawValues))) {
      throw new Error(`Step ${i + 1} ("${stepId}") values must be an object.`);
    }
    if (rawBindings !== undefined && (!rawBindings || typeof rawBindings !== "object" || Array.isArray(rawBindings))) {
      throw new Error(`Step ${i + 1} ("${stepId}") bindings must be an object.`);
    }

    const rawValuesObj = (rawValues as Record<string, unknown> | undefined) ?? {};
    const rawBindingsObj = (rawBindings as Record<string, unknown> | undefined) ?? {};
    const isFslMerge = (descriptor.id ?? descriptorId) === "fsl-fslmerge" && Boolean(inputById.get("inputs")?.list);

    // Backward-compatible migration for legacy saved `fsl-fslmerge` drafts using `input1`..`input8`
    // across BOTH literal values and upstream bindings, preserving exact slot order.
    const legacySlotNums = new Set<number>();
    const legacyValBySlot = new Map<number, string>();
    const legacyBindBySlot = new Map<number, unknown>();
    const valueEntries: [string, unknown][] = [];
    const bindingEntries: [string, unknown][] = [];

    for (const [key, val] of Object.entries(rawValuesObj)) {
      if (val === undefined || val === null) continue;
      const legacyMatch = isFslMerge ? /^input([1-8])$/.exec(key) : null;
      if (legacyMatch) {
        if (typeof val !== "string" || hasUnsafeControlChars(val)) {
          throw new Error(`Step ${i + 1} legacy fsl-fslmerge input "${key}" must be a plain string.`);
        }
        if (val.trim()) {
          const slot = Number(legacyMatch[1]);
          legacySlotNums.add(slot);
          legacyValBySlot.set(slot, val.trim());
        }
        continue;
      }
      valueEntries.push([key, val]);
    }

    for (const [key, bVal] of Object.entries(rawBindingsObj)) {
      const legacyMatch = isFslMerge ? /^input([1-8])$/.exec(key) : null;
      if (legacyMatch) {
        const slot = Number(legacyMatch[1]);
        legacySlotNums.add(slot);
        legacyBindBySlot.set(slot, bVal);
        continue;
      }
      bindingEntries.push([key, bVal]);
    }

    if (legacySlotNums.size > 0) {
      if (
        valueEntries.some(([k]) => k === "inputs")
        || bindingEntries.some(([k]) => k === "inputs" || /^inputs\[\d+\]$/.test(k))
      ) {
        throw new Error(`Step ${i + 1} ("${stepId}") cannot mix legacy input1..input8 keys with "inputs".`);
      }
      const sortedSlots = [...legacySlotNums].sort((a, b) => a - b);
      const migratedList: string[] = [];
      // Preserve an empty leading slot 0 when legacy `input1` was omitted (e.g. a saved BIDS
      // batch draft that left `input1` blank for the per-subject batch item and set `input2` as reference).
      if (!legacySlotNums.has(1)) {
        migratedList.push("");
      }
      for (const slot of sortedSlots) {
        const idx = migratedList.length;
        if (legacyBindBySlot.has(slot)) {
          migratedList.push("");
          bindingEntries.push([`inputs[${idx}]`, legacyBindBySlot.get(slot)]);
        } else {
          migratedList.push(legacyValBySlot.get(slot) ?? "");
        }
      }
      valueEntries.push(["inputs", migratedList]);
    }

    for (const [key, val] of valueEntries) {
      if (val === undefined || val === null) continue;
      const inp = inputById.get(key);
      if (!inp) {
        throw new Error(`Step ${i + 1} ("${stepId}") has unknown input "${key}" for ${descriptor.name}.`);
      }
      if (inp.list) {
        if (!Array.isArray(val)) {
          throw new Error(`Step ${i + 1} list input "${key}" must be an array of file paths.`);
        }
        const cap = Math.min(MAX_LIST_ENTRIES, inp["max-list-entries"] ?? MAX_LIST_ENTRIES);
        if (val.length > cap) {
          throw new Error(`Step ${i + 1} list input "${key}" exceeds maximum of ${cap} entries.`);
        }
        const listClean: string[] = [];
        for (let j = 0; j < val.length; j++) {
          const item = val[j];
          if (typeof item !== "string" || hasUnsafeControlChars(item)) {
            throw new Error(`Step ${i + 1} list input "${key}[${j}]" must be a plain string without control characters.`);
          }
          listClean.push(item.trim());
        }
        cleanValues[key] = listClean;
        continue;
      }
      if (Array.isArray(val)) {
        throw new Error(`Step ${i + 1} scalar input "${key}" does not accept a list value.`);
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
        if (inp.minimum !== undefined && val < inp.minimum) {
          throw new Error(`Step ${i + 1} input "${key}" must be >= ${inp.minimum}.`);
        }
        if (inp.maximum !== undefined && val > inp.maximum) {
          throw new Error(`Step ${i + 1} input "${key}" must be <= ${inp.maximum}.`);
        }
        cleanValues[key] = val;
      } else {
        if (typeof val !== "string" || hasUnsafeControlChars(val)) {
          throw new Error(`Step ${i + 1} input "${key}" must be a plain string without control characters.`);
        }
        if (inp["value-choices"]?.length && !inp["value-choices"].map(String).includes(val)) {
          throw new Error(`Step ${i + 1} input "${key}" value "${val}" is not an allowed choice.`);
        }
        cleanValues[key] = inp.type === "File" ? val.trim() : val;
      }
    }

    for (const [key, bVal] of bindingEntries) {
      const idxMatch = /^([A-Za-z0-9_-]+)\[(\d+)\]$/.exec(key);
      const baseId = idxMatch ? idxMatch[1] : key;
      const slotIdx = idxMatch ? Number(idxMatch[2]) : undefined;
      if (idxMatch && idxMatch[2] !== String(slotIdx)) {
        throw new Error(
          `Step ${i + 1} list binding "${key}" must use canonical index "${baseId}[${slotIdx}]" without leading zeros.`,
        );
      }
      const inp = inputById.get(baseId);
      if (!inp) {
        throw new Error(`Step ${i + 1} ("${stepId}") binding references unknown input "${key}".`);
      }
      if (inp.list) {
        if (slotIdx === undefined) {
          throw new Error(`Step ${i + 1} list input "${key}" cannot be bound to a single upstream output (use "${key}[0]", "${key}[1]", …).`);
        }
        const cap = Math.min(MAX_LIST_ENTRIES, inp["max-list-entries"] ?? MAX_LIST_ENTRIES);
        if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= cap) {
          throw new Error(`Step ${i + 1} list binding "${key}" index is out of bounds (max ${cap}).`);
        }
      } else if (slotIdx !== undefined) {
        throw new Error(`Step ${i + 1} scalar input "${baseId}" does not accept indexed binding "${key}".`);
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
      if (slotIdx !== undefined) {
        const arr = Array.isArray(cleanValues[baseId]) ? [...(cleanValues[baseId] as readonly string[])] : [];
        while (arr.length <= slotIdx) arr.push("");
        arr[slotIdx] = "";
        cleanValues[baseId] = arr;
      } else {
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
