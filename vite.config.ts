import { readFile } from "node:fs/promises";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { defineConfig } from "vite";
import { buildHostPrecacheManifest } from "./scripts/build-host-precache.mjs";

export default defineConfig(({ command }) => ({
  base: "./",
  build: {
    target: "esnext",
    rollupOptions: { input: ["index.html", "containers.html", "niimath.html", "vscode.html", "jupyter.html", "niivue.html"] },
  },
  worker: { format: "es" },
  plugins: [{
    // The VS Code workbench (vscode.html) imports its stylesheets as strings and injects them itself.
    name: "vscode-css-as-string",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!source.endsWith(".css")) return undefined;
      const resolved = await this.resolve(source, importer, options);
      if (resolved && /node_modules\/(@codingame\/monaco-vscode|vscode|monaco-editor)[^?]*\.css$/.test(resolved.id)) {
        return { ...resolved, id: `${resolved.id}?inline` };
      }
      return undefined;
    },
  }, {
    // Webview frames (pre/index.html, pre/fake.html) must reach the browser as
    // they are: the dev server's injected client reloads them and breaks the
    // webview. Add the isolation headers VS Code's own server sends for
    // ?vscode-coi=, as the webview's service worker does on static hosts.
    name: "vscode-webview-frames",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const at = url.pathname.indexOf("/node_modules/");
        if (at < 0 || !/\/webview\/browser\/pre\/[\w-]+\.html$/.test(url.pathname)) return next();
        const path = decodeURIComponent(url.pathname.slice(at));
        if (path.includes("..")) return next();
        try {
          const html = await readFile(join(server.config.root, path));
          const coi = url.searchParams.get("vscode-coi");
          if (coi === "1" || coi === "3") res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          if (coi === "2" || coi === "3") res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.end(html);
        } catch {
          next();
        }
      });
    },
  }, {
    name: "compressed-desktop-kernel",
    resolveId(id) { if (id === "virtual:desktop-kernel") return "\0desktop-kernel"; },
    load(id) {
      if (id !== "\0desktop-kernel") return;
      if (command === "serve") return 'export { default } from "unkernel/unkernel.wasm?url"';
      const bytes = readFileSync(fileURLToPath(import.meta.resolve("unkernel/unkernel.wasm")));
      const asset = this.emitFile({ type: "asset", name: "unkernel.wasm.gz", source: gzipSync(bytes, { level: 9 }) });
      return `export default import.meta.ROLLUP_FILE_URL_${asset}`;
    },
  }, {
    // Ship project & Unkernel GPL-2.0 / MIT license notices alongside built WASM assets.
    name: "bundle-third-party-licenses",
    apply: "build",
    closeBundle() {
      const root = process.cwd();
      const out = join(root, "dist", "licenses");
      mkdirSync(join(out, "unkernel"), { recursive: true });
      for (const [src, dest] of [
        ["LICENSE", "LICENSE"],
        ["THIRD_PARTY_LICENSES.md", "THIRD_PARTY_LICENSES.md"],
        ["node_modules/unkernel/LICENSE", "unkernel/LICENSE"],
        ["node_modules/unkernel/LICENSE-MIT", "unkernel/LICENSE-MIT"],
        ["node_modules/unkernel/THIRD-PARTY.md", "unkernel/THIRD-PARTY.md"],
      ]) {
        copyFileSync(join(root, src), join(out, dest));
      }
    },
  }, {
    name: "host-app-precache-manifest",
    apply: "build",
    closeBundle() {
      buildHostPrecacheManifest(join(process.cwd(), "dist"));
    },
  }],
  optimizeDeps: {
    // Their workers and WebAssembly load through new URL(…, import.meta.url), which pre-bundling breaks.
    exclude: ["@niivue/niimath", "@niivue/dcm2niix"],
    // Pre-bundle the workbench's entry points, or the dev server serves thousands of modules.
    include: [
      "@codingame/monaco-vscode-api",
      "@codingame/monaco-vscode-api/extensions",
      "@codingame/monaco-vscode-api/monaco",
      "vscode/localExtensionHost",
    ],
  },
}));
