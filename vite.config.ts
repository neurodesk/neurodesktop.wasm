import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    target: "esnext",
    rollupOptions: { input: ["index.html", "containers.html", "niimath.html"] },
  },
});
