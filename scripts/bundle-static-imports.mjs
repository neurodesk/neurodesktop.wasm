import { posix } from "node:path";

/**
 * Extracts all static relative ES module import / re-export specifiers (`./...` or `../...`)
 * from a JS asset (including Vite/Rolldown minified output such as `import{a as e}from"./x.js"`,
 * `import*as a from"./y.js"`, `import"./z.js"`, `export{a}from"./w.js"`, `export*from"./v.js"`),
 * while excluding dynamic `import("...")` expressions.
 */
const STATIC_ES_SPECIFIER_RE =
  /(?:^|[;}\n])\s*(?:import\s*(?:(?:[\w$]+\s*,\s*)?(?:\{[^}]*\}|\*\s*as\s*[\w$]+)|[\w$]+)\s*from\s*|import\s*|export\s*(?:\*(?:\s*as\s*[\w$]+)?|\{[^}]*\})\s*from\s*)["'](\.\.?\/[^"']+\.js)["']/g;

export function extractStaticRelativeImports(source) {
  const out = [];
  const seen = new Set();
  for (const match of source.matchAll(STATIC_ES_SPECIFIER_RE)) {
    const spec = match[1];
    if (spec && !seen.has(spec)) {
      seen.add(spec);
      out.push(spec);
    }
  }
  return out;
}

/** Resolves a relative JS specifier against a `./assets/...` parent path. */
export function resolveRelativeAsset(parentRel, specifier) {
  const dir = posix.dirname(parentRel.replace(/^\.\//, ""));
  const joined = posix.normalize(posix.join(dir, specifier));
  return joined.startsWith(".") ? joined : `./${joined}`;
}
