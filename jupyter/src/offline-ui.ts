import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import {
  BROWSER_LOCAL_MODEL_DTYPES,
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  subscribeLocalLlmStatus,
} from "./ai-local-constants.ts";
import {
  errorMessage,
  type BridgeOfflineReadinessCheck,
  type BridgeOfflineReadinessReport,
  type NeurodeskBridge,
} from "./bridge.ts";

function statusBadgeIcon(status: BridgeOfflineReadinessCheck["status"]): string {
  return status === "ready" ? "✓" : status === "partial" ? "◐" : "○";
}

function formatOverallHeader(report: BridgeOfflineReadinessReport): string {
  return `Overall status: ${report.overall.toUpperCase()} (${report.online ? "Online" : "Offline"}${report.storagePersisted ? " · Persistent storage granted" : ""})`;
}

async function probeWebGpuAvailable(): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
    const gpu = (navigator as unknown as { gpu?: { requestAdapter?: () => Promise<unknown | null> } }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== "function") return false;
    return Boolean(await gpu.requestAdapter());
  } catch {
    return false;
  }
}

function renderReportBody(
  initialReport: BridgeOfflineReadinessReport,
  bridge: NeurodeskBridge,
): Widget {
  let currentReport = initialReport;
  const body = new Widget();
  body.node.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:460px;font-size:12px;";

  const header = document.createElement("div");
  header.dataset.testid = "jupyter-offline-overall";
  header.style.cssText = "font-weight:600;font-size:13px;";
  header.textContent = formatOverallHeader(currentReport);
  body.node.append(header);

  const rowRefs = new Map<
    BridgeOfflineReadinessCheck["id"],
    { title: HTMLDivElement; detail: HTMLDivElement }
  >();
  let renderModelBadges: ((cachedIds: readonly string[]) => void) | undefined;

  const applyRefreshedReport = (nextReport: BridgeOfflineReadinessReport) => {
    currentReport = nextReport;
    header.textContent = formatOverallHeader(nextReport);
    for (const c of nextReport.checks) {
      const ref = rowRefs.get(c.id);
      if (ref) {
        ref.title.textContent = `${statusBadgeIcon(c.status)} ${c.label} (${c.status.toUpperCase()})`;
        ref.detail.textContent = c.detail;
      }
    }
    renderModelBadges?.(nextReport.localAiModelsCached ?? []);
  };

  const list = document.createElement("div");
  list.style.cssText = "display:flex;flex-direction:column;gap:6px;";
  for (const check of currentReport.checks) {
    const row = document.createElement("div");
    row.dataset.testid = `jupyter-offline-${check.id}`;
    row.style.cssText =
      "padding:6px 8px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color2);";
    const title = document.createElement("div");
    title.style.fontWeight = "600";
    title.textContent = `${statusBadgeIcon(check.status)} ${check.label} (${check.status.toUpperCase()})`;
    const detail = document.createElement("div");
    detail.style.cssText = "margin-top:2px;color:var(--jp-ui-font-color2);";
    detail.textContent = check.detail;
    rowRefs.set(check.id, { title, detail });
    row.append(title, detail);

    if (check.id === "app-shell" && bridge.cacheJupyterShell) {
      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;";
      const cacheShellBtn = document.createElement("button");
      cacheShellBtn.type = "button";
      cacheShellBtn.textContent = "Cache JupyterLite Shell";
      cacheShellBtn.dataset.testid = "jupyter-offline-cache-shell";
      cacheShellBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
      const clearShellBtn = document.createElement("button");
      clearShellBtn.type = "button";
      clearShellBtn.textContent = "Clear Shell Cache";
      clearShellBtn.dataset.testid = "jupyter-offline-clear-shell";
      clearShellBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";

      cacheShellBtn.addEventListener("click", () => {
        cacheShellBtn.disabled = true;
        clearShellBtn.disabled = true;
        detail.textContent = "Precaching JupyterLite shell assets for air-gapped offline boot…";
        void bridge.cacheJupyterShell!((done, total) => {
          detail.textContent = `Precaching JupyterLite shell (${done}/${total} files)…`;
        })
          .then((res) => {
            applyRefreshedReport(res.report);
          })
          .catch((err) => {
            detail.textContent = `Shell precache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            cacheShellBtn.disabled = false;
            clearShellBtn.disabled = false;
          });
      });

      clearShellBtn.addEventListener("click", () => {
        if (!bridge.clearJupyterShellCache) return;
        cacheShellBtn.disabled = true;
        clearShellBtn.disabled = true;
        void bridge.clearJupyterShellCache()
          .then((res) => {
            applyRefreshedReport(res.report);
          })
          .catch((err) => {
            detail.textContent = `Clear shell cache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            cacheShellBtn.disabled = false;
            clearShellBtn.disabled = false;
          });
      });

      actions.append(cacheShellBtn);
      if (bridge.clearJupyterShellCache) actions.append(clearShellBtn);
      row.append(actions);
    }

    if (check.id === "local-ai") {
      const hwBadge = document.createElement("div");
      hwBadge.dataset.testid = "jupyter-offline-local-ai-hw";
      hwBadge.style.cssText = "margin-top:4px;font-size:11px;color:var(--jp-ui-font-color2);";
      hwBadge.textContent = "Hardware acceleration: probing WebGPU / WASM…";
      void probeWebGpuAvailable().then((hasGpu) => {
        hwBadge.textContent = hasGpu
          ? "Hardware acceleration: WebGPU available (q4f16) · WASM fallback (q4)"
          : "Hardware acceleration: WASM CPU (q4) · WebGPU unavailable";
      });

      const modelList = document.createElement("div");
      modelList.dataset.testid = "jupyter-offline-local-ai-models";
      modelList.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;";
      renderModelBadges = (cachedIds: readonly string[]) => {
        const cachedSet = new Set(cachedIds);
        modelList.replaceChildren();
        for (const modelId of BROWSER_LOCAL_MODELS) {
          const isCached = cachedSet.has(modelId);
          const short = modelId.split("/").pop() ?? modelId;
          const ctxK = Math.round((BROWSER_LOCAL_MODEL_INFO[modelId]?.contextWindow ?? 4096) / 1024);
          const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId];
          const pill = document.createElement("span");
          pill.dataset.testid = `jupyter-offline-model-${short}`;
          pill.dataset.cached = String(isCached);
          pill.title = `${modelId} (${ctxK}K ctx · WebGPU ${dtypes?.webgpu ?? "q4f16"} / WASM ${dtypes?.wasm ?? "q4"} · ${isCached ? "ONNX weights cached; Transformers.js/ORT runtime loads on demand" : "weights not cached"})`;
          pill.style.cssText = isCached
            ? "font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid #2e7d32;color:#2e7d32;background:rgba(46,125,50,0.08);"
            : "font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid var(--jp-border-color2);color:var(--jp-ui-font-color2);";
          pill.textContent = `${isCached ? "✓" : "○"} ${short} (${ctxK}K${isCached ? " · weights" : ""})`;
          modelList.append(pill);
        }
      };
      renderModelBadges(currentReport.localAiModelsCached ?? []);

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;";
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Local AI model to cache");
      select.dataset.testid = "jupyter-offline-local-ai-model";
      select.style.cssText =
        "font-size:11px;padding:2px 6px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);";
      for (const m of BROWSER_LOCAL_MODELS) {
        const opt = document.createElement("option");
        opt.value = m;
        const short = m.split("/").pop() ?? m;
        const ctxK = Math.round((BROWSER_LOCAL_MODEL_INFO[m]?.contextWindow ?? 4096) / 1024);
        opt.textContent = `${short} (${ctxK}K ctx)`;
        select.append(opt);
      }
      const cacheBtn = document.createElement("button");
      cacheBtn.type = "button";
      cacheBtn.textContent = "Cache Selected Model";
      cacheBtn.dataset.testid = "jupyter-offline-cache-local-ai";
      cacheBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.textContent = "Clear AI Cache";
      clearBtn.dataset.testid = "jupyter-offline-clear-local-ai";
      clearBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";

      cacheBtn.addEventListener("click", () => {
        const modelId = select.value || BROWSER_LOCAL_MODELS[0];
        const short = modelId.split("/").pop() ?? modelId;
        cacheBtn.disabled = true;
        clearBtn.disabled = true;
        detail.textContent = `Downloading & caching ${short}…`;
        const unsub = subscribeLocalLlmStatus((st) => {
          if (st.phase === "loading" && st.modelId === modelId) {
            const pct = typeof st.progress === "number" ? ` ${st.progress}%` : "";
            detail.textContent = `Caching ${short}${pct}${st.file ? ` (${st.file})` : ""}…`;
          }
        });
        void import("./ai-local-model.ts")
          .then(({ preloadBrowserLocalModel }) => preloadBrowserLocalModel(modelId))
          .then(async (res) => {
            const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
            if (refreshed) {
              applyRefreshedReport(refreshed);
            } else {
              detail.textContent = `${res.modelId.split("/").pop()} cached (${res.device.toUpperCase()})`;
            }
          })
          .catch((err) => {
            detail.textContent = `Cache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            unsub();
            cacheBtn.disabled = false;
            clearBtn.disabled = false;
          });
      });

      clearBtn.addEventListener("click", () => {
        cacheBtn.disabled = true;
        clearBtn.disabled = true;
        const doClear = bridge.clearLocalAiCache ? bridge.clearLocalAiCache() : bridge.clearMlCache();
        void doClear
          .then(async () => {
            const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
            if (refreshed) {
              applyRefreshedReport(refreshed);
            } else {
              detail.textContent = "Local AI cache cleared.";
              renderModelBadges?.([]);
            }
          })
          .catch((err) => {
            detail.textContent = `Clear failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            cacheBtn.disabled = false;
            clearBtn.disabled = false;
          });
      });

      actions.append(select, cacheBtn, clearBtn);
      row.append(hwBadge, modelList, actions);
    }

    list.append(row);
  }
  body.node.append(list);

  const tip = document.createElement("div");
  tip.style.cssText = "color:var(--jp-ui-font-color2);font-size:11px;";
  tip.textContent =
    "Preparing the offline workshop non-destructively installs all 12 built-in tutorials into /data and requests persistent browser storage. Click Cache JupyterLite Shell above for 100% air-gapped reloads.";
  body.node.append(tip);
  return body;
}

