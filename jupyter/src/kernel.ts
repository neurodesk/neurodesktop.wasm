import { PageConfig } from "@jupyterlab/coreutils";
import type { IMimeBundle } from "@jupyterlab/nbformat";
import {
  IServerSettings,
  type KernelMessage,
  type ServerConnection,
  type ServiceManagerPlugin,
} from "@jupyterlab/services";
import {
  BaseKernel,
  IKernelClient,
  IKernelSpecs,
  LiteKernelClient,
  type IKernel,
} from "@jupyterlite/services";
import { DRIVE_NAME, errorMessage, getBridge, type BridgeKernelHandle } from "./bridge";

const KERNEL_NAME = "neurodesk-python";

/** Active Neurodesk kernel instances by kernel ID (for interrupt routing). */
const activeKernels = new Map<string, NeurodeskKernel>();

/** Bound container build ID per kernel ID (preserved across kernel restart, cleared on shutdown). */
const boundBuilds = new Map<string, string>();

/**
 * Strips our drive prefix (`Neurodesk:`) if present without touching colons inside
 * ordinary directory names (e.g. `scan:day1`).
 * Note: JupyterLite's session client already passes the notebook's parent directory.
 */
function normalizeLocation(location: string): string {
  const prefix = `${DRIVE_NAME}:`;
  const withoutDrive = location.startsWith(prefix) ? location.slice(prefix.length) : location;
  return withoutDrive.replace(/^\/+|\/+$/g, "");
}

/**
 * `kernel.py` stringifies MIME bundle values. Parse `+json` / `application/json`
 * entries back into JSON objects so JupyterLab MIME renderers (e.g. NiiVue)
 * receive structured payloads directly.
 */
function normalizeMimeData(raw: Record<string, string>): IMimeBundle {
  const out: IMimeBundle = {};
  for (const [mime, value] of Object.entries(raw)) {
    if ((mime === "application/json" || mime.endsWith("+json")) && typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (parsed !== null && typeof parsed === "object") {
          out[mime] = parsed;
          continue;
        }
      } catch {}
    }
    out[mime] = value;
  }
  return out;
}

/**
 * Injects the locally-built `ipyniivue` pure-Python wheel into Pyodide's
 * `loadPyodideOptions.packages` using an absolute same-origin URL so
 * `from ipyniivue import NiiVue` works in the very first cell of a Pyodide notebook.
 */
function configurePyodideIpniivueWheel(): void {
  try {
    const key = "@jupyterlite/pyodide-kernel-extension:kernel";
    const wheelUrl = new URL("pypi/ipyniivue-0.1.0-py3-none-any.whl", PageConfig.getBaseUrl()).href;
    const raw = PageConfig.getOption("litePluginSettings");
    const settings = (raw ? JSON.parse(raw) : {}) as Record<string, Record<string, unknown>>;
    const pluginSettings = (settings[key] ?? {}) as Record<string, unknown>;
    const loadOpts = (pluginSettings.loadPyodideOptions ?? {}) as Record<string, unknown>;
    const packages = Array.isArray(loadOpts.packages) ? [...(loadOpts.packages as string[])] : [];
    if (!packages.includes(wheelUrl)) {
      packages.push(wheelUrl);
    }
    loadOpts.packages = packages;
    pluginSettings.loadPyodideOptions = loadOpts;
    settings[key] = pluginSettings;
    PageConfig.setOption("litePluginSettings", JSON.stringify(settings));
  } catch {}
}

class NeurodeskKernel extends BaseKernel {
  private _handle: BridgeKernelHandle | undefined;
  private _starting: Promise<BridgeKernelHandle> | undefined;
  private _interruptGen = 0;
  private _rejectPendingWait: ((error: Error) => void) | undefined;
  private readonly _cwd: string;

  constructor(options: IKernel.IOptions) {
    super(options);
    this._cwd = normalizeLocation(options.location);
    activeKernels.set(this.id, this);
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this._interruptGen++;
    if (activeKernels.get(this.id) === this) {
      activeKernels.delete(this.id);
    }
    this._rejectPendingWait?.(new Error("Kernel disposed"));
    this._rejectPendingWait = undefined;
    const handle = this._handle;
    this._handle = undefined;
    this._starting = undefined;
    try {
      handle?.shutdown();
    } catch {}
    super.dispose();
  }

