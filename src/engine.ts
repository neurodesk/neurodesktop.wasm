// Opt-in runtime engine selector persisted in localStorage.
// Default: "unkernel" (existing ARM64 full-kernel VM).
// Opt-in:  "linuxemu" (x86_64 pure-Ren userspace emulator + WebGPU WM/OpenGL/Vulkan + Multi-vCPU SMP).
// Also supports ?engine=linuxemu or ?engine=unkernel in the URL to switch & persist in one click.

export type RuntimeEngine = "unkernel" | "linuxemu";

const STORAGE_KEY = "neurodesktop-engine";

let cachedEngine: RuntimeEngine | undefined;

export function getEngine(): RuntimeEngine {
  if (cachedEngine) return cachedEngine;
  try {
    const param = new URLSearchParams(location.search).get("engine");
    if (param === "linuxemu" || param === "unkernel") {
      localStorage.setItem(STORAGE_KEY, param);
      cachedEngine = param;
      return param;
    }
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "linuxemu" || stored === "unkernel") {
      cachedEngine = stored;
      return stored;
    }
  } catch {}
  cachedEngine = "unkernel";
  return "unkernel";
}

export function isLinuxEmu(): boolean {
  return getEngine() === "linuxemu";
}

export function activeArch(): "x86_64" | "arm64" {
  return isLinuxEmu() ? "x86_64" : "arm64";
}

export function setEngine(engine: RuntimeEngine, reload = true): void {
  cachedEngine = engine;
  try {
    localStorage.setItem(STORAGE_KEY, engine);
  } catch {}
  if (reload) {
    const url = new URL(location.href);
    url.searchParams.delete("engine");
    location.href = url.href;
  }
}
