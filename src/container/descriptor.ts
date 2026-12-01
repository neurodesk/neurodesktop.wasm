/**
 * A subset of the Boutiques tool descriptor (https://boutiques.github.io),
 * enough to render a form for a Neurodesk container and build its argv.
 *
 * The command line is not run by a shell. Its template is split on
 * whitespace and each value-key token is replaced: a File is a path in the
 * workspace, a String is split into words unless an output's path-template
 * uses it, and a Number is one word. Commands run in the workspace, so
 * workspace paths are used as they are.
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
}

export interface OutputFile {
  id: string;
  name: string;
  "path-template": string;
}

export interface Descriptor {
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

export type Values = Record<string, string | number | boolean | undefined>;

function missing(value: Values[string]): boolean {
  return value === undefined || value === "" || value === false;
}

function workspacePath(text: string, name: string): string {
  if (!text || text.startsWith("/") || text.split("/").some((part) => !part || part === "." || part === "..") || /[\0\s]/.test(text)) {
    throw new Error(`${name} must be a path inside the workspace`);
  }
  return text;
}

/** Builds the argv for `values`, run from the workspace. */
export function buildArgv(descriptor: Descriptor, values: Values): string[] {
  const outputKeys = new Set(descriptor["output-files"].map((output) => output["path-template"]));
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
    if (input["command-line-flag"]) argv.push(input["command-line-flag"]);
    if (input.type === "Flag") continue;
    if (input.type === "File") {
      argv.push(workspacePath(String(value), input.name));
    } else if (input.type === "String") {
      const text = String(value);
      if (outputKeys.has(token)) {
        argv.push(workspacePath(text, input.name));
      } else {
        argv.push(...text.trim().split(/\s+/).filter(Boolean));
      }
    } else {
      argv.push(String(Number(value)));
    }
  }
  return argv;
}