  /**
   * Interrupts either a running cell (SIGINT to PythonKernel) or an in-flight
   * lazy VM / container startup.
   */
  interrupt(): void {
    this._interruptGen++;
    this._rejectPendingWait?.(new Error("Interrupted"));
    this._rejectPendingWait = undefined;
    try {
      this._handle?.interrupt();
    } catch {}
  }

  private async _ensureHandle(expectedGen: number): Promise<BridgeKernelHandle> {
    if (this.isDisposed) throw new Error("Kernel is disposed.");
    if (this._handle && !this._handle.isDead()) return this._handle;
    this._handle = undefined;

    if (!this._starting) {
      const bridge = getBridge();
      const requested = boundBuilds.get(this.id) ?? bridge.selectedContainer();
      const startPromise = (async () => {
        const build = await bridge.resolveBuild(requested);
        if (this.isDisposed) throw new Error("Kernel disposed during VM startup.");
        if (!boundBuilds.has(this.id)) boundBuilds.set(this.id, build);
        const handle = await bridge.startKernel(build, this._cwd);
        if (this.isDisposed) {
          // Kernel was disposed or restarted while startKernel() was in flight:
          // always shut down this instance's late-arriving process immediately.
          try { handle.shutdown(); } catch {}
          throw new Error("Kernel disposed during startup.");
        }
        this._handle = handle;
        return handle;
      })();
      this._starting = startPromise;
      startPromise.then(
        () => {
          if (this._starting === startPromise) this._starting = undefined;
        },
        () => {
          if (this._starting === startPromise) this._starting = undefined;
        },
      );
    }

    return new Promise<BridgeKernelHandle>((resolve, reject) => {
      if (this.isDisposed || this._interruptGen !== expectedGen) {
        reject(new Error("Interrupted"));
        return;
      }
      this._rejectPendingWait = reject;
      this._starting!.then(
        (handle) => {
          if (this._rejectPendingWait === reject) this._rejectPendingWait = undefined;
          if (this.isDisposed || this._interruptGen !== expectedGen) {
            reject(new Error("Interrupted"));
            return;
          }
          resolve(handle);
        },
        (error) => {
          if (this._rejectPendingWait === reject) this._rejectPendingWait = undefined;
          reject(new Error(errorMessage(error)));
        },
      );
    });
  }

