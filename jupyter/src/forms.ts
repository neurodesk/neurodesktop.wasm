import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette, MainAreaWidget, showErrorMessage } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  type BridgeToolDescriptor,
  type BridgeToolInput,
  type BridgeToolValue,
} from "./bridge.ts";

import { CMD_OPEN_TOOL_FORMS } from "./command-ids.ts";
export { CMD_OPEN_TOOL_FORMS };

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

function cellId(prefix: string, idx: number): string {
  return `${prefix}-${idx}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildReproducibleNotebook(
  descriptor: BridgeToolDescriptor,
  argv: string[],
  outputs: string[],
  resolvedBuild?: string,
  viaWasm?: boolean,
) {
  const image = descriptor["container-image"].image;
  const loadTarget = resolvedBuild || image;
  const niiOut = outputs.find((p) => /\.nii(\.gz)?$/i.test(p));
  const cells: object[] = [
    {
      id: cellId("md", 0),
      cell_type: "markdown",
      metadata: {},
      source: [
        `# ${descriptor.name}\n\n`,
        `${descriptor.description}\n\n`,
        `- **Container:** \`${loadTarget}\`${viaWasm ? " *(ran via in-browser WebAssembly fast path)*" : ""}\n`,
        `- **Working directory:** \`/data\`\n`,
      ],
    },
    {
      id: cellId("code", 1),
      cell_type: "code",
      execution_count: null,
      metadata: {},
      outputs: [],
      source: [
        "import os, subprocess\n",
        "import module\n",
        "os.chdir('/data')\n",
        `module.load(${JSON.stringify(loadTarget)})\n`,
        `subprocess.run(${JSON.stringify(argv)}, cwd='/data', check=True)\n`,
      ],
    },
  ];
  if (niiOut) {
    cells.push({
      id: cellId("code", 2),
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
  const neurodeskMeta: Record<string, string> = { tool: image };
  if (resolvedBuild) neurodeskMeta.build = resolvedBuild;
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
      neurodesk: neurodeskMeta,
    },
    cells,
  };
}

