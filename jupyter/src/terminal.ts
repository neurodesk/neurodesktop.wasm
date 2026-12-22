import {
  IServerSettings,
  ITerminalManager,
  ServerConnection,
  type ServiceManagerPlugin,
  type Terminal,
} from "@jupyterlab/services";
import { Signal, type ISignal } from "@lumino/signaling";
import { errorMessage, getBridge, type BridgeTerminalHandle } from "./bridge.ts";

const SCROLLBACK_LIMIT = 32_768;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * One live Modules shell process on the host, shared by any JupyterLab terminal
 * connections attached to the same session name.
 */
class TerminalSession {
  readonly name: string;
  readonly cwd: string;
  readonly connections = new Set<NeurodeskTerminalConnection>();

  private readonly _onEnd: (name: string) => void;
  private _handle: BridgeTerminalHandle | undefined;
  private _cols = DEFAULT_COLS;
  private _rows = DEFAULT_ROWS;
  private _pendingInput = "";
  private _scrollback = "";
  private _closed = false;
  private _finished = false;

  constructor(name: string, cwd: string, onEnd: (name: string) => void) {
    this.name = name;
    this.cwd = cwd;
    this._onEnd = onEnd;
  }

  get scrollback(): string {
    return this._scrollback;
  }

  get isClosed(): boolean {
    return this._closed;
  }

  private _emitOutput(text: string): void {
    if (!text) return;
    this._scrollback = (this._scrollback + text).slice(-SCROLLBACK_LIMIT);
    for (const conn of [...this.connections]) {
      conn.receiveStdout(text);
    }
  }

  /**
   * Starts the underlying host shell. Called by the manager after registering
   * the session in `_sessions` so synchronous errors still clean up cleanly.
   */
  start(): void {
    void this._run();
  }

  private async _run(): Promise<void> {
    this._emitOutput("\x1b[2mStarting Neurodesk Modules shell (Linux + CVMFS)…\x1b[0m\r\n");
    try {
      const handle = await getBridge().startTerminal(
        this._cols,
        this._rows,
        this.cwd,
        (text) => {
          if (!this._closed) this._emitOutput(text);
        },
        () => {
          this._finish(true);
        },
        () => this._closed,
      );
      if (this._closed) {
        try { handle.kill(); } catch {}
        return;
      }
      this._handle = handle;
      // Apply the latest terminal dimensions and flush any input typed during boot.
      try { handle.resize(this._cols, this._rows); } catch {}
      if (this._pendingInput) {
        const queued = this._pendingInput;
        this._pendingInput = "";
        try { handle.write(queued); } catch {}
      }
    } catch (error) {
      if (this._closed) return;
      this._emitOutput(`\r\n\x1b[31mCould not start Modules shell: ${errorMessage(error)}\x1b[0m\r\n`);
      // Keep the tab open (do not dispose connections) so the user can read the error.
      this._finish(false);
    }
  }

  write(data: string): void {
    if (this._closed || !data) return;
    if (this._handle) {
      try { this._handle.write(data); } catch {}
    } else {
      this._pendingInput += data;
    }
  }

  resize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
    const c = Math.max(2, Math.floor(cols));
    const r = Math.max(1, Math.floor(rows));
    this._cols = c;
    this._rows = r;
    if (this._handle && !this._closed) {
      try { this._handle.resize(c, r); } catch {}
    }
  }

  shutdown(): void {
    if (this._closed) return;
    this._closed = true;
    this._pendingInput = "";
    const handle = this._handle;
    this._handle = undefined;
    try { handle?.kill(); } catch {}
    this._finish(true);
  }

  private _finish(disposeConnections: boolean): void {
    if (this._finished) return;
    this._finished = true;
    this._closed = true;
    this._handle = undefined;
    this._pendingInput = "";
    const snapshot = this._scrollback;
    for (const conn of [...this.connections]) {
      conn.receiveDisconnect(disposeConnections, snapshot);
    }
    this.connections.clear();
    this._onEnd(this.name);
  }
}

class NeurodeskTerminalConnection implements Terminal.ITerminalConnection {
  readonly name: string;
  readonly serverSettings: ServerConnection.ISettings;

