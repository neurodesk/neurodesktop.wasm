#!/usr/bin/env node
/**
 * Enforces acyclic relative module graphs (covering BOTH runtime AND type-only
 * imports/exports, plus literal dynamic `import("./...")`) and `.ts` relative
 * import suffixes across `src/` and `jupyter/src/`.
 *
 * Usage:
 *   node scripts/check-import-cycles.mjs
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";

const ROOTS = ["src", "jupyter/src"];
const NON_TS_ASSET_EXTS = new Set([".css", ".json", ".svg", ".png", ".wasm", ".py", ".txt", ".md"]);

function walkTsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "lib") continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips comments and template/regex noise enough to extract all top-level and
 * expression-level relative import/export/dynamic-import specifiers accurately.
 */
function stripComments(src) {
  let out = "";
  let i = 0;
  let state = "code"; // code | sq | dq | tpl | line | block
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "block";
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = "sq";
        out += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        state = "dq";
        out += ch;
        i++;
        continue;
      }
      if (ch === "`") {
        state = "tpl";
        out += ch;
        i++;
        continue;
      }
      out += ch;
      i++;
    } else if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      } else {
        out += " ";
      }
      i++;
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        out += "  ";
        i += 2;
      } else {
        out += ch === "\n" ? "\n" : " ";
        i++;
      }
    } else if (state === "sq") {
      if (ch === "\\" && i + 1 < src.length) {
        out += ch + next;
        i += 2;
      } else {
        if (ch === "'") state = "code";
        out += ch;
        i++;
      }
    } else if (state === "dq") {
      if (ch === "\\" && i + 1 < src.length) {
        out += ch + next;
        i += 2;
      } else {
        if (ch === '"') state = "code";
        out += ch;
        i++;
      }
    } else if (state === "tpl") {
      if (ch === "\\" && i + 1 < src.length) {
        out += ch + next;
        i += 2;
      } else {
        if (ch === "`") state = "code";
        out += ch;
        i++;
      }
    }
  }
  return out;
}

function extractRelativeSpecifiers(src) {
  const clean = stripComments(src);
  const found = [];
  // 1. Static imports/exports: `import ... from "..."`, `import type ... from "..."`, `export ... from "..."`
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\bfrom\s+)?["'](\.\.?\/[^"']+)["']/g;
  for (const m of clean.matchAll(fromRe)) {
    const raw = m[1];
    const kind = /^\s*(?:import|export)\s+type\b/.test(m[0]) ? "type" : "static";
    found.push({ specifier: raw, kind });
  }
  // 2. Dynamic literal `import("...")` and `import("./...").Foo` type queries
  const dynRe = /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;
  for (const m of clean.matchAll(dynRe)) {
    found.push({ specifier: m[1], kind: "dynamic" });
  }
  return found;
}

function stripQuery(specifier) {
  const q = specifier.indexOf("?");
  return q >= 0 ? specifier.slice(0, q) : specifier;
}

function resolveTarget(fromFile, specifier) {
  const bare = stripQuery(specifier);
  const base = resolve(dirname(fromFile), bare);
  if (existsSync(base)) return base;
  for (const ext of [".ts", ".tsx", ".mts"]) {
    if (existsSync(base + ext)) return base + ext;
  }
  for (const idx of ["index.ts", "index.tsx", "index.mts"]) {
    if (existsSync(resolve(base, idx))) return resolve(base, idx);
  }
  return undefined;
}

const repoRoot = process.cwd();
const files = [];
for (const root of ROOTS) {
  const abs = resolve(repoRoot, root);
  if (existsSync(abs)) walkTsFiles(abs, files);
}
files.sort();
const fileSet = new Set(files);

const adj = new Map(files.map((f) => [f, new Map()]));
const suffixViolations = [];
const unresolved = [];
let edgeCount = 0;

for (const file of files) {
  const src = readFileSync(file, "utf8");
  const specs = extractRelativeSpecifiers(src);
  for (const { specifier, kind } of specs) {
    const bare = stripQuery(specifier);
    const ext = extname(bare);
    if (NON_TS_ASSET_EXTS.has(ext) || specifier.includes("?raw") || specifier.includes("?url")) {
      continue;
    }
    const target = resolveTarget(file, specifier);
    if (!target) {
      unresolved.push({ from: relative(repoRoot, file), specifier });
      continue;
    }
    if (/\.(?:ts|tsx|mts)$/.test(target) && !/\.(?:ts|tsx|mts)$/.test(bare)) {
      suffixViolations.push({
        from: relative(repoRoot, file),
        specifier,
        resolved: relative(repoRoot, target),
      });
    }
    if (fileSet.has(target)) {
      const edges = adj.get(file);
      if (!edges.has(target)) {
        edges.set(target, kind);
        edgeCount++;
      }
    }
  }
}

// Tarjan's Strongly Connected Components algorithm
let index = 0;
const indices = new Map();
const lowlink = new Map();
const onStack = new Set();
const stack = [];
const cycles = [];

function strongConnect(v) {
  indices.set(v, index);
  lowlink.set(v, index);
  index++;
  stack.push(v);
  onStack.add(v);

  const neighbors = adj.get(v);
  if (neighbors) {
    for (const w of neighbors.keys()) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
  }

  if (lowlink.get(v) === indices.get(v)) {
    const scc = [];
    while (true) {
      const w = stack.pop();
      onStack.delete(w);
      scc.push(w);
      if (w === v) break;
    }
    if (scc.length > 1) {
      cycles.push(scc.reverse());
    } else if (scc.length === 1 && adj.get(scc[0])?.has(scc[0])) {
      cycles.push(scc);
    }
  }
}

for (const file of files) {
  if (!indices.has(file)) strongConnect(file);
}

let ok = true;

if (unresolved.length > 0) {
  ok = false;
  console.error(`Unresolved relative import(s) (${unresolved.length}):`);
  for (const u of unresolved) {
    console.error(`  ${u.from} -> ${u.specifier}`);
  }
}

if (suffixViolations.length > 0) {
  ok = false;
  console.error(`Relative TS import(s) missing explicit .ts/.tsx suffix (${suffixViolations.length}):`);
  for (const v of suffixViolations) {
    console.error(`  ${v.from} -> "${v.specifier}" (resolves to ${v.resolved})`);
  }
}

if (cycles.length > 0) {
  ok = false;
  console.error(`Import cycle(s) detected (${cycles.length}):`);
  for (const scc of cycles) {
    const rels = scc.map((f) => relative(repoRoot, f));
    console.error(`  SCC (${scc.length} files): ${rels.join(" <-> ")}`);
  }
}

if (!ok) {
  process.exit(1);
}

console.log(
  `Import graph check: ${files.length} files, ${edgeCount} relative edges, 0 cycles, 0 suffix violations [OK]`,
);
