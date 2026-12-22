import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import {
  activateBrowserLocalChatModel,
  BROWSER_LOCAL_MODEL_DTYPES,
  BROWSER_LOCAL_MODEL_INFO,
  BROWSER_LOCAL_MODELS,
  formatLocalLlmStatusLabel,
  getActiveBrowserLocalModelId,
  getActiveLocalAiChatModelId,
  getLocalLlmStatus,
  getLocalModelMemoryWarning,
  hasLocalAiSettingsActivator,
  isLocalAiChatActive,
  setActiveBrowserLocalModelId,
  subscribeLocalAiSettingsChange,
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
      let hasWebGpu: boolean | undefined;
      const renderHwBadge = () => {
        const lastSt = getLocalLlmStatus();
        const tpsSuffix =
          typeof lastSt.tokensPerSec === "number" && Number.isFinite(lastSt.tokensPerSec) && lastSt.tokensPerSec > 0
            ? ` · speed: ${lastSt.tokensPerSec.toFixed(1)} tok/s`
            : "";
        if (hasWebGpu === undefined) {
          hwBadge.textContent = `Hardware acceleration: probing WebGPU / WASM…${tpsSuffix}`;
        } else if (hasWebGpu) {
          hwBadge.textContent = `Hardware acceleration: WebGPU available (q4f16) · WASM fallback (q4)${tpsSuffix}`;
        } else {
          hwBadge.textContent = `Hardware acceleration: WASM CPU (q4) · WebGPU unavailable${tpsSuffix}`;
        }
      };
      renderHwBadge();
      void probeWebGpuAvailable().then((hasGpu) => {
        hasWebGpu = hasGpu;
        renderHwBadge();
      });

      const activeChatStatusEl = document.createElement("div");
      activeChatStatusEl.dataset.testid = "jupyter-offline-local-ai-active-status";
      activeChatStatusEl.style.cssText = "margin-top:3px;font-size:11px;color:var(--jp-ui-font-color2);";
      const renderActiveChatStatus = (customNote?: string) => {
        if (customNote) {
          activeChatStatusEl.textContent = customNote;
          return;
        }
        const selectedModelShort = getActiveBrowserLocalModelId().split("/").pop() ?? getActiveBrowserLocalModelId();
        const verifiedActiveModel = getActiveLocalAiChatModelId();
        const verifiedShort = verifiedActiveModel
          ? verifiedActiveModel.split("/").pop() ?? verifiedActiveModel
          : selectedModelShort;
        if (!hasLocalAiSettingsActivator()) {
          activeChatStatusEl.textContent = `Jupyternaut AI chat provider: manual setup (selected local model: ${selectedModelShort})`;
        } else if (isLocalAiChatActive()) {
          activeChatStatusEl.textContent = `✓ Active Jupyternaut AI chat provider: Neurodesk Local (${verifiedShort}, zero egress)`;
        } else {
          activeChatStatusEl.textContent = `Jupyternaut AI chat provider: not yet set to Neurodesk Local — click "Activate in AI Chat" for 1-click zero-egress chat.`;
        }
      };
      renderActiveChatStatus();

      const liveStatusEl = document.createElement("div");
      liveStatusEl.dataset.testid = "jupyter-offline-local-ai-live-status";
      liveStatusEl.style.cssText = "display:none;margin-top:3px;font-size:11px;color:var(--jp-brand-color1);";
      const unsubLiveStatus = subscribeLocalLlmStatus((st) => {
        const label = formatLocalLlmStatusLabel(st);
        if (label) {
          liveStatusEl.style.display = "block";
          liveStatusEl.textContent = st.file ? `${label} (${st.file})` : label;
        } else {
          liveStatusEl.style.display = "none";
          liveStatusEl.textContent = "";
        }
        renderHwBadge();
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

      let modelSelectionLocked = false;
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
          useBtn.disabled = isActive || modelSelectionLocked;
          useBtn.style.cssText = isActive
            ? "font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--jp-brand-color1);background:var(--jp-brand-color1);color:#fff;font-weight:600;"
            : "font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
          useBtn.addEventListener("click", () => {
            if (modelSelectionLocked) return;
            setActiveBrowserLocalModelId(modelId);
            select.value = modelId;
            updateMemWarning();
            renderActiveChatStatus();
            syncActivateBtnLabel?.();
            renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
          });

          chip.append(pill, useBtn);
          modelList.append(chip);
        }
      };
      let syncActivateBtnLabel: (() => void) | undefined;
      renderModelBadges(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;";

      const activateBtn = document.createElement("button");
      activateBtn.type = "button";
      syncActivateBtnLabel = () => {
        const verifiedModel = getActiveLocalAiChatModelId();
        const isSelectedActive = isLocalAiChatActive() && (!verifiedModel || verifiedModel === select.value);
        activateBtn.textContent = isSelectedActive ? "Active in AI Chat ✓" : "Activate in AI Chat";
      };
      syncActivateBtnLabel();
      select.addEventListener("change", () => syncActivateBtnLabel?.());
      activateBtn.dataset.testid = "jupyter-offline-activate-local-ai";
      activateBtn.disabled = !hasLocalAiSettingsActivator();
      activateBtn.title = hasLocalAiSettingsActivator()
        ? "Configure and switch Jupyternaut AI Chat to Neurodesk Local (zero egress) in one click without modifying remote providers."
        : "Jupyternaut AI Chat settings are not loaded in this session.";
      activateBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-brand-color1);background:var(--jp-brand-color1);color:#fff;font-weight:600;cursor:pointer;";

      const preloadBtn = document.createElement("button");
      preloadBtn.type = "button";
      preloadBtn.textContent = "Preload / Warm Model";
      preloadBtn.dataset.testid = "jupyter-offline-preload-model";
      preloadBtn.title = "Warm up the selected local ONNX model on WebGPU/WASM now with live progress.";
      preloadBtn.style.cssText =
        "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";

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

      let preloadAbort: AbortController | null = null;
      const setButtonsDisabled = (disabled: boolean, keepPreloadForCancel = false) => {
        activateBtn.disabled = disabled || !hasLocalAiSettingsActivator();
        if (!keepPreloadForCancel) preloadBtn.disabled = disabled;
        cacheRuntimeBtn.disabled = disabled;
        cacheBtn.disabled = disabled;
        clearBtn.disabled = disabled;
      };

      const unsubSettingsChange = subscribeLocalAiSettingsChange(() => {
        if (body.isDisposed) return;
        renderActiveChatStatus();
        syncActivateBtnLabel?.();
        renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
      });

      body.disposed.connect(() => {
        unsubLiveStatus();
        unsubSettingsChange();
        preloadAbort?.abort();
        preloadAbort = null;
      });

      activateBtn.addEventListener("click", () => {
        const modelId = select.value || getActiveBrowserLocalModelId();
        const short = modelId.split("/").pop() ?? modelId;
        modelSelectionLocked = true;
        select.disabled = true;
        setButtonsDisabled(true);
        renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
        renderActiveChatStatus(`Activating Neurodesk Local (${short}) in Jupyternaut AI Chat…`);
        void activateBrowserLocalChatModel(modelId)
          .then((res) => {
            if (getActiveBrowserLocalModelId() === res.modelId) {
              select.value = res.modelId;
            }
            updateMemWarning();
            renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
            const fullyZeroEgress = !res.completerRemainsRemote && res.unswitchedChatCount === 0;
            activateBtn.textContent = fullyZeroEgress ? "Active in AI Chat ✓" : "Activate in AI Chat";
            const actionLabel =
              res.action === "created-and-activated" ? "Created & activated" : "Activated";
            if (!fullyZeroEgress) {
              const caveats: string[] = [];
              if (res.completerRemainsRemote) caveats.push("inline completions still use a separate remote provider");
              if (res.unswitchedChatCount > 0) {
                caveats.push(`${res.unswitchedChatCount} open chat(s) could not be verified as local`);
              }
              renderActiveChatStatus(
                `◐ ${actionLabel} Neurodesk Local (${short}) as default, but ${caveats.join(" and ")}.`,
              );
            } else {
              const scope = res.completerSwitched ? "chat & inline completions" : "Jupyternaut AI Chat";
              const switchedNote =
                res.switchedChatCount > 0 ? ` · switched ${res.switchedChatCount} open chat(s)` : "";
              renderActiveChatStatus(
                `✓ ${actionLabel} Neurodesk Local (${short}) in ${scope} (zero egress${switchedNote}; remote providers untouched).`,
              );
            }
          })
          .catch((err) => {
            syncActivateBtnLabel?.();
            renderActiveChatStatus(`Activation failed: ${errorMessage(err)}`);
          })
          .finally(() => {
            modelSelectionLocked = false;
            select.disabled = false;
            setButtonsDisabled(false);
            if (!body.isDisposed) {
              renderModelBadges?.(currentReport.localAiModelsCached ?? [], currentReport.localAiRuntimeCached === true);
            }
          });
      });

      preloadBtn.addEventListener("click", () => {
        if (preloadAbort) {
          preloadAbort.abort();
          return;
        }
        const modelId = select.value || getActiveBrowserLocalModelId();
        const short = modelId.split("/").pop() ?? modelId;
        const ctrl = new AbortController();
        preloadAbort = ctrl;
        preloadBtn.textContent = "Cancel Preload";
        setButtonsDisabled(true, true);
        detail.textContent = `Preloading & warming ${short}…`;
        void (async () => {
          const { preloadBrowserLocalModel } = await import("./ai-local-model.ts");
          const res = await preloadBrowserLocalModel(modelId, { signal: ctrl.signal });
          if (body.isDisposed) return;
          const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
          if (refreshed) {
            applyRefreshedReport(refreshed);
            cacheRuntimeBtn.textContent = refreshed.localAiRuntimeCached ? "Re-verify AI Runtime" : "Cache AI Runtime";
          }
          detail.textContent = `✓ ${res.modelId.split("/").pop()} warm & ready (${res.device.toUpperCase()})`;
        })()
          .catch((err) => {
            if (body.isDisposed) return;
            if (err instanceof Error && err.name === "AbortError") {
              detail.textContent = `Preload of ${short} cancelled.`;
            } else {
              detail.textContent = `Preload failed: ${errorMessage(err)}`;
            }
          })
          .finally(() => {
            if (preloadAbort === ctrl) preloadAbort = null;
            preloadBtn.textContent = "Preload / Warm Model";
            setButtonsDisabled(false);
          });
      });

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
            try {
              const { resetBrowserLocalModelCache } = await import("./ai-local-model.ts");
              await resetBrowserLocalModelCache();
            } catch {
              // Best-effort in-memory pipeline release; preload also verifies CacheStorage.
            }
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

      actions.append(select, activateBtn, preloadBtn, cacheBtn);
      if (bridge.cacheLocalAiRuntime) actions.append(cacheRuntimeBtn);
      actions.append(clearBtn);
      row.append(hwBadge, activeChatStatusEl, liveStatusEl, memWarnEl, modelList, actions);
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
