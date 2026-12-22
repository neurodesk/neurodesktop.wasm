import kernelWasm from "unkernel/unkernel.wasm?url";
import { createKernel, type CommandsOption, type Fs, type KernelHandle } from "unkernel/web";
import { createKernel as createLinuxEmuKernel } from "../linuxemu/web.ts";
import { isLinuxEmu } from "../engine.ts";
import { ensureIsolation, prepareCpus } from "../cpus.ts";

// Neurodesktop's sizes: ask for 4 GiB, then step down until the browser agrees.
const MEMORY_MIB = 4096;
const MEMORY_FALLBACK_MIB = [3072, 2560, 2048, 1792, 1536, 1280, 1024, 768, 512];

export interface BootOptions {
  mounts: Record<string, Fs>;
  log: (message: string) => void;
  /** The page's service worker, which must add cross-origin isolation headers. Default isolation.js. */
  serviceWorker?: string;
  /**
   * The initial size of a display for graphical apps, with a virtio-gpu on
   * the page's WebGL2 (and Vulkan on WebGPU) where the browser has them.
   * The devices cost nothing until a guest program opens them; the GPU
   * renderer downloads on the first GL or Vulkan use.
   */
  display?: { width: number; height: number };
  /** Programs the guest can run on the page (unkernel host commands). */
  commands?: CommandsOption;
  /** A fixed vCPU count, which skips the service worker and `?cpus=N`. */
  cpus?: number;
}

/**
 * Boots the browser kernel for container pages with the desktop's CPU and
 * memory settings. Several vCPUs need a cross-origin isolated page, which the
 * service worker provides; its first registration reloads the page, so this
 * may never resolve. `?cpus=N` overrides the vCPU count.
 */
export async function bootContainerKernel(options: BootOptions): Promise<KernelHandle> {
  const cpus = options.cpus ?? await prepareCpus(options.log, options.serviceWorker);
  if (cpus === undefined) return new Promise<never>(() => {});
  if (isLinuxEmu()) {
    if (!crossOriginIsolated && await ensureIsolation(options.log, options.serviceWorker) === "reloading") {
      return new Promise<never>(() => {});
    }
    options.log(`Booting linuxemu x86_64 with ${cpus} vCPU${cpus === 1 ? "" : "s"}\n`);
    return (await createLinuxEmuKernel({
      worker: true,
      cpus,
      mounts: options.mounts as unknown as Record<string, import("../linuxemu/types.ts").FsSource>,
      log: options.log,
      commands: options.commands as unknown as import("../linuxemu/types.ts").CommandsOption,
    })) as unknown as KernelHandle;
  }
  options.log(`Booting with ${cpus} vCPU${cpus === 1 ? "" : "s"}\n`);
  return createKernel({
    kernel: kernelWasm,
    worker: true,
    cpus,
    memoryMiB: MEMORY_MIB,
    memoryFallbackMiB: [...MEMORY_FALLBACK_MIB],
    mounts: options.mounts,
    log: options.log,
    ...(options.display && {
      display: options.display,
      gpu: true,
      gl: typeof WebGL2RenderingContext !== "undefined" ? { forwarder: false } : false,
      vk: typeof navigator !== "undefined" && "gpu" in navigator,
    }),
    commands: options.commands,
  });
}
