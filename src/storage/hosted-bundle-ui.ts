/**
 * Shared lazy-loaded UI flow for `?bundle=<https-url>` one-click workshop links
 * across Full Desktop, Containers, and JupyterLite host shells.
 *
 * Security & data-safety guarantees:
 * - Never writes anything to `/data` without explicit user confirmation.
 * - Prompts BEFORE fetching if the bundle host is outside the curated academic allowlist.
 * - Previews conflicts, mounted-folder blocks, and container pins before importing,
 *   and re-validates `expectedPreview` + `canWrite()` atomically on commit.
 */

import { formatSize, type Workspace } from "../app/files.ts";
import {
  importSessionBundleZip,
  previewSessionBundleImport,
  type SessionBundleImportResult,
} from "../session-bundle.ts";
import {
  fetchHostedSessionBundle,
  validateHostedBundleUrl,
  type ValidatedHostedBundleUrl,
} from "./hosted-bundle.ts";
import type { OpfsPersistence } from "./opfs.ts";

export interface HostedBundleHostDeps {
  workspace: Workspace;
  opfs: OpfsPersistence;
  onStatus?: (message: string, kind?: "info" | "error") => void;
  onImported?: (result: SessionBundleImportResult) => void | Promise<void>;
}

type ModalChoice = "cancel" | "skip" | "overwrite" | "confirm";

function showStyledModal(opts: {
  testId: string;
  title: string;
  subtitle?: string;
  lines: string[];
  warning?: string;
  buttons: Array<{ id: ModalChoice; label: string; primary?: boolean; danger?: boolean }>;
}): Promise<ModalChoice> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("data-testid", opts.testId);
    dialog.style.cssText =
      "max-width:480px;width:calc(100vw - 32px);padding:18px 20px;border:1px solid #3c4352;border-radius:10px;background:#191d26;color:#e6edf3;font:13px/1.45 system-ui,-apple-system,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,0.55);";

    const heading = document.createElement("h3");
    heading.style.cssText = "margin:0 0 6px;font-size:15px;font-weight:600;color:#fff;";
    heading.textContent = opts.title;
    dialog.append(heading);

    if (opts.subtitle) {
      const sub = document.createElement("div");
      sub.style.cssText = "margin:0 0 10px;font-size:12px;color:#9aa7bd;word-break:break-all;";
      sub.textContent = opts.subtitle;
      dialog.append(sub);
    }

    if (opts.warning) {
      const warn = document.createElement("div");
      warn.style.cssText =
        "margin:0 0 10px;padding:8px 10px;border:1px solid #d29922;border-radius:6px;background:rgba(210,153,34,0.14);color:#f2cc60;font-size:12px;";
      warn.textContent = opts.warning;
      dialog.append(warn);
    }

    const body = document.createElement("div");
    body.style.cssText = "display:flex;flex-direction:column;gap:5px;margin:0 0 14px;";
    for (const line of opts.lines) {
      const p = document.createElement("div");
      p.textContent = line;
      body.append(p);
    }
    dialog.append(body);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;";
    let cancelBtn: HTMLButtonElement | undefined;

    let settled = false;
    const finish = (choice: ModalChoice) => {
      if (settled) return;
      settled = true;
      try {
        dialog.close();
      } catch {}
      dialog.remove();
      resolve(choice);
    };

    for (const b of opts.buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-action", b.id);
      btn.textContent = b.label;
      const bg = b.danger ? "#b91c1c" : b.primary ? "#2563eb" : "#2b3240";
      const border = b.danger ? "#ef4444" : b.primary ? "#3b82f6" : "#444e61";
      btn.style.cssText = `padding:6px 12px;border:1px solid ${border};border-radius:6px;background:${bg};color:#fff;font-size:12px;font-weight:500;cursor:pointer;`;
      btn.addEventListener("click", () => finish(b.id));
      if (b.id === "cancel") cancelBtn = btn;
      actions.append(btn);
    }
    dialog.append(actions);

    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish("cancel");
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish("cancel");
    });

    document.body.append(dialog);
    dialog.showModal();
    cancelBtn?.focus();
  });
}

function stripBundleParamFromUrl(): void {
  try {
    const clean = new URL(location.href);
    if (!clean.searchParams.has("bundle")) return;
    clean.searchParams.delete("bundle");
    history.replaceState(null, "", clean.href);
  } catch {}
}

/**
 * Handles a `?bundle=<https-url>` parameter from the host page.
 * Validates the URL, prompts for untrusted hosts before fetching, previews the ZIP
 * contents/conflicts, and imports ONLY after explicit user confirmation.
 */