export class ToolFormsWidget extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _descriptors: BridgeToolDescriptor[];
  private readonly _toolSelect: HTMLSelectElement;
  private readonly _descEl: HTMLDivElement;
  private readonly _fieldsEl: HTMLDivElement;
  private readonly _previewEl: HTMLPreElement;
  private readonly _logEl: HTMLPreElement;
  private readonly _runBtn: HTMLButtonElement;
  private readonly _cancelBtn: HTMLButtonElement;
  private _current: BridgeToolDescriptor;
  private _values: Record<string, BridgeToolValue> = {};
  private _workspaceItems: { path: string; dir: boolean }[] = [];
  private _running = false;
  private _cancelRun: (() => void) | undefined;
  private _lastRunMeta: { descriptorId: string; build?: string; viaWasm?: boolean } | undefined;

  constructor(
    app: JupyterFrontEnd,
    initialTool?: string,
    initialInput?: string,
    initialInputs?: Record<string, string>,
  ) {
    super();
    this._app = app;
    this._descriptors = getBridge().toolDescriptors();
    this._current =
      this._descriptors.find((d) => d.id === initialTool || d.name === initialTool)
      ?? this._descriptors[0];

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
        this._lastRunMeta = undefined;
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

    this._cancelBtn = document.createElement("button");
    this._cancelBtn.type = "button";
    this._cancelBtn.textContent = "Cancel";
    this._cancelBtn.style.cssText = BTN_CSS;
    this._cancelBtn.hidden = true;
    this._cancelBtn.addEventListener("click", () => this._cancelRun?.());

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
        const argv = getBridge().buildToolArgv(this._current.id ?? this._current.name, { ...this._values });
        const cmd = `ml ${this._current["container-image"].image} && ${argv.map(shellQuote).join(" ")}`;
        void navigator.clipboard?.writeText(cmd).then(
          () => { this._logEl.textContent = `Copied: ${cmd}`; },
          () => { this._logEl.textContent = cmd; },
        );
      } catch (err) {
        this._logEl.textContent = errorMessage(err);
      }
    });

    actions.append(this._runBtn, this._cancelBtn, nbBtn, copyBtn);

    this._logEl = document.createElement("pre");
    this._logEl.style.cssText =
      "margin:0;max-width:680px;min-height:90px;max-height:240px;overflow:auto;padding:8px 10px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-family:var(--jp-code-font-family);font-size:11px;white-space:pre-wrap;";
    this._logEl.textContent = "Ready. niimath and dcm2niix run in WebAssembly with zero VM boot; FSL tools run in the Neurodesk Linux VM.";

    this.node.append(header, this._descEl, this._fieldsEl, previewWrap, actions, this._logEl);

    this._resetDefaults();
    if (initialInputs && typeof initialInputs === "object") {
      const allowedById = new Map(this._current.inputs.map((inp) => [inp.id, inp]));
      for (const [id, rawVal] of Object.entries(initialInputs)) {
        const spec = allowedById.get(id);
        if (!spec || typeof rawVal !== "string") continue;
        const cleaned = spec.type === "File" ? rawVal.replace(/^\/+/, "") : rawVal;
        if (cleaned) this._values[id] = cleaned;
      }
    } else if (initialInput) {
      const cleanInput = initialInput.replace(/^\/+/, "");
      const fileInputs = this._current.inputs.filter((inp) => inp.type === "File" && !inp.output);
      const requiredFileInputs = fileInputs.filter((inp) => !inp.optional);
      if (requiredFileInputs.length === 1) {
        const target = requiredFileInputs[0];
        this._values[target.id] = target.list ? [cleanInput] : cleanInput;
      } else if (fileInputs.length === 1) {
        const target = fileInputs[0];
        this._values[target.id] = target.list ? [cleanInput] : cleanInput;
      }
    }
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
    try {
      const argv = getBridge().buildToolArgv(this._current.id ?? this._current.name, { ...this._values });
      this._previewEl.textContent = argv.map(shellQuote).join(" ");
    } catch (err) {
      this._previewEl.textContent = `(${errorMessage(err)})`;
    }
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

    if (inp.type === "File" && inp.list) {
      const accept = inp.accept;
      const matching = this._workspaceItems.filter((item) => {
        if (accept?.length) {
          return !item.dir && accept.some((ext) => item.path.toLowerCase().endsWith(ext.toLowerCase()));
        }
        return true;
      });
      const currentList: string[] = Array.isArray(this._values[inp.id])
        ? [...(this._values[inp.id] as readonly string[])]
        : [];
      this._values[inp.id] = currentList;

      const addRow = document.createElement("div");
      addRow.style.cssText = "display:flex;gap:6px;";
      const sel = document.createElement("select");
      sel.setAttribute("aria-label", `${inp.name} picker`);
      sel.setAttribute("data-testid", `nd-tool-list-select-${inp.id}`);
      sel.style.cssText = `${FIELD_CSS}flex:1;`;
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = matching.length ? "— Choose file from /data —" : "— No matching files in /data —";
      sel.append(blank);
      for (const m of matching) {
        const opt = document.createElement("option");
        opt.value = m.path;
        opt.textContent = m.dir ? `${m.path}/` : m.path;
        sel.append(opt);
      }
      const custom = document.createElement("input");
      custom.type = "text";
      custom.placeholder = "or /data relative path…";
      custom.setAttribute("data-testid", `nd-tool-list-input-${inp.id}`);
      custom.style.cssText = `${FIELD_CSS}flex:1;`;
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.textContent = "+ Add";
      addBtn.setAttribute("data-testid", `nd-tool-list-add-${inp.id}`);
      addBtn.style.cssText = BTN_CSS;

      const listHost = document.createElement("div");
      listHost.setAttribute("data-testid", `nd-tool-list-items-${inp.id}`);
      listHost.style.cssText = "display:flex;flex-direction:column;gap:4px;margin-top:4px;";

      const renderItems = () => {
        listHost.replaceChildren();
        this._values[inp.id] = [...currentList];
        if (currentList.length === 0) {
          const empty = document.createElement("div");
          empty.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
          empty.textContent = `No files added yet (min ${inp["min-list-entries"] ?? (inp.optional ? 0 : 1)}).`;
          listHost.append(empty);
          return;
        }
        for (let idx = 0; idx < currentList.length; idx++) {
          const rowEl = document.createElement("div");
          rowEl.style.cssText =
            "display:flex;align-items:center;gap:6px;padding:3px 6px;border:1px solid var(--jp-border-color2);border-radius:4px;background:var(--jp-layout-color0);font-size:11px;";
          const labelSpan = document.createElement("span");
          labelSpan.style.cssText = "flex:1;font-family:var(--jp-code-font-family);word-break:break-all;";
          labelSpan.textContent = `${idx + 1}. ${currentList[idx]}`;
          const upBtn = document.createElement("button");
          upBtn.type = "button";
          upBtn.textContent = "↑";
          upBtn.disabled = idx === 0;
          upBtn.style.cssText = "padding:1px 5px;cursor:pointer;font-size:11px;";
          upBtn.addEventListener("click", () => {
            if (idx <= 0) return;
            [currentList[idx - 1], currentList[idx]] = [currentList[idx], currentList[idx - 1]];
            renderItems();
            this._updatePreview();
          });
          const downBtn = document.createElement("button");
          downBtn.type = "button";
          downBtn.textContent = "↓";
          downBtn.disabled = idx === currentList.length - 1;
          downBtn.style.cssText = "padding:1px 5px;cursor:pointer;font-size:11px;";
          downBtn.addEventListener("click", () => {
            if (idx >= currentList.length - 1) return;
            [currentList[idx], currentList[idx + 1]] = [currentList[idx + 1], currentList[idx]];
            renderItems();
            this._updatePreview();
          });
          const rmBtn = document.createElement("button");
          rmBtn.type = "button";
          rmBtn.textContent = "×";
          rmBtn.style.cssText = "padding:1px 5px;cursor:pointer;font-size:11px;";
          rmBtn.addEventListener("click", () => {
            currentList.splice(idx, 1);
            renderItems();
            this._updatePreview();
          });
          rowEl.append(labelSpan, upBtn, downBtn, rmBtn);
          listHost.append(rowEl);
        }
      };

      const doAdd = () => {
        const candidate = (custom.value.trim() || sel.value).replace(/^\/+/, "");
        if (!candidate) return;
        currentList.push(candidate);
        custom.value = "";
        sel.value = "";
        renderItems();
        this._updatePreview();
      };
      addBtn.addEventListener("click", doAdd);
      custom.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doAdd(); } });
      sel.addEventListener("change", () => { if (sel.value) custom.value = sel.value; });

      addRow.append(sel, custom, addBtn);
      renderItems();
      wrap.append(addRow, listHost);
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

  private _appendLog(chunk: string): void {
    const next = (this._logEl.textContent ?? "") + chunk;
    this._logEl.textContent = next.length > 65536 ? next.slice(-65536) : next;
    this._logEl.scrollTop = this._logEl.scrollHeight;
  }

  private async _runTool(): Promise<void> {
    if (this._running) return;
    this._running = true;
    this._runBtn.disabled = true;
    this._runBtn.textContent = "Running…";
    this._cancelBtn.hidden = false;
    this._logEl.textContent = `Starting ${this._current.name}…\n`;
    const currentId = this._current.id ?? this._current.name;
    try {
      const result = await getBridge().runToolDescriptor(
        currentId,
        { ...this._values },
        (chunk) => this._appendLog(chunk),
        (cancel) => { this._cancelRun = cancel; },
      );
      if (!result.aborted && (this._current.id ?? this._current.name) === currentId) {
        this._lastRunMeta = { descriptorId: currentId, build: result.build, viaWasm: result.viaWasm };
      }
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshWorkspaceFiles();
      const mode = result.viaWasm ? "WebAssembly" : `Container (${result.source ?? "cvmfs"})`;
      if (result.aborted) {
        this._appendLog(`\nCancelled (${mode}).`);
      } else {
        this._appendLog(`\nDone (${mode}, exit ${result.exitCode}).`);
        if (result.outputs.length) {
          this._appendLog(` Outputs: ${result.outputs.join(", ")}`);
        }
      }
      const firstVol = result.outputs.find((p) => /\.nii(\.gz)?$/i.test(p));
      if (result.exitCode === 0 && !result.aborted && firstVol) {
        await this._app.commands.execute("docmanager:open", {
          path: firstVol,
          factory: "NiiVue",
        });
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        this._appendLog("\nCancelled.");
      } else {
        const msg = errorMessage(err);
        this._appendLog(`\nError: ${msg}`);
        void showErrorMessage(`${this._current.name} Failed`, msg);
      }
    } finally {
      this._running = false;
      this._cancelRun = undefined;
      this._cancelBtn.hidden = true;
      this._runBtn.disabled = false;
      this._runBtn.textContent = "Run Tool";
    }
  }

  private async _openAsNotebook(): Promise<void> {
    try {
      const bridge = getBridge();
      const id = this._current.id ?? this._current.name;
      const argv = bridge.buildToolArgv(id, { ...this._values });
      const resolved = bridge.resolveToolOutputs(id, { ...this._values });
      const outputs = resolved.filter((o) => o.kind !== "stdout" && o.path).map((o) => o.path);
      const runMeta = this._lastRunMeta?.descriptorId === id ? this._lastRunMeta : undefined;
      const pinnedBuild = runMeta?.build ?? bridge.knownBuild(this._current["container-image"].image);
      const nb = buildReproducibleNotebook(
        this._current,
        argv,
        outputs,
        pinnedBuild,
        runMeta?.viaWasm,
      );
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
