import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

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

// Ship project & Unkernel GPL-2.0 / MIT license notices alongside bundled WASM assets.
function bundleThirdPartyLicenses(): Plugin {
  return {
    name: "neurodesk-edu-third-party-licenses",
    apply: "build",
    closeBundle() {
      const repoRoot = resolve(process.cwd(), "..");
      const out = join(process.cwd(), "dist", "licenses");
      mkdirSync(join(out, "unkernel"), { recursive: true });
      for (const [src, dest] of [
        ["LICENSE", "LICENSE"],
        ["THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES.md"],
        ["node_modules/unkernel/LICENSE", "unkernel/LICENSE"],
        ["node_modules/unkernel/LICENSE-MIT", "unkernel/LICENSE-MIT"],
        ["node_modules/unkernel/THIRD-PARTY.md", "unkernel/THIRD-PARTY.md"],
      ]) {
        copyFileSync(join(repoRoot, src), join(out, dest));
      }
    },
  };
}

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [textImports(), bundleThirdPartyLicenses()],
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