export async function runOfflineReadinessDialog(
  bridge: NeurodeskBridge,
  refreshBrowser: () => Promise<void>,
): Promise<void> {
  if (!bridge.offlineReadiness || !bridge.prepareOfflineWorkspace) {
    await showErrorMessage("Offline readiness unavailable", "Host bridge does not expose offline readiness.");
    return;
  }
  try {
    const report = await bridge.offlineReadiness();
    const reply = await showDialog({
      title: "Offline / Air-Gapped Workshop Readiness",
      body: renderReportBody(report, bridge),
      buttons: [
        Dialog.cancelButton({ label: "Close" }),
        Dialog.okButton({ label: "Prepare Offline Workshop" }),
      ],
    });
    if (!reply.button.accept) return;

    const prepared = await bridge.prepareOfflineWorkspace();
    await refreshBrowser();
    await showDialog({
      title: "Offline Workshop Prepared",
      body: `Installed ${prepared.installedPaths.length} tutorial(s)${prepared.skippedCount ? `, preserved ${prepared.skippedCount} existing` : ""}${prepared.storagePersisted ? " · persistent storage granted" : ""}. Overall status: ${prepared.report.overall.toUpperCase()}.`,
      buttons: [Dialog.okButton({ label: "Done" })],
    });
  } catch (err) {
    await showErrorMessage("Offline readiness failed", errorMessage(err));
  }
}
