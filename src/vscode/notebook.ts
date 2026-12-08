import * as vscode from "vscode";
import type { PythonKernel, KernelMessage } from "../container/kernel.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import type { Catalogue } from "./containers.ts";

export const NOTEBOOK_TYPE = "neurodesk-jupyter";
/** The tool whose newest build gets a kernel before any other is picked (it has numpy, nibabel and matplotlib). */
const DEFAULT_TOOL = "fsl";

type Source = string | string[];

interface OutputJson {
  output_type: "stream" | "display_data" | "execute_result" | "error";
  name?: string;
  text?: Source;
  data?: Record<string, Source>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

interface CellJson {
  cell_type: "code" | "markdown" | "raw";
  source: Source;
  metadata?: Record<string, unknown>;
  outputs?: OutputJson[];
  execution_count?: number | null;
  id?: string;
  attachments?: unknown;
}

interface NotebookJson {
  cells: CellJson[];
  metadata?: Record<string, unknown>;
  nbformat?: number;
  nbformat_minor?: number;
}

export const EMPTY_NOTEBOOK: NotebookJson = {
  cells: [{ cell_type: "code", source: [], metadata: {}, outputs: [], execution_count: null }],
  metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" }, language_info: { name: "python" } },
  nbformat: 4,
  nbformat_minor: 5,
};

const join = (source: Source | undefined) => (Array.isArray(source) ? source.join("") : source ?? "");

/** Splits text into the line array nbformat uses on disk. */
function lines(text: string): string[] {
  return text.split(/(?<=\n)/).filter((line) => line.length);
}

const BINARY = /^image\/(png|jpeg|gif|webp)$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64ToBytes(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** A MIME bundle as output items, images decoded from base64. */
function items(data: Record<string, Source>): vscode.NotebookCellOutputItem[] {
  return Object.entries(data).map(([mime, value]) => {
    const text = join(value);
    if (BINARY.test(mime)) return new vscode.NotebookCellOutputItem(base64ToBytes(text), mime);
    if (mime === "application/json" && typeof value === "object" && !Array.isArray(value)) return vscode.NotebookCellOutputItem.json(value, mime);
    return vscode.NotebookCellOutputItem.text(text, mime);
  });
}

function errorItem(ename: string, evalue: string, traceback: string[]): vscode.NotebookCellOutputItem {
  return vscode.NotebookCellOutputItem.error({ name: ename, message: evalue, stack: traceback.join("\n") });
}

function outputFromJson(output: OutputJson): vscode.NotebookCellOutput {
  const metadata = { outputType: output.output_type, metadata: output.metadata, executionCount: output.execution_count };
  if (output.output_type === "stream") {
    const text = join(output.text);
    return new vscode.NotebookCellOutput([output.name === "stderr"
      ? vscode.NotebookCellOutputItem.stderr(text) : vscode.NotebookCellOutputItem.stdout(text)], metadata);
  }
  if (output.output_type === "error") {
    return new vscode.NotebookCellOutput([errorItem(output.ename ?? "Error", output.evalue ?? "", output.traceback ?? [])], metadata);
  }
  return new vscode.NotebookCellOutput(items(output.data ?? {}), metadata);
}

function outputToJson(output: vscode.NotebookCellOutput): OutputJson {
  const kind = output.metadata?.outputType as OutputJson["output_type"] | undefined;
  const first = output.items[0];
  if (first?.mime === "application/vnd.code.notebook.stdout" || first?.mime === "application/vnd.code.notebook.stderr") {
    return { output_type: "stream", name: first.mime.endsWith("stderr") ? "stderr" : "stdout",
      text: lines(output.items.map((item) => decoder.decode(item.data)).join("")) };
  }
  if (first?.mime === "application/vnd.code.notebook.error") {
    const error = JSON.parse(decoder.decode(first.data)) as { name: string; message: string; stack?: string };
    return { output_type: "error", ename: error.name, evalue: error.message, traceback: error.stack?.split("\n") ?? [] };
  }
  const data: Record<string, Source> = {};
  for (const item of output.items) {
    data[item.mime] = BINARY.test(item.mime) ? bytesToBase64(item.data) : lines(decoder.decode(item.data));
  }
  const result: OutputJson = { output_type: kind === "execute_result" ? "execute_result" : "display_data", data,
    metadata: (output.metadata?.metadata as Record<string, unknown> | undefined) ?? {} };
  if (result.output_type === "execute_result") result.execution_count = (output.metadata?.executionCount as number | null) ?? null;
  return result;
}

/** Reads and writes .ipynb files (nbformat 4), keeping metadata it does not use. */
class IpynbSerializer implements vscode.NotebookSerializer {
  deserializeNotebook(content: Uint8Array): vscode.NotebookData {
    const text = decoder.decode(content).trim();
    const json = text ? JSON.parse(text) as NotebookJson : EMPTY_NOTEBOOK;
    const cells = (json.cells ?? []).map((cell) => {
      const data = new vscode.NotebookCellData(
        cell.cell_type === "code" ? vscode.NotebookCellKind.Code : vscode.NotebookCellKind.Markup,
        join(cell.source),
        cell.cell_type === "code" ? "python" : cell.cell_type === "raw" ? "plaintext" : "markdown",
      );
      data.outputs = (cell.outputs ?? []).map(outputFromJson);
      data.metadata = { id: cell.id, metadata: cell.metadata ?? {}, attachments: cell.attachments, raw: cell.cell_type === "raw" };
      if (cell.execution_count != null) data.executionSummary = { executionOrder: cell.execution_count };
      return data;
    });
    const notebook = new vscode.NotebookData(cells);
    notebook.metadata = { metadata: json.metadata ?? {}, nbformat: json.nbformat ?? 4, nbformat_minor: json.nbformat_minor ?? 5 };
    return notebook;
  }

  serializeNotebook(data: vscode.NotebookData): Uint8Array {
    const json: NotebookJson = {
      cells: data.cells.map((cell) => {
        const meta = cell.metadata ?? {};
        const kind = cell.kind === vscode.NotebookCellKind.Code ? "code" : meta.raw ? "raw" : "markdown";
        const out: CellJson = { cell_type: kind, source: lines(cell.value), metadata: (meta.metadata as Record<string, unknown>) ?? {} };
        if (meta.id) out.id = meta.id as string;
        if (meta.attachments) out.attachments = meta.attachments;
        if (kind === "code") {
          out.outputs = (cell.outputs ?? []).map(outputToJson);
          out.execution_count = cell.executionSummary?.executionOrder ?? null;
        }
        return out;
      }),
      metadata: (data.metadata?.metadata as Record<string, unknown>) ?? EMPTY_NOTEBOOK.metadata,
      nbformat: (data.metadata?.nbformat as number) ?? 4,
      nbformat_minor: (data.metadata?.nbformat_minor as number) ?? 5,
    };
    return encoder.encode(`${JSON.stringify(json, null, 1)}\n`);
  }
}

/**
 * One notebook controller (kernel) per container build. Each notebook gets
 * its own PythonKernel, started on its first cell with the container's python3.
 */
class Kernels {
  private readonly controllers = new Map<string, vscode.NotebookController>();
  private readonly kernels = new Map<string, Promise<PythonKernel>>();
  private readonly runtime: Promise<ContainerRuntime>;
  private order = 0;

  constructor(runtime: Promise<ContainerRuntime>) {
    this.runtime = runtime;
    vscode.workspace.onDidCloseNotebookDocument((notebook) => {
      for (const build of this.controllers.keys()) this.stop(build, notebook);
    });
  }

  controller(build: Build): vscode.NotebookController {
    let controller = this.controllers.get(build.id);
    if (controller) return controller;
    controller = vscode.notebooks.createNotebookController(`neurodesk-${build.id}`, NOTEBOOK_TYPE, `Python · ${build.tool} ${build.version}`);
    controller.description = build.date;
    controller.detail = `python3 in the ${build.id} container, working in /data`;
    controller.supportedLanguages = ["python"];
    controller.supportsExecutionOrder = true;
    controller.executeHandler = (cells, notebook) => this.execute(build.id, controller!, cells, notebook);
    controller.interruptHandler = async (notebook) => (await this.kernels.get(this.key(build.id, notebook)))?.interrupt();
    controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => { if (!selected) this.stop(build.id, notebook); });
    this.controllers.set(build.id, controller);
    return controller;
  }

  private key(build: string, notebook: vscode.NotebookDocument): string {
    return `${build}\n${notebook.uri.toString()}`;
  }

  private stop(build: string, notebook: vscode.NotebookDocument): void {
    const key = this.key(build, notebook);
    void this.kernels.get(key)?.then((kernel) => kernel.shutdown(), () => {});
    this.kernels.delete(key);
  }

  /** Stops a notebook's kernels, so its next cell starts a fresh one. */
  restart(notebook: vscode.NotebookDocument): void {
    for (const build of this.controllers.keys()) this.stop(build, notebook);
  }

  private kernel(build: string, notebook: vscode.NotebookDocument): Promise<PythonKernel> {
    const key = this.key(build, notebook);
    const existing = this.kernels.get(key);
    if (existing) {
      return existing.then((kernel) => {
        if (kernel.state !== "dead") return kernel;
        this.kernels.delete(key);
        return this.kernel(build, notebook);
      });
    }
    const starting = Promise.all([this.runtime, import("../container/kernel.ts")]).then(([runtime, { PythonKernel }]) =>
      PythonKernel.start(runtime, build),
    );
    starting.catch(() => this.kernels.delete(key));
    this.kernels.set(key, starting);
    return starting;
  }

  private async execute(build: string, controller: vscode.NotebookController, cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument): Promise<void> {
    for (const cell of cells) {
      const execution = controller.createNotebookCellExecution(cell);
      execution.executionOrder = ++this.order;
      execution.start(Date.now());
      await execution.clearOutput();
      let kernel: PythonKernel;
      try {
        kernel = await this.kernel(build, notebook);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await execution.replaceOutput(new vscode.NotebookCellOutput([errorItem("KernelError",
          `${message} Pick a container with Python (fsl has numpy, nibabel and matplotlib).`, [])]));
        execution.end(false, Date.now());
        return;
      }
      execution.token.onCancellationRequested(() => kernel.interrupt());
      // Stream text goes into one output per stream until something else is shown.
      const outputs: vscode.NotebookCellOutput[] = [];
      let stream: { name: string; text: string } | undefined;
      let pending: Promise<void> = Promise.resolve();
      const show = () => { pending = pending.then(() => execution.replaceOutput([...outputs])); };
      const onMessage = (message: KernelMessage) => {
        if (message.type === "stream") {
          if (stream?.name !== message.name) {
            stream = { name: message.name, text: "" };
            outputs.push(new vscode.NotebookCellOutput([]));
          }
          stream.text += message.text;
          outputs[outputs.length - 1] = new vscode.NotebookCellOutput([message.name === "stderr"
            ? vscode.NotebookCellOutputItem.stderr(stream.text) : vscode.NotebookCellOutputItem.stdout(stream.text)]);
        } else {
          stream = undefined;
          if (message.type === "error") {
            outputs.push(new vscode.NotebookCellOutput([errorItem(message.ename, message.evalue, message.traceback)], { outputType: "error" }));
          } else if (message.type === "display" || message.type === "result") {
            outputs.push(new vscode.NotebookCellOutput(items(message.data), {
              outputType: message.type === "result" ? "execute_result" : "display_data", executionCount: execution.executionOrder,
            }));
          }
        }
        show();
      };
      const status = await kernel.execute(cell.document.getText(), onMessage);
      await pending;
      execution.end(status === "ok", Date.now());
      if (status === "aborted") return;
    }
  }
}

/** Jupyter notebooks whose cells run in a container's Python. */
export function registerNotebooks(runtime: Promise<ContainerRuntime>, catalogue: Promise<Catalogue>): void {
  vscode.workspace.registerNotebookSerializer(NOTEBOOK_TYPE, new IpynbSerializer(), { transientOutputs: false });
  const kernels = new Kernels(runtime);
  void catalogue.then(({ tools }) => {
    const builds = tools.get(DEFAULT_TOOL);
    if (!builds) return;
    // Preferred, so new notebooks run in fsl without asking for a kernel first.
    const controller = kernels.controller(builds[0]);
    const prefer = (notebook: vscode.NotebookDocument) => {
      if (notebook.notebookType === NOTEBOOK_TYPE) controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Preferred);
    };
    vscode.workspace.notebookDocuments.forEach(prefer);
    vscode.workspace.onDidOpenNotebookDocument(prefer);
  }, () => {});

