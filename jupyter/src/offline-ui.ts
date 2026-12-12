import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import {
  BROWSER_LOCAL_MODEL_DTYPES,
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  getActiveBrowserLocalModelId,
  getLocalLlmStatus,
  getLocalModelMemoryWarning,
  setActiveBrowserLocalModelId,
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
  let renderModelBadges: ((cachedIds: readonly string[], runtimeCached?: boolean) => void) | undefined;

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
    renderModelBadges?.(nextReport.localAiModelsCached ?? [], nextReport.localAiRuntimeCached === true);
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
      const lastSt = getLocalLlmStatus();
      const tpsSuffix =
        typeof lastSt.tokensPerSec === "number" && lastSt.tokensPerSec > 0
          ? ` · last speed: ${lastSt.tokensPerSec.toFixed(1)} tok/s`
          : "";
      void probeWebGpuAvailable().then((hasGpu) => {
        hwBadge.textContent = hasGpu
          ? `Hardware acceleration: WebGPU available (q4f16) · WASM fallback (q4)${tpsSuffix}`
          : `Hardware acceleration: WASM CPU (q4) · WebGPU unavailable${tpsSuffix}`;
      });

      const memWarnEl = document.createElement("div");
      memWarnEl.dataset.testid = "jupyter-offline-local-ai-mem-warn";
      memWarnEl.style.cssText = "display:none;margin-top:3px;font-size:11px;color:#d97706;";

      const modelList = document.createElement("div");
      modelList.dataset.testid = "jupyter-offline-local-ai-models";
      modelList.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:5px;";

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
      select.value = getActiveBrowserLocalModelId();

      const updateMemWarning = () => {
        const warn = getLocalModelMemoryWarning(select.value || getActiveBrowserLocalModelId());
        memWarnEl.textContent = warn ?? "";
        memWarnEl.style.display = warn ? "block" : "none";
      };
      select.addEventListener("change", updateMemWarning);
      updateMemWarning();

      renderModelBadges = (cachedIds: readonly string[], runtimeCached = false) => {
        const cachedSet = new Set(cachedIds);
        const activeId = getActiveBrowserLocalModelId();
        modelList.replaceChildren();
        for (const modelId of BROWSER_LOCAL_MODELS) {
          const isCached = cachedSet.has(modelId);
          const isOfflineReady = isCached && runtimeCached;
          const isActive = modelId === activeId;
          const short = modelId.split("/").pop() ?? modelId;
          const ctxK = Math.round((BROWSER_LOCAL_MODEL_INFO[modelId]?.contextWindow ?? 4096) / 1024);
          const dtypes = BROWSER_LOCAL_MODEL_DTYPES[modelId];

          const chip = document.createElement("span");
          chip.style.cssText = "display:inline-flex;align-items:center;gap:4px;";

          const pill = document.createElement("span");
          pill.dataset.testid = `jupyter-offline-model-${short}`;
          pill.dataset.cached = String(isCached);
          pill.dataset.offlineReady = String(isOfflineReady);
          pill.dataset.active = String(isActive);
          pill.title = `${modelId} (${ctxK}K ctx · WebGPU ${dtypes?.webgpu ?? "q4f16"} / WASM ${dtypes?.wasm ?? "q4"} · ${
            isOfflineReady
              ? "Offline ready: ONNX weights + Transformers.js/ORT runtime verified"
              : isCached
                ? "ONNX weights cached; click Cache AI Runtime for air-gapped offline inference"
                : "weights not cached"
          })`;
          pill.style.cssText = isOfflineReady
            ? "font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid #2e7d32;color:#2e7d32;background:rgba(46,125,50,0.08);"
            : isCached
              ? "font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid #d97706;color:#d97706;background:rgba(217,119,6,0.08);"
              : "font-size:10px;padding:1px 6px;border-radius:999px;border:1px solid var(--jp-border-color2);color:var(--jp-ui-font-color2);";
          const suffix = isOfflineReady ? " · offline ready" : isCached ? " · weights only" : "";
          pill.textContent = `${isOfflineReady ? "✓" : isCached ? "◐" : "○"} ${short} (${ctxK}K${suffix})`;

          const useBtn = document.createElement("button");
          useBtn.type = "button";
          useBtn.dataset.testid = `jupyter-offline-use-${short}`;
          useBtn.textContent = isActive ? "Active" : "Use";
          useBtn.disabled = isActive;
          useBtn.style.cssText = isActive
            ? "font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--jp-brand-color1);background:var(--jp-brand-color1);color:#fff;font-weight:600;"
            : "font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
          useBtn.addEventListener("click", () => {
            setActiveBrowserLocalModelId(modelId);
            select.value = modelId;
            updateMemWarning();
            renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
          });

          chip.append(pill, useBtn);
          modelList.append(chip);
        }
      };
      renderModelBadges(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;";

      const cacheRuntimeBtn = document.createElement("button");
      cacheRuntimeBtn.type = "button";
      cacheRuntimeBtn.textContent = currentReport.localAiRuntimeCached ? "Re-verify AI Runtime" : "Cache AI Runtime";
      cacheRuntimeBtn.dataset.testid = "jupyter-offline-cache-ai-runtime";
      cacheRuntimeBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";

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

      const setButtonsDisabled = (disabled: boolean) => {
        cacheRuntimeBtn.disabled = disabled;
        cacheBtn.disabled = disabled;
        clearBtn.disabled = disabled;
      };

      cacheRuntimeBtn.addEventListener("click", () => {
        if (!bridge.cacheLocalAiRuntime) return;
        setButtonsDisabled(true);
        detail.textContent = "Caching Local AI runtime (Transformers.js + ONNX Runtime Web)…";
        void bridge.cacheLocalAiRuntime((done, total, fileName) => {
          detail.textContent = `Caching Local AI runtime (${done}/${total}${fileName ? `: ${fileName}` : ""})…`;
        })
          .then((res) => {
            applyRefreshedReport(res.report);
            cacheRuntimeBtn.textContent = res.report.localAiRuntimeCached ? "Re-verify AI Runtime" : "Cache AI Runtime";
          })
          .catch((err) => {
            detail.textContent = `Runtime cache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            setButtonsDisabled(false);
          });
      });

      cacheBtn.addEventListener("click", () => {
        const modelId = select.value || getActiveBrowserLocalModelId();
        const short = modelId.split("/").pop() ?? modelId;
        setButtonsDisabled(true);
        detail.textContent = `Downloading & caching ${short}…`;
        const unsub = subscribeLocalLlmStatus((st) => {
          if (st.phase === "loading" && st.modelId === modelId) {
            const pct = typeof st.progress === "number" ? ` ${st.progress}%` : "";
            detail.textContent = `Caching ${short}${pct}${st.file ? ` (${st.file})` : ""}…`;
          }
        });
        void (async () => {
          if (!currentReport.localAiRuntimeCached && bridge.cacheLocalAiRuntime) {
            detail.textContent = "Caching Local AI runtime first…";
            await bridge.cacheLocalAiRuntime((done, total, fileName) => {
              detail.textContent = `Caching Local AI runtime (${done}/${total}${fileName ? `: ${fileName}` : ""})…`;
            });
          }
          const { preloadBrowserLocalModel } = await import("./ai-local-model.ts");
          const res = await preloadBrowserLocalModel(modelId);
          const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
          if (refreshed) {
            applyRefreshedReport(refreshed);
            cacheRuntimeBtn.textContent = refreshed.localAiRuntimeCached ? "Re-verify AI Runtime" : "Cache AI Runtime";
          } else {
            detail.textContent = `${res.modelId.split("/").pop()} cached (${res.device.toUpperCase()})`;
          }
        })()
          .catch((err) => {
            detail.textContent = `Cache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            unsub();
            setButtonsDisabled(false);
          });
      });

      clearBtn.addEventListener("click", () => {
        setButtonsDisabled(true);
        const doClear = bridge.clearLocalAiCache ? bridge.clearLocalAiCache() : bridge.clearMlCache();
        void doClear
          .then(async () => {
            const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
            if (refreshed) {
              applyRefreshedReport(refreshed);
            } else {
              detail.textContent = "Local AI cache cleared.";
              renderModelBadges?.([], false);
            }
            cacheRuntimeBtn.textContent = "Cache AI Runtime";
          })
          .catch((err) => {
            detail.textContent = `Clear failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            setButtonsDisabled(false);
          });
      });

      actions.append(select, cacheBtn);
      if (bridge.cacheLocalAiRuntime) actions.append(cacheRuntimeBtn);
      actions.append(clearBtn);
      row.append(hwBadge, memWarnEl, modelList, actions);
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
