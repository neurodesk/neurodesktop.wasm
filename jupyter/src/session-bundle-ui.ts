import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import type { NeurodeskBridge } from "./bridge.ts";
import {
  createBridgeSessionWorkspace,
  exportSessionBundleZip,
  importSessionBundleZip,
  MAX_SESSION_ZIP_BYTES,
  previewSessionBundleImport,
  type SessionImportConflictPolicy,
} from "./session-bundle.ts";
import { buildWorkshopShareLink, type WorkshopShareTargetView } from "./workshop-link.ts";

export { createBridgeSessionWorkspace };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function triggerZipDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

export async function runExportSessionBundleDialog(bridge: NeurodeskBridge): Promise<void> {
  try {
    const ws = createBridgeSessionWorkspace(bridge);
    const { zipBytes, manifest, filename, skippedCount, truncated } = await exportSessionBundleZip(ws, {
      sourceView: "jupyter",
    });
    triggerZipDownload(zipBytes, filename);
    const pins = manifest.pinnedContainers.map((p) => p.container);
    const notes: string[] = [
      `Exported ${manifest.files.length} reproducible artifact(s) into ${filename} (${(zipBytes.byteLength / 1024).toFixed(1)} KiB).`,
    ];
    if (pins.length) notes.push(`Pinned containers: ${[...new Set(pins)].join(", ")}`);
    if (skippedCount > 0 || truncated) {
      notes.push(
        `Note: ${skippedCount} item(s) were skipped (mounted folders or size limits)${truncated ? "; bundle reached item/size cap" : ""}.`,
      );
    }
    await showDialog({
      title: "Session Bundle Exported",
      body: notes.join("\n"),
      buttons: [Dialog.okButton()],
    });
  } catch (err) {
    await showErrorMessage("Session Bundle Export Failed", errorMessage(err));
  }
}

function pickSessionZipFile(): Promise<File | undefined> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.neurodesk-session.zip,application/zip";
    input.style.display = "none";
    document.body.append(input);
    let done = false;
    const finish = (file: File | undefined) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => finish(input.files?.[0]));
    input.addEventListener("cancel", () => finish(undefined));
    input.click();
  });
}

