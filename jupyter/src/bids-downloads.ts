import type { JupyterFrontEnd } from "@jupyterlab/application";
import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import {
  errorMessage,
  getBridge,
  type BridgeBidsSubsetPlan,
  type BridgeConnectorProgress,
} from "./bridge.ts";
import { BTN_CSS, formatBytes } from "./bids-ui.ts";
import { CMD_OPEN_QC_GALLERY } from "./command-ids.ts";

export interface BidsDownloadContext {
  app: JupyterFrontEnd;
  statusEl: HTMLElement;
  cancelDlBtn: HTMLButtonElement;
  setActiveCancel: (cancel: (() => void) | undefined) => void;
  inspectLocalRoot: (destRoot: string) => Promise<void>;
}

export async function runSingleBidsDownload(
  ctx: BidsDownloadContext,
  dest: string,
  size: number,
  openInNiivue: boolean,
  btn: HTMLButtonElement,
  doDownload: (
    onProgress: (p: BridgeConnectorProgress) => void,
    registerCancel: (cancel: () => void) => void,
  ) => Promise<string>,
): Promise<void> {
  const bridge = getBridge();
  let alreadyExists = false;
  try {
    await bridge.stat(dest);
    alreadyExists = true;
  } catch {}

  if (alreadyExists) {
    if (openInNiivue) {
      await ctx.app.commands.execute("docmanager:open", { path: dest, factory: "NiiVue" });
      ctx.statusEl.textContent = `Opened existing /data/${dest}`;
      return;
    }
    const confirm = await showDialog({
      title: "Overwrite Existing File?",
      body: `/data/${dest} already exists. Re-download and replace it?`,
      buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Overwrite" })],
    });
    if (!confirm.button.accept) return;
  }

  if (size > 100 * 1024 * 1024) {
    const confirm = await showDialog({
      title: "Large File Download",
      body: `${dest} is ${formatBytes(size)}. Download it into /data?`,
      buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Download" })],
    });
    if (!confirm.button.accept) return;
  }

  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "…";
  ctx.cancelDlBtn.hidden = false;
  ctx.statusEl.textContent = `Downloading ${dest}…`;
  try {
    const wsPath = await doDownload(
      (p) => {
        ctx.statusEl.textContent = p.total > 0
          ? `Downloading ${dest}: ${formatBytes(p.loaded)} / ${formatBytes(p.total)}`
          : `Downloading ${dest}: ${formatBytes(p.loaded)}`;
      },
      (cancel) => {
        ctx.setActiveCancel(cancel);
      },
    );
    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
    ctx.statusEl.textContent = `Saved to /data/${wsPath}`;
    if (openInNiivue) {
      await ctx.app.commands.execute("docmanager:open", { path: wsPath, factory: "NiiVue" });
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      ctx.statusEl.textContent = `Cancelled download of ${dest}.`;
    } else {
      ctx.statusEl.textContent = `Download failed: ${errorMessage(err)}`;
      void showErrorMessage("Download Failed", errorMessage(err));
    }
  } finally {
    ctx.setActiveCancel(undefined);
    ctx.cancelDlBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = prev;
  }
}

export function renderPostSubsetActionBar(
  ctx: BidsDownloadContext,
  container: HTMLElement,
  destRoot: string,
): void {
  container.replaceChildren();
  container.style.display = "flex";

  const inspectBtn = document.createElement("button");
  inspectBtn.type = "button";
  inspectBtn.textContent = "Inspect BIDS";
  inspectBtn.style.cssText = BTN_CSS;
  inspectBtn.addEventListener("click", () => {
    void ctx.inspectLocalRoot(destRoot);
  });

  const qcBtn = document.createElement("button");
  qcBtn.type = "button";
  qcBtn.textContent = "Open in QC Gallery";
  qcBtn.style.cssText = BTN_CSS;
  qcBtn.addEventListener("click", () => {
    void ctx.app.commands.execute(CMD_OPEN_QC_GALLERY, { root: destRoot });
  });

  const cohortBtn = document.createElement("button");
  cohortBtn.type = "button";
  cohortBtn.textContent = "Open in Cohort Summary";
  cohortBtn.setAttribute("data-testid", "nd-bids-open-cohort");
  cohortBtn.style.cssText = BTN_CSS;
  cohortBtn.addEventListener("click", () => {
    void ctx.app.commands.execute("neurodesk:open-cohort-workbench", { root: destRoot });
  });

  container.append(inspectBtn, qcBtn, cohortBtn);
}

