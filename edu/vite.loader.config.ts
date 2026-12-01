import { defineConfig } from "vite";

// Two classic scripts: thebe-lite.min.js, which MyST loads from the site
// root when a kernel starts, and page.js, which interactive pages load.
// BUNDLE=page builds the second.
const page = process.env.BUNDLE === "page";

export default defineConfig({
  publicDir: page ? false : "public",
  build: {
    target: "es2020",
    outDir: "dist",
    emptyOutDir: false,
    lib: page
      ? { entry: "src/page.ts", formats: ["iife"], name: "neurodeskPage", fileName: () => "page.js" }
      : { entry: "src/loader.ts", formats: ["iife"], name: "neurodeskThebeLite", fileName: () => "thebe-lite.min.js" },
  },
});