  vscode.commands.registerCommand("neurodesk.selectNotebookContainer", async () => {
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    const { tools, apps } = await catalogue;
    type Pick = vscode.QuickPickItem & { build: Build };
    const picks: Pick[] = [];
    for (const builds of tools.values()) {
      for (const build of builds) {
        picks.push({ label: build.tool, description: `${build.version} · ${build.date}`,
          detail: apps[`${build.tool}_arm64`]?.description?.replace(/\s+/g, " ").slice(0, 160), build });
      }
    }
    const picked = await vscode.window.showQuickPick(picks, {
      title: "Run this notebook with Python from a Neurodesk container",
      placeHolder: "fsl has numpy, nibabel and matplotlib",
      matchOnDescription: true,
    });
    if (!picked) return;
    const controller = kernels.controller(picked.build);
    if (notebook) {
      controller.updateNotebookAffinity(notebook, vscode.NotebookControllerAffinity.Preferred);
      await vscode.commands.executeCommand("notebook.selectKernel", { id: controller.id, extension: "neurodesk.neurodesk" });
    }
  });

  vscode.commands.registerCommand("neurodesk.restartKernel", () => {
    const notebook = vscode.window.activeNotebookEditor?.notebook;
    if (notebook) kernels.restart(notebook);
  });

  vscode.commands.registerCommand("neurodesk.newNotebook", async () => {
    const path = `/data/${await uniqueName("untitled.ipynb")}`;
    const uri = vscode.Uri.file(path);
    await vscode.workspace.fs.writeFile(uri, encoder.encode(JSON.stringify(EMPTY_NOTEBOOK, null, 1)));
    await vscode.commands.executeCommand("vscode.openWith", uri, NOTEBOOK_TYPE);
  });
}

async function uniqueName(name: string): Promise<string> {
  const dot = name.indexOf(".");
  for (let i = 0; ; i++) {
    const candidate = i ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : name;
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(`/data/${candidate}`));
    } catch {
      return candidate;
    }
  }
}
