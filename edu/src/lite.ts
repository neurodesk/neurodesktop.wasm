import { PageConfig } from "@jupyterlab/coreutils";
import type { KernelMessage, ServiceManager } from "@jupyterlab/services";
import { BaseKernel, IKernelSpecs, type IKernel } from "@jupyterlite/kernel";
import { JupyterLiteServer, type JupyterLiteServerPlugin } from "@jupyterlite/server";
import type { KernelMessage as CellMessage } from "../../src/container/kernel.ts";
import { NIIVUE_MIME, niivueOutput, type ViewerSpec } from "./niivue.ts";
import type { SavedOutput } from "./config.ts";
import { getKernel, restartKernel, settings, workspace } from "./session.ts";

type Bundle = Record<string, string>;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Replaces outputs the notebook page cannot show itself, such as the NiiVue stand-in. */
function forPage(data: Bundle): Bundle {
  const viewer = data[NIIVUE_MIME];
  if (viewer) {
    try {
      return niivueOutput(JSON.parse(viewer) as ViewerSpec, workspace);
    } catch {
      return { "text/plain": data["text/plain"] ?? "" };
    }
  }
  return data;
}

/**
 * A JupyterLite kernel whose cells run in a Neurodesk container, through
 * the page's ContainerRuntime and PythonKernel.
 */
class NeurodeskKernel extends BaseKernel {
  constructor(options: IKernel.IOptions) {
    super(options);
    // Start booting as soon as the reader asks for a kernel.
    void getKernel().catch(() => {});
  }

  dispose(): void {
    if (this.isDisposed) return;
    restartKernel();
    super.dispose();
  }

  async kernelInfoRequest(): Promise<KernelMessage.IInfoReplyMsg["content"]> {
    return {
      implementation: "neurodesk",
      implementation_version: "0.1.0",
      language_info: {
        codemirror_mode: { name: "ipython", version: 3 },
        file_extension: ".py",
        mimetype: "text/x-python",
        name: "python",
        nbconvert_exporter: "python",
        pygments_lexer: "ipython3",
        version: "3",
      },
      protocol_version: "5.3",
      status: "ok",
      banner: "Python in a Neurodesk container, running in your browser",
      help_links: [],
    };
  }

  async executeRequest(content: KernelMessage.IExecuteRequestMsg["content"]): Promise<KernelMessage.IExecuteReplyMsg["content"]> {
    const count = this.executionCount;
    const page = await settings();
    const hash = await sha256(content.code.trim());
    const fixed = page.static?.find((cell) => cell.sha256 === hash);
    if (fixed) {
      this.stream({ name: "stderr", text: `This cell does not run in the browser: ${fixed.reason}\n` });
      this.replay(fixed.outputs ?? [], count);
      return { status: "ok", execution_count: count, user_expressions: {} };
    }
    let python;
    try {
      python = await getKernel();
    } catch (error) {
      const evalue = error instanceof Error ? error.message : String(error);
      this.publishExecuteError({ ename: "RuntimeError", evalue, traceback: [`Could not start the Neurodesk runtime: ${evalue}`] });
      return { status: "error", execution_count: count, ename: "RuntimeError", evalue, traceback: [] };
    }
    let failure: Extract<CellMessage, { type: "error" }> | undefined;
    const result = await python.execute(content.code, (message) => {
      if (message.type === "stream") this.stream({ name: message.name, text: message.text });
      else if (message.type === "display") this.displayData({ data: forPage(message.data), metadata: {} });
      else if (message.type === "result") this.publishExecuteResult({ data: forPage(message.data), metadata: {}, execution_count: count });
      else if (message.type === "error") {
        failure = message;
        this.publishExecuteError({ ename: message.ename, evalue: message.evalue, traceback: message.traceback });
      }
    });
    if (result === "ok") return { status: "ok", execution_count: count, user_expressions: {} };
    if (result === "aborted") {
      return { status: "error", execution_count: count, ename: "Aborted", evalue: "The kernel stopped", traceback: [] };
    }
    return { status: "error", execution_count: count, ename: failure?.ename ?? "Error", evalue: failure?.evalue ?? "", traceback: failure?.traceback ?? [] };
  }

  /** Shows a cell's saved outputs again. */
  private replay(outputs: SavedOutput[], count: number): void {
    const text = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join("") : value ?? "");
    const bundle = (data: SavedOutput["data"]) => Object.fromEntries(Object.entries(data ?? {})
      .map(([mime, value]) => [mime, typeof value === "string" || Array.isArray(value) ? text(value) : value])) as Bundle;
    for (const output of outputs) {
      if (output.output_type === "stream") this.stream({ name: output.name ?? "stdout", text: text(output.text) });
      else if (output.output_type === "display_data") this.displayData({ data: bundle(output.data), metadata: {} });
      else if (output.output_type === "execute_result") this.publishExecuteResult({ data: bundle(output.data), metadata: {}, execution_count: count });
      else if (output.output_type === "error") this.stream({ name: "stderr", text: `${output.traceback?.join("\n") || `${output.ename}: ${output.evalue}`}\n` });
    }
  }

  async completeRequest(content: KernelMessage.ICompleteRequestMsg["content"]): Promise<KernelMessage.ICompleteReplyMsg["content"]> {
    return { status: "ok", matches: [], cursor_start: content.cursor_pos, cursor_end: content.cursor_pos, metadata: {} };
  }

  async inspectRequest(): Promise<KernelMessage.IInspectReplyMsg["content"]> {
    return { status: "ok", found: false, data: {}, metadata: {} };
  }

  async isCompleteRequest(): Promise<KernelMessage.IIsCompleteReplyMsg["content"]> {
    return { status: "complete" };
  }

  async commInfoRequest(): Promise<KernelMessage.ICommInfoReplyMsg["content"]> {
    return { status: "ok", comms: {} };
  }

  inputReply(): void {}

  async commOpen(): Promise<void> {}

  async commMsg(): Promise<void> {}

  async commClose(): Promise<void> {}
}

const kernelPlugin: JupyterLiteServerPlugin<void> = {
  id: "@neurodesk/edu:kernel",
  autoStart: true,
  requires: [IKernelSpecs],
  activate: (_app, kernelspecs: IKernelSpecs) => {
    // Thebe asks for "python" unless a page names a kernel; notebooks say "python3".
    for (const name of ["python3", "python"]) {
      kernelspecs.register({
        spec: { name, display_name: "Python 3 (Neurodesk in the browser)", language: "python", argv: [], resources: {} },
        create: async (options) => new NeurodeskKernel(options),
      });
    }
  },
};

// The server's own service worker and Emscripten file system are for Pyodide kernels.
const SKIP = new Set(["@jupyterlite/server-extension:service-worker", "@jupyterlite/server-extension:emscripten-filesystem"]);

/** thebe-lite's entry point: a JupyterLite server whose only kernel is Neurodesk's. */
export async function startServer(): Promise<ServiceManager> {
  PageConfig.getOption("");
  PageConfig.setOption("enableMemoryStorage", "true");
  PageConfig.setOption("settingsStorageDrivers", JSON.stringify(["memoryStorageDriver"]));
  PageConfig.setOption("contentsStorageDrivers", JSON.stringify(["memoryStorageDriver"]));
  const extension = await import("@jupyterlite/server-extension");
  const plugins = (extension.default as JupyterLiteServerPlugin<unknown>[]).filter((plugin) => !SKIP.has(plugin.id));
  const server = new JupyterLiteServer({} as never);
  server.registerPluginModules([plugins, kernelPlugin] as never);
  await server.start();
  await server.serviceManager.ready;
  return server.serviceManager as unknown as ServiceManager;
}
