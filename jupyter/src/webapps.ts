import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette } from "@jupyterlab/apputils";
import { IFileBrowserFactory } from "@jupyterlab/filebrowser";
import { ILauncher } from "@jupyterlab/launcher";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge";
import { CMD_OPEN_TOOL_FORMS } from "./forms";
import { BUNDLED_WEBAPPS, BUNDLED_WEBAPPS_SOURCE } from "./webapps-data";
import { localPairingsForWebapp, localToolsForWorkspacePath } from "./webapps-local";
import {
  categoryLabel,
  compatibleWebappsForPath,
  filterWebapps,
  hardwareLabel,
  loadInitialWebappsCatalog,
  refreshLiveWebappsCatalog,
  validateWebappUrl,
  WEBAPPS_URL,
  type WebappEntry,
  type WebappFilterOptions,
  type WebappsCatalogState,
} from "./webapps-catalog";

export const CMD_OPEN_WEBAPPS_CATALOG = "neurodesk:open-webapps-catalog";
export const CMD_OPEN_IN_WEBAPP = "neurodesk:open-in-webapp";

const MAX_BROWSER_DOWNLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB safety cap for single-shot Blob download

const WEBAPPS_ICON = new LabIcon({
  name: "neurodesk:webapps",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18"/></svg>`,
});

const FIELD_CSS =
  "padding:5px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";
const BTN_CSS =
  "padding:4px 9px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;font-weight:500;";
const LINK_BTN_CSS =
  "display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border:1px solid var(--jp-brand-color1, #38bdf8);border-radius:4px;background:transparent;color:var(--jp-brand-color1, #38bdf8);text-decoration:none;font-size:11px;font-weight:600;white-space:nowrap;";

