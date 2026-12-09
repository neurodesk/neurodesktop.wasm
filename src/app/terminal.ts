import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import type { Pty } from "unkernel";

export interface ShellTerminalOptions {
  theme?: ITheme;
  fontFamily?: string;
  fontSize?: number;
  /** Called whenever the shell prints, for example to refresh a file list. */
  onOutput?: () => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * An xterm.js terminal attached to a container shell. Starting a new shell
 * replaces the old one; when the shell exits, Enter starts another.
 */
export class ShellTerminal {
  readonly terminal: Terminal;
  private readonly fit = new FitAddon();
  private readonly onOutput: (() => void) | undefined;
  private pty: Pty | undefined;
  private generation = 0;
  private restart: (() => void) | undefined;
  private starting = false;
  private disposed = false;
  private pending: string[] = [];

  constructor(element: HTMLElement, options: ShellTerminalOptions = {}) {
    this.onOutput = options.onOutput;
    this.terminal = new Terminal({
      fontFamily: options.fontFamily ?? "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: options.fontSize ?? 13,
      cursorBlink: true,
      theme: options.theme ?? { background: "#0d0f13" },
    });
    this.terminal.loadAddon(this.fit);
    this.terminal.open(element);
    this.fit.fit();
    new ResizeObserver(() => {
      if (element.offsetWidth && element.offsetHeight) this.fit.fit();
    }).observe(element);
    this.terminal.onData((data) => {
      if (this.pty) void this.pty.write(data);
      else if (data === "\r") this.restart?.();
    });
    this.terminal.onResize(({ cols, rows }) => this.pty?.resize(cols, rows));
  }

  get running(): boolean {
    return this.pty !== undefined;
  }

  /** Types text into the shell, as if the user had; into the next shell while one is starting. */
  type(text: string): void {
    this.terminal.focus();
    if (this.pty) void this.pty.write(text);
    else if (this.starting) this.pending.push(text);
  }

  /**
   * Queues `terminal.reset()` behind any already-buffered xterm writes so output from
   * a detached shell drains before the screen resets, while subsequent banner/shell
   * writes execute strictly after the reset in xterm's FIFO write queue.
   */
  private queueReset(generation: number): void {
    this.terminal.write("", () => {
      if (this.disposed || generation !== this.generation) return;
      this.terminal.reset();
    });
  }

  /**
   * Synchronously detaches and terminates any active PTY (e.g. while a new shell's
   * modules are still importing, or when switching to an idle mode) so keystrokes
   * can never leak to the previous shell and queued output chunks are dropped.
   */
  detachForSwitch(statusMessage?: string, expectStart = true): void {
    const generation = ++this.generation;
    const previous = this.pty;
    this.pty = undefined;
    previous?.kill("HUP");
    this.restart = undefined;
    this.starting = expectStart;
    this.pending = [];
    this.queueReset(generation);
    if (statusMessage) {
      this.terminal.writeln(`\x1b[2m${statusMessage}\x1b[0m`);
    }
  }

  /** Marks a pending shell switch as failed without re-attaching the old PTY. */
  failStart(message: string): void {
    this.starting = false;
    this.pending = [];
    this.terminal.writeln(`\r\n\x1b[31m${message}\x1b[0m`);
  }

  /** Starts a shell from `open`, replacing the current one. */
  async start(label: string, open: (cols: number, rows: number) => Promise<Pty>): Promise<void> {
    const generation = ++this.generation;
    const previous = this.pty;
    this.pty = undefined;
    previous?.kill("HUP");
    this.restart = () => void this.start(label, open);
    this.starting = true;
    this.pending = [];
    this.queueReset(generation);
    this.terminal.writeln(`\x1b[2mStarting a shell in ${label}. Your files are in /data.\x1b[0m`);
    try {
      const shell = await open(this.terminal.cols, this.terminal.rows);
      if (generation !== this.generation) {
        shell.kill("HUP");
        return;
      }
      this.pty = shell;
      this.starting = false;
      for (const text of this.pending.splice(0)) void shell.write(text);
      const decoder = new TextDecoder();
      await shell.output.pipeTo(new WritableStream({
        write: (bytes) => {
          if (generation !== this.generation) return;
          this.terminal.write(decoder.decode(bytes, { stream: true }));
          this.onOutput?.();
        },
      }));
    } catch (error) {
      if (generation === this.generation) this.starting = false;
      if (generation === this.generation) this.terminal.writeln(`\r\n\x1b[31m${errorText(error)}\x1b[0m`);
    }
    if (generation === this.generation) {
      this.pty = undefined;
      this.terminal.writeln("\r\n\x1b[2m[shell exited · press Enter for a new one]\x1b[0m");
    }
  }

  /** Ends the shell and frees the terminal. */
  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.pty?.kill("HUP");
    this.pty = undefined;
    this.terminal.dispose();
  }
}
