import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState, Prec, StateEffect, type Extension } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { KernelMessage, KernelState, PythonKernel } from "../container/kernel.ts";
import type { View } from "./viewers.ts";

type Source = string | string[];

interface Output {
  output_type: "stream" | "display_data" | "execute_result" | "error";
  name?: string;
  text?: Source;
  data?: Record<string, Source>;
  metadata?: object;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

interface CellJson {
  cell_type: "code" | "markdown" | "raw";
  source: Source;
  metadata?: object;
  outputs?: Output[];
  execution_count?: number | null;
  id?: string;
  attachments?: object;
}

interface NotebookJson {
  cells: CellJson[];
  metadata?: Record<string, unknown>;
  nbformat?: number;
  nbformat_minor?: number;
}

export interface NotebookHost {
  /** The kernel for this notebook, started on demand in the selected container. */
  kernel(restart?: boolean): Promise<PythonKernel>;
  /** The container a new kernel would use. */
  kernelBuild(): string | undefined;
  save(bytes: Uint8Array): Promise<void>;
  changed(dirty: boolean): void;
}

const join = (source: Source | undefined) => (Array.isArray(source) ? source.join("") : source ?? "");

/** Splits text into the line array nbformat uses on disk. */
function lines(text: string): string[] {
  return text.split(/(?<=\n)/).filter((line) => line.length);
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

let pythonSupport: Promise<Extension> | undefined;
function python(): Promise<Extension> {
  pythonSupport ??= LanguageDescription.matchLanguageName(languages, "python")!.load();
  return pythonSupport;
}
let markdownSupport: Promise<Extension> | undefined;
function markdown(): Promise<Extension> {
  markdownSupport ??= LanguageDescription.matchLanguageName(languages, "markdown")!.load();
  return markdownSupport;
}

/** HTML output in an isolated frame that reports its height to size itself. */
function htmlFrame(html: string): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.className = "nb-html";
  frame.sandbox.value = "allow-scripts";
  const resize = `<script>new ResizeObserver(()=>parent.postMessage({ndHeight:document.documentElement.scrollHeight},"*")).observe(document.documentElement)</script>`;
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><style>body{margin:0;font:13px system-ui,sans-serif;color:#e6e8ec;background:transparent}
    table{border-collapse:collapse;font-size:12px}td,th{border:1px solid #2c313b;padding:3px 8px;text-align:right}th{background:#1a1d24}</style>${html}${resize}`;
  const listener = (event: MessageEvent) => {
    if (event.source === frame.contentWindow && typeof event.data?.ndHeight === "number") {
      frame.style.height = `${Math.min(event.data.ndHeight + 4, 800)}px`;
    }
  };
  window.addEventListener("message", listener);
  return frame;
}

function renderOutput(output: Output): HTMLElement {
  const element = document.createElement("div");
  element.className = `nb-output ${output.output_type}`;
  if (output.output_type === "stream") {
    const pre = document.createElement("pre");
    if (output.name === "stderr") pre.className = "stderr";
    pre.textContent = join(output.text).replace(ANSI, "");
    element.append(pre);
  } else if (output.output_type === "error") {
    const pre = document.createElement("pre");
    pre.className = "error";
    pre.textContent = (output.traceback?.join("") || `${output.ename}: ${output.evalue}`).replace(ANSI, "");
    element.append(pre);
  } else {
    const data = output.data ?? {};
    if (data["image/png"] || data["image/jpeg"]) {
      const image = document.createElement("img");
      const type = data["image/png"] ? "image/png" : "image/jpeg";
      image.src = `data:${type};base64,${join(data[type]).replace(/\s/g, "")}`;
      element.append(image);
    } else if (data["image/svg+xml"]) {
      const image = document.createElement("img");
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(join(data["image/svg+xml"]))}`;
      element.append(image);
    } else if (data["text/html"]) {
      element.append(htmlFrame(join(data["text/html"])));
    } else if (data["text/markdown"]) {
      const div = document.createElement("div");
      div.className = "nb-markdown";
      div.innerHTML = DOMPurify.sanitize(marked.parse(join(data["text/markdown"]), { async: false }));
      element.append(div);
    } else {
      const pre = document.createElement("pre");
      pre.textContent = join(data["text/plain"]).replace(ANSI, "");
      element.append(pre);
    }
  }
  return element;
}

class Cell {
  readonly element = document.createElement("div");
  type: CellJson["cell_type"];
  outputs: Output[];
  count: number | null;
  private readonly json: CellJson;
  private readonly prompt = document.createElement("div");
  private readonly outputArea = document.createElement("div");
  private readonly rendered = document.createElement("div");
  private readonly editorBox = document.createElement("div");
  private editor: EditorView;
  private editing: boolean;

  constructor(json: CellJson, private readonly notebook: Notebook) {
    this.json = json;
    this.type = json.cell_type;
    this.outputs = json.outputs ?? [];
    this.count = json.execution_count ?? null;
    this.element.className = "nb-cell";
    this.element.tabIndex = -1;
    this.prompt.className = "nb-prompt";
    this.outputArea.className = "nb-outputs";
    this.rendered.className = "nb-markdown";
    this.editorBox.className = "nb-editor";
    this.editing = this.type !== "markdown" || !join(json.source).trim();
    this.editor = new EditorView({
      parent: this.editorBox,
      state: EditorState.create({ doc: join(json.source), extensions: this.editorExtensions([]) }),
    });
    void this.applyLanguage();

    const tools = document.createElement("div");
    tools.className = "nb-cell-tools";
    const tool = (label: string, title: string, action: () => void) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.addEventListener("click", (event) => { event.stopPropagation(); action(); });
      tools.append(button);
    };
    tool("▶", "Run (Shift+Enter)", () => void notebook.run(this));
    tool("↑", "Move up", () => notebook.move(this, -1));
    tool("↓", "Move down", () => notebook.move(this, 1));
    tool("M↓", "Switch between code and Markdown", () => this.toggleType());
    tool("+", "Add a cell below", () => notebook.insert(this, "code"));
    tool("🗑", "Delete cell", () => notebook.remove(this));

    const body = document.createElement("div");
    body.className = "nb-body";
    body.append(this.editorBox, this.rendered, this.outputArea);
    this.element.append(this.prompt, body, tools);
    this.rendered.addEventListener("dblclick", () => this.edit());
    this.element.addEventListener("keydown", (event) => {
      if (event.target !== this.element) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        this.edit();
      } else if (event.key === "Enter" && event.shiftKey) {
        event.preventDefault();
        void notebook.runAndAdvance(this);
      }
    });
    this.render();
  }

  private async applyLanguage(): Promise<void> {
    const support = this.type === "code" ? await python() : this.type === "markdown" ? await markdown() : [];
    this.editor.dispatch({ effects: StateEffect.reconfigure.of(this.editorExtensions(support)) });
  }

  private editorExtensions(language: Extension): Extension {
    return [
      basicSetup,
      oneDark,
      EditorView.lineWrapping,
      // Above basicSetup's keymap, whose Enter binding also takes Shift+Enter.
      Prec.highest(keymap.of([
        { key: "Shift-Enter", run: () => { void this.notebook.runAndAdvance(this); return true; }, preventDefault: true },
        { key: "Mod-Enter", run: () => { void this.notebook.run(this); return true; }, preventDefault: true },
        { key: "Mod-s", run: () => { void this.notebook.save(); return true; }, preventDefault: true },
        { key: "Escape", run: () => { this.element.focus(); return true; } },
        indentWithTab,
      ])),
      EditorView.updateListener.of((update) => { if (update.docChanged) this.notebook.markDirty(); }),
      language,
    ];
  }

  get source(): string {
    return this.editor.state.doc.toString();
  }

  focus(): void {
    if (this.type === "markdown" && !this.editing) this.element.focus();
    else this.editor.focus();
  }

  edit(): void {
    this.editing = true;
    this.render();
    this.editor.focus();
  }

  /** Markdown cells render; code cells clear their outputs for a new run. */
  finishMarkdown(): void {
    this.editing = false;
    this.render();
  }

  toggleType(): void {
    this.type = this.type === "code" ? "markdown" : "code";
    this.outputs = [];
    this.count = null;
    this.editing = true;
    void this.applyLanguage();
    this.render();
    this.notebook.markDirty();
  }

  clearOutputs(): void {
    this.outputs = [];
    this.renderOutputs();
  }

  addOutput(output: Output): void {
    const last = this.outputs.at(-1);
    if (output.output_type === "stream" && last?.output_type === "stream" && last.name === output.name) {
      last.text = join(last.text) + join(output.text);
    } else {
      this.outputs.push(output);
    }
    this.renderOutputs();
  }

  setPrompt(text: string): void {
    this.prompt.textContent = text;
  }

  render(): void {
    this.element.dataset.type = this.type;
    const markdownView = this.type === "markdown" && !this.editing;
    this.editorBox.hidden = markdownView;
    this.rendered.hidden = !markdownView;
    if (markdownView) {
      const text = this.source.trim() || "*Empty Markdown cell. Double-click to edit.*";
      this.rendered.innerHTML = DOMPurify.sanitize(marked.parse(text, { async: false }));
    }
    this.setPrompt(this.type === "code" ? `[${this.count ?? " "}]` : "");
    this.renderOutputs();
  }

  private renderOutputs(): void {
    this.outputArea.replaceChildren(...(this.type === "code" ? this.outputs.map(renderOutput) : []));
  }

  toJson(): CellJson {
    const json: CellJson = { ...this.json, cell_type: this.type, source: lines(this.source), metadata: this.json.metadata ?? {} };
    if (this.type === "code") {
      json.outputs = this.outputs.map((output) => ({
        ...output,
        ...(output.text !== undefined ? { text: lines(join(output.text)) } : {}),
      }));
      json.execution_count = this.count;
    } else {
      delete json.outputs;
      delete json.execution_count;
    }
    return json;
  }

  destroy(): void {
    this.editor.destroy();
  }
}

class Notebook {
  readonly element = document.createElement("div");
  private readonly cellsBox = document.createElement("div");
  private readonly status = document.createElement("span");
  private cells: Cell[] = [];
  private readonly json: NotebookJson;
  private readonly host: NotebookHost;
  private counter = 0;
  private unsubscribe: (() => void) | undefined;

  constructor(json: NotebookJson, host: NotebookHost) {
    this.json = json;
    this.host = host;
    this.element.className = "view-notebook";
    const toolbar = document.createElement("div");
    toolbar.className = "nb-toolbar";
    const action = (label: string, title: string, run: () => void) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.addEventListener("click", run);
      toolbar.append(button);
    };
    action("▶ Run all", "Run every cell", () => void this.runAll());
    action("■ Interrupt", "Stop the running cell", () => void this.host.kernel().then((kernel) => kernel.interrupt()));
    action("↻ Restart", "Restart the kernel in the selected container", () => void this.restart());
    action("+ Code", "Add a code cell at the end", () => this.insert(undefined, "code"));
    action("+ Markdown", "Add a Markdown cell at the end", () => this.insert(undefined, "markdown"));
    action("Clear outputs", "Clear every cell's output", () => { for (const cell of this.cells) cell.clearOutputs(); this.markDirty(); });
    this.status.className = "nb-status";
    toolbar.append(this.status);
    this.cellsBox.className = "nb-cells";
    this.element.append(toolbar, this.cellsBox);
    for (const cell of json.cells ?? []) this.cells.push(new Cell(cell, this));
    if (!this.cells.length) this.cells.push(new Cell({ cell_type: "code", source: "" }, this));
    this.cellsBox.append(...this.cells.map((cell) => cell.element));
    this.showStatus();
  }

  showStatus(state?: KernelState, kernel?: PythonKernel): void {
    if (!kernel) {
      this.status.textContent = `Kernel starts on first run · ${this.host.kernelBuild() ?? "choose a container"}`;
      this.status.dataset.state = "none";
      return;
    }
    const label = { starting: "starting…", idle: "idle", busy: "busy", dead: "stopped" }[state ?? kernel.state];
    this.status.textContent = `Python ${kernel.python} · ${kernel.build} · ${label}`;
    this.status.dataset.state = state ?? kernel.state;
  }

  private async kernel(restart = false): Promise<PythonKernel> {
    this.status.textContent = `Starting Python in ${this.host.kernelBuild()}…`;
    this.status.dataset.state = "starting";
    try {
      const kernel = await this.host.kernel(restart);
      this.unsubscribe?.();
      this.unsubscribe = kernel.onState((state) => this.showStatus(state, kernel));
      this.showStatus(kernel.state, kernel);
      return kernel;
    } catch (error) {
      this.status.textContent = `No kernel: ${error instanceof Error ? error.message : error}`;
      this.status.dataset.state = "dead";
      throw error;
    }
  }

  private async restart(): Promise<void> {
    await this.kernel(true).catch(() => {});
  }

  markDirty(): void {
    this.host.changed(true);
  }

  async run(cell: Cell): Promise<void> {
    if (cell.type === "markdown") {
      cell.finishMarkdown();
      return;
    }
    if (cell.type !== "code") return;
    cell.clearOutputs();
    cell.setPrompt("[*]");
    let kernel: PythonKernel;
    try {
      kernel = await this.kernel();
    } catch (error) {
      cell.addOutput({ output_type: "error", ename: "Kernel", evalue: "", traceback: [`${error instanceof Error ? error.message : error}\n`] });
      cell.setPrompt(`[ ]`);
      return;
    }
    const count = ++this.counter;
    const started = performance.now();
    const ticker = setInterval(() => cell.setPrompt(`[*] ${Math.round((performance.now() - started) / 1000)}s`), 1000);
    const status = await kernel.execute(cell.source, (message: KernelMessage) => {
      if (message.type === "stream") cell.addOutput({ output_type: "stream", name: message.name, text: message.text });
      else if (message.type === "display") cell.addOutput({ output_type: "display_data", data: message.data, metadata: {} });
      else if (message.type === "result") cell.addOutput({ output_type: "execute_result", data: message.data, metadata: {}, execution_count: count });
      else if (message.type === "error") cell.addOutput({ output_type: "error", ename: message.ename, evalue: message.evalue, traceback: message.traceback });
    });
    clearInterval(ticker);
    cell.count = status === "aborted" ? cell.count : count;
    cell.setPrompt(`[${status === "aborted" ? " " : count}]`);
    this.markDirty();
  }

  async runAndAdvance(cell: Cell): Promise<void> {
    const index = this.cells.indexOf(cell);
    const next = this.cells[index + 1] ?? this.insert(cell, "code");
    next.focus();
    await this.run(cell);
  }

  async runAll(): Promise<void> {
    for (const cell of [...this.cells]) {
      if (cell.type === "markdown") cell.finishMarkdown();
    }
    const runs = this.cells.filter((cell) => cell.type === "code").map((cell) => this.run(cell));
    await Promise.all(runs);
  }

  insert(after: Cell | undefined, type: "code" | "markdown"): Cell {
    const cell = new Cell({ cell_type: type, source: "" }, this);
    const index = after ? this.cells.indexOf(after) + 1 : this.cells.length;
    this.cells.splice(index, 0, cell);
    const before = this.cells[index + 1]?.element ?? null;
    this.cellsBox.insertBefore(cell.element, before);
    cell.focus();
    this.markDirty();
    return cell;
  }

  remove(cell: Cell): void {
    const index = this.cells.indexOf(cell);
    this.cells.splice(index, 1);
    cell.element.remove();
    cell.destroy();
    if (!this.cells.length) this.insert(undefined, "code");
    this.markDirty();
  }

  move(cell: Cell, step: number): void {
    const index = this.cells.indexOf(cell);
    const target = index + step;
    if (target < 0 || target >= this.cells.length) return;
    this.cells.splice(index, 1);
    this.cells.splice(target, 0, cell);
    this.cellsBox.replaceChildren(...this.cells.map((entry) => entry.element));
    this.markDirty();
  }

  toJson(): NotebookJson {
    return {
      ...this.json,
      cells: this.cells.map((cell) => cell.toJson()),
      metadata: {
        kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
        language_info: { name: "python" },
        ...this.json.metadata,
      },
      nbformat: this.json.nbformat ?? 4,
      nbformat_minor: this.json.nbformat_minor ?? 5,
    };
  }

  async save(): Promise<void> {
    await this.host.save(new TextEncoder().encode(`${JSON.stringify(this.toJson(), null, 1)}\n`));
    this.host.changed(false);
  }

  destroy(): void {
    this.unsubscribe?.();
    for (const cell of this.cells) cell.destroy();
  }
}

/** An empty notebook, as written for a new file. */
export const EMPTY_NOTEBOOK = JSON.stringify({
  cells: [{ cell_type: "code", source: [], metadata: {}, outputs: [], execution_count: null }],
  metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" }, language_info: { name: "python" } },
  nbformat: 4,
  nbformat_minor: 5,
}, null, 1);

/** A Jupyter notebook view whose cells run in the host's kernel. */
export function notebookView(bytes: Uint8Array, host: NotebookHost): View & { save(): void } {
  let json: NotebookJson;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes) || EMPTY_NOTEBOOK);
    if (!Array.isArray(json.cells)) throw new Error("no cells");
  } catch (error) {
    throw new Error(`Not a Jupyter notebook (${error instanceof Error ? error.message : error})`);
  }
  const notebook = new Notebook(json, host);
  return {
    element: notebook.element,
    save: () => void notebook.save(),
    dispose: () => notebook.destroy(),
    focus: () => notebook.element.querySelector<HTMLElement>(".nb-cell .cm-content")?.focus(),
  };
}