export async function runBidsSubsetDownload(
  ctx: BidsDownloadContext,
  plan: BridgeBidsSubsetPlan,
  source: "openneuro" | "s3",
  target: { datasetId?: string; bucketUrl?: string; destRoot: string },
  btn: HTMLButtonElement,
  postBar: HTMLElement,
): Promise<void> {
  if (plan.truncatedBlocked || plan.items.length === 0) return;
  if (plan.exceedsBudget) {
    void showErrorMessage(
      "BIDS Subset Exceeds Size Budget",
      `Selected subset is ${formatBytes(plan.totalBytes)}, exceeding the ${formatBytes(plan.budgetBytes)} batch budget. Narrow the subject, modality, or suffix filter.`,
    );
    return;
  }
  if (plan.exceedsMaxFiles) {
    void showErrorMessage(
      "Too Many Files Selected",
      `Selected subset has ${plan.items.length} files (max ${plan.maxFiles}). Narrow the filter first.`,
    );
    return;
  }
  if (plan.totalBytes > 50 * 1024 * 1024 || plan.items.length > 25) {
    const confirm = await showDialog({
      title: "Download BIDS Subset?",
      body: `Download ${plan.items.length} file(s) (${plan.matchedCount} matched + ${plan.companionCount} BIDS sidecars/companions, ${formatBytes(plan.totalBytes)}) into /data/${target.destRoot}?`,
      buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Download Subset" })],
    });
    if (!confirm.button.accept) return;
  }

  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Downloading…";
  postBar.style.display = "none";
  ctx.cancelDlBtn.hidden = false;
  ctx.statusEl.textContent = `Downloading BIDS subset (${plan.items.length} file(s))…`;

  try {
    const result = await getBridge().downloadBidsSubset(
      {
        source,
        datasetId: target.datasetId,
        bucketUrl: target.bucketUrl,
        destRoot: target.destRoot,
        files: plan.items.map((item) => ({
          relPath: item.relPath,
          remoteKey: item.remoteKey,
          size: item.size,
          subject: item.subject,
          modality: item.modality,
        })),
        truncated: plan.truncatedBlocked,
        budgetBytes: plan.budgetBytes,
      },
      (prog) => {
        ctx.statusEl.textContent =
          `Subset ${prog.completedFiles}/${prog.totalFiles} · ${formatBytes(prog.receivedBytes)} / ${formatBytes(prog.budgetBytes)}` +
          (prog.currentFile ? ` (${prog.currentFile})` : "");
      },
      (cancel) => {
        ctx.setActiveCancel(cancel);
      },
    );
    await ctx.app.commands.execute("filebrowser:refresh").catch(() => {});
    const parts = [
      `${result.downloaded.length} downloaded`,
      result.skipped.length ? `${result.skipped.length} skipped (existing)` : "",
      result.failed.length ? `${result.failed.length} failed` : "",
    ].filter(Boolean);
    const suffix = result.cancelled
      ? " (cancelled — completed files kept)"
      : result.budgetExceeded
        ? " (stopped at size budget)"
        : "";
    ctx.statusEl.textContent = `BIDS subset → /data/${result.destRoot}: ${parts.join(", ")}${suffix}.`;
    if (result.downloaded.length > 0 || result.skipped.length > 0) {
      renderPostSubsetActionBar(ctx, postBar, result.destRoot);
    }
    if (result.failed.length > 0 && !result.cancelled) {
      const preview = result.failed.slice(0, 5).map((f) => `• ${f.relPath}: ${f.error}`).join("\n");
      void showErrorMessage(
        `BIDS Subset Completed With ${result.failed.length} Error(s)`,
        preview + (result.failed.length > 5 ? `\n…and ${result.failed.length - 5} more.` : ""),
      );
    }
  } catch (err) {
    ctx.statusEl.textContent = `BIDS subset failed: ${errorMessage(err)}`;
    void showErrorMessage("BIDS Subset Download Failed", errorMessage(err));
  } finally {
    ctx.setActiveCancel(undefined);
    ctx.cancelDlBtn.hidden = true;
    btn.disabled = false;
    btn.textContent = prev;
  }
}
