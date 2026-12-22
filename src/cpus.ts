import { webCpuBlocker } from "unkernel/web";
import { isLinuxEmu } from "./engine.ts";
import { ensureIsolation } from "./isolation.ts";

export { ensureIsolation };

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
