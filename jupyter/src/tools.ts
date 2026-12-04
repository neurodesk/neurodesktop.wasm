import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { showErrorMessage } from "@jupyterlab/apputils";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge, type CatalogTool } from "./bridge";

const NEURODESK_ICON = new LabIcon({
  name: "neurodesk:tools-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12h8M12 8v8"/></svg>`,
});

class NeurodeskToolsPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _statusEl: HTMLDivElement;
  private readonly _filterInput: HTMLInputElement;
  private readonly _catSelect: HTMLSelectElement;
  private readonly _loadBtn: HTMLButtonElement;
  private readonly _listEl: HTMLDivElement;
  private _tools: CatalogTool[] = [];
  private _loading = false;

  constructor(app: JupyterFrontEnd) {
    super();
    this._app = app;
    this.id = "neurodesk-tools-panel";
    this.title.icon = NEURODESK_ICON;
    this.title.caption = "Neurodesk Tools & Modules";
    this.addClass("nd-tools-panel");

    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const header = document.createElement("div");
    header.style.cssText = "padding:10px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:8px;";

    const titleRow = document.createElement("div");
    titleRow.style.cssText = "font-weight:600;font-size:13px;";
    titleRow.textContent = "Neurodesk Tools & Modules";
    header.append(titleRow);

    this._statusEl = document.createElement("div");
    this._statusEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    this._statusEl.textContent = "Catalog not loaded yet (VM stays idle until requested).";
    header.append(this._statusEl);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;";

    this._loadBtn = document.createElement("button");
    this._loadBtn.type = "button";
    this._loadBtn.textContent = "Load Catalog";
    this._loadBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    this._loadBtn.addEventListener("click", () => void this._loadCatalog());
    actions.append(this._loadBtn);

    const sampleBtn = document.createElement("button");
    sampleBtn.type = "button";
    sampleBtn.textContent = "Sample MNI152";
    sampleBtn.title = "Download MNI152 sample brain volume and open in NiiVue";
    sampleBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    sampleBtn.addEventListener("click", () => void this._app.commands.execute("neurodesk:load-sample-mni152"));
    actions.append(sampleBtn);

    const cloneBtn = document.createElement("button");
    cloneBtn.type = "button";
    cloneBtn.textContent = "Git Clone…";
    cloneBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    cloneBtn.addEventListener("click", () => void this._app.commands.execute("neurodesk:git-clone"));
    actions.append(cloneBtn);

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.textContent = "Export /data";
    exportBtn.style.cssText =
      "padding:4px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    exportBtn.addEventListener("click", () => void this._app.commands.execute("neurodesk:export-workspace"));
    actions.append(exportBtn);

    header.append(actions);

    const filterRow = document.createElement("div");
    filterRow.style.cssText = "display:flex;gap:6px;";
    this._filterInput = document.createElement("input");
    this._filterInput.type = "search";
    this._filterInput.placeholder = "Filter tools (fsl, niimath, ants…)";
    this._filterInput.style.cssText =
      "flex:1;min-width:0;padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-input-active-background, var(--jp-layout-color0));color:var(--jp-ui-font-color1);font-size:12px;";
    this._filterInput.addEventListener("input", () => this._renderList());

    this._catSelect = document.createElement("select");
    this._catSelect.style.cssText =
      "max-width:110px;padding:4px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:11px;";
    this._catSelect.innerHTML = '<option value="">All categories</option>';
    this._catSelect.addEventListener("change", () => this._renderList());

    filterRow.append(this._filterInput, this._catSelect);
    header.append(filterRow);

    this._listEl = document.createElement("div");
    this._listEl.style.cssText = "flex:1 1 auto;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;";

    this.node.append(header, this._listEl);
  }

  private async _loadCatalog(): Promise<void> {
    if (this._loading) return;
    this._loading = true;
    this._loadBtn.disabled = true;
    this._statusEl.textContent = "Booting CVMFS and loading Neurodesk tool catalog…";
    try {
      const tools = await getBridge().catalog();
      this._tools = tools;
      const cats = new Set<string>();
      for (const t of tools) {
        for (const c of t.categories) cats.add(c);
      }
      this._catSelect.replaceChildren();
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = "All categories";
      this._catSelect.append(allOpt);
      for (const c of [...cats].sort((a, b) => a.localeCompare(b))) {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        this._catSelect.append(opt);
      }
      this._statusEl.textContent = `${tools.length} arm64 Neurodesk tools available · ${getBridge().runtimeStatus()}`;
      this._loadBtn.textContent = "Refresh Catalog";
      this._renderList();
    } catch (err) {
      this._statusEl.textContent = `Could not load catalog: ${errorMessage(err)}`;
    } finally {
      this._loading = false;
      this._loadBtn.disabled = false;
    }
  }

  private _renderList(): void {
    this._listEl.replaceChildren();
    if (!this._tools.length) {
      const empty = document.createElement("div");
      empty.style.cssText = "color:var(--jp-ui-font-color2);padding:8px 2px;";
      empty.textContent = 'Click "Load Catalog" above to browse Neurodesk containers and modules from CVMFS.';
      this._listEl.append(empty);
      return;
    }
    const q = this._filterInput.value.trim().toLowerCase();
    const cat = this._catSelect.value;
    const filtered = this._tools.filter((t) => {
      if (cat && !t.categories.includes(cat)) return false;
      if (!q) return true;
      return t.tool.toLowerCase().includes(q)
        || (t.description ?? "").toLowerCase().includes(q)
        || t.categories.some((c) => c.toLowerCase().includes(q));
    });

    if (!filtered.length) {
      const none = document.createElement("div");
      none.style.cssText = "color:var(--jp-ui-font-color2);padding:8px 2px;";
      none.textContent = "No matching tools.";
      this._listEl.append(none);
      return;
    }

    for (const item of filtered.slice(0, 120)) {
      const card = document.createElement("div");
      card.style.cssText =
        "border:1px solid var(--jp-border-color2);border-radius:6px;padding:8px;background:var(--jp-layout-color0);display:flex;flex-direction:column;gap:4px;";

      const head = document.createElement("div");
      head.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;gap:6px;";
      const nameEl = document.createElement("strong");
      nameEl.textContent = item.tool;
      const verEl = document.createElement("span");
      verEl.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
      verEl.textContent = item.latestVersion;
      head.append(nameEl, verEl);
      card.append(head);

      if (item.description) {
        const desc = document.createElement("div");
        desc.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);line-height:1.35;";
        desc.textContent = item.description.length > 140 ? `${item.description.slice(0, 137)}…` : item.description;
        card.append(desc);
      }

      const btnRow = document.createElement("div");
      btnRow.style.cssText = "display:flex;gap:6px;margin-top:4px;";

      const nbBtn = document.createElement("button");
      nbBtn.type = "button";
      nbBtn.textContent = "Notebook";
      nbBtn.title = `Select ${item.tool} (${item.latestVersion}) and open a new Neurodesk Container notebook`;
      nbBtn.style.cssText =
        "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
      nbBtn.addEventListener("click", async () => {
        try {
          getBridge().selectContainer(item.latestBuild);
          await this._app.commands.execute("notebook:create-new", {
            cwd: "",
            kernelName: "neurodesk-python",
          });
        } catch (err) {
          void showErrorMessage("Could not create notebook", errorMessage(err));
        }
      });

      const termBtn = document.createElement("button");
      termBtn.type = "button";
      termBtn.textContent = `ml ${item.tool}`;
      termBtn.title = `Open Modules shell terminal and load ${item.tool}`;
      termBtn.style.cssText =
        "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
      termBtn.addEventListener("click", async () => {
        try {
          const widget = await this._app.commands.execute("terminal:create-new", {});
          const session = (widget as { content?: { session?: { send?: (msg: { type: string; content: string[] }) => void } } } | null)?.content?.session;
          session?.send?.({ type: "stdin", content: [`ml ${item.tool}/${item.latestVersion}\n`] });
        } catch (err) {
          void showErrorMessage("Could not open terminal", errorMessage(err));
        }
      });

      btnRow.append(nbBtn, termBtn);
      card.append(btnRow);
      this._listEl.append(card);
    }
  }
}

export const neurodeskToolsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:tools-sidebar",
  description: "Adds a Neurodesk Tools & Modules explorer sidebar to JupyterLab.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new NeurodeskToolsPanel(app);
    app.shell.add(panel, "left", { rank: 350 });
  },
};
