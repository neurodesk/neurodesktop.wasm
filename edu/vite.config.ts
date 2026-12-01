import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

// The two WebAssembly files come from jsDelivr at the versions this build
// links, instead of being copied into every site that uses the bundle.
// unkernel's patch-package patch only changes its JavaScript (the GPU
// renderer), so the published unkernel.wasm is the one this build expects.
const version = (name: string) => (JSON.parse(readFileSync(new URL(`../node_modules/${name}/package.json`, import.meta.url), "utf8")) as { version: string }).version;
const cdn: Record<string, string> = {
  "unkernel/unkernel.wasm?url": `https://cdn.jsdelivr.net/npm/unkernel@${version("unkernel")}/dist/unkernel.wasm`,
  "sql.js/dist/sql-wasm.wasm?url": `https://cdn.jsdelivr.net/npm/sql.js@${version("sql.js")}/dist/sql-wasm.wasm`,
};

function wasmFromCdn(): Plugin {
  const unkernel = `https://cdn.jsdelivr.net/npm/unkernel@${version("unkernel")}/dist/`;
  return {
    name: "neurodesk-wasm-from-cdn",
    enforce: "pre",
    // unkernel's own defaults for its kernel and GPU renderers, which would otherwise be copied (16 MB).
    transform(code, id) {
      if (!/unkernel\/dist\/web\.mjs$/.test(id)) return undefined;
      return code.replace(/new URL\("\.\/((?:unkernel|virgl|kwvk-naga)\.(?:wasm|mjs))", import\.meta\.url\)/g,
        (_match, file: string) => `new URL(${JSON.stringify(unkernel + file)})`);
    },
    resolveId(source) {
      return cdn[source] ? `\0cdn:${source}` : undefined;
    },
    load(id) {
      return id.startsWith("\0cdn:") ? `export default ${JSON.stringify(cdn[id.slice(5)])};` : undefined;
    },
  };
}

// JupyterLite imports its service worker source with webpack's `?text`; the bundle does not use it.
function textImports(): Plugin {
  return {
    name: "neurodesk-text-imports",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!source.endsWith("?text")) return undefined;
      const resolved = await this.resolve(source.slice(0, -5) + ".js", importer);
      return resolved ? `\0text:${resolved.id}` : undefined;
    },
    load(id) {
      return id.startsWith("\0text:") ? `export default ${JSON.stringify(readFileSync(id.slice(6), "utf8"))};` : undefined;
    },
  };
}

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [wasmFromCdn(), textImports()],
  build: {
    target: "esnext",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: { edu: "src/main.ts" },
      output: { entryFileNames: "[name].js", chunkFileNames: "chunks/[name]-[hash].js", assetFileNames: "assets/[name]-[hash][extname]" },
      preserveEntrySignatures: "exports-only",
    },
  },
  worker: { format: "es" },
});
