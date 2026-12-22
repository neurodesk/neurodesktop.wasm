import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import type { Pty } from "unkernel";
import { ShellSession } from "./terminal-session.ts";

export { ShellSession, type TerminalSurface } from "./terminal-session.ts";

export interface ShellTerminalOptions {
  theme?: ITheme;
  fontFamily?: string;
  fontSize?: number;
  /** Called whenever the shell prints, for example to refresh a file list. */
  onOutput?: () => void;
}

/**
 * An xterm.js terminal attached to a container shell. Starting a new shell
 * replaces the old one; when the shell exits, Enter starts another.
 */
export class ShellTerminal {
  readonly terminal: Terminal;
  private readonly fit = new FitAddon();
  private readonly session: ShellSession;
  private readonly resizeObserver: ResizeObserver;

  constructor(element: HTMLElement, options: ShellTerminalOptions = {}) {
    this.terminal = new Terminal({
      fontFamily: options.fontFamily ?? "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: options.fontSize ?? 13,
      cursorBlink: true,
      theme: options.theme ?? { background: "#0d0f13" },
    });
    this.terminal.loadAddon(this.fit);
    this.terminal.open(element);
    this.fit.fit();
    this.resizeObserver = new ResizeObserver(() => {
      if (element.offsetWidth && element.offsetHeight) this.fit.fit();
    });
    this.resizeObserver.observe(element);
    this.session = new ShellSession(this.terminal, options.onOutput);
  }

  get running(): boolean {
    return this.session.running;
  }

  type(text: string): void {
    this.session.type(text);
  }

  detachForSwitch(statusMessage?: string, expectStart = true): void {
    this.session.detachForSwitch(statusMessage, expectStart);
  }

  failStart(message: string): void {
    this.session.failStart(message);
  }

  start(label: string, open: (cols: number, rows: number) => Promise<Pty>): Promise<void> {
    return this.session.start(label, open);
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    this.session.dispose();
  }
}
