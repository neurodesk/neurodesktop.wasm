import { Emitter } from "@codingame/monaco-vscode-api/vscode/vs/base/common/event";
import type { IShellLaunchConfig, ITerminalLaunchError } from "@codingame/monaco-vscode-api/vscode/vs/platform/terminal/common/terminal";
import {
  SimpleTerminalBackend, SimpleTerminalProcess, type ITerminalChildProcess,
} from "@codingame/monaco-vscode-terminal-service-override";
import type { Pty } from "unkernel";
import type { ContainerRuntime } from "../container/runtime.ts";

/** The environment variable a terminal's launch config uses to name its container build. */
export const CONTAINER_VARIABLE = "NEURODESK_CONTAINER";

export interface TerminalHost {
  /** Resolves once the container runtime has started. */
  runtime: Promise<ContainerRuntime>;
  /** The build a new terminal opens in when none is named. */
  defaultBuild(): Promise<string>;
  /** Called while a shell prints, since it may have changed files. */
  activity(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A shell in a container, as a workbench terminal process. */
class ContainerShell extends SimpleTerminalProcess {
  private readonly data: Emitter<string>;
  private readonly exit = new Emitter<number | undefined>();
  private readonly host: TerminalHost;
  private readonly build: string | undefined;
  private pty: Pty | undefined;
  private size: [number, number];
  /** Input that arrived before the shell started, such as text an extension sends. */
  private pending = "";
  private closed = false;

  constructor(id: number, host: TerminalHost, build: string | undefined, cols: number, rows: number) {
    const data = new Emitter<string>();
    super(id, id, "/data", data.event);
    this.data = data;
    this.host = host;
    this.build = build;
    this.size = [cols, rows];
    this.onProcessExit = this.exit.event;
    // The terminal asks for the working directory to label links; shells start in /data.
    this.refreshProperty = (async () => "/data") as unknown as typeof this.refreshProperty;
  }

  async start(): Promise<ITerminalLaunchError | undefined> {
    void this.run();
    return undefined;
  }

  private async run(): Promise<void> {
    try {
      this.data.fire("\x1b[2mStarting the container runtime (Linux in WebAssembly, CVMFS over HTTPS)…\x1b[0m\r\n");
      const runtime = await this.host.runtime;
      const build = this.build ?? await this.host.defaultBuild();
      // The tab title follows this escape sequence (terminal.integrated.tabs.title is ${sequence}).
      this.data.fire(`\x1b]0;${build.split("_")[0]}\x07\x1b[2mShell in ${build}. Your files are in /data.\x1b[0m\r\n`);
      const pty = await runtime.shell(build, ...this.size);
      if (this.closed) {
        pty.kill("HUP");
        return;
      }
      this.pty = pty;
      if (this.pending) void pty.write(this.pending);
      this.pending = "";
      const decoder = new TextDecoder();
      await pty.output.pipeTo(new WritableStream({
        write: (bytes) => {
          this.data.fire(decoder.decode(bytes, { stream: true }));
          this.host.activity();
        },
      }));
      const end = await pty.ended.catch(() => undefined);
      this.exit.fire(pty.exitCode ?? (end ? 0 : 1));
    } catch (error) {
      this.data.fire(`\r\n\x1b[31m${errorText(error)}\x1b[0m\r\n`);
      this.exit.fire(1);
    }
  }

  input(data: string): void {
    if (this.pty) void this.pty.write(data);
    else this.pending += data;
  }

  resize(cols: number, rows: number): void {
    this.size = [cols, rows];
    this.pty?.resize(cols, rows);
  }

  sendSignal(signal: string): void {
    this.pty?.kill(signal);
  }

  shutdown(): void {
    this.closed = true;
    this.pty?.kill("HUP");
  }

  clearBuffer(): void {}
}

/**
 * Terminals that open shells in Neurodesk containers. A terminal whose launch
 * config sets NEURODESK_CONTAINER opens in that build; others (the + button)
 * open in the default build.
 */
export class ContainerTerminals extends SimpleTerminalBackend {
  private readonly host: TerminalHost;
  private ids = 0;

  constructor(host: TerminalHost) {
    super();
    this.host = host;
  }

  override getDefaultSystemShell = async (): Promise<string> => "/bin/sh";

  override createProcess = async (config: IShellLaunchConfig, _cwd: string, cols: number, rows: number): Promise<ITerminalChildProcess> => {
    const build = config.env?.[CONTAINER_VARIABLE] ?? undefined;
    return new ContainerShell(++this.ids, this.host, build ?? undefined, cols, rows);
  };
}
