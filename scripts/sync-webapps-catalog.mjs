#!/usr/bin/env node
/**
 * Syncs the bundled Neurodesk Webapps catalog (`jupyter/src/webapps-data.ts`) from
 * the canonical `neurodesk/webapps` `registry/apps.yml` at a pinned commit SHA,
 * or verifies the bundled snapshot offline (`--check`).
 *
 * Usage:
 *   node scripts/sync-webapps-catalog.mjs [--sha <commit>] [--from-file <path>]
 *   node scripts/sync-webapps-catalog.mjs --check
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const OUT_FILE = resolve(REPO_ROOT, "jupyter/src/webapps-data.ts");

const DEFAULT_SHA = "adf3d2cba4e7ae673a196aa2f622f0be5905a21a";
const WEBAPPS_ORIGIN = "https://webapps.neurodesk.org";
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const VALID_HARDWARE = new Set(["cpu", "webgl-required", "webgpu-optional", "webgpu-required"]);
const MIN_NEURO_APPS = 30;

function parseArgs(argv) {
  let sha = DEFAULT_SHA;
  let fromFile = "";
  let checkOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--sha" && argv[i + 1]) {
      sha = argv[++i].trim();
    } else if (argv[i] === "--from-file" && argv[i + 1]) {
      fromFile = argv[++i];
    } else if (argv[i] === "--check") {
      checkOnly = true;
    }
  }
  return { sha, fromFile, checkOnly };
}

function cleanStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function checkBundledSnapshot() {
  const source = readFileSync(OUT_FILE, "utf8");
  if (/\bexperimental\b/.test(source)) {
    throw new Error(`${OUT_FILE} must not contain experimental flags or badges.`);
  }
  const match = source.match(/export const BUNDLED_WEBAPPS: readonly WebappEntry\[\] = (\[[\s\S]*\]);\s*$/);
  if (!match) {
    throw new Error(`Could not locate BUNDLED_WEBAPPS JSON array in ${OUT_FILE}.`);
  }
  const entries = JSON.parse(match[1]);
  if (!Array.isArray(entries) || entries.length < MIN_NEURO_APPS) {
    throw new Error(`Expected >= ${MIN_NEURO_APPS} bundled webapps, found ${entries?.length ?? 0}.`);
  }
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") throw new Error("Invalid entry in BUNDLED_WEBAPPS.");
    if (!entry.id || seen.has(entry.id)) throw new Error(`Missing or duplicate id: ${entry.id}`);
    seen.add(entry.id);
    if (!entry.url || !entry.url.startsWith(`${WEBAPPS_ORIGIN}/`) || !entry.url.endsWith("/")) {
      throw new Error(`Invalid URL for ${entry.id}: ${entry.url}`);
    }
    if (!VALID_HARDWARE.has(entry.hardware)) {
      throw new Error(`Invalid hardware for ${entry.id}: ${entry.hardware}`);
    }
    if ("experimental" in entry || "support_status" in entry) {
      throw new Error(`Forbidden internal status field on ${entry.id}.`);
    }
  }
  // Exercise `yaml` import directly so CI verifies the declared dependency works.
  const probe = parseYaml("ok: true\n");
  if (probe?.ok !== true) throw new Error("yaml parser sanity check failed.");
  console.log(`[sync-webapps] Verified ${entries.length} bundled Neurodesk webapps in ${OUT_FILE}.`);
}

async function main() {
  const { sha, fromFile, checkOnly } = parseArgs(process.argv.slice(2));
  if (checkOnly) {
    checkBundledSnapshot();
    return;
  }

  let yamlText;
  let sourceLabel;
  if (fromFile) {
    yamlText = readFileSync(resolve(fromFile), "utf8");
    sourceLabel = `local:${fromFile}`;
  } else {
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      throw new Error(`--sha must be a full 40-char commit SHA, got: ${sha}`);
    }
    const url = `https://raw.githubusercontent.com/neurodesk/webapps/${sha}/registry/apps.yml`;
    const res = await fetch(url, {
      headers: { "User-Agent": "neurodesktop-wasm-sync-webapps" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
    }
    yamlText = await res.text();
    sourceLabel = `neurodesk/webapps@${sha}`;
  }

  const parsed = parseYaml(yamlText);
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.apps)) {
    throw new Error("Invalid apps.yml: missing top-level `apps` array.");
  }

  const seenIds = new Set();
  const neuroApps = [];

  for (const raw of parsed.apps) {
    if (!raw || typeof raw !== "object") continue;
    const isNeuro =
      raw.catalog === "neuro" ||
      (Array.isArray(raw.also_in) && raw.also_in.includes("neuro"));
    if (!isNeuro) continue;

    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const slug = typeof raw.path === "string" ? raw.path.trim() : "";
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const description = typeof raw.description === "string" ? raw.description.trim() : "";

    if (!id || !title || !description) {
      throw new Error(`Incomplete neuro app entry: ${JSON.stringify({ id, slug, title })}`);
    }
    if (!SLUG_RE.test(slug)) {
      throw new Error(`Invalid app path slug for ${id}: ${JSON.stringify(slug)}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate neuro app id in apps.yml: ${id}`);
    }
    seenIds.add(id);

    const hardware = VALID_HARDWARE.has(raw.hardware) ? raw.hardware : "cpu";
    const entry = {
      id,
      title,
      description,
      url: `${WEBAPPS_ORIGIN}/${slug}/`,
      categories: cleanStringList(raw.categories),
      inputs: cleanStringList(raw.inputs),
      modalities: cleanStringList(raw.modalities),
      anatomy: cleanStringList(raw.anatomy),
      hardware,
      remoteCompute: raw.remote_compute === true,
      keywords: cleanStringList(raw.keywords),
    };
    if (typeof raw.handoff === "string" && raw.handoff.trim()) {
      entry.handoff = raw.handoff.trim();
    }
    neuroApps.push(entry);
  }

  if (neuroApps.length < MIN_NEURO_APPS) {
    throw new Error(`Refusing to write catalog with only ${neuroApps.length} neuro apps (expected >= ${MIN_NEURO_APPS}).`);
  }

  neuroApps.sort((a, b) => a.title.localeCompare(b.title, "en", { sensitivity: "base" }));

  const output = `// Generated by scripts/sync-webapps-catalog.mjs from ${sourceLabel}.
// Do not edit manually; re-run \`node scripts/sync-webapps-catalog.mjs\` to update.

export type WebappHardware = "cpu" | "webgl-required" | "webgpu-optional" | "webgpu-required";

export interface WebappEntry {
  id: string;
  title: string;
  description: string;
  url: string;
  categories: string[];
  inputs: string[];
  modalities: string[];
  anatomy: string[];
  hardware: WebappHardware;
  remoteCompute?: boolean;
  hasCli?: boolean;
  handoff?: string;
  keywords: string[];
}

export const BUNDLED_WEBAPPS_SOURCE = ${JSON.stringify(sourceLabel)};

export const BUNDLED_WEBAPPS: readonly WebappEntry[] = ${JSON.stringify(neuroApps, null, 2)};
`;

  writeFileSync(OUT_FILE, output, "utf8");
  console.log(`[sync-webapps] Wrote ${neuroApps.length} Neurodesk webapps to ${OUT_FILE} (${sourceLabel}).`);
}

main().catch((err) => {
  console.error("[sync-webapps] ERROR:", err);
  process.exit(1);
});