export async function runImportSessionBundleDialog(
  bridge: NeurodeskBridge,
  refreshFileBrowser: () => Promise<void>,
): Promise<void> {
  try {
    const file = await pickSessionZipFile();
    if (!file) return;
    if (file.size > MAX_SESSION_ZIP_BYTES) {
      throw new Error(
        `Session archive is ${(file.size / (1024 * 1024)).toFixed(1)} MiB (limit ${MAX_SESSION_ZIP_BYTES / (1024 * 1024)} MiB).`,
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ws = createBridgeSessionWorkspace(bridge);
    const { preview } = await previewSessionBundleImport(ws, bytes);
    if (preview.entries.length === 0) {
      await showDialog({
        title: "Empty Session Bundle",
        body: "No importable session artifacts were found in this archive.",
        buttons: [Dialog.okButton()],
      });
      return;
    }

    const lines = [
      `Bundle contains ${preview.entries.length} file(s) (${(preview.totalBytes / 1024).toFixed(1)} KiB).`,
    ];
    if (preview.conflicts.length > 0) {
      lines.push(
        `Existing conflicts (${preview.conflicts.length}): ${preview.conflicts.slice(0, 6).join(", ")}${preview.conflicts.length > 6 ? "…" : ""}`,
      );
    }
    if (preview.blocked.length > 0) {
      lines.push(`Blocked (mounted host folders / directories, skipped): ${preview.blocked.join(", ")}`);
    }
    if (preview.pinnedContainers.length > 0) {
      const uniquePins = [...new Set(preview.pinnedContainers.map((p) => p.container))];
      lines.push(`Pinned containers: ${uniquePins.join(", ")}`);
    }

    let policy: SessionImportConflictPolicy = "skip";
    if (preview.conflicts.length > 0) {
      const reply = await showDialog({
        title: "Import Session Bundle — Conflicts Detected",
        body: lines.join("\n"),
        buttons: [
          Dialog.cancelButton({ label: "Cancel" }),
          Dialog.okButton({ label: "Skip Conflicts" }),
          Dialog.warnButton({ label: "Overwrite Existing" }),
        ],
      });
      if (!reply.button.accept) return;
      policy = reply.button.label === "Overwrite Existing" ? "overwrite" : "skip";
    } else {
      const reply = await showDialog({
        title: "Import Session Bundle",
        body: lines.join("\n"),
        buttons: [
          Dialog.cancelButton({ label: "Cancel" }),
          Dialog.okButton({ label: "Import" }),
        ],
      });
      if (!reply.button.accept) return;
    }

    const res = await importSessionBundleZip(ws, bytes, {
      conflictPolicy: policy,
      expectedPreview: preview,
    });
    await refreshFileBrowser().catch(() => {});
    await showDialog({
      title: "Session Bundle Imported",
      body: `Imported ${res.written.length} file(s) into /data (${res.skipped.length} skipped, ${res.blocked.length} blocked).`,
      buttons: [Dialog.okButton()],
    });
  } catch (err) {
    await showErrorMessage("Session Bundle Import Failed", errorMessage(err));
  }
}

/**
 * Interactive Share Workshop Link (`?bundle=<url>`) builder dialog in JupyterLite:
 * lets instructors export `.neurodesk-session.zip`, paste a hosted Zenodo/OSF/OpenNeuro/GitHub URL
 * (auto-rewriting GitHub `blob` -> `raw.githubusercontent.com`), select the target Neurodesk view,
 * inspect host trust status, and copy a ready-to-share workshop URL.
 */
export async function runShareWorkshopLinkDialog(bridge: NeurodeskBridge): Promise<void> {
  const body = new Widget();
  body.node.dataset.testid = "jupyter-workshop-link-dialog";
  body.node.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:460px;font-size:12px;";

  const intro = document.createElement("div");
  intro.style.cssText = "color:var(--jp-ui-font-color2);";
  intro.textContent =
    "1) Export your reproducible .neurodesk-session.zip and upload it to Zenodo, OSF, OpenNeuro, or GitHub. 2) Paste the hosted URL below to build a 1-click workshop link.";

  const exportRow = document.createElement("div");
  exportRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.textContent = "1. Export .neurodesk-session.zip";
  exportBtn.dataset.testid = "jupyter-workshop-link-export";
  exportBtn.style.cssText =
    "font-size:11px;padding:4px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);cursor:pointer;";
  const exportStatus = document.createElement("span");
  exportStatus.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
  exportBtn.addEventListener("click", () => {
    exportBtn.disabled = true;
    exportStatus.textContent = "Exporting session bundle…";
    void (async () => {
      const ws = createBridgeSessionWorkspace(bridge);
      const { zipBytes, manifest, filename } = await exportSessionBundleZip(ws, { sourceView: "jupyter" });
      triggerZipDownload(zipBytes, filename);
      exportStatus.textContent = `Exported ${manifest.files.length} artifact(s) → ${filename} (${(zipBytes.byteLength / 1024).toFixed(1)} KiB)`;
    })()
      .catch((err) => {
        exportStatus.textContent = `Export failed: ${errorMessage(err)}`;
      })
      .finally(() => {
        exportBtn.disabled = false;
      });
  });
  exportRow.append(exportBtn, exportStatus);

  const urlLabel = document.createElement("label");
  urlLabel.style.cssText = "display:flex;flex-direction:column;gap:4px;";
  urlLabel.textContent = "Hosted .neurodesk-session.zip URL";
  const urlInput = document.createElement("input");
  urlInput.type = "url";
  urlInput.placeholder = "https://zenodo.org/records/123456/files/workshop.neurodesk-session.zip";
  urlInput.dataset.testid = "jupyter-workshop-link-url";
  urlInput.style.cssText =
    "padding:5px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);font-size:12px;";
  urlLabel.append(urlInput);

  const viewRow = document.createElement("label");
  viewRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
  viewRow.textContent = "Target Neurodesk view";
  const viewSelect = document.createElement("select");
  viewSelect.dataset.testid = "jupyter-workshop-link-view";
  viewSelect.style.cssText =
    "padding:4px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);font-size:12px;";
  for (const [val, label] of [
    ["jupyter", "JupyterLite (jupyter.html)"],
    ["containers", "Containers (containers.html)"],
    ["vscode", "VS Code (vscode.html)"],
    ["desktop", "Desktop (index.html)"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    viewSelect.append(opt);
  }
  viewRow.append(viewSelect);

  const badge = document.createElement("div");
  badge.dataset.testid = "jupyter-workshop-link-badge";
  badge.style.cssText = "font-size:11px;min-height:16px;color:var(--jp-ui-font-color2);";

  const outBox = document.createElement("textarea");
  outBox.readOnly = true;
  outBox.rows = 3;
  outBox.dataset.testid = "jupyter-workshop-link-output";
  outBox.placeholder = "Generated shareable workshop link will appear here…";
  outBox.style.cssText =
    "width:100%;box-sizing:border-box;padding:5px 8px;border-radius:4px;border:1px solid var(--jp-border-color2);background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);font-family:var(--jp-code-font-family);font-size:11px;resize:none;";

  const copyRow = document.createElement("div");
  copyRow.style.cssText = "display:flex;align-items:center;gap:8px;";
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "Copy Share Link";
  copyBtn.disabled = true;
  copyBtn.dataset.testid = "jupyter-workshop-link-copy";
  copyBtn.style.cssText =
    "font-size:11px;padding:4px 10px;border-radius:4px;border:1px solid var(--jp-brand-color1);background:var(--jp-brand-color1);color:#fff;cursor:pointer;";
  const copyMsg = document.createElement("span");
  copyMsg.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
  copyRow.append(copyBtn, copyMsg);

  const recompute = () => {
    const raw = urlInput.value.trim();
    if (!raw) {
      outBox.value = "";
      badge.textContent = "";
      copyBtn.disabled = true;
      copyMsg.textContent = "";
      return;
    }
    try {
      const res = buildWorkshopShareLink(raw, {
        targetView: viewSelect.value as WorkshopShareTargetView,
        baseOriginHref: location.href,
      });
      outBox.value = res.shareUrl;
      copyBtn.disabled = false;
      const trust = res.bundle.trustedHost
        ? `✓ Curated academic host (${res.bundle.host})`
        : `⚠ External host (${res.bundle.host}) — recipients will be prompted to confirm`;
      const gh = res.rewrittenFromGitHubBlob ? " · GitHub blob rewritten to raw.githubusercontent.com" : "";
      badge.textContent = `${trust}${gh}`;
      badge.style.color = res.bundle.trustedHost ? "#2e7d32" : "#b26a00";
    } catch (err) {
      outBox.value = "";
      copyBtn.disabled = true;
      badge.textContent = errorMessage(err);
      badge.style.color = "#c62828";
    }
  };

  urlInput.addEventListener("input", recompute);
  viewSelect.addEventListener("change", recompute);
  copyBtn.addEventListener("click", () => {
    if (!outBox.value) return;
    const fallbackSelect = () => {
      outBox.focus();
      outBox.select();
      copyMsg.textContent = "Selected link — press Ctrl/Cmd+C to copy.";
    };
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      void navigator.clipboard
        .writeText(outBox.value)
        .then(() => {
          copyMsg.textContent = "Copied to clipboard!";
        })
        .catch(fallbackSelect);
    } else {
      fallbackSelect();
    }
  });

  body.node.append(intro, exportRow, urlLabel, viewRow, badge, outBox, copyRow);

  await showDialog({
    title: "Share Workshop Link (?bundle=…)",
    body,
    buttons: [Dialog.okButton({ label: "Close" })],
  });
}
