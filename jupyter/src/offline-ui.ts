import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import { BROWSER_LOCAL_MODELS } from "./ai-local-constants.ts";
import { errorMessage, type BridgeOfflineReadinessReport, type NeurodeskBridge } from "./bridge.ts";

function renderReportBody(
  report: BridgeOfflineReadinessReport,
  bridge: NeurodeskBridge,
): Widget {
  const body = new Widget();
  body.node.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:440px;font-size:12px;";

  const header = document.createElement("div");
  header.style.cssText = "font-weight:600;font-size:13px;";
  header.textContent = `Overall status: ${report.overall.toUpperCase()} (${report.online ? "Online" : "Offline"}${report.storagePersisted ? " · Persistent storage granted" : ""})`;
  body.node.append(header);

  const list = document.createElement("div");
  list.style.cssText = "display:flex;flex-direction:column;gap:6px;";
  for (const check of report.checks) {
    const row = document.createElement("div");
    row.dataset.testid = `jupyter-offline-${check.id}`;
    row.style.cssText =
      "padding:6px 8px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color2);";
    const badge = check.status === "ready" ? "✓" : check.status === "partial" ? "◐" : "○";
    const title = document.createElement("div");
    title.style.fontWeight = "600";
    title.textContent = `${badge} ${check.label} (${check.status.toUpperCase()})`;
    const detail = document.createElement("div");
    detail.style.cssText = "margin-top:2px;color:var(--jp-ui-font-color2);";
    detail.textContent = check.detail;
    row.append(title, detail);

    if (check.id === "local-ai") {
      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:6px;flex-wrap:wrap;";
      const select = document.createElement("select");
      select.setAttribute("aria-label", "Local AI model to cache");
      select.dataset.testid = "jupyter-offline-local-ai-model";
      select.style.cssText = "font-size:11px;padding:2px 6px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);";
      for (const m of BROWSER_LOCAL_MODELS) {
        const opt = document.createElement("option");
        opt.value = m;
        opt.textContent = m.split("/").pop() ?? m;
        select.append(opt);
      }
      const cacheBtn = document.createElement("button");
      cacheBtn.type = "button";
      cacheBtn.textContent = "Cache Local AI";
      cacheBtn.dataset.testid = "jupyter-offline-cache-local-ai";
      cacheBtn.style.cssText = "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.textContent = "Clear AI Cache";
      clearBtn.dataset.testid = "jupyter-offline-clear-local-ai";
      clearBtn.style.cssText = "font-size:11px;padding:2px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
      cacheBtn.addEventListener("click", () => {
        const modelId = select.value || BROWSER_LOCAL_MODELS[0];
        cacheBtn.disabled = true;
        clearBtn.disabled = true;
        detail.textContent = `Downloading & caching ${modelId.split("/").pop()}…`;
        void import("./ai-local-model.ts")
          .then(({ preloadBrowserLocalModel }) => preloadBrowserLocalModel(modelId))
          .then(async (res) => {
            const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
            const next = refreshed?.checks.find((c) => c.id === "local-ai");
            detail.textContent = next?.detail ?? `${res.modelId.split("/").pop()} cached (${res.device.toUpperCase()})`;
          })
          .catch((err) => {
            detail.textContent = `Cache failed: ${errorMessage(err)}`;
          })
          .finally(() => {
            cacheBtn.disabled = false;
            clearBtn.disabled = false;
          });
      });
      clearBtn.addEventListener("click", () => {
        cacheBtn.disabled = true;
        clearBtn.disabled = true;
        const doClear = bridge.clearLocalAiCache
          ? bridge.clearLocalAiCache()
          : bridge.clearMlCache();
        void doClear
          .then(async () => {
            const refreshed = bridge.offlineReadiness ? await bridge.offlineReadiness() : undefined;
            const next = refreshed?.checks.find((c) => c.id === "local-ai");
            detail.textContent = next?.detail ?? "Local AI cache cleared.";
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
      row.append(actions);
    }

    list.append(row);
  }
  body.node.append(list);

  const tip = document.createElement("div");
  tip.style.cssText = "color:var(--jp-ui-font-color2);font-size:11px;";
  tip.textContent =
    "Preparing the offline workshop non-destructively installs all 12 built-in tutorials into /data and requests persistent browser storage.";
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
