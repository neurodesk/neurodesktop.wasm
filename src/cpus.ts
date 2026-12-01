import { webCpuBlocker } from "unkernel/web";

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
  if (cpus === 1) return 1;
  // Another script may register the worker first, so a controlled page can
  // still be unisolated until it reloads. Reload once per tab and URL.
  const reloaded = "neurodesktop-isolation-reload";
  if (crossOriginIsolated) {
    try { sessionStorage.removeItem(reloaded); } catch {}
  } else if ("serviceWorker" in navigator) {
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
      if (navigator.serviceWorker.controller && sessionStorage.getItem(reloaded) !== location.href) {
        sessionStorage.setItem(reloaded, location.href);
        location.reload();
        return;
      }
    } catch (cause) { log(`\nCPU worker isolation unavailable: ${cause}\n`); }
  }
  const blocker = webCpuBlocker({ worker: true });
  if (blocker) log(`\nUsing one vCPU: ${blocker}\n`);
  return blocker ? 1 : cpus;
}
