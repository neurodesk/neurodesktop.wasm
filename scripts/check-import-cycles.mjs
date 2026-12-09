#!/usr/bin/env node
/**
 * Enforces acyclic relative module graphs (covering BOTH runtime AND type-only
 * imports/exports, plus literal dynamic `import("./...")` and `import("./...").Type`
 * queries) and explicit `.ts`/`.tsx`/`.mts` relative import suffixes across
 * `src/` and `jupyter/src/`.
 *
 * Uses Rolldown/Oxc's native TypeScript parser (`rolldown/experimental`, declared in
 * root `devDependencies`) so `npm run check` works cleanly even after a root-only `npm ci`.
 *
 * Usage:
 *   node scripts/check-import-cycles.mjs
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve } from "node:path";
import { parseSync } from "rolldown/experimental";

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

function getStringFromAstNode(node) {
  if (!node || typeof node !== "object") return undefined;
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw;
  }
  if (node.type === "TSLiteralType") {
    return getStringFromAstNode(node.literal);
  }
  return undefined;
}

function extractRelativeSpecifiers(filePath, src) {
  const parsed = parseSync(filePath, src);
  if (parsed.errors && parsed.errors.length > 0) {
    const first = parsed.errors[0];
    throw new Error(`Parse error in ${filePath}: ${first.message ?? String(first)}`);
  }
  const found = [];

  const pushIfRelative = (spec, kind) => {
    if (typeof spec === "string" && (spec.startsWith("./") || spec.startsWith("../"))) {
      found.push({ specifier: spec, kind });
    }
  };

  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    switch (node.type) {
      case "ImportDeclaration": {
        const spec = getStringFromAstNode(node.source);
        pushIfRelative(spec, node.importKind === "type" ? "type" : "static");
        break;
      }
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration": {
        if (node.source) {
          const spec = getStringFromAstNode(node.source);
          pushIfRelative(spec, node.exportKind === "type" ? "type" : "static");
        }
        break;
      }
      case "ImportExpression": {
        const spec = getStringFromAstNode(node.source);
        pushIfRelative(spec, "dynamic");
        break;
      }
      case "TSImportType": {
        const spec = getStringFromAstNode(node.source ?? node.argument ?? node.parameter);
        pushIfRelative(spec, "type");
        break;
      }
      case "TSExternalModuleReference": {
        const spec = getStringFromAstNode(node.expression);
        pushIfRelative(spec, "static");
        break;
      }
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const item = val[i];
          if (item && typeof item === "object" && typeof item.type === "string") {
            visit(item);
          }
        }
      } else if (val && typeof val === "object" && typeof val.type === "string") {
        visit(val);
      }
    }
  };

  visit(parsed.program);
  return found;
}

function stripQuery(specifier) {
  const q = specifier.indexOf("?");
  return q >= 0 ? specifier.slice(0, q) : specifier;
}

function isExistingFile(p) {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveTarget(fromFile, specifier) {
  const bare = stripQuery(specifier);
  const base = resolve(dirname(fromFile), bare);
  if (isExistingFile(base)) return base;
  for (const ext of [".ts", ".tsx", ".mts"]) {
    if (isExistingFile(base + ext)) return base + ext;
  }
  for (const idx of ["index.ts", "index.tsx", "index.mts"]) {
    const candidate = resolve(base, idx);
    if (isExistingFile(candidate)) return candidate;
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
  const specs = extractRelativeSpecifiers(file, src);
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