  private readonly _manager: NeurodeskTerminalManager;
  private _session: TerminalSession | undefined;
  private _connectionStatus: Terminal.ConnectionStatus;
  private readonly _connectionStatusChanged = new Signal<this, Terminal.ConnectionStatus>(this);
  private readonly _messageReceived = new Signal<Terminal.ITerminalConnection, Terminal.IMessage>(this);
  private readonly _disposed = new Signal<this, void>(this);
  private _attached = false;
  private _pendingDisconnectScrollback: string | undefined;
  private _isDisposed = false;

  constructor(
    name: string,
    session: TerminalSession | undefined,
    manager: NeurodeskTerminalManager,
    serverSettings: ServerConnection.ISettings,
  ) {
    this.name = name;
    this._session = session;
    this._manager = manager;
    this.serverSettings = serverSettings;
    this._connectionStatus = session && !session.isClosed ? "connected" : "disconnected";
    if (session && !session.isClosed) {
      session.connections.add(this);
    }
  }

  get model(): Terminal.IModel {
    return { name: this.name };
  }

  get connectionStatus(): Terminal.ConnectionStatus {
    return this._connectionStatus;
  }

  get connectionStatusChanged(): ISignal<this, Terminal.ConnectionStatus> {
    return this._connectionStatusChanged;
  }

  get messageReceived(): ISignal<Terminal.ITerminalConnection, Terminal.IMessage> {
    return this._messageReceived;
  }

  get disposed(): ISignal<this, void> {
    return this._disposed;
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  receiveStdout(text: string): void {
    // Hold live output until the Terminal widget attaches (first `set_size`) and
    // receives the ordered scrollback snapshot, avoiding dropped or reordered output.
    if (this._isDisposed || !this._attached) return;
    this._messageReceived.emit({ type: "stdout", content: [text] });
  }

  receiveDisconnect(shouldDispose: boolean, finalScrollback: string): void {
    if (this._isDisposed) return;
    this._session = undefined;
    if (!shouldDispose && !this._attached) {
      // Startup failed before the Terminal widget finished loading xterm and sent
      // its first `set_size`. Keep the connection "connected" until `set_size`
      // arrives so the widget calls `_initialConnection()`, then replay the error
      // banner synchronously before transitioning to "disconnected".
      this._pendingDisconnectScrollback = finalScrollback;
      return;
    }
    if (this._connectionStatus !== "disconnected") {
      this._connectionStatus = "disconnected";
      this._connectionStatusChanged.emit("disconnected");
    }
    this._messageReceived.emit({ type: "disconnect", content: [] });
    if (shouldDispose) {
      this.dispose();
    }
  }

  send(message: Terminal.IMessage): void {
    if (this._isDisposed || !message.content) return;
    if (message.type === "set_size" && !this._attached && this._pendingDisconnectScrollback !== undefined) {
      this._attached = true;
      const snapshot = this._pendingDisconnectScrollback;
      this._pendingDisconnectScrollback = undefined;
      if (snapshot) {
        this._messageReceived.emit({ type: "stdout", content: [snapshot] });
      }
      if (this._connectionStatus !== "disconnected") {
        this._connectionStatus = "disconnected";
        this._connectionStatusChanged.emit("disconnected");
      }
      this._messageReceived.emit({ type: "disconnect", content: [] });
      return;
    }
    if (!this._session) return;
    if (message.type === "stdin") {
      const data = message.content[0];
      if (typeof data === "string") this._session.write(data);
    } else if (message.type === "set_size") {
      // Jupyter / terminado protocol sends [rows, cols, heightPx, widthPx].
      const rows = Number(message.content[0]);
      const cols = Number(message.content[1]);
      if (!this._attached) {
        this._attached = true;
        const snapshot = this._session.scrollback;
        if (snapshot) {
          this._messageReceived.emit({ type: "stdout", content: [snapshot] });
        }
      }
      this._session.resize(cols, rows);
    }
  }

  async reconnect(): Promise<void> {
    if (this._isDisposed) return;
    this._pendingDisconnectScrollback = undefined;
    const session = this._manager.getSession(this.name);
    if (!session || session.isClosed) {
      if (this._connectionStatus !== "disconnected") {
        this._connectionStatus = "disconnected";
        this._connectionStatusChanged.emit("disconnected");
      }
      return;
    }
    this._session = session;
    session.connections.add(this);
    if (this._connectionStatus !== "connected") {
      this._connectionStatus = "connected";
      this._connectionStatusChanged.emit("connected");
    }
  }

  async shutdown(): Promise<void> {
    const session = this._session;
    if (!session) return;
    await this._manager.shutdownSession(session);
  }

  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    this._pendingDisconnectScrollback = undefined;
    this._session?.connections.delete(this);
    this._session = undefined;
    if (this._connectionStatus !== "disconnected") {
      this._connectionStatus = "disconnected";
      this._connectionStatusChanged.emit("disconnected");
    }
    this._disposed.emit();
    Signal.clearData(this);
  }
}

