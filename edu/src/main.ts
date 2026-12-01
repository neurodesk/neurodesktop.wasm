import type { ServiceManager } from "@jupyterlab/services";
import { status } from "./ui.ts";

/** WebAssembly JavaScript Promise Integration, which the Linux kernel needs. */
function hasJspi(): boolean {
  return typeof WebAssembly === "object" && "Suspending" in WebAssembly && "promising" in WebAssembly;
}

/**
 * Called by MyST's Thebe (thebe-core) when the reader starts the kernel on
 * an interactive page. Everything heavy loads from here on.
 */
export async function startJupyterLiteServer(): Promise<ServiceManager> {
  if (!hasJspi()) {
    const text = document.createElement("span");
    text.append("Running these cells needs a browser with WebAssembly JSPI, such as Chrome or Edge 137 or later. " +
      "This browser can still show the saved outputs. ");
    const link = document.createElement("a");
    link.href = "https://neurodesk.org/getting-started/";
    link.textContent = "Run Neurodesk on your computer instead.";
    text.append(link);
    status.showHtml(text);
    throw new Error("This browser cannot run Neurodesk containers (no WebAssembly JSPI).");
  }
  status.show("Loading the Neurodesk runtime…");
  const { startServer } = await import("./lite.ts");
  return startServer();
}

/** Opens or closes the workspace dock (terminal and files). Loads the runtime when first used. */
export async function toggleDock(): Promise<void> {
  if (!hasJspi()) {
    await startJupyterLiteServer().catch(() => {});
    return;
  }
  const { toggleDock: toggle } = await import("./dock.ts");
  toggle();
}