function stripDrivePrefix(raw: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return (raw.startsWith(prefix) ? raw.slice(prefix.length) : raw).replace(/^\/+|\/+$/g, "");
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function makeBadge(text: string, tone: "neutral" | "accent" | "warn" | "ok" = "neutral"): HTMLSpanElement {
  const el = document.createElement("span");
  el.textContent = text;
  let border = "var(--jp-border-color2)";
  let color = "var(--jp-ui-font-color2)";
  let bg = "var(--jp-layout-color2)";
  if (tone === "accent") {
    border = "rgba(56, 189, 248, 0.45)";
    color = "#7dd3fc";
    bg = "rgba(56, 189, 248, 0.12)";
  } else if (tone === "warn") {
    border = "rgba(245, 196, 107, 0.5)";
    color = "#f5c46b";
    bg = "rgba(245, 196, 107, 0.12)";
  } else if (tone === "ok") {
    border = "rgba(148, 188, 97, 0.5)";
    color = "#94bc61";
    bg = "rgba(148, 188, 97, 0.14)";
  }
  el.style.cssText = `display:inline-block;padding:1px 6px;border-radius:10px;border:1px solid ${border};background:${bg};color:${color};font-size:10px;line-height:1.5;white-space:nowrap;`;
  return el;
}

function triggerFileDownload(filename: string, bytes: Uint8Array): void {
  const view: Uint8Array<ArrayBuffer> =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : (() => {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          return copy;
        })();
  const blob = new Blob([view], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Shared catalog store so sidebar panel and handoff modal stay in sync when refreshed.
 */
class WebappsCatalogStore {
  private _state: WebappsCatalogState;
  private readonly _listeners = new Set<() => void>();

  constructor() {
    this._state = loadInitialWebappsCatalog(BUNDLED_WEBAPPS);
  }

  get state(): WebappsCatalogState {
    return this._state;
  }

  subscribe(fn: () => void): () => void {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  async refresh(): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
    const res = await refreshLiveWebappsCatalog(BUNDLED_WEBAPPS);
    if (res.ok) {
      this._state = res.state;
      for (const fn of this._listeners) fn();
      return { ok: true, count: res.state.apps.length };
    }
    return { ok: false, error: res.error };
  }
}

/**
 * Sidebar panel browsing all Neurodesk browser webapps (`webapps.neurodesk.org`).
 */
class WebappsPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _store: WebappsCatalogStore;
  private readonly _unsub: () => void;
  private readonly _searchInput: HTMLInputElement;
  private readonly _catSelect: HTMLSelectElement;
  private readonly _listEl: HTMLDivElement;
  private readonly _countEl: HTMLSpanElement;
  private readonly _statusEl: HTMLDivElement;
  private readonly _refreshBtn: HTMLButtonElement;
  private readonly _chipButtons: { fmt: WebappFilterOptions["inputFormat"]; btn: HTMLButtonElement }[] = [];
  private _inputFormat: WebappFilterOptions["inputFormat"] = "";
  private _refreshing = false;

  constructor(app: JupyterFrontEnd, store: WebappsCatalogStore) {
    super();
    this._app = app;
    this._store = store;
    this.id = "neurodesk-webapps-panel";
    this.title.icon = WEBAPPS_ICON;
    this.title.caption = "Neurodesk Webapps (webapps.neurodesk.org)";
    this.addClass("nd-webapps-panel");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);font-size:12px;";

    // Header
    const header = document.createElement("div");
    header.style.cssText =
      "padding:10px 10px 8px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:6px;flex:none;";

    const titleRow = document.createElement("div");
    titleRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
    const heading = document.createElement("strong");
    heading.style.fontSize = "13px";
    heading.textContent = "Neurodesk Webapps";
    this._countEl = makeBadge("", "accent");

    const actions = document.createElement("div");
    actions.style.cssText = "margin-left:auto;display:flex;align-items:center;gap:6px;";

    this._refreshBtn = document.createElement("button");
    this._refreshBtn.type = "button";
    this._refreshBtn.textContent = "Refresh";
    this._refreshBtn.title = "Fetch latest catalog from webapps.neurodesk.org";
    this._refreshBtn.style.cssText = BTN_CSS;
    this._refreshBtn.addEventListener("click", () => void this._doRefresh());

    const siteLink = document.createElement("a");
    siteLink.href = WEBAPPS_URL;
    siteLink.target = "_blank";
    siteLink.rel = "noopener noreferrer";
    siteLink.textContent = "Site ↗";
    siteLink.title = "Open webapps.neurodesk.org in a new tab";
    siteLink.style.cssText = LINK_BTN_CSS;

    actions.append(this._refreshBtn, siteLink);
    titleRow.append(heading, this._countEl, actions);

    const sub = document.createElement("div");
    sub.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
    sub.textContent =
      "Client-side neuroimaging apps on webapps.neurodesk.org — runs locally in your browser without uploading scans.";

    // Search + category filter
    this._searchInput = document.createElement("input");
    this._searchInput.type = "search";
    this._searchInput.placeholder = "Search apps (e.g. Brainchop, SCT, ANTs, DICOM)…";
    this._searchInput.setAttribute("aria-label", "Search Neurodesk Webapps");
    this._searchInput.style.cssText = `${FIELD_CSS}width:100%;box-sizing:border-box;`;
    this._searchInput.addEventListener("input", () => this._renderList());

    this._catSelect = document.createElement("select");
    this._catSelect.setAttribute("aria-label", "Filter webapps by category");
    this._catSelect.style.cssText = `${FIELD_CSS}width:100%;box-sizing:border-box;`;
    this._catSelect.addEventListener("change", () => this._renderList());

    // Format quick chips
    const chipRow = document.createElement("div");
    chipRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;";
    const chips: { fmt: WebappFilterOptions["inputFormat"]; label: string }[] = [
      { fmt: "", label: "All" },
      { fmt: "nifti", label: "NIfTI" },
      { fmt: "dicom", label: "DICOM" },
      { fmt: "surface", label: "Surfaces" },
      { fmt: "no-webgpu", label: "CPU OK" },
    ];
    for (const c of chips) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = c.label;
      btn.dataset.formatFilter = c.fmt || "all";
      btn.addEventListener("click", () => {
        this._inputFormat = c.fmt;
        this._updateChips();
        this._renderList();
      });
      this._chipButtons.push({ fmt: c.fmt, btn });
      chipRow.append(btn);
    }

    this._statusEl = document.createElement("div");
    this._statusEl.className = "nd-webapps-status";
    this._statusEl.style.cssText = "font-size:10px;color:var(--jp-ui-font-color2);min-height:14px;";

    header.append(titleRow, sub, this._searchInput, this._catSelect, chipRow, this._statusEl);

    // Scrollable cards list
    this._listEl = document.createElement("div");
    this._listEl.className = "nd-webapps-list";
    this._listEl.style.cssText =
      "flex:1 1 auto;overflow-y:auto;padding:8px 10px 16px;display:flex;flex-direction:column;gap:8px;";

    this.node.append(header, this._listEl);

    this._updateChips();
    this._populateCategories();
    this._updateStatus();
    this._renderList();

    this._unsub = this._store.subscribe(() => {
      this._populateCategories();
      this._updateStatus();
      this._renderList();
    });
  }

  private _updateChips(): void {
    for (const { fmt, btn } of this._chipButtons) {
      const active = fmt === this._inputFormat;
      btn.style.cssText = active
        ? "padding:2px 8px;border:1px solid var(--jp-brand-color1, #38bdf8);border-radius:12px;background:rgba(56,189,248,0.18);color:var(--jp-ui-font-color0);cursor:pointer;font-size:11px;font-weight:600;"
        : "padding:2px 8px;border:1px solid var(--jp-border-color1);border-radius:12px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color2);cursor:pointer;font-size:11px;";
    }
  }

  private _populateCategories(): void {
    const prev = this._catSelect.value;
    const counts = new Map<string, number>();
    for (const app of this._store.state.apps) {
      for (const cat of app.categories) {
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    const sorted = [...counts.entries()].sort((a, b) =>
      categoryLabel(a[0]).localeCompare(categoryLabel(b[0]), "en"),
    );

    this._catSelect.replaceChildren();
    this._catSelect.append(new Option(`All categories (${this._store.state.apps.length})`, ""));
    for (const [slug, n] of sorted) {
      this._catSelect.append(new Option(`${categoryLabel(slug)} (${n})`, slug));
    }
    if (prev && counts.has(prev)) {
      this._catSelect.value = prev;
    }
  }

  private _updateStatus(message?: string): void {
    if (message) {
      this._statusEl.textContent = message;
      return;
    }
    const st = this._store.state;
    if (st.source === "live" && st.updatedAt) {
      this._statusEl.textContent = `Synced live from webapps.neurodesk.org at ${new Date(st.updatedAt).toLocaleTimeString()}.`;
    } else if (st.source === "cached" && st.updatedAt) {
      this._statusEl.textContent = `Cached from webapps.neurodesk.org (${new Date(st.updatedAt).toLocaleDateString()}).`;
    } else {
      this._statusEl.textContent = `Bundled offline catalog (${BUNDLED_WEBAPPS_SOURCE.split("@")[1]?.slice(0, 7) ?? "snapshot"}).`;
    }
  }

  private async _doRefresh(): Promise<void> {
    if (this._refreshing) return;
    this._refreshing = true;
    this._refreshBtn.disabled = true;
    this._refreshBtn.textContent = "Syncing…";
    this._updateStatus("Fetching latest catalog from webapps.neurodesk.org…");
    try {
      const res = await this._store.refresh();
      if (res.ok) {
        this._updateStatus(`Synced ${res.count} Neurodesk webapps from webapps.neurodesk.org.`);
      } else {
        this._updateStatus(res.error);
      }
    } finally {
      this._refreshing = false;
      this._refreshBtn.disabled = false;
      this._refreshBtn.textContent = "Refresh";
    }
  }

  private _renderList(): void {
    const filtered = filterWebapps(this._store.state.apps, {
      query: this._searchInput.value,
      category: this._catSelect.value,
      inputFormat: this._inputFormat,
    });
    this._countEl.textContent =
      filtered.length === this._store.state.apps.length
        ? `${filtered.length} apps`
        : `${filtered.length} / ${this._store.state.apps.length}`;

    this._listEl.replaceChildren();
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:16px 8px;text-align:center;color:var(--jp-ui-font-color2);";
      empty.textContent = "No Neurodesk webapps match your current search or filter.";
      this._listEl.append(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const app of filtered) {
      const safeUrl = validateWebappUrl(app.url);
      if (!safeUrl) continue;

      const card = document.createElement("div");
      card.className = "nd-webapp-card";
      card.dataset.appId = app.id;
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px 9px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:5px;";

      const top = document.createElement("div");
      top.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:8px;";

      const title = document.createElement("div");
      title.style.cssText = "font-weight:600;font-size:12.5px;color:var(--jp-ui-font-color0);";
      title.textContent = app.title;

      const openLink = document.createElement("a");
      openLink.href = safeUrl;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.textContent = "Open ↗";
      openLink.title = `Open ${app.title} on webapps.neurodesk.org`;
      openLink.style.cssText = LINK_BTN_CSS;

      top.append(title, openLink);

      const desc = document.createElement("div");
      desc.style.cssText = "font-size:11.5px;color:var(--jp-ui-font-color2);line-height:1.35;";
      desc.textContent = app.description;

      const badges = document.createElement("div");
      badges.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;";
      for (const cat of app.categories.slice(0, 2)) {
        badges.append(makeBadge(categoryLabel(cat), "accent"));
      }
      if (app.inputs.length > 0) {
        badges.append(makeBadge(app.inputs.slice(0, 3).join(", ").toUpperCase(), "neutral"));
      }
      badges.append(
        makeBadge(
          hardwareLabel(app.hardware),
          app.hardware === "webgpu-required" ? "warn" : "neutral",
        ),
      );
      if (app.remoteCompute) {
        badges.append(makeBadge("Compute server", "ok"));
      }
      if (app.experimental) {
        badges.append(makeBadge("Experimental", "warn"));
      }

      card.append(top, desc, badges);

      const pairings = localPairingsForWebapp(app.id);
      if (pairings.length > 0) {
        const localRow = document.createElement("div");
        localRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px;margin-top:3px;";
        for (const p of pairings) {
          const localBtn = document.createElement("button");
          localBtn.type = "button";
          localBtn.className = "nd-webapp-local-btn";
          localBtn.dataset.descriptorId = p.descriptorId;
          localBtn.textContent = p.label;
          localBtn.title = "Open local Neurodesk Tool Form without leaving JupyterLite";
          localBtn.style.cssText = BTN_CSS;
          localBtn.addEventListener("click", () => {
            void this._app.commands.execute(CMD_OPEN_TOOL_FORMS, { tool: p.descriptorId });
          });
          localRow.append(localBtn);
        }
        card.append(localRow);
      }

      frag.append(card);
    }
    this._listEl.append(frag);
  }

  override dispose(): void {
    this._unsub();
    super.dispose();
  }
}

interface HandoffContext {
  wsPath: string;
  basename: string;
  isDir: boolean;
  sizeBytes?: number;
  mountedFolder?: string;
}

/**
 * Honest, popup-safe two-step dialog for opening a workspace file/folder in a Neurodesk Webapp.
 * Step 1: Save a local copy to Downloads (or note that the file is already inside a mounted folder).
 * Step 2: Click a real `<a target="_blank" rel="noopener noreferrer">` to open the webapp (zero path leakage in URL).
 */
class OpenInWebappDialogBody extends Widget {
  private readonly _ctx: HandoffContext;
  private readonly _allApps: readonly WebappEntry[];
  private readonly _compatibleApps: readonly WebappEntry[];
  private readonly _searchInput: HTMLInputElement;
  private readonly _showAllCheckbox: HTMLInputElement;
  private readonly _listEl: HTMLDivElement;

  constructor(
    ctx: HandoffContext,
    allApps: readonly WebappEntry[],
    onRunLocal?: (descriptorId: string, prefillPath?: string) => void,
  ) {
    super();
    this._ctx = ctx;
    this._allApps = allApps;
    const match = compatibleWebappsForPath(ctx.wsPath, ctx.isDir, allApps);
    this._compatibleApps = match.apps;

    this.addClass("nd-webapp-handoff-dialog");
    this.node.style.cssText =
      "display:flex;flex-direction:column;gap:10px;min-width:460px;max-width:580px;max-height:70vh;font-size:12px;color:var(--jp-ui-font-color1);";

    // Optional local Neurodesk runner callout (above Step 1 — zero download needed!)
    const localMatches = localToolsForWorkspacePath(ctx.wsPath, ctx.isDir);
    if (localMatches.length > 0 && onRunLocal) {
      const localBox = document.createElement("div");
      localBox.className = "nd-webapp-local-box";
      localBox.style.cssText =
        "border:1px solid rgba(148, 188, 97, 0.45);border-radius:6px;padding:8px 10px;background:rgba(148, 188, 97, 0.08);display:flex;flex-direction:column;gap:6px;";
      const localHead = document.createElement("div");
      localHead.style.cssText = "font-weight:600;font-size:12px;display:flex;align-items:center;gap:6px;";
      localHead.textContent = "Run locally in Neurodesk (no download needed)";
      const localBtns = document.createElement("div");
      localBtns.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;";
      for (const tool of localMatches) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "nd-webapp-local-handoff-btn";
        b.dataset.descriptorId = tool.descriptorId;
        b.textContent = tool.label;
        b.style.cssText = BTN_CSS;
        b.addEventListener("click", () => {
          onRunLocal(tool.descriptorId, tool.prefillInput ? ctx.wsPath : undefined);
        });
        localBtns.append(b);
      }
      localBox.append(localHead, localBtns);
      this.node.append(localBox);
    }

    // Intro explanation (honest cross-origin model)
    const intro = document.createElement("div");
    intro.style.cssText = "font-size:11.5px;color:var(--jp-ui-font-color2);line-height:1.4;";
    intro.textContent =
      "Neurodesk Webapps run locally in your browser on webapps.neurodesk.org (a separate origin), so scans stay on your device and cannot be transferred automatically across origins.";
    this.node.append(intro);

    // Step 1 box
    const step1 = document.createElement("div");
    step1.className = "nd-webapp-step1";
    step1.style.cssText =
      "border:1px solid var(--jp-border-color2);border-radius:6px;padding:9px 10px;background:var(--jp-layout-color2);display:flex;flex-direction:column;gap:6px;";

    const step1Head = document.createElement("div");
    step1Head.style.cssText = "font-weight:600;font-size:12px;display:flex;align-items:center;gap:6px;";
    step1Head.textContent = "Step 1 — Prepare your local data";
    step1.append(step1Head);

    const step1Detail = document.createElement("div");
    step1Detail.style.cssText = "font-size:11.5px;color:var(--jp-ui-font-color2);line-height:1.4;";

    const step1Status = document.createElement("div");
    step1Status.className = "nd-webapp-download-status";
    step1Status.style.cssText = "font-size:11px;min-height:15px;";

    if (ctx.isDir) {
      step1Detail.textContent = ctx.mountedFolder
        ? `This folder is already on your computer inside your mounted local folder (${ctx.wsPath}). No download is needed — select it directly after opening the webapp.`
        : `${match.note}`;
      step1.append(step1Detail);
    } else if (ctx.mountedFolder) {
      step1Head.append(makeBadge("Already on your computer", "ok"));
      step1Detail.textContent =
        `This file lives inside your mounted local folder (${ctx.wsPath}). No download is needed — select it directly on your computer after opening a webapp below.`;
      step1.append(step1Detail);

      const copyRow = document.createElement("div");
      copyRow.style.cssText = "display:flex;align-items:center;gap:8px;margin-top:2px;";
      const saveCopyBtn = this._makeDownloadButton("Save a copy to Downloads anyway", step1Status, false);
      copyRow.append(saveCopyBtn);
      step1.append(copyRow, step1Status);
    } else {
      const sizeText = ctx.sizeBytes !== undefined ? ` (${formatBytes(ctx.sizeBytes)})` : "";
      step1Detail.textContent =
        `Save "${ctx.basename}"${sizeText} from the browser workspace to your computer's Downloads folder, then pick it inside the webapp.`;
      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";
      const saveBtn = this._makeDownloadButton(`Save ${ctx.basename} to Downloads`, step1Status, true);
      btnRow.append(saveBtn);
      step1.append(step1Detail, btnRow, step1Status);
    }
    this.node.append(step1);

    // Step 2 box
    const step2 = document.createElement("div");
    step2.className = "nd-webapp-step2";
    step2.style.cssText = "display:flex;flex-direction:column;gap:6px;min-height:0;flex:1 1 auto;";

    const step2Head = document.createElement("div");
    step2Head.style.cssText = "font-weight:600;font-size:12px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
    step2Head.textContent = `Step 2 — Open a compatible webapp`;
    step2Head.append(makeBadge(match.formatLabel, "accent"));
    step2.append(step2Head);

    const filterRow = document.createElement("div");
    filterRow.style.cssText = "display:flex;align-items:center;gap:8px;";
    this._searchInput = document.createElement("input");
    this._searchInput.type = "search";
    this._searchInput.placeholder = "Filter webapps…";
    this._searchInput.style.cssText = `${FIELD_CSS}flex:1 1 auto;`;
    this._searchInput.addEventListener("input", () => this._renderList());

    const showAllLabel = document.createElement("label");
    showAllLabel.style.cssText =
      "display:inline-flex;align-items:center;gap:4px;font-size:11px;white-space:nowrap;cursor:pointer;color:var(--jp-ui-font-color2);";
    this._showAllCheckbox = document.createElement("input");
    this._showAllCheckbox.type = "checkbox";
    this._showAllCheckbox.checked = this._compatibleApps.length === 0;
    this._showAllCheckbox.addEventListener("change", () => this._renderList());
    showAllLabel.append(this._showAllCheckbox, `Show all (${allApps.length})`);

    filterRow.append(this._searchInput, showAllLabel);
    step2.append(filterRow);

    this._listEl = document.createElement("div");
    this._listEl.className = "nd-webapp-handoff-list";
    this._listEl.style.cssText =
      "overflow-y:auto;max-height:280px;display:flex;flex-direction:column;gap:6px;padding-right:2px;";
    step2.append(this._listEl);

    this.node.append(step2);
    this._renderList();
  }

  private _makeDownloadButton(
    label: string,
    statusEl: HTMLDivElement,
    primary: boolean,
  ): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nd-webapp-save-btn";
    btn.textContent = label;
    btn.style.cssText = primary
      ? "padding:5px 11px;border:1px solid var(--jp-brand-color1, #38bdf8);border-radius:4px;background:var(--jp-brand-color1, #0284c7);color:#fff;cursor:pointer;font-size:11.5px;font-weight:600;"
      : BTN_CSS;

    btn.addEventListener("click", async () => {
      if (this._ctx.sizeBytes !== undefined && this._ctx.sizeBytes > MAX_BROWSER_DOWNLOAD_BYTES) {
        statusEl.style.color = "#f5c46b";
        statusEl.textContent =
          `File is ${formatBytes(this._ctx.sizeBytes)} (> ${formatBytes(MAX_BROWSER_DOWNLOAD_BYTES)} single-file download limit). Mount a local folder to access large scans directly.`;
        return;
      }
      btn.disabled = true;
      statusEl.style.color = "var(--jp-ui-font-color2)";
      statusEl.textContent = "Reading file from workspace…";
      try {
        // Bound read to cap + 1 byte so a missing stat or mid-dialog file growth
        // cannot bypass the cap or exhaust browser memory.
        const bytes = await getBridge().readRange(
          this._ctx.wsPath,
          0,
          MAX_BROWSER_DOWNLOAD_BYTES + 1,
        );
        if (bytes.byteLength > MAX_BROWSER_DOWNLOAD_BYTES) {
          statusEl.style.color = "#f5c46b";
          statusEl.textContent =
            `File exceeds ${formatBytes(MAX_BROWSER_DOWNLOAD_BYTES)} single-file download limit. Mount a local folder to access large scans directly.`;
          return;
        }
        triggerFileDownload(this._ctx.basename, bytes);
        statusEl.style.color = "#94bc61";
        statusEl.textContent =
          `✓ Saved "${this._ctx.basename}" (${formatBytes(bytes.byteLength)}) to Downloads — now click Open ↗ on a webapp below.`;
      } catch (err) {
        statusEl.style.color = "#ff6b6b";
        statusEl.textContent = `Download failed: ${errorMessage(err)}`;
      } finally {
        btn.disabled = false;
      }
    });
    return btn;
  }

  private _renderList(): void {
    const pool = this._showAllCheckbox.checked ? this._allApps : this._compatibleApps;
    const filtered = filterWebapps(pool, { query: this._searchInput.value });
    this._listEl.replaceChildren();

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "padding:12px;text-align:center;color:var(--jp-ui-font-color2);";
      empty.textContent = "No matching webapps. Try clearing the search or checking Show all.";
      this._listEl.append(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const app of filtered) {
      const safeUrl = validateWebappUrl(app.url);
      if (!safeUrl) continue;

      const row = document.createElement("div");
      row.className = "nd-webapp-handoff-row";
      row.dataset.appId = app.id;
      row.style.cssText =
        "display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 9px;border:1px solid var(--jp-border-color2);border-radius:5px;background:var(--jp-layout-color0);";

      const info = document.createElement("div");
      info.style.cssText = "display:flex;flex-direction:column;gap:2px;min-width:0;";

      const nameRow = document.createElement("div");
      nameRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
      const name = document.createElement("strong");
      name.textContent = app.title;
      nameRow.append(
        name,
        makeBadge(
          hardwareLabel(app.hardware),
          app.hardware === "webgpu-required" ? "warn" : "neutral",
        ),
      );

      const desc = document.createElement("div");
      desc.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
      desc.textContent = app.description;

      info.append(nameRow, desc);

      const openLink = document.createElement("a");
      openLink.className = "nd-webapp-open-link";
      openLink.href = safeUrl;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.textContent = "Open ↗";
      openLink.title = `Open ${app.title} at ${safeUrl}`;
      openLink.style.cssText = LINK_BTN_CSS;

      row.append(info, openLink);
      frag.append(row);
    }
    this._listEl.append(frag);
  }
}

