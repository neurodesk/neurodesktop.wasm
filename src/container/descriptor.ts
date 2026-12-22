import type { BridgeToolValue } from "../../jupyter/src/bridge.ts";

export const MAX_BOUTIQUES_LIST_ENTRIES = 64;

/**
 * A subset of the Boutiques tool descriptor (https://boutiques.github.io),
 * enough to render forms, build validated argv arrays, and resolve declared
 * outputs for Neurodesk containers and multi-step pipelines.
 *
 * The command line is not run by a shell. Its template is split on whitespace
 * and each value-key token is replaced directly.
 */
export interface Input {
  id: string;
  name: string;
  description?: string;
  type: "File" | "String" | "Number" | "Flag";
  "value-key": string;
  "command-line-flag"?: string;
  /** Boutiques 0.5 separator between command-line-flag and value (e.g. `"="` for `--othresh=path`). */
  "command-line-flag-separator"?: string;
  optional?: boolean;
  list?: boolean;
  "min-list-entries"?: number;
  "max-list-entries"?: number;
  minimum?: number;
  maximum?: number;
  "default-value"?: string | number | boolean;
  "value-choices"?: (string | number)[];
  /** Neurodesk extension: accepted file name suffixes for a File. */
  accept?: string[];
  /** Neurodesk extension: treat this String input as a validated workspace output path/prefix. */
  output?: boolean;
}

export interface OutputCondition {
  input: string;
  equals?: string | number | boolean;
  truthy?: boolean;
}

export interface OutputFile {
  id: string;
  name: string;
  "path-template": string;
  /** Neurodesk extension: optional condition controlling whether this output is produced. */
  when?: OutputCondition;
  /** Neurodesk extension: semantic output kind for pipeline wiring & viewers. */
  kind?: "nifti" | "file" | "dir" | "stdout";
}

export interface Descriptor {
  /** Stable descriptor identifier (defaults to a normalized slug of `name`). */
  id?: string;
  name: string;
  description: string;
  "tool-version": string;
  "schema-version": "0.5";
  "command-line": string;
  "container-image": { type: "neurodesk"; image: string };
  inputs: Input[];
  "output-files": OutputFile[];
  custom?: { neurodesk?: { presets?: Record<string, { label: string; value: string }[]> } };
}

export interface ResolvedOutput {
  id: string;
  name: string;
  path: string;
  kind: "nifti" | "file" | "dir" | "stdout";
}

export type Values = Record<string, BridgeToolValue>;

