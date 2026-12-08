import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

// The SDK includes a Neurodesk kernel. Vite copies its kernel and renderers
// alongside the bundle. sql.js is published on npm and can use jsDelivr.
const sqlVersion = JSON.parse(readFileSync(new URL("../node_modules/sql.js/package.json", import.meta.url), "utf8")).version;
function sqlWasmFromCdn(): Plugin {
  const source = "sql.js/dist/sql-wasm.wasm?url";
  const id = "\0cdn:sql-wasm";
  return {
    name: "neurodesk-sql-wasm-from-cdn",
    enforce: "pre",
    resolveId(request) { if (request === source) return id; },
    load(request) {
      if (request === id) return `export default ${JSON.stringify("https://cdn.jsdelivr.net/npm/sql.js@" + sqlVersion + "/dist/sql-wasm.wasm")};`;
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
  plugins: [sqlWasmFromCdn(), textImports()],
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
