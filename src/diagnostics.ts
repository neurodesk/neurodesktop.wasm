/**
 * Dependency-free, observational System Diagnostics report builder shared across
 * `jupyter.html`, `containers.html`, and `vscode.html`.
 *
 * Strictly allowlists fields and sanitizes mirror URLs to origin-only (`scheme://host[:port]`)
 * so no user workspace paths, credentials, tokens, or query parameters can ever leak into
 * bug reports. Opening or refreshing diagnostics never boots a VM or acquires an OPFS lock.
 */

export type DiagnosticsViewName = "desktop" | "jupyter" | "containers" | "vscode";

export type WebGpuStatus = "available" | "unavailable" | "unsupported" | "timeout" | "error";

export interface WebGpuProbeResult {
  status: WebGpuStatus;
  detail?: string;
}

export interface DiagnosticsCvmfsInput {
  initialized: boolean;
  mode: "not-initialized" | "online" | "cached-lagging" | "offline";
  repository: string;
  revision?: number;
  rootCatalog?: string;
  mirror?: string;
  laggingMirrors: { mirror: string; revision: number }[];
}

export interface CvmfsRuntimeLike {
  cvmfs: {
    mode: "online" | "cached-lagging" | "offline";
    snapshot: { revision: number; rootCatalog: string };
    mirror?: string;
    laggingMirrors: readonly { mirror: string; revision: number }[];
  };
}

/** Observational helper: reads CVMFS metadata only if a runtime is already running. */
export function cvmfsDiagnosticsFromRuntime(
  runtime: CvmfsRuntimeLike | undefined,
  repository: string,
): DiagnosticsCvmfsInput {
  if (!runtime) {
    return {
      initialized: false,
      mode: "not-initialized",
      repository,
      laggingMirrors: [],
    };
  }
  return {
    initialized: true,
    mode: runtime.cvmfs.mode,
    repository,
    revision: runtime.cvmfs.snapshot.revision,
    rootCatalog: runtime.cvmfs.snapshot.rootCatalog,
    mirror: runtime.cvmfs.mirror,
    laggingMirrors: runtime.cvmfs.laggingMirrors.map((m) => ({
      mirror: m.mirror,
      revision: m.revision,
    })),
  };
}

export interface DiagnosticsStorageInput {
  opfsState: "disabled" | "writing" | "readonly" | "error" | "n/a";
  persistEnabled: boolean;
  storagePersisted?: boolean;
  opfsFiles: number;
  opfsBytes: number;
  usageBytes?: number;
  quotaBytes?: number;
  cvmfsObjects: number;
  cvmfsBytes: number;
  cvmfsBudgetPreset: "auto" | "1g" | "4g" | "unlimited";
  archiveRangeEntries: number;
  mlCacheEntries: number;
  mlCacheBytes: number;
  mlCacheUnknownSizeEntries: number;
  pyodideCacheEntries?: number;
  pyodideCacheBytes?: number;
  pyodideCacheUnknownSizeEntries?: number;
  assetCacheEntries?: number;
  assetCacheBytes?: number;
}

export interface SanitizedDiagnosticsReport {
  view: DiagnosticsViewName;
  appVersion: string;
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  hardwareConcurrency: number | null;
  webgpuMainThread: WebGpuStatus;
  webgpuAdapterNote: string;
  opfsState: "disabled" | "writing" | "readonly" | "error" | "n/a";
  persistEnabled: boolean;
  storagePersisted: boolean | null;
  cvmfs: {
    initialized: boolean;
    mode: "not-initialized" | "online" | "cached-lagging" | "offline";
    repository: string;
    revision: number | null;
    rootCatalog: string | null;
    mirror: string | null;
    laggingMirrors: { mirror: string; revision: number }[];
  };
  caches: {
    cvmfsObjects: number;
    cvmfsBytes: number;
    cvmfsBudgetPreset: "auto" | "1g" | "4g" | "unlimited";
    archiveRangeEntries: number;
    mlCacheEntries: number;
    mlCacheBytes: number;
    mlCacheUnknownSizeEntries: number;
    pyodideCacheEntries: number;
    pyodideCacheBytes: number;
    pyodideCacheUnknownSizeEntries: number;
    assetCacheEntries: number;
    assetCacheBytes: number;
    opfsFiles: number;
    opfsBytes: number;
    usageBytes: number | null;
    quotaBytes: number | null;
  };
}

/** Strips credentials, paths, query strings, and fragments from a URL, leaving origin only. */
export function sanitizeMirrorOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function safeMirrorHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "unknown";
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || "unknown";
  } catch {
    return "unknown";
  }
}