export async function handleHostedBundleParam(
  rawUrl: string,
  deps: HostedBundleHostDeps,
): Promise<SessionBundleImportResult | undefined> {
  const { workspace, opfs, onStatus, onImported } = deps;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;

  let info: ValidatedHostedBundleUrl;
  try {
    info = validateHostedBundleUrl(trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatus?.(`Invalid ?bundle= URL: ${msg}`, "error");
    return undefined;
  }

  stripBundleParamFromUrl();

  if (opfs.isReadOnly()) {
    onStatus?.(
      "This tab is read-only — reload to take the /data OPFS write lock before importing a workshop bundle.",
      "error",
    );
    return undefined;
  }

  let allowUntrustedHost = false;
  if (!info.trustedHost) {
    const proceed = await showStyledModal({
      testId: "hosted-bundle-untrusted-dialog",
      title: "Download Workshop Session Bundle from Unverified Host?",
      subtitle: info.href,
      warning: `Host "${info.host}" is outside Neurodesk's curated academic allowlist (Zenodo, GitHub, OSF, OpenNeuro, Neurodesk).`,
      lines: [
        "Neurodesk will download and inspect the ZIP manifest before writing anything to /data.",
        "Continue only if you trust the workshop author who shared this link.",
      ],
      buttons: [
        { id: "cancel", label: "Cancel" },
        { id: "confirm", label: "Download & Preview", primary: true },
      ],
    });
    if (proceed !== "confirm") {
      onStatus?.("Workshop bundle import cancelled.");
      return undefined;
    }
    allowUntrustedHost = true;
  }

  onStatus?.(`Downloading workshop bundle from ${info.host}…`);
  let bytes: Uint8Array;
  try {
    const downloaded = await fetchHostedSessionBundle(info.href, { allowUntrustedHost });
    bytes = downloaded.bytes;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatus?.(`Workshop bundle download failed: ${msg}`, "error");
    return undefined;
  }

  let preview;
  try {
    ({ preview } = await previewSessionBundleImport(workspace, bytes));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatus?.(`Invalid workshop bundle: ${msg}`, "error");
    return undefined;
  }

  if (preview.entries.length === 0) {
    onStatus?.(`Workshop bundle "${info.filename}" contained no importable files.`);
    return undefined;
  }

  const lines: string[] = [
    `Archive: ${info.filename} (${formatSize(bytes.byteLength)})`,
    `Contains ${preview.entries.length} file(s) totaling ${formatSize(preview.totalBytes)} to extract into /data.`,
  ];
  const sampleFiles = preview.entries.slice(0, 5).map((e) => e.path);
  lines.push(`Files: ${sampleFiles.join(", ")}${preview.entries.length > 5 ? ` … (+${preview.entries.length - 5} more)` : ""}`);

  const pins = [...new Set(preview.manifest.pinnedContainers.map((p) => p.container))];
  if (pins.length) {
    lines.push(`Pinned containers: ${pins.join(", ")}`);
  }
  if (preview.conflicts.length > 0) {
    const sample = preview.conflicts.slice(0, 4).join(", ");
    lines.push(
      `Conflicts: ${preview.conflicts.length} existing file(s) (${sample}${preview.conflicts.length > 4 ? "…" : ""}).`,
    );
  }
  if (preview.blocked.length > 0) {
    lines.push(
      `Protected: ${preview.blocked.length} path(s) targeting mounted local folders or directories will be skipped.`,
    );
  }

  const choice = await showStyledModal({
    testId: "hosted-bundle-dialog",
    title: "Import Workshop Session Bundle into /data?",
    subtitle: `Source: ${info.host}${info.trustedHost ? " (verified)" : " (external host)"}`,
    warning: preview.conflicts.length > 0 ? "Some files already exist in /data. Choose Skip Conflicts to keep your local copies." : undefined,
    lines,
    buttons:
      preview.conflicts.length > 0
        ? [
            { id: "cancel", label: "Cancel" },
            { id: "skip", label: "Skip Conflicts", primary: true },
            { id: "overwrite", label: "Overwrite & Import", danger: true },
          ]
        : [
            { id: "cancel", label: "Cancel" },
            { id: "skip", label: "Import Session", primary: true },
          ],
  });

  if (choice === "cancel") {
    onStatus?.("Workshop bundle import cancelled.");
    return undefined;
  }

  try {
    const result = await importSessionBundleZip(workspace, bytes, {
      conflictPolicy: choice === "overwrite" ? "overwrite" : "skip",
      expectedPreview: preview,
      canWrite: () => !opfs.isReadOnly(),
    });
    await onImported?.(result);
    onStatus?.(
      `Imported ${result.written.length} file(s) from ${info.filename}${result.skipped.length ? `, skipped ${result.skipped.length}` : ""}${result.blocked.length ? `, blocked ${result.blocked.length}` : ""}.`,
    );
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onStatus?.(`Workshop bundle import failed: ${msg}`, "error");
    return undefined;
  }
}
