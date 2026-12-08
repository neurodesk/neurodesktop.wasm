#!/usr/bin/env node
/**
 * Enforces acyclic relative module graphs (covering BOTH runtime AND type-only
 * imports/exports, plus literal dynamic `import("./...")` and `import("./...").Type`
 * queries) and explicit `.ts`/`.tsx`/`.mts` relative import suffixes across
 * `src/` and `jupyter/src/`, parsed via the real TypeScript AST compiler API.
 *
 * Usage:
 *   node scripts/check-import-cycles.mjs
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";

const require = createRequire(import.meta.url);

function loadTypeScript() {
  const candidates = [
    resolve(process.cwd(), "jupyter/node_modules/typescript/lib/typescript.js"),
    "typescript",
  ];
  for (const id of candidates) {
    try {
      const mod = require(id);
      if (typeof mod?.createSourceFile === "function") return mod;
    } catch {}
  }
  throw new Error(
    "Could not load TypeScript AST parser (expected createSourceFile in jupyter/node_modules/typescript).",
  );
}

const ts = loadTypeScript();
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

function getLiteralText(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function extractRelativeSpecifiers(filePath, src) {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, scriptKind);
  const found = [];

  const pushIfRelative = (spec, kind) => {
    if (typeof spec === "string" && (spec.startsWith("./") || spec.startsWith("../"))) {
      found.push({ specifier: spec, kind });
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const spec = getLiteralText(node.moduleSpecifier);
      const kind = node.importClause?.isTypeOnly ? "type" : "static";
      pushIfRelative(spec, kind);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = getLiteralText(node.moduleSpecifier);
      const kind = node.isTypeOnly ? "type" : "static";
      pushIfRelative(spec, kind);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = getLiteralText(node.arguments[0]);
      pushIfRelative(spec, "dynamic");
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) {
        const spec = getLiteralText(node.argument.literal);
        pushIfRelative(spec, "type");
      }
    } else if (ts.isExternalModuleReference(node)) {
      const spec = getLiteralText(node.expression);
      pushIfRelative(spec, "static");
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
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