export async function probeWebGpuMainThread(): Promise<WebGpuProbeResult> {
  const nav = (globalThis.navigator ?? undefined) as (Navigator & {
    gpu?: {
      requestAdapter: () => Promise<{ info?: { vendor?: string; architecture?: string; description?: string } } | null>;
    };
  }) | undefined;
  if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
    return { status: "unsupported" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const adapter = await Promise.race([
      nav.gpu.requestAdapter(),
      new Promise<"__timeout__">((resolve) => {
        timer = setTimeout(() => resolve("__timeout__"), 1500);
      }),
    ]);
    if (adapter === "__timeout__") return { status: "timeout" };
    if (!adapter) return { status: "unavailable" };
    const info = adapter.info;
    const parts = [info?.vendor, info?.architecture, info?.description].filter(Boolean);
    return { status: "available", detail: parts.length ? parts.join(" / ") : undefined };
  } catch (err) {
    return { status: "error", detail: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function buildSanitizedDiagnosticsReport(input: {
  view: DiagnosticsViewName;
  appVersion: string;
  crossOriginIsolated?: boolean;
  sharedArrayBuffer?: boolean;
  hardwareConcurrency?: number | null;
  webgpu: WebGpuProbeResult;
  cvmfs: DiagnosticsCvmfsInput;
  storage: DiagnosticsStorageInput;
}): SanitizedDiagnosticsReport {
  const coi = input.crossOriginIsolated ?? Boolean(globalThis.crossOriginIsolated);
  const sab = input.sharedArrayBuffer ?? (typeof SharedArrayBuffer === "function");
  const hw =
    input.hardwareConcurrency !== undefined
      ? input.hardwareConcurrency
      : (typeof globalThis.navigator?.hardwareConcurrency === "number"
          ? globalThis.navigator.hardwareConcurrency
          : null);

  return {
    view: input.view,
    appVersion: input.appVersion || "1.0.0",
    crossOriginIsolated: coi,
    sharedArrayBuffer: sab,
    hardwareConcurrency: hw,
    webgpuMainThread: input.webgpu.status,
    webgpuAdapterNote: "Worker WebGPU availability may differ from main thread.",
    opfsState: input.storage.opfsState,
    persistEnabled: input.storage.persistEnabled,
    storagePersisted: input.storage.storagePersisted ?? null,
    cvmfs: {
      initialized: input.cvmfs.initialized,
      mode: input.cvmfs.mode,
      repository: input.cvmfs.repository,
      revision: typeof input.cvmfs.revision === "number" ? input.cvmfs.revision : null,
      rootCatalog: typeof input.cvmfs.rootCatalog === "string" ? input.cvmfs.rootCatalog : null,
      mirror: sanitizeMirrorOrigin(input.cvmfs.mirror),
      laggingMirrors: (input.cvmfs.laggingMirrors ?? [])
        .map((m) => ({ mirror: sanitizeMirrorOrigin(m.mirror) ?? "invalid", revision: m.revision }))
        .filter((m) => m.mirror !== "invalid"),
    },
    caches: {
      cvmfsObjects: input.storage.cvmfsObjects,
      cvmfsBytes: input.storage.cvmfsBytes,
      cvmfsBudgetPreset: input.storage.cvmfsBudgetPreset,
      archiveRangeEntries: input.storage.archiveRangeEntries,
      mlCacheEntries: input.storage.mlCacheEntries,
      mlCacheBytes: input.storage.mlCacheBytes,
      mlCacheUnknownSizeEntries: input.storage.mlCacheUnknownSizeEntries,
      pyodideCacheEntries: input.storage.pyodideCacheEntries ?? 0,
      pyodideCacheBytes: input.storage.pyodideCacheBytes ?? 0,
      pyodideCacheUnknownSizeEntries: input.storage.pyodideCacheUnknownSizeEntries ?? 0,
      assetCacheEntries: input.storage.assetCacheEntries ?? 0,
      assetCacheBytes: input.storage.assetCacheBytes ?? 0,
      opfsFiles: input.storage.opfsFiles,
      opfsBytes: input.storage.opfsBytes,
      usageBytes: typeof input.storage.usageBytes === "number" ? input.storage.usageBytes : null,
      quotaBytes: typeof input.storage.quotaBytes === "number" ? input.storage.quotaBytes : null,
    },
  };
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDiagnosticsLines(report: SanitizedDiagnosticsReport, gpuDetail?: string): string[] {
  const cvmfsLine = !report.cvmfs.initialized
    ? "Not initialized (VM idle)"
    : report.cvmfs.mode === "offline"
      ? `Offline (cached r${report.cvmfs.revision ?? "?"})`
      : report.cvmfs.mode === "cached-lagging"
        ? `Cached r${report.cvmfs.revision ?? "?"} · lagging mirrors: ${report.cvmfs.laggingMirrors.map((m) => `${safeMirrorHost(m.mirror)} (r${m.revision})`).join(", ")}`
        : `Online r${report.cvmfs.revision ?? "?"} via ${safeMirrorHost(report.cvmfs.mirror)}`;

  const gpuLine = gpuDetail ? `${report.webgpuMainThread} (${gpuDetail})` : report.webgpuMainThread;
  const opfsLine =
    report.opfsState === "n/a"
      ? "OPFS /data: n/a (Full Desktop view)"
      : `OPFS /data: ${report.opfsState} · ${report.caches.opfsFiles} file(s) (${fmtBytes(report.caches.opfsBytes)})`;
  return [
    `View: ${report.view}`,
    `Isolation: COOP/COEP=${report.crossOriginIsolated ? "yes" : "no"} · SAB/WASM threads=${report.sharedArrayBuffer ? "yes" : "no"}`,
    `WebGPU (page): ${gpuLine} (worker may differ)`,
    `CPUs (browser): ${report.hardwareConcurrency ?? "unknown"}`,
    `CVMFS: ${cvmfsLine}`,
    opfsLine,
    `Caches: CVMFS ${fmtBytes(report.caches.cvmfsBytes)} · Pyodide ${fmtBytes(report.caches.pyodideCacheBytes)} (${report.caches.pyodideCacheEntries} entries) · ML ${fmtBytes(report.caches.mlCacheBytes)} (${report.caches.mlCacheEntries} entries) · Assets ${fmtBytes(report.caches.assetCacheBytes)} (${report.caches.assetCacheEntries})`,
  ];
}
