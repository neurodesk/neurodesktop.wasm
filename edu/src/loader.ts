// MyST's Thebe loads thebe-lite.min.js from the site root as a classic
// script when the reader starts a kernel on a page with `jupyter.lite`.
// This stand-in loads the Neurodesk runtime instead of Pyodide.

interface ThebeLite {
  version: string;
  startJupyterLiteServer: (config?: unknown) => Promise<unknown>;
}

declare global {
  interface Window {
    thebeLite?: ThebeLite;
  }
}

const script = document.currentScript as HTMLScriptElement | null;
const entry = new URL("_static/neurodesk/edu.js", script?.src ?? document.baseURI);

window.thebeLite = Object.assign(window.thebeLite ?? {}, {
  version: "neurodesk",
  startJupyterLiteServer: async (config?: unknown) => {
    const runtime = await import(/* @vite-ignore */ entry.href) as { startJupyterLiteServer: (config?: unknown) => Promise<unknown> };
    return runtime.startJupyterLiteServer(config);
  },
});

export {};
