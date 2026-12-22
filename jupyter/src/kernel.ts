import { PageConfig } from "@jupyterlab/coreutils";
import type { IMimeBundle } from "@jupyterlab/nbformat";
import {
  IServerSettings,
  KernelMessage,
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
import { DRIVE_NAME, errorMessage, getBridge, type BridgeKernelHandle } from "./bridge.ts";
import { onNotebookPinChanged, readNotebookPin, resolveNotebookPathForKernel, resolvePinnedContainerForKernel } from "./pinning.ts";

const KERNEL_NAME = "neurodesk-python";

/** Active Neurodesk kernel instances by kernel ID (for interrupt routing). */
const activeKernels = new Map<string, NeurodeskKernel>();

/** Bound container build ID per kernel ID (preserved across kernel restart, cleared on shutdown). */
const boundBuilds = new Map<string, string>();

/** Kernel IDs whose current `boundBuilds` entry came from a notebook `metadata.neurodesk` pin. */
const boundByPin = new Set<string>();

onNotebookPinChanged((_nbPath, kernelIds) => {
  for (const kid of kernelIds) {
    boundBuilds.delete(kid);
    boundByPin.delete(kid);
  }
});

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

const PYODIDE_LOCAL_WHEELS = [
  "pypi/ipyniivue-0.2.0-py3-none-any.whl",
  "pypi/lmlite-0.17.0-py3-none-any.whl",
] as const;

/**
 * Injects locally staged pure-Python wheels (`ipyniivue` and `lmlite`) into Pyodide's
 * `loadPyodideOptions.packages` AND registers the same-origin `pypi/all.json` index
 * in `pipliteUrls` so on-demand `%pip install nibabel` / `await piplite.install("nibabel")`
 * resolves locally with full dependency resolution without penalizing kernel boot time.
 */
function configurePyodideLocalWheels(): void {
  try {
    const key = "@jupyterlite/pyodide-kernel-extension:kernel";
    const base = PageConfig.getBaseUrl();
    const raw = PageConfig.getOption("litePluginSettings");
    const settings = (raw ? JSON.parse(raw) : {}) as Record<string, Record<string, unknown>>;
    const pluginSettings = (settings[key] ?? {}) as Record<string, unknown>;
    const loadOpts = (pluginSettings.loadPyodideOptions ?? {}) as Record<string, unknown>;
    const packages = Array.isArray(loadOpts.packages) ? [...(loadOpts.packages as string[])] : [];
    for (const rel of PYODIDE_LOCAL_WHEELS) {
      const wheelUrl = new URL(rel, base).href;
      if (!packages.includes(wheelUrl)) {
        packages.push(wheelUrl);
      }
    }
    loadOpts.packages = packages;
    pluginSettings.loadPyodideOptions = loadOpts;
    const pipliteUrls = Array.isArray(pluginSettings.pipliteUrls) ? [...(pluginSettings.pipliteUrls as string[])] : [];
    const localIndexUrl = new URL("pypi/all.json", base).href;
    if (!pipliteUrls.includes(localIndexUrl)) {
      pipliteUrls.push(localIndexUrl);
    }
    pluginSettings.pipliteUrls = pipliteUrls;
    settings[key] = pluginSettings;
    PageConfig.setOption("litePluginSettings", JSON.stringify(settings));
  } catch (err) {
    console.warn("[neurodesk] Failed to configure local Pyodide wheels:", err);
  }
}

class NeurodeskKernel extends BaseKernel {
  private _handle: BridgeKernelHandle | undefined;
  private _starting: Promise<BridgeKernelHandle> | undefined;
  private _interruptGen = 0;
  private _rejectPendingWait: ((error: Error) => void) | undefined;
  private _pendingInput: { requestId: string; msgId: string } | undefined;
  private _startupNotice: string | undefined;
  private _pinned = false;
  private readonly _cwd: string;
  private readonly _rawSendMessage: (msg: KernelMessage.IMessage) => void;

  constructor(options: IKernel.IOptions) {
    super(options);
    this._cwd = normalizeLocation(options.location);
    this._rawSendMessage = options.sendMessage;
    activeKernels.set(this.id, this);
  }

  /**
   * Deliver `input_reply` directly without invoking BaseKernel's busy/idle cycle
   * while an `execute_request` is still running, correlating by `parent_header.msg_id`.
   */
  override async handleMessage(msg: KernelMessage.IMessage): Promise<void> {
    if (msg.header.msg_type === "input_reply") {
      const replyMsg = msg as KernelMessage.IInputReplyMsg;
      const parentMsgId = (replyMsg.parent_header as { msg_id?: string } | undefined)?.msg_id;
      this._deliverInputReply(replyMsg.content, parentMsgId);
      return;
    }
    await super.handleMessage(msg);
  }

  override dispose(): void {
    if (this.isDisposed) return;
    this._interruptGen++;
    if (this._pendingInput && this._handle && !this._handle.isDead()) {
      try {
        this._handle.sendInputReply(this._pendingInput.requestId, "", { cancelled: true });
      } catch {}
    }
    this._pendingInput = undefined;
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
    this._pendingInput = undefined;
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
      const startPromise = (async () => {
        const pinResult = await resolvePinnedContainerForKernel(this.id);
        let build: string;
        if (pinResult.build) {
          build = pinResult.build;
          this._pinned = true;
          this._startupNotice = pinResult.notice;
          boundBuilds.set(this.id, build);
          boundByPin.add(this.id);
        } else {
          this._pinned = false;
          this._startupNotice = undefined;
          // If the notebook was previously pinned and then unpinned externally
          // (e.g. via the metadata JSON editor), clear the stale pinned build.
          if (boundByPin.has(this.id)) {
            boundByPin.delete(this.id);
            boundBuilds.delete(this.id);
          }
          const requested = boundBuilds.get(this.id) ?? bridge.selectedContainer();
          build = await bridge.resolveBuild(requested);
          if (!boundBuilds.has(this.id)) boundBuilds.set(this.id, build);
        }
        if (this.isDisposed) throw new Error("Kernel disposed during VM startup.");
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
    let target = boundBuilds.get(this.id);
    let isPinned = this._pinned;
    if (!target) {
      const nbPath = resolveNotebookPathForKernel(this.id);
      const pin = nbPath ? await readNotebookPin(nbPath) : undefined;
      if (pin) {
        target = pin.build ?? (pin.tool && pin.version ? `${pin.tool}/${pin.version}` : pin.tool);
        isPinned = Boolean(target);
      }
    }
    if (!target) {
      target = getBridge().selectedContainer();
    }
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
      banner: `Neurodesk Container (${target}${isPinned ? ", pinned" : ""}) · cwd: /data${this._cwd ? `/${this._cwd}` : ""}`,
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

    if (this._startupNotice) {
      const notice = this._startupNotice;
      this._startupNotice = undefined;
      this.stream({ name: "stdout", text: notice });
    }

    let lastError: { ename: string; evalue: string; traceback: string[] } | undefined;
    let status: "ok" | "error" | "aborted";
    const allowStdin = content.allow_stdin !== false;
    try {
      status = await handle.execute(
        content.code,
        (message) => {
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
        },
        {
          allowStdin,
          onInputRequest: (req) => {
            const parentHeader = this.parentHeader;
            if (this.isDisposed || !parentHeader) {
              handle.sendInputReply(req.requestId, "", { cancelled: true });
              return;
            }
            const msg = KernelMessage.createMessage({
              channel: "stdin",
              msgType: "input_request",
              session: parentHeader.session ?? "",
              parentHeader,
              content: { prompt: req.prompt, password: req.password },
            });
            this._pendingInput = { requestId: req.requestId, msgId: msg.header.msg_id };
            this._rawSendMessage(msg);
          },
        },
      );
    } catch (error) {
      const evalue = errorMessage(error);
      this._handle = undefined;
      this.publishExecuteError({ ename: "RuntimeError", evalue, traceback: [`RuntimeError: ${evalue}`] });
      return { status: "error", execution_count: count, ename: "RuntimeError", evalue, traceback: [] };
    } finally {
      this._pendingInput = undefined;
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

  private _deliverInputReply(
    content: KernelMessage.IInputReplyMsg["content"],
    parentMsgId: string | undefined,
  ): void {
    const pending = this._pendingInput;
    if (!pending || !this._handle || this._handle.isDead()) return;
    if (parentMsgId !== pending.msgId) return;
    this._pendingInput = undefined;
    if ("status" in content && content.status === "error") {
      this._handle.sendInputReply(pending.requestId, "", { cancelled: true });
      return;
    }
    const value = "value" in content && typeof content.value === "string" ? content.value : "";
    this._handle.sendInputReply(pending.requestId, value);
  }

  inputReply(content: KernelMessage.IInputReplyMsg["content"]): void {
    const parentMsgId = (this.parent?.parent_header as { msg_id?: string } | undefined)?.msg_id;
    this._deliverInputReply(content, parentMsgId);
  }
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
    boundByPin.delete(id);
    await super.shutdown(id);
  }

  override async shutdownAll(): Promise<void> {
    boundBuilds.clear();
    boundByPin.clear();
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
    configurePyodideLocalWheels();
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