async function detectMountedFolder(wsPath: string): Promise<string | undefined> {
  const topSegment = wsPath.split("/")[0];
  if (!topSegment) return undefined;
  try {
    const entries = await getBridge().list("");
    const hit = entries.find((e) => e.name === topSegment && e.mounted === true);
    return hit ? hit.name : undefined;
  } catch {
    return undefined;
  }
}

export const neurodeskWebappsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:webapps",
  description:
    "Adds the Neurodesk Webapps catalog sidebar (webapps.neurodesk.org) and popup-safe Open in Neurodesk Webapp handoff dialog.",
  autoStart: true,
  optional: [IFileBrowserFactory, ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    browserFactory: IFileBrowserFactory | null,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    const { commands, shell, contextMenu } = app;
    const store = new WebappsCatalogStore();
    const panel = new WebappsPanel(app, store);
    shell.add(panel, "left", { rank: 650 });

    commands.addCommand(CMD_OPEN_WEBAPPS_CATALOG, {
      label: "Neurodesk Webapps",
      caption: "Browse browser-native neuroimaging webapps from webapps.neurodesk.org",
      icon: WEBAPPS_ICON,
      execute: () => {
        shell.activateById(panel.id);
      },
    });

    commands.addCommand(CMD_OPEN_IN_WEBAPP, {
      label: "Open in Neurodesk Webapp…",
      caption: "Prepare a local file or folder and open a compatible tool on webapps.neurodesk.org",
      icon: WEBAPPS_ICON,
      execute: async (args) => {
        let rawPath = typeof args.path === "string" ? args.path : "";
        let isDir = typeof args.isDir === "boolean" ? args.isDir : undefined;

        if (!rawPath && browserFactory?.tracker.currentWidget) {
          const item = browserFactory.tracker.currentWidget.selectedItems().next().value;
          if (item) {
            rawPath = item.path;
            isDir = item.type === "directory";
          }
        }
        const wsPath = stripDrivePrefix(rawPath);
        if (!wsPath) {
          shell.activateById(panel.id);
          return;
        }

        let sizeBytes: number | undefined;
        try {
          const st = await getBridge().stat(wsPath);
          isDir = st.dir;
          if (!st.dir) sizeBytes = st.size;
        } catch {
          // Proceed with best-effort metadata if stat fails.
        }

        const mountedFolder = await detectMountedFolder(wsPath);
        const basename = wsPath.split("/").pop() || wsPath;
        let pendingLocalLaunch: { tool: string; input?: string } | undefined;
        let activeDialog: Dialog<unknown> | undefined;
        const body = new OpenInWebappDialogBody(
          {
            wsPath,
            basename,
            isDir: Boolean(isDir),
            sizeBytes,
            mountedFolder,
          },
          store.state.apps,
          (descriptorId, prefillPath) => {
            pendingLocalLaunch = { tool: descriptorId, input: prefillPath };
            activeDialog?.resolve(0);
          },
        );

        activeDialog = new Dialog({
          title: `Open "${basename}" in Neurodesk Webapp`,
          body,
          buttons: [Dialog.okButton({ label: "Close" })],
        });
        await activeDialog.launch();
        if (pendingLocalLaunch) {
          await commands.execute(CMD_OPEN_TOOL_FORMS, pendingLocalLaunch);
        }
      },
    });

    contextMenu.addItem({
      command: CMD_OPEN_IN_WEBAPP,
      selector: ".jp-DirListing-item",
      rank: 12,
    });

    palette?.addItem({ command: CMD_OPEN_WEBAPPS_CATALOG, category: "Neurodesk" });
    palette?.addItem({ command: CMD_OPEN_IN_WEBAPP, category: "Neurodesk" });

    launcher?.add({
      command: CMD_OPEN_WEBAPPS_CATALOG,
      category: "Neurodesk",
      rank: 6,
    });
  },
};