  async kernelInfoRequest(): Promise<KernelMessage.IInfoReplyMsg["content"]> {
    const target = boundBuilds.get(this.id) ?? getBridge().selectedContainer();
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
        version: this._handle?.python || "3",
      },
      protocol_version: "5.3",
      status: "ok",
      banner: `Neurodesk Container (${target}) · cwd: /data${this._cwd ? `/${this._cwd}` : ""}`,
      help_links: [],
    };
  }

  async executeRequest(
    content: KernelMessage.IExecuteRequestMsg["content"],
  ): Promise<KernelMessage.IExecuteReplyMsg["content"]> {
    const count = this.executionCount;
    const gen = this._interruptGen;

    let handle: BridgeKernelHandle;
    try {
      handle = await this._ensureHandle(gen);
    } catch (error) {
      const msg = errorMessage(error);
      const interrupted = this._interruptGen !== gen || msg === "Interrupted";
      const ename = interrupted ? "KeyboardInterrupt" : "KernelStartupError";
      const evalue = interrupted ? "Interrupted while starting Neurodesk container" : msg;
      this.publishExecuteError({ ename, evalue, traceback: [`${ename}: ${evalue}`] });
      return { status: "error", execution_count: count, ename, evalue, traceback: [] };
    }

    let lastError: { ename: string; evalue: string; traceback: string[] } | undefined;
    let status: "ok" | "error" | "aborted";
    try {
      status = await handle.execute(content.code, (message) => {
        if (message.type === "stream") {
          this.stream({ name: message.name, text: message.text });
        } else if (message.type === "display") {
          this.displayData({ data: normalizeMimeData(message.data), metadata: {} });
        } else if (message.type === "result") {
          this.publishExecuteResult({ data: normalizeMimeData(message.data), metadata: {}, execution_count: count });
        } else if (message.type === "error") {
          lastError = {
            ename: message.ename,
            evalue: message.evalue,
            traceback: [...message.traceback],
          };
          this.publishExecuteError(lastError);
        }
      });
    } catch (error) {
      const evalue = errorMessage(error);
      this._handle = undefined;
      this.publishExecuteError({ ename: "RuntimeError", evalue, traceback: [`RuntimeError: ${evalue}`] });
      return { status: "error", execution_count: count, ename: "RuntimeError", evalue, traceback: [] };
    }

    if (status === "ok") {
      return { status: "ok", execution_count: count, user_expressions: {} };
    }
    if (status === "aborted") {
      if (this._interruptGen === gen || handle.isDead()) {
        this._handle = undefined;
      }
      const ename = this._interruptGen !== gen ? "KeyboardInterrupt" : "Aborted";
      const evalue = this._interruptGen !== gen ? "Interrupted" : "The container kernel stopped.";
      if (!lastError) {
        this.publishExecuteError({ ename, evalue, traceback: [`${ename}: ${evalue}`] });
      }
      return { status: "error", execution_count: count, ename, evalue, traceback: [] };
    }

    return {
      status: "error",
      execution_count: count,
      ename: lastError?.ename ?? "Error",
      evalue: lastError?.evalue ?? "",
      traceback: lastError?.traceback ?? [],
    };
  }

  async completeRequest(
    content: KernelMessage.ICompleteRequestMsg["content"],
  ): Promise<KernelMessage.ICompleteReplyMsg["content"]> {
    if (!this._handle || this._handle.isDead()) {
      return {
        status: "ok",
        matches: [],
        cursor_start: content.cursor_pos,
        cursor_end: content.cursor_pos,
        metadata: {},
      };
    }
    try {
      const reply = await this._handle.complete(content.code, content.cursor_pos);
      return {
        status: "ok",
        matches: [...reply.matches],
        cursor_start: reply.cursorStart,
        cursor_end: reply.cursorEnd,
        metadata: {},
      };
    } catch {
      return {
        status: "ok",
        matches: [],
        cursor_start: content.cursor_pos,
        cursor_end: content.cursor_pos,
        metadata: {},
      };
    }
  }

  async inspectRequest(
    content: KernelMessage.IInspectRequestMsg["content"],
  ): Promise<KernelMessage.IInspectReplyMsg["content"]> {
    if (!this._handle || this._handle.isDead()) {
      return { status: "ok", found: false, data: {}, metadata: {} };
    }
    try {
      const reply = await this._handle.inspect(content.code, content.cursor_pos, content.detail_level ?? 0);
      return {
        status: "ok",
        found: Boolean(reply.found),
        data: { ...reply.data },
        metadata: {},
      };
    } catch {
      return { status: "ok", found: false, data: {}, metadata: {} };
    }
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

/**
 * Extends stock LiteKernelClient so `interrupt(id)` signals the active
 * Neurodesk PythonKernel process in addition to cancelling queued mutex tasks,
 * and `shutdown(id)` clears the session's bound container build.
 */
class NeurodeskKernelClient extends LiteKernelClient {
  override async interrupt(kernelId: string): Promise<void> {
    activeKernels.get(kernelId)?.interrupt();
    await super.interrupt(kernelId);
  }

  override async shutdown(id: string): Promise<void> {
    boundBuilds.delete(id);
    await super.shutdown(id);
  }

  override async shutdownAll(): Promise<void> {
    boundBuilds.clear();
    await super.shutdownAll();
  }
}

export const kernelClientPlugin: ServiceManagerPlugin<IKernelClient> = {
  id: "@neurodesk/jupyterlite-extension:kernel-client",
  description: "Provides a LiteKernelClient that routes interrupts to Neurodesk container kernels.",
  autoStart: true,
  provides: IKernelClient,
  requires: [IKernelSpecs],
  optional: [IServerSettings],
  activate: (_app, kernelSpecs: IKernelSpecs, serverSettings?: ServerConnection.ISettings) =>
    new NeurodeskKernelClient({ kernelSpecs, serverSettings }),
};

export const kernelPlugin: ServiceManagerPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:kernel",
  description: "Registers the Neurodesk Container (Python) kernel.",
  autoStart: true,
  requires: [IKernelSpecs],
  activate: (_app, kernelspecs: IKernelSpecs) => {
    configurePyodideIpniivueWheel();
    kernelspecs.register({
      spec: {
        name: KERNEL_NAME,
        display_name: "Neurodesk Container (Python)",
        language: "python",
        argv: [],
        resources: {
          "logo-svg": "../../brand/neurodesk.svg",
        },
      },
      create: async (options) => new NeurodeskKernel(options),
    });
  },
};
