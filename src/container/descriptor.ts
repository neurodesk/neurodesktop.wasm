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
  optional?: boolean;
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

export type Values = Record<string, string | number | boolean | undefined>;

export function descriptorId(descriptor: Pick<Descriptor, "id" | "name">): string {
  return descriptor.id?.trim() || descriptor.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function missing(value: Values[string]): boolean {
  return value === undefined || value === "" || value === false;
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

    if (input["value-choices"] && input["value-choices"].length > 0) {
      const matched = input["value-choices"].some((c) => String(c) === String(value));
      if (!matched) {
        throw new Error(`${input.name} must be one of: ${input["value-choices"].join(", ")}`);
      }
    }

    if (input["command-line-flag"]) argv.push(input["command-line-flag"]);
    if (input.type === "Flag") continue;

    if (input.type === "File") {
      argv.push(workspacePath(String(value), input.name));
    } else if (input.type === "String") {
      const text = String(value).trim();
      if (input.output || outputKeys.has(token)) {
        argv.push(workspacePath(text, input.name));
      } else {
        const words = text.split(/\s+/).filter(Boolean);
        if (!words.length) {
          if (!input.optional) throw new Error(`${input.name} is required`);
          if (input["command-line-flag"]) argv.pop();
          continue;
        }
        argv.push(...words);
      }
    } else {
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new Error(`${input.name} must be a finite number`);
      }
      argv.push(String(num));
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
      if (missing(raw)) {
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