export class NeurodeskTerminalManager implements Terminal.IManager {
  readonly serverSettings: ServerConnection.ISettings;
  readonly isReady = true;
  readonly ready: Promise<void> = Promise.resolve();

  private readonly _sessions = new Map<string, TerminalSession>();
  private readonly _runningChanged = new Signal<Terminal.IManager, Terminal.IModel[]>(this);
  private readonly _connectionFailure = new Signal<Terminal.IManager, ServerConnection.NetworkError>(this);
  private readonly _disposed = new Signal<this, void>(this);
  private _nextId = 1;
  private _restoring: boolean;
  private _isDisposed = false;

  constructor(serverSettings?: ServerConnection.ISettings, options?: { restoring?: boolean }) {
    this.serverSettings = serverSettings ?? ServerConnection.makeSettings();
    this._restoring = options?.restoring ?? false;
  }

  setRestoring(restoring: boolean): void {
    this._restoring = restoring;
  }

  get runningChanged(): ISignal<Terminal.IManager, Terminal.IModel[]> {
    return this._runningChanged;
  }

  get connectionFailure(): ISignal<Terminal.IManager, ServerConnection.NetworkError> {
    return this._connectionFailure;
  }

  get disposed(): ISignal<this, void> {
    return this._disposed;
  }

  get isDisposed(): boolean {
    return this._isDisposed;
  }

  get isActive(): boolean {
    return !this._isDisposed;
  }

  isAvailable(): boolean {
    return true;
  }

  getSession(name: string): TerminalSession | undefined {
    return this._sessions.get(name);
  }

  private _models(): Terminal.IModel[] {
    return [...this._sessions.keys()].map((name) => ({ name }));
  }

  private _emitRunning(): void {
    if (!this._isDisposed) this._runningChanged.emit(this._models());
  }

  running(): IterableIterator<Terminal.IModel> {
    return this._models()[Symbol.iterator]();
  }

  async startNew(options?: Terminal.ITerminal.IOptions): Promise<Terminal.ITerminalConnection> {
    if (this._isDisposed) throw new Error("Terminal manager is disposed.");
    const requestedName = options?.name?.trim();
    if (requestedName) {
      // During startup layout restoration, JupyterLab's RestorablePool passes a
      // previous session's `name`. Reject unknown names while restoring so stale
      // tabs are dropped cleanly without auto-booting the Linux VM.
      if (this._restoring && !this._sessions.has(requestedName)) {
        throw new Error(`Terminal session "${requestedName}" is no longer running.`);
      }
      if (this._sessions.has(requestedName)) {
        return this.connectTo({ model: { name: requestedName } });
      }
    }

    let name: string;
    if (requestedName) {
      name = requestedName;
    } else {
      while (this._sessions.has(String(this._nextId))) this._nextId++;
      name = String(this._nextId++);
    }
    // JupyterLab already resolves `cwd` through `contents.localPath(c)` before calling startNew.
    const cwd = options?.cwd ?? "";
    const session = new TerminalSession(name, cwd, (endedName) => {
      if (this._sessions.get(endedName) === session) {
        this._sessions.delete(endedName);
        this._emitRunning();
      }
    });
    this._sessions.set(name, session);
    this._emitRunning();
    const connection = this.connectTo({ model: { name } });
    session.start();
    return connection;
  }