export function descriptorId(descriptor: Pick<Descriptor, "id" | "name">): string {
  return descriptor.id?.trim() || descriptor.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function missing(value: Values[string]): boolean {
  if (Array.isArray(value)) return value.length === 0;
  return value === undefined || value === "" || value === false;
}

/** Validates static Boutiques descriptor invariants at registry load time. */
export function validateDescriptor(descriptor: Descriptor): void {
  const outKeys = outputReferencedKeys(descriptor);
  for (const inp of descriptor.inputs) {
    if (inp.list) {
      if (inp.type !== "File" || inp.output) {
        throw new Error(`Descriptor "${descriptor.name}" input "${inp.id}": list=true is only supported on non-output File inputs.`);
      }
      if (outKeys.has(inp["value-key"])) {
        throw new Error(`Descriptor "${descriptor.name}" input "${inp.id}": output path-template cannot reference a list input.`);
      }
      const minE = inp["min-list-entries"] ?? (inp.optional ? 0 : 1);
      const maxE = inp["max-list-entries"] ?? MAX_BOUTIQUES_LIST_ENTRIES;
      if (!Number.isInteger(minE) || minE < 0 || !Number.isInteger(maxE) || maxE < minE || maxE > MAX_BOUTIQUES_LIST_ENTRIES) {
        throw new Error(
          `Descriptor "${descriptor.name}" input "${inp.id}": invalid list entry bounds [${minE}, ${maxE}] (max ${MAX_BOUTIQUES_LIST_ENTRIES}).`,
        );
      }
    }
    if (inp["command-line-flag-separator"] !== undefined && !inp["command-line-flag"]) {
      throw new Error(`Descriptor "${descriptor.name}" input "${inp.id}": command-line-flag-separator requires command-line-flag.`);
    }
  }
}

export function workspacePath(text: string, name: string): string {
  if (
    !text
    || text.startsWith("/")
    || text.startsWith("-")
    || text.split("/").some((part) => !part || part === "." || part === "..")
    || /[\0\s\[\],;|&$`*?]/.test(text)
  ) {
    throw new Error(`${name} must be a relative workspace path without leading '-', '..', spaces, or brackets/commas`);
  }
  return text;
}

function stripNiftiExt(path: string): string {
  return path.replace(/\.nii(\.gz)?$/i, "");
}

function outputReferencedKeys(descriptor: Descriptor): Set<string> {
  const keys = new Set<string>();
  const re = /\[([A-Z0-9_]+)(?::[a-z0-9_]+)?\]/g;
  for (const output of descriptor["output-files"]) {
    for (const match of output["path-template"].matchAll(re)) {
      keys.add(`[${match[1]}]`);
    }
  }
  return keys;
}

/** Builds the validated argv for `values`, run from `/data`. */
export function buildArgv(descriptor: Descriptor, values: Values): string[] {
  const outputKeys = outputReferencedKeys(descriptor);
  const byKey = new Map(descriptor.inputs.map((input) => [input["value-key"], input]));
  const argv: string[] = [];

  for (const token of descriptor["command-line"].trim().split(/\s+/)) {
    const input = byKey.get(token);
    if (!input) {
      argv.push(token);
      continue;
    }
    const value = values[input.id];
    if (missing(value)) {
      if (!input.optional) throw new Error(`${input.name} is required`);
      continue;
    }

    if (input.list) {
      if (!Array.isArray(value)) {
        throw new Error(`${input.name} must be a list of workspace file paths`);
      }
      const minEntries = input["min-list-entries"] ?? (input.optional ? 0 : 1);
      const maxEntries = Math.min(MAX_BOUTIQUES_LIST_ENTRIES, input["max-list-entries"] ?? MAX_BOUTIQUES_LIST_ENTRIES);
      if (value.length < minEntries) {
        throw new Error(`${input.name} requires at least ${minEntries} file(s)`);
      }
      if (value.length > maxEntries) {
        throw new Error(`${input.name} exceeds maximum of ${maxEntries} file(s)`);
      }
      const validated: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const entry = value[i];
        if (typeof entry !== "string") {
          throw new Error(`${input.name}[${i + 1}] must be a workspace file path string`);
        }
        validated.push(workspacePath(entry.trim(), `${input.name}[${i + 1}]`));
      }
      if (input["command-line-flag"]) argv.push(input["command-line-flag"]);
      argv.push(...validated);
      continue;
    }

    if (Array.isArray(value)) {
      throw new Error(`${input.name} does not accept a list value`);
    }

    if (input["value-choices"] && input["value-choices"].length > 0) {
      const matched = input["value-choices"].some((c) => String(c) === String(value));
      if (!matched) {
        throw new Error(`${input.name} must be one of: ${input["value-choices"].join(", ")}`);
      }
    }

    const flag = input["command-line-flag"];
    const sep = input["command-line-flag-separator"];
    const emitFlagged = (validatedToken: string) => {
      if (flag && sep !== undefined) {
        argv.push(`${flag}${sep}${validatedToken}`);
      } else {
        if (flag) argv.push(flag);
        argv.push(validatedToken);
      }
    };

    if (input.type === "Flag") {
      if (flag) argv.push(flag);
      continue;
    }

    if (input.type === "File") {
      emitFlagged(workspacePath(String(value).trim(), input.name));
    } else if (input.type === "String") {
      const text = String(value).trim();
      if (input.output || outputKeys.has(token)) {
        emitFlagged(workspacePath(text, input.name));
      } else if (flag && sep !== undefined) {
        if (!text) {
          if (!input.optional) throw new Error(`${input.name} is required`);
          continue;
        }
        if (/\s/.test(text)) {
          throw new Error(`${input.name} cannot contain whitespace when joined with "${sep}"`);
        }
        emitFlagged(text);
      } else {
        const words = text.split(/\s+/).filter(Boolean);
        if (!words.length) {
          if (!input.optional) throw new Error(`${input.name} is required`);
          continue;
        }
        if (flag) argv.push(flag);
        argv.push(...words);
      }
    } else {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new Error(`${input.name} must be a finite number`);
      }
      if (input.minimum !== undefined && num < input.minimum) {
        throw new Error(`${input.name} must be >= ${input.minimum}`);
      }
      if (input.maximum !== undefined && num > input.maximum) {
        throw new Error(`${input.name} must be <= ${input.maximum}`);
      }
      emitFlagged(String(num));
    }
  }
  return argv;
}

function inferOutputKind(path: string, explicit?: OutputFile["kind"]): ResolvedOutput["kind"] {
  if (explicit) return explicit;
  if (/\.nii(\.gz)?$/i.test(path)) return "nifti";
  return "file";
}

/**
 * Resolves all declared output paths from a descriptor and concrete input values.
 * Single source of truth for preview, multi-step pipeline wiring, post-run checks,
 * and reproducible notebook export.
 */
export function resolveOutputs(descriptor: Descriptor, values: Values): ResolvedOutput[] {
  const byKey = new Map(descriptor.inputs.map((input) => [input["value-key"], input]));
  const out: ResolvedOutput[] = [];

  for (const spec of descriptor["output-files"]) {
    if (spec.when) {
      const condVal = values[spec.when.input];
      if (spec.when.truthy && !condVal) continue;
      if (spec.when.equals !== undefined && String(condVal ?? "") !== String(spec.when.equals)) continue;
    }
    if (spec.kind === "stdout") {
      out.push({ id: spec.id, name: spec.name, path: "", kind: "stdout" });
      continue;
    }

    let unresolved = false;
    const resolved = spec["path-template"].replace(/\[([A-Z0-9_]+)(?::([a-z0-9_]+))?\]/g, (_m, keyName: string, mod?: string) => {
      const input = byKey.get(`[${keyName}]`);
      const raw = input ? values[input.id] : undefined;
      if (missing(raw) || Array.isArray(raw)) {
        unresolved = true;
        return "";
      }
      const str = String(raw).trim();
      if (mod === "strip_nii") return stripNiftiExt(str);
      return str;
    });
    if (unresolved || !resolved) continue;
    try {
      const clean = workspacePath(resolved, spec.name);
      out.push({
        id: spec.id,
        name: spec.name,
        path: clean,
        kind: inferOutputKind(clean, spec.kind),
      });
    } catch {
      // Invalid output path will be surfaced by buildArgv validation.
    }
  }
  return out;
}
