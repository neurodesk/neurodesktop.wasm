import type { TrafficStats } from "../../src/container/traffic.ts";
import css from "./style.css?inline";

let styled = false;

/** Adds the runtime's stylesheet once. It uses the MyST theme's colour variables. */
export function addStyles(): void {
  if (styled) return;
  styled = true;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
}

function formatSize(bytes: number): string {
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** A small status panel for the browser runtime, at the bottom left of the page. */
class Status {
  private panel: HTMLElement | undefined;
  private text: HTMLElement | undefined;
  private detail: HTMLElement | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private stats: TrafficStats = { requests: 0, active: 0, bytes: 0 };
  private frame = 0;

  private element(): HTMLElement {
    if (!this.panel) {
      addStyles();
      this.panel = document.createElement("div");
      this.panel.className = "nd-status";
      this.panel.setAttribute("role", "status");
      this.text = document.createElement("div");
      this.text.className = "nd-status-text";
      this.detail = document.createElement("div");
      this.detail.className = "nd-status-detail";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "nd-status-close";
      close.title = "Hide";
      close.textContent = "×";
      close.addEventListener("click", () => this.panel?.classList.add("nd-hidden"));
      this.panel.append(close, this.text, this.detail);
      document.body.append(this.panel);
    }
    return this.panel;
  }

  /** Shows what the runtime is doing; `busy` adds a spinner. */
  show(message: string, kind: "busy" | "ready" | "error" = "busy"): void {
    const panel = this.element();
    clearTimeout(this.hideTimer);
    panel.classList.remove("nd-hidden", "nd-busy", "nd-ready", "nd-error");
    panel.classList.add(`nd-${kind}`);
    this.text!.textContent = message;
    this.renderTraffic();
    if (kind === "ready") this.hideTimer = setTimeout(() => panel.classList.add("nd-hidden"), 6000);
  }

  /** Shows a message with a link, for errors the reader can act on. */
  showHtml(fragment: DocumentFragment | HTMLElement, kind: "error" | "ready" = "error"): void {
    this.show("", kind);
    this.text!.replaceChildren(fragment);
  }

  traffic(stats: TrafficStats): void {
    this.stats = stats;
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.renderTraffic());
  }

  private renderTraffic(): void {
    if (!this.detail) return;
    this.detail.textContent = this.stats.requests
      ? `Downloaded ${formatSize(this.stats.bytes)}${this.stats.active ? ` · ${this.stats.active} active` : ""}`
      : "";
  }
}

export const status = new Status();
