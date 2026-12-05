import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget, showErrorMessage } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeToolDescriptor,
  type BridgeToolInput,
} from "./bridge";

export const CMD_OPEN_TOOL_FORMS = "neurodesk:open-tool-forms";

const BTN_CSS =
  "padding:5px 10px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:12px;";
const PRIMARY_CSS =
  "padding:5px 12px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:12px;";
const FIELD_CSS =
  "width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function previewCommand(descriptor: BridgeToolDescriptor, values: Record<string, string | number | boolean | undefined>): string {
  const byKey = new Map(descriptor.inputs.map((i) => [i["value-key"], i]));
  const parts: string[] = [];
  for (const tok of descriptor["command-line"].trim().split(/\s+/)) {
    const inp = byKey.get(tok);
    if (!inp) {
      parts.push(tok);
      continue;
    }
    const v = values[inp.id];
    if (v === undefined || v === "" || v === false) continue;
    if (inp["command-line-flag"]) parts.push(inp["command-line-flag"]);
    if (inp.type === "Flag") continue;
    parts.push(String(v));
  }
  return parts.join(" ");
}

function buildReproducibleNotebook(
  descriptor: BridgeToolDescriptor,
  argv: string[],
  outputs: string[],
) {
  const image = descriptor["container-image"].image;
  const niiOut = outputs.find((p) => /\.nii(\.gz)?$/i.test(p));
  const cells: object[] = [
    {
      cell_type: "markdown",
      metadata: {},
      source: [`# ${descriptor.name}\n\n`, `${descriptor.description}\n`],
    },
    {
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: [
        "import subprocess\n",
        "import module\n",
        `module.load(${JSON.stringify(image)})\n`,
        `subprocess.run(${JSON.stringify(argv)}, check=True)\n`,
      ],
    },
  ];
  if (niiOut) {
    cells.push({
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: [
        "from ipyniivue import NiiVue\n",
        "nv = NiiVue(height=420)\n",
        `nv.load_volumes([{"path": ${JSON.stringify(`/data/${niiOut}`)}}])\n`,
        "nv\n",
      ],
    });
  }
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: {
        name: "neurodesk-python",
        display_name: "Neurodesk Container (Python)",
        language: "python",
      },
      language_info: { name: "python" },
    },
    cells,
  };
}

class ToolFormsWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _descriptors: BridgeToolDescriptor[];
  private readonly _toolSelect: HTMLSelectElement;
  private readonly _descEl: HTMLDivElement;
  private readonly _fieldsEl: HTMLDivElement;
  private readonly _previewEl: HTMLPreElement;
  private readonly _logEl: HTMLPreElement;
  private readonly _runBtn: HTMLButtonElement;
  private _current: BridgeToolDescriptor;
  private _values: Record<string, string | number | boolean | undefined> = {};
  private _workspaceItems: { path: string; dir: boolean }[] = [];
  private _running = false;

  constructor(app: JupyterFrontEnd, initialTool?: string) {
    super();
    this._app = app;
    this._descriptors = getBridge().toolDescriptors();
    this._current = this._descriptors.find((d) => d.name === initialTool) ?? this._descriptors[0];

    this.addClass("nd-tool-forms");
    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow-y:auto;padding:16px 20px;box-sizing:border-box;gap:14px;font-family:var(--jp-ui-font-family);font-size:13px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const header = document.createElement("div");
    header.style.cssText = "display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;";

    const title = document.createElement("h2");
    title.style.cssText = "margin:0;font-size:16px;";
    title.textContent = "Neurodesk Tool Runner (Boutiques Forms)";

    const pickerRow = document.createElement("div");
    pickerRow.style.cssText = "display:flex;align-items:center;gap:8px;";
    this._toolSelect = document.createElement("select");
    this._toolSelect.setAttribute("aria-label", "Select neuroimaging tool");
    this._toolSelect.style.cssText = `${FIELD_CSS}width:auto;min-width:160px;`;
    for (const d of this._descriptors) {
      const opt = document.createElement("option");
      opt.value = d.name;
      opt.textContent = d.name;
      if (d.name === this._current.name) opt.selected = true;
      this._toolSelect.append(opt);
    }
    this._toolSelect.addEventListener("change", () => {
      const next = this._descriptors.find((d) => d.name === this._toolSelect.value);
      if (next) {
        this._current = next;
        this._resetDefaults();
        this._renderFields();
      }
    });

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.textContent = "Refresh /data";
    refreshBtn.style.cssText = BTN_CSS;
    refreshBtn.addEventListener("click", () => void this._refreshWorkspaceFiles());

    pickerRow.append(this._toolSelect, refreshBtn);
    header.append(title, pickerRow);

    this._descEl = document.createElement("div");
    this._descEl.style.cssText = "font-size:12px;color:var(--jp-ui-font-color2);";

    this._fieldsEl = document.createElement("div");
    this._fieldsEl.style.cssText = "display:flex;flex-direction:column;gap:12px;max-width:680px;";

    const previewWrap = document.createElement("div");
    previewWrap.style.cssText = "max-width:680px;";
    const prevLabel = document.createElement("div");
    prevLabel.style.cssText = "font-size:11px;font-weight:600;color:var(--jp-ui-font-color2);margin-bottom:4px;";
    prevLabel.textContent = "Command Preview";
    this._previewEl = document.createElement("pre");
    this._previewEl.style.cssText =
      "margin:0;padding:8px 10px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-family:var(--jp-code-font-family);font-size:12px;overflow-x:auto;";
    previewWrap.append(prevLabel, this._previewEl);

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;max-width:680px;";

    this._runBtn = document.createElement("button");
    this._runBtn.type = "button";
    this._runBtn.textContent = "Run Tool";
    this._runBtn.style.cssText = PRIMARY_CSS;
    this._runBtn.addEventListener("click", () => void this._runTool());

    const nbBtn = document.createElement("button");
    nbBtn.type = "button";
    nbBtn.textContent = "Open as Notebook";
    nbBtn.title = "Create a reproducible .ipynb notebook with this command and open it";
    nbBtn.style.cssText = BTN_CSS;
    nbBtn.addEventListener("click", () => void this._openAsNotebook());

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.textContent = "Copy CLI Command";
    copyBtn.style.cssText = BTN_CSS;
    copyBtn.addEventListener("click", () => {
      try {
        const argv = getBridge().buildToolArgv(this._current.name, { ...this._values });
        const cmd = `ml ${this._current["container-image"].image} && ${argv.map(shellQuote).join(" ")}`;
        void navigator.clipboard?.writeText(cmd).then(
          () => { this._logEl.textContent = `Copied: ${cmd}`; },
          () => { this._logEl.textContent = cmd; },
        );
      } catch (err) {
        this._logEl.textContent = errorMessage(err);
      }
    });

    actions.append(this._runBtn, nbBtn, copyBtn);

    this._logEl = document.createElement("pre");
    this._logEl.style.cssText =
      "margin:0;max-width:680px;min-height:90px;max-height:240px;overflow:auto;padding:8px 10px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-family:var(--jp-code-font-family);font-size:11px;white-space:pre-wrap;";
    this._logEl.textContent = "Ready. niimath and dcm2niix run in WebAssembly with zero VM boot; FSL tools run in the Neurodesk Linux VM.";

    this.node.append(header, this._descEl, this._fieldsEl, previewWrap, actions, this._logEl);

    this._resetDefaults();
    this._renderFields();
    void this._refreshWorkspaceFiles();
  }

  private _resetDefaults(): void {
    this._values = {};
    for (const inp of this._current.inputs) {
      if (inp["default-value"] !== undefined) {
        this._values[inp.id] = inp["default-value"];
      }
    }
  }

  private async _refreshWorkspaceFiles(): Promise<void> {
    const bridge = getBridge();
    const items: { path: string; dir: boolean }[] = [];
    const walk = async (dir: string, depth: number) => {
      let entries;
      try {
        entries = await bridge.list(dir);
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        items.push({ path: e.path, dir: e.dir });
        if (e.dir && depth < 3) await walk(e.path, depth + 1);
      }
    };
    await walk("", 0);
    this._workspaceItems = items;
    this._renderFields();
  }

  private _updatePreview(): void {
    this._previewEl.textContent = previewCommand(this._current, this._values);
  }

  private _renderFields(): void {
    this._descEl.textContent = `${this._current.description} (container: ${this._current["container-image"].image})`;
    this._fieldsEl.replaceChildren();
    const presetsMap = this._current.custom?.neurodesk?.presets ?? {};

    for (const inp of this._current.inputs) {
      this._fieldsEl.append(this._renderInput(inp, presetsMap[inp.id]));
    }
    this._updatePreview();
  }

  private _renderInput(
    inp: BridgeToolInput,
    presets?: { label: string; value: string }[],
  ): HTMLDivElement {
    const wrap = document.createElement("div");
    wrap.style.cssText = "display:flex;flex-direction:column;gap:4px;";

    const label = document.createElement("label");
    label.style.cssText = "font-weight:600;font-size:12px;";
    label.textContent = inp.optional ? `${inp.name} (optional)` : inp.name;
    wrap.append(label);

    if (inp.description) {
      const help = document.createElement("div");
      help.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
      help.textContent = inp.description;
      wrap.append(help);
    }

    if (inp.type === "Flag") {
      const checkLabel = document.createElement("label");
      checkLabel.style.cssText = "display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12px;";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(this._values[inp.id]);
      cb.addEventListener("change", () => {
        this._values[inp.id] = cb.checked;
        this._updatePreview();
      });
      checkLabel.append(cb, document.createTextNode(inp["command-line-flag"] || inp.name));
      wrap.append(checkLabel);
      return wrap;
    }

    if (inp.type === "File") {
      const accept = inp.accept;
      const matching = this._workspaceItems.filter((item) => {
        if (accept?.length) {
          return !item.dir && accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
        }
        return true;
      });

      const row = document.createElement("div");
      row.style.cssText = "display:flex;gap:6px;";

      const sel = document.createElement("select");
      sel.setAttribute("aria-label", inp.name);
      sel.style.cssText = `${FIELD_CSS}flex:1;`;
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = matching.length ? "— Choose from /data —" : "— No matching files in /data —";
      sel.append(blank);
      for (const m of matching) {
        const opt = document.createElement("option");
        opt.value = m.path;
        opt.textContent = m.dir ? `${m.path}/` : m.path;
        if (String(this._values[inp.id] ?? "") === m.path) opt.selected = true;
        sel.append(opt);
      }

      const custom = document.createElement("input");
      custom.type = "text";
      custom.placeholder = "or type /data relative path…";
      custom.value = String(this._values[inp.id] ?? "");
      custom.style.cssText = `${FIELD_CSS}flex:1;`;

      sel.addEventListener("change", () => {
        this._values[inp.id] = sel.value || undefined;
        custom.value = sel.value;
        this._updatePreview();
      });
      custom.addEventListener("input", () => {
        this._values[inp.id] = custom.value.trim() || undefined;
        sel.value = matching.some((m) => m.path === custom.value.trim()) ? custom.value.trim() : "";
        this._updatePreview();
      });

      row.append(sel, custom);
      wrap.append(row);
      return wrap;
    }

    if (inp["value-choices"]?.length) {
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", inp.name);
      sel.style.cssText = FIELD_CSS;
      if (inp.optional) {
        const none = document.createElement("option");
        none.value = "";
        none.textContent = "(default)";
        sel.append(none);
      }
      for (const choice of inp["value-choices"]) {
        const opt = document.createElement("option");
        opt.value = String(choice);
        opt.textContent = String(choice);
        if (String(this._values[inp.id] ?? "") === String(choice)) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener("change", () => {
        this._values[inp.id] = sel.value || undefined;
        this._updatePreview();
      });
      wrap.append(sel);
      return wrap;
    }

    const input = document.createElement("input");
    input.type = inp.type === "Number" ? "number" : "text";
    if (inp.type === "Number") input.step = "any";
    input.value = this._values[inp.id] !== undefined ? String(this._values[inp.id]) : "";
    input.style.cssText = FIELD_CSS;
    input.addEventListener("input", () => {
      const raw = input.value.trim();
      this._values[inp.id] = raw === "" ? undefined : inp.type === "Number" ? Number(raw) : raw;
      this._updatePreview();
    });
    wrap.append(input);

    if (presets?.length) {
      const chips = document.createElement("div");
      chips.style.cssText = "display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;";
      for (const p of presets) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.textContent = p.label;
        chip.style.cssText =
          "padding:2px 7px;border:1px solid var(--jp-border-color1);border-radius:12px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
        chip.addEventListener("click", () => {
          this._values[inp.id] = p.value;
          input.value = p.value;
          this._updatePreview();
        });
        chips.append(chip);
      }
      wrap.append(chips);
    }

    return wrap;
  }

  private async _runTool(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this._runBtn.disabled = true;
    this._runBtn.textContent = "Running…";
    this._logEl.textContent = `Starting ${this._current.name}…\n`;
    try {
      const result = await getBridge().runToolDescriptor(
        this._current.name,
        { ...this._values },
        (chunk) => {
          this._logEl.textContent += chunk;
          this._logEl.scrollTop = this._logEl.scrollHeight;
        },
      );
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshWorkspaceFiles();
      const mode = result.viaWasm ? "WebAssembly" : "Neurodesk Container";
      this._logEl.textContent += `\nDone (${mode}, exit ${result.exitCode}).`;
      if (result.outputs.length) {
        this._logEl.textContent += ` Outputs: ${result.outputs.join(", ")}`;
      }
      const firstVol = result.outputs.find((p) => /\.nii(\.gz)?$/i.test(p));
      if (result.exitCode === 0 && firstVol) {
        await this._app.commands.execute("docmanager:open", {
          path: firstVol,
          factory: "NiiVue",
        });
      }
    } catch (err) {
      const msg = errorMessage(err);
      this._logEl.textContent += `\nError: ${msg}`;
      void showErrorMessage(`${this._current.name} Failed`, msg);
    } finally {
      this._running = false;
      this._runBtn.disabled = false;
      this._runBtn.textContent = "Run Tool";
    }
  }

  private async _openAsNotebook(): Promise<void> {
    try {
      const bridge = getBridge();
      // Reuse the exact same descriptor validation as Run Tool (never unvalidated shell text).
      const argv = bridge.buildToolArgv(this._current.name, { ...this._values });
      const outVal = typeof this._values.output === "string" ? this._values.output.trim() : "";
      const outputs = outVal ? [outVal] : [];
      const nb = buildReproducibleNotebook(this._current, argv, outputs);
      const safeName = this._current.name.replace(/[^A-Za-z0-9_-]+/g, "_");
      const filename = await bridge.unique("", `${safeName}_pipeline.ipynb`);
      await bridge.write(filename, new TextEncoder().encode(JSON.stringify(nb, null, 2)));
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._app.commands.execute("docmanager:open", { path: filename });
    } catch (err) {
      void showErrorMessage("Could Not Create Notebook", errorMessage(err));
    }
  }
}

export const neurodeskFormsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:tool-forms",
  description: "Adds interactive Boutiques neuroimaging tool forms (niimath, FSL BET, dcm2niix).",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    app.commands.addCommand(CMD_OPEN_TOOL_FORMS, {
      label: "Tool Runner (niimath / BET / dcm2niix)",
      caption: "Run neuroimaging tools via interactive Boutiques forms",
      execute: (args) => {
        const tool = typeof args.tool === "string" ? args.tool : undefined;
        const content = new ToolFormsWidget(app, tool);
        const widget = new MainAreaWidget({ content });
        widget.id = `neurodesk-tool-forms-${Date.now()}`;
        widget.title.label = "Tool Runner";
        widget.title.closable = true;
        app.shell.add(widget, "main");
        app.shell.activateById(widget.id);
      },
    });

    palette?.addItem({ command: CMD_OPEN_TOOL_FORMS, category: "Neurodesk" });
    launcher?.add({ command: CMD_OPEN_TOOL_FORMS, category: "Neurodesk", rank: 3 });
  },
};
