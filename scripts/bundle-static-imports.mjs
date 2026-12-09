import { posix } from "node:path";
import { parseSync } from "rolldown/experimental";

/**
 * Extracts all static relative ES module import / re-export specifiers (`./...` or `../...`)
 * from a JS asset using Rolldown's OXC parser (`parseSync`), while ignoring dynamic
 * `import("...")` expressions and string/template literals.
 */
export function extractStaticRelativeImports(source) {
  const parsed = parseSync("chunk.mjs", source);
  if (parsed.errors.length > 0) {
    throw new SyntaxError(
      `Failed to parse JS asset for static imports: ${parsed.errors[0].message ?? String(parsed.errors[0])}`,
    );
  }
  const out = [];
  const seen = new Set();
  for (const stmt of parsed.program.body) {
    if (
      stmt.type !== "ImportDeclaration" &&
      stmt.type !== "ExportNamedDeclaration" &&
      stmt.type !== "ExportAllDeclaration"
    ) {
      continue;
    }
    const spec = stmt.source?.value;
    if (
      typeof spec === "string" &&
      (spec.startsWith("./") || spec.startsWith("../")) &&
      spec.endsWith(".js") &&
      !seen.has(spec)
    ) {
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
