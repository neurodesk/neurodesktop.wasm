import { errorMessage, getBridge, type BridgeDiagnostics } from "./bridge";

const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";

interface WebGpuProbeResult {
  status: "available" | "unavailable" | "unsupported" | "timeout" | "error";
  detail?: string;
}

async function probeWebGpu(): Promise<WebGpuProbeResult> {
  const nav = navigator as Navigator & {
    gpu?: {
      requestAdapter: () => Promise<{ info?: { vendor?: string; architecture?: string; description?: string } } | null>;
    };
  };
  if (!nav.gpu || typeof nav.gpu.requestAdapter !== "function") {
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
    return { status: "error", detail: errorMessage(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Builds a path-free, observational JSON diagnostics payload safe to copy into bug reports.
 */
export function buildSanitizedDiagnosticsReport(
  diag: BridgeDiagnostics,
  gpu: WebGpuProbeResult,
): Record<string, unknown> {
  return {
    appVersion: diag.appVersion,
    crossOriginIsolated: diag.crossOriginIsolated,
    sharedArrayBuffer: diag.sharedArrayBuffer,
    hardwareConcurrency: diag.hardwareConcurrency ?? null,
    webgpuMainThread: gpu.status,
    webgpuAdapterNote: "Worker WebGPU availability may differ from main thread.",
    opfsState: diag.opfsState,
    persistEnabled: diag.persistEnabled,
    storagePersisted: diag.storagePersisted ?? null,
    cvmfs: {
      initialized: diag.cvmfs.initialized,
      mode: diag.cvmfs.mode,
      repository: diag.cvmfs.repository,
      revision: diag.cvmfs.revision ?? null,
      rootCatalog: diag.cvmfs.rootCatalog ?? null,
      mirror: diag.cvmfs.mirror ?? null,
      laggingMirrors: diag.cvmfs.laggingMirrors,
    },
    caches: {
      cvmfsObjects: diag.storage.cvmfsObjects,
      cvmfsBytes: diag.storage.cvmfsBytes,
      cvmfsBudgetPreset: diag.storage.cvmfsBudgetPreset,
      archiveRangeEntries: diag.storage.archiveRangeEntries,
      mlCacheEntries: diag.storage.mlCacheEntries,
      mlCacheBytes: diag.storage.mlCacheBytes,
      mlCacheUnknownSizeEntries: diag.storage.mlCacheUnknownSizeEntries,
      opfsFiles: diag.storage.opfsFiles,
      opfsBytes: diag.storage.opfsBytes,
      usageBytes: diag.storage.usageBytes ?? null,
      quotaBytes: diag.storage.quotaBytes ?? null,
    },
  };
}

/**
 * Creates a lazy, observational System Diagnostics `<details>` section.
 * Opening or refreshing NEVER boots the Linux VM or acquires an OPFS writer lock.
 */
export function createDiagnosticsSection(): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "nd-diagnostics-details";
  details.style.cssText =
    "border:1px solid var(--jp-border-color2);border-radius:5px;padding:6px 8px;background:var(--jp-layout-color0);font-size:11px;";

  const summary = document.createElement("summary");
  summary.style.cssText = "cursor:pointer;font-weight:600;";
  summary.textContent = "System Diagnostics";

  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:6px;padding-top:6px;";

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:5px;flex-wrap:wrap;align-items:center;";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.textContent = "Refresh";
  refreshBtn.style.cssText = BTN_CSS;

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Copy JSON";
  copyBtn.title = "Copy path-free diagnostics JSON for bug reports";
  copyBtn.style.cssText = BTN_CSS;
  copyBtn.disabled = true;

  const copyNote = document.createElement("span");
  copyNote.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";

  actions.append(refreshBtn, copyBtn, copyNote);

  const output = document.createElement("pre");
  output.className = "nd-diagnostics-output";
  output.style.cssText =
    "margin:0;white-space:pre-wrap;font-family:var(--jp-code-font-family);font-size:10.5px;line-height:1.4;color:var(--jp-ui-font-color2);";
  output.textContent = "Open to inspect runtime diagnostics (read-only).";

  body.append(actions, output);
  details.append(summary, body);

  let latestReport: Record<string, unknown> | undefined;
  let reqSeq = 0;

  const refresh = async () => {
    const seq = ++reqSeq;
    refreshBtn.disabled = true;
    copyNote.textContent = "";
    output.textContent = "Collecting diagnostics…";
    try {
      const [diag, gpu] = await Promise.all([getBridge().diagnostics(), probeWebGpu()]);
      if (seq !== reqSeq) return;
      latestReport = buildSanitizedDiagnosticsReport(diag, gpu);
      copyBtn.disabled = false;

      const safeHost = (rawUrl: string): string => {
        try {
          return new URL(rawUrl).hostname || rawUrl;
        } catch {
          return rawUrl;
        }
      };
      const cvmfsLine = !diag.cvmfs.initialized
        ? "Not initialized (VM idle)"
        : diag.cvmfs.mode === "offline"
          ? `Offline (cached r${diag.cvmfs.revision ?? "?"})`
          : diag.cvmfs.mode === "cached-lagging"
            ? `Cached r${diag.cvmfs.revision ?? "?"} · lagging mirrors: ${diag.cvmfs.laggingMirrors.map((m) => `${safeHost(m.mirror)} (r${m.revision})`).join(", ")}`
            : `Online r${diag.cvmfs.revision ?? "?"} via ${diag.cvmfs.mirror ? safeHost(diag.cvmfs.mirror) : "unknown"}`;

      const gpuLine = gpu.detail ? `${gpu.status} (${gpu.detail})` : gpu.status;
      const lines = [
        `Isolation: COOP/COEP=${diag.crossOriginIsolated ? "yes" : "no"} · SAB/WASM threads=${diag.sharedArrayBuffer ? "yes" : "no"}`,
        `WebGPU (page): ${gpuLine} (worker may differ)`,
        `CPUs (browser): ${diag.hardwareConcurrency ?? "unknown"}`,
        `CVMFS: ${cvmfsLine}`,
        `OPFS /data: ${diag.opfsState} · ${diag.storage.opfsFiles} file(s) (${formatBytes(diag.storage.opfsBytes)})`,
        `Caches: CVMFS ${formatBytes(diag.storage.cvmfsBytes)} · ML ${formatBytes(diag.storage.mlCacheBytes)} (${diag.storage.mlCacheEntries} entries)`,
      ];
      output.textContent = lines.join("\n");
    } catch (err) {
      if (seq !== reqSeq) return;
      output.textContent = `Diagnostics unavailable: ${errorMessage(err)}`;
    } finally {
      if (seq === reqSeq) refreshBtn.disabled = false;
    }
  };

  refreshBtn.addEventListener("click", () => void refresh());
  copyBtn.addEventListener("click", async () => {
    if (!latestReport) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(latestReport, null, 2));
      copyNote.textContent = "Copied ✓";
    } catch {
      copyNote.textContent = "Clipboard denied";
    }
  });
  details.addEventListener("toggle", () => {
    if (details.open) void refresh();
  });

  return details;
}
