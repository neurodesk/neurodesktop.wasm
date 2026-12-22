import { webCpuBlocker } from "unkernel/web";
import { isLinuxEmu } from "./engine.ts";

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
        await new Promise<void>(resolve => {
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
    } catch (cause) { log(`\nCPU worker isolation unavailable: ${cause}\n`); }
  }
  return crossOriginIsolated ? "isolated" : "unisolated";
}

/**
 * The vCPU count to boot with, after making the page cross-origin isolated
 * (which shared Wasm memory needs) through `isolationWorker`. Resolves to
 * undefined when the page is about to reload under that worker.
 */
export async function prepareCpus(log: (message: string) => void, isolationWorker = "isolation.js"): Promise<number | undefined> {
  const threads = navigator.hardwareConcurrency || 1;
  const mobile = matchMedia("(pointer: coarse)").matches || /Firefox\//.test(navigator.userAgent);
  const suggested = Math.min(mobile ? 2 : 4, Math.max(2, Math.floor(threads / 2)));
  const requested = Number(new URLSearchParams(location.search).get("cpus"));
  const cpus = Math.min(16, threads, Number.isInteger(requested) && requested > 0 ? requested : suggested);
  if (cpus === 1 && !isLinuxEmu()) return 1;
  if (await ensureIsolation(log, isolationWorker) === "reloading") return;
  if (cpus === 1) return 1;
  const blocker = webCpuBlocker({ worker: true });
  if (blocker) log(`\nUsing one vCPU: ${blocker}\n`);
  return blocker ? 1 : cpus;
}
