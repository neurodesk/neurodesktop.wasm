import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import { errorMessage, type BridgeOfflineReadinessReport, type NeurodeskBridge } from "./bridge.ts";

function renderReportBody(report: BridgeOfflineReadinessReport): Widget {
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
      body: renderReportBody(report),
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
