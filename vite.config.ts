import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
  base: "./",
  build: { target: "esnext" },
  plugins: [{
    name: "compressed-desktop-kernel",
    resolveId(id) { if (id === "virtual:desktop-kernel") return "\0desktop-kernel"; },
    load(id) {
      if (id !== "\0desktop-kernel") return;
      if (command === "serve") return 'export { default } from "unkernel/unkernel.wasm?url"';
      const bytes = readFileSync(fileURLToPath(import.meta.resolve("unkernel/unkernel.wasm")));
      const asset = this.emitFile({ type: "asset", name: "unkernel.wasm.gz", source: gzipSync(bytes, { level: 9 }) });
      return `export default import.meta.ROLLUP_FILE_URL_${asset}`;
    },
  }],
}));
