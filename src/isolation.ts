const ISOLATION_RELOAD_KEY = "neurodesktop-isolation-reload";

/**
 * Ensures `isolationWorker` controls this page so it runs with cross-origin
 * isolation (COOP/COEP). Returns `"reloading"` when triggering a one-time
 * reload under the worker, `"isolated"` when `crossOriginIsolated` is true,
 * or `"unisolated"` when isolation cannot be enabled.
 */
export async function ensureIsolation(
  log: (message: string) => void = () => {},
  isolationWorker = "isolation.js",
): Promise<"isolated" | "reloading" | "unisolated"> {
  if (crossOriginIsolated) {
    try { sessionStorage.removeItem(ISOLATION_RELOAD_KEY); } catch {}
    return "isolated";
  }
  if ("serviceWorker" in navigator) {
    try {
      if (!navigator.serviceWorker.controller) {
        await navigator.serviceWorker.register(new URL(isolationWorker, document.baseURI), { scope: "./" });
        await navigator.serviceWorker.ready;
      }
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          navigator.serviceWorker.addEventListener("controllerchange", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
      }
      if (navigator.serviceWorker.controller && sessionStorage.getItem(ISOLATION_RELOAD_KEY) !== location.href) {
        sessionStorage.setItem(ISOLATION_RELOAD_KEY, location.href);
        location.reload();
        return "reloading";
      }
    } catch (cause) {
      log(`\nCPU worker isolation unavailable: ${cause}\n`);
    }
  }
  return crossOriginIsolated ? "isolated" : "unisolated";
}
