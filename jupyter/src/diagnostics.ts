import { errorMessage, getBridge } from "./bridge.ts";

const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";

/**
 * Creates a lazy, observational System Diagnostics `<details>` section backed by the
 * shared sanitized report builder in `src/diagnostics.ts` (via `bridge.diagnostics()`).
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

  const licensesLink = document.createElement("a");
  licensesLink.href = "../../licenses/THIRD_PARTY_LICENSES.md";
  licensesLink.target = "_blank";
  licensesLink.rel = "noopener noreferrer";
  licensesLink.textContent = "Licenses ↗";
  licensesLink.title = "View MIT and third-party GPL-2.0 license notices";
  licensesLink.style.cssText = `${BTN_CSS}text-decoration:none;display:inline-flex;align-items:center;`;

  const copyNote = document.createElement("span");
  copyNote.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);";

  actions.append(refreshBtn, copyBtn, licensesLink, copyNote);

  const output = document.createElement("pre");
  output.className = "nd-diagnostics-output";
  output.style.cssText =
    "margin:0;padding:6px 8px;border-radius:4px;background:var(--jp-layout-color1);border:1px solid var(--jp-border-color2);font-family:var(--jp-code-font-family);font-size:10.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;color:var(--jp-ui-font-color1);";
  output.textContent = "Expand to inspect browser isolation, WebGPU, CVMFS, and cache status.";

  body.append(actions, output);
  details.append(summary, body);

  let latestReport: Record<string, unknown> | undefined;
  let reqSeq = 0;

  const refresh = async (): Promise<void> => {
    const seq = ++reqSeq;
    refreshBtn.disabled = true;
    copyNote.textContent = "";
    output.textContent = "Collecting diagnostics…";
    try {
      const diag = await getBridge().diagnostics();
      if (seq !== reqSeq) return;
      latestReport = diag.report;
      copyBtn.disabled = !latestReport;
      output.textContent = (diag.formattedLines ?? []).join("\n") || JSON.stringify(diag.report ?? {}, null, 2);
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
