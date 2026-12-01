import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "esnext",
    rollupOptions: { input: ["index.html", "containers.html", "niimath.html", "vscode.html"] },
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
  }],
  optimizeDeps: {
    // Pre-bundle the workbench's entry points, or the dev server serves thousands of modules.
    include: [
      "@codingame/monaco-vscode-api",
      "@codingame/monaco-vscode-api/extensions",
      "@codingame/monaco-vscode-api/monaco",
      "vscode/localExtensionHost",
    ],
  },
});