  connectTo(options: Omit<Terminal.ITerminalConnection.IOptions, "serverSettings">): Terminal.ITerminalConnection {
    const name = options.model.name;
    const session = this._sessions.get(name);
    return new NeurodeskTerminalConnection(name, session, this, this.serverSettings);
  }

  async shutdownSession(session: TerminalSession): Promise<void> {
    if (this._sessions.get(session.name) === session) {
      this._sessions.delete(session.name);
      session.shutdown();
      this._emitRunning();
    } else if (!session.isClosed) {
      session.shutdown();
    }
  }

  async shutdown(name: string): Promise<void> {
    const session = this._sessions.get(name);
    if (!session) return;
    await this.shutdownSession(session);
  }

  async shutdownAll(): Promise<void> {
    const sessions = [...this._sessions.values()];
    this._sessions.clear();
    for (const session of sessions) session.shutdown();
    this._emitRunning();
  }

  async refreshRunning(): Promise<void> {
    this._emitRunning();
  }

  dispose(): void {
    if (this._isDisposed) return;
    this._isDisposed = true;
    for (const session of this._sessions.values()) session.shutdown();
    this._sessions.clear();
    this._disposed.emit();
    Signal.clearData(this);
  }
}

/**
 * Intercepts JupyterLab's direct `TerminalAPI.listRunning` / `shutdownTerminal`
 * calls against `<baseUrl>api/terminals` so `terminal:open` and workspace layout
 * restore work cleanly without a backend HTTP server.
 */
function patchTerminalFetch(settings: ServerConnection.ISettings, manager: NeurodeskTerminalManager): void {
  const baseFetch = settings.fetch.bind(globalThis);
  const apiUrl = new URL("api/terminals", new URL(settings.baseUrl, location.href));
  const apiOrigin = apiUrl.origin;
  const apiPath = apiUrl.pathname.replace(/\/+$/, "");

  (settings as { fetch: ServerConnection.ISettings["fetch"] }).fetch = async (
    input: RequestInfo,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input.url;
    const method = (init?.method ?? (typeof input === "string" ? "GET" : input.method) ?? "GET").toUpperCase();
    const parsed = new URL(rawUrl, location.href);
    const pathname = parsed.pathname.replace(/\/+$/, "");

    if (parsed.origin === apiOrigin) {
      if (pathname === apiPath && method === "GET") {
        return new Response(JSON.stringify([...manager.running()]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (pathname.startsWith(`${apiPath}/`) && method === "DELETE") {
        let name: string;
        try {
          name = decodeURIComponent(pathname.slice(apiPath.length + 1));
        } catch {
          return new Response(null, { status: 400, statusText: "Bad Request" });
        }
        await manager.shutdown(name);
        return new Response(null, { status: 204 });
      }
    }
    return baseFetch(input, init);
  };
}

export const terminalManagerPlugin: ServiceManagerPlugin<Terminal.IManager> = {
  id: "@neurodesk/jupyterlite-extension:terminal-manager",
  description: "Provides Neurodesk Modules shell terminals in JupyterLite.",
  autoStart: true,
  provides: ITerminalManager,
  optional: [IServerSettings],
  activate: (_app, serverSettings?: ServerConnection.ISettings) => {
    const settings = serverSettings ?? ServerConnection.makeSettings();
    const manager = new NeurodeskTerminalManager(settings, { restoring: true });
    patchTerminalFetch(settings, manager);
    return manager;
  },
};

export const terminalRestoreGuardPlugin: ServiceManagerPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:terminal-restore-guard",
  description: "Prevents workspace restoration from auto-booting stale Neurodesk terminals.",
  autoStart: true,
  requires: [ITerminalManager],
  activate: (app: unknown, manager: Terminal.IManager) => {
    if (!(manager instanceof NeurodeskTerminalManager)) return;
    const restored = (app as { restored?: Promise<unknown> } | null)?.restored;
    if (restored && typeof restored.then === "function") {
      void restored.finally(() => manager.setRestoring(false));
    } else {
      manager.setRestoring(false);
    }
  },
};
