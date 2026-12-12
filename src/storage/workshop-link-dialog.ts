/**
 * Lazy-loaded Share Workshop Link (`?bundle=<url>`) authoring modal for the Containers view.
 * Lets instructors export `.neurodesk-session.zip`, paste a hosted Zenodo/OSF/GitHub URL,
 * verify academic allowlist & GitHub blob->raw rewriting, and copy a ready-to-share link.
 */
import {
  buildWorkshopShareLink,
  type WorkshopShareTargetView,
} from "./hosted-bundle.ts";

export interface WorkshopLinkDialogOptions {
  defaultView?: WorkshopShareTargetView;
  onExportSession?: () => Promise<string>;
}

export function openWorkshopLinkDialog(options: WorkshopLinkDialogOptions = {}): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.dataset.testid = "workshop-link-dialog";
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:2500;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.62);padding:16px;";

    const card = document.createElement("div");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Share Workshop Link");
    card.style.cssText =
      "width:min(540px,100%);background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:10px;padding:16px;font:13px/1.45 system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.55);display:flex;flex-direction:column;gap:10px;";

    const title = document.createElement("h3");
    title.textContent = "Share Workshop Link (?bundle=…)";
    title.style.cssText = "margin:0;font-size:15px;font-weight:600;";

    const intro = document.createElement("div");
    intro.style.cssText = "color:#8b949e;font-size:12px;";
    intro.textContent =
      "1) Export your reproducible .neurodesk-session.zip and upload it to Zenodo, OSF, OpenNeuro, or GitHub. 2) Paste the hosted URL below to generate a 1-click workshop link.";

    const exportRow = document.createElement("div");
    exportRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
    const exportStatus = document.createElement("span");
    exportStatus.style.cssText = "font-size:11px;color:#8b949e;";
    if (options.onExportSession) {
      const exportBtn = document.createElement("button");
      exportBtn.type = "button";
      exportBtn.textContent = "1. Export .neurodesk-session.zip";
      exportBtn.dataset.testid = "workshop-link-export-btn";
      exportBtn.style.cssText =
        "padding:5px 10px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#e6edf3;cursor:pointer;font-size:12px;";
      exportBtn.addEventListener("click", () => {
        exportBtn.disabled = true;
        exportStatus.textContent = "Exporting session bundle…";
        void options.onExportSession!()
          .then((msg) => {
            exportStatus.textContent = msg;
          })
          .catch((err) => {
            exportStatus.textContent = `Export failed: ${err instanceof Error ? err.message : String(err)}`;
          })
          .finally(() => {
            exportBtn.disabled = false;
          });
      });
      exportRow.append(exportBtn, exportStatus);
    }

    const urlLabel = document.createElement("label");
    urlLabel.style.cssText = "display:flex;flex-direction:column;gap:4px;font-size:12px;";
    urlLabel.textContent = "Hosted .neurodesk-session.zip URL";
    const urlInput = document.createElement("input");
    urlInput.type = "url";
    urlInput.placeholder = "https://zenodo.org/records/123456/files/workshop.neurodesk-session.zip";
    urlInput.dataset.testid = "workshop-link-url";
    urlInput.style.cssText =
      "padding:6px 8px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:12px;";
    urlLabel.append(urlInput);

    const viewLabel = document.createElement("label");
    viewLabel.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;";
    viewLabel.textContent = "Target Neurodesk view";
    const viewSelect = document.createElement("select");
    viewSelect.dataset.testid = "workshop-link-view";
    viewSelect.style.cssText =
      "padding:4px 8px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:12px;";
    for (const [val, label] of [
      ["jupyter", "JupyterLite (jupyter.html)"],
      ["containers", "Containers (containers.html)"],
      ["vscode", "VS Code (vscode.html)"],
      ["desktop", "Desktop (index.html)"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      if (val === (options.defaultView ?? "containers")) opt.selected = true;
      viewSelect.append(opt);
    }
    viewLabel.append(viewSelect);

    const badgeEl = document.createElement("div");
    badgeEl.dataset.testid = "workshop-link-badge";
    badgeEl.style.cssText = "font-size:11px;min-height:16px;color:#8b949e;";

    const outputBox = document.createElement("textarea");
    outputBox.readOnly = true;
    outputBox.rows = 3;
    outputBox.dataset.testid = "workshop-link-output";
    outputBox.placeholder = "Generated shareable workshop link will appear here…";
    outputBox.style.cssText =
      "width:100%;box-sizing:border-box;padding:6px 8px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#79c0ff;font:11px/1.4 ui-monospace,monospace;resize:none;";

    const footer = document.createElement("div");
    footer.style.cssText = "display:flex;justify-content:flex-end;gap:8px;";
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "Copy Share Link";
    copyBtn.disabled = true;
    copyBtn.dataset.testid = "workshop-link-copy";
    copyBtn.style.cssText =
      "padding:6px 12px;border-radius:6px;border:1px solid #238636;background:#238636;color:#fff;cursor:pointer;font-size:12px;";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "Close";
    closeBtn.dataset.testid = "workshop-link-close";
    closeBtn.style.cssText =
      "padding:6px 12px;border-radius:6px;border:1px solid #30363d;background:#21262d;color:#e6edf3;cursor:pointer;font-size:12px;";
    footer.append(copyBtn, closeBtn);

    const recompute = () => {
      const raw = urlInput.value.trim();
      if (!raw) {
        outputBox.value = "";
        badgeEl.textContent = "";
        badgeEl.style.color = "#8b949e";
        copyBtn.disabled = true;
        return;
      }
      try {
        const res = buildWorkshopShareLink(raw, {
          targetView: viewSelect.value as WorkshopShareTargetView,
          baseOriginHref: location.href,
        });
        outputBox.value = res.shareUrl;
        copyBtn.disabled = false;
        const trustNote = res.bundle.trustedHost
          ? `✓ Curated academic host (${res.bundle.host})`
          : `⚠ External host (${res.bundle.host}) — recipients will be asked to confirm before download`;
        const ghNote = res.rewrittenFromGitHubBlob ? " · GitHub blob rewritten to raw.githubusercontent.com" : "";
        badgeEl.textContent = `${trustNote}${ghNote}`;
        badgeEl.style.color = res.bundle.trustedHost ? "#3fb950" : "#d29922";
      } catch (err) {
        outputBox.value = "";
        copyBtn.disabled = true;
        badgeEl.textContent = err instanceof Error ? err.message : String(err);
        badgeEl.style.color = "#f85149";
      }
    };

    urlInput.addEventListener("input", recompute);
    viewSelect.addEventListener("change", recompute);

    copyBtn.addEventListener("click", () => {
      if (!outputBox.value) return;
      const fallbackSelect = () => {
        outputBox.focus();
        outputBox.select();
      };
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        void navigator.clipboard
          .writeText(outputBox.value)
          .then(() => {
            copyBtn.textContent = "Copied!";
            setTimeout(() => {
              copyBtn.textContent = "Copy Share Link";
            }, 1800);
          })
          .catch(fallbackSelect);
      } else {
        fallbackSelect();
      }
    });

    const close = () => {
      overlay.remove();
      resolve();
    };
    closeBtn.addEventListener("click", close);
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) close();
    });
    overlay.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") close();
    });

    card.append(title, intro);
    if (options.onExportSession) card.append(exportRow);
    card.append(urlLabel, viewLabel, badgeEl, outputBox, footer);
    overlay.append(card);
    document.body.append(overlay);
    urlInput.focus();
  });
}
