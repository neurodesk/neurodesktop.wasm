import { guestPath, guestUrl } from "../container/guest.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import { $, button } from "./dom.ts";
import { toast } from "./ui.ts";
import { viewFor, type View } from "./viewers.ts";

export interface TabEntry {
  path: string;
  tab: HTMLElement;
  panel: HTMLElement;
  view: View;
}

export interface PanelTabSpec {
  key: string;
  label: string;
  title: string;
  closeTitle?: string;
  panel: HTMLElement;
  view: View;
  onClose?: () => void | Promise<void>;
  auxClose?: boolean;
}

export interface TabManagerHost {
  onHighlightFile: (path: string | undefined) => void;
  onTabClosed?: (path: string) => void;
  getRuntime: () => ContainerRuntime | undefined;
}

/**
 * Owns `containers.html`'s tab strip, active tab selection, panel lifecycle, guest web tabs,
 * README tabs, and container port-watching chips.
 */
export class TabManager {
  readonly tabs = new Map<string, TabEntry>();
  readonly tabBar = $("#tab-bar");
  readonly tabPanels = $("#tab-panels");
  private readonly noTabsEl = $("#no-tabs");
  private readonly portList = $("#ports");
  private readonly knownPorts = new Set<number>();
  private readonly host: TabManagerHost;
  activeTab: string | undefined;

  constructor(host: TabManagerHost) {
    this.host = host;
  }

  activate(path: string): void {
    const previous = this.activeTab;
    this.activeTab = path || undefined;
    for (const [key, entry] of this.tabs) {
      const active = key === path;
      entry.tab.setAttribute("aria-selected", String(active));
      entry.panel.hidden = !active;
      if (active) entry.view.shown?.();
      else if (key === previous) entry.view.hidden?.();
    }
    this.noTabsEl.hidden = this.tabs.size > 0;
    this.host.onHighlightFile(this.activeTab && !this.activeTab.startsWith("\0") ? this.activeTab : undefined);
  }

  closeTab(path: string): void {
    const entry = this.tabs.get(path);
    if (!entry) return;
    this.host.onTabClosed?.(path);
    entry.view.dispose?.();
    entry.tab.remove();
    entry.panel.remove();
    this.tabs.delete(path);
    if (this.activeTab === path) this.activate([...this.tabs.keys()].pop() ?? "");
  }

  closeTabsUnderPath(path: string): void {
    for (const openPath of [...this.tabs.keys()]) {
      if (openPath === path || openPath.startsWith(`${path}/`)) {
        this.closeTab(openPath);
      }
    }
  }

  /** Creates or replaces a tab entry, activates it, and returns its `.tab-label` button. */
  openPanelTab(spec: PanelTabSpec): HTMLButtonElement {
    const existing = this.tabs.get(spec.key);
    let labelBtn: HTMLButtonElement;
    if (existing) {
      existing.view.dispose?.();
      existing.panel.replaceWith(spec.panel);
      existing.panel = spec.panel;
      existing.view = spec.view;
      labelBtn = existing.tab.querySelector<HTMLButtonElement>(".tab-label")!;
      labelBtn.classList.remove("unsaved");
    } else {
      const tab = document.createElement("div");
      tab.className = "tab";
      tab.role = "tab";
      labelBtn = button(spec.label, spec.title, () => this.activate(spec.key));
      labelBtn.className = "tab-label";
      const close = button("×", spec.closeTitle ?? "Close", () => {
        if (spec.onClose) void spec.onClose();
        else this.closeTab(spec.key);
      });
      close.className = "tab-close";
      tab.append(labelBtn, close);
      if (spec.auxClose) {
        tab.addEventListener("auxclick", (event) => {
          if (event.button === 1) close.click();
        });
      }
      this.tabBar.append(tab);
      this.tabPanels.append(spec.panel);
      this.tabs.set(spec.key, { path: spec.key, tab, panel: spec.panel, view: spec.view });
    }
    this.activate(spec.key);
    return labelBtn;
  }

  openWeb(port: number, path = "/"): void {
    const key = `port:${port}`;
    const panel = document.createElement("div");
    panel.className = "panel";
    const bar = document.createElement("div");
    bar.className = "panel-bar web-bar";
    const address = document.createElement("input");
    address.className = "web-address";
    address.spellcheck = false;
    const frame = document.createElement("iframe");
    frame.className = "view-frame web-frame";
    const go = (target: string) => {
      const relative = target.replace(/^\/+/, "");
      frame.src = guestUrl(port, relative);
      address.value = `localhost:${port}/${relative}`;
    };
    frame.addEventListener("load", () => {
      try {
        const currentPath = guestPath(port, frame.contentWindow!.location.href);
        if (currentPath) address.value = `localhost:${port}${currentPath}`;
      } catch {}
    });
    address.addEventListener("keydown", (event) => {
      if (event.key === "Enter") go(address.value.replace(/^(https?:\/\/)?[^/]*/, ""));
    });
    bar.append(
      button("↻", "Reload", () => frame.contentWindow?.location.reload()),
      address,
      button("↗", "Open in a new browser tab (keep this page open)", () => window.open(frame.src, "_blank")),
    );
    panel.append(bar, frame);
    go(path);

    this.openPanelTab({
      key,
      label: `⇄ localhost:${port}`,
      title: `Web server on port ${port} in the container`,
      panel,
      view: { element: frame },
    });
  }

  /** Shows a build's README, rendered as Markdown, in a tab. */
  async openReadme(build: string): Promise<void> {
    const bytes = await this.host.getRuntime()?.readme(build);
    if (!bytes) {
      toast(`${build} has no README on CVMFS.`, "info");
      return;
    }
    const key = `readme:${build}`;
    const view = viewFor("README.md", bytes);
    const panel = document.createElement("div");
    panel.className = "panel";
    const bar = document.createElement("div");
    bar.className = "panel-bar";
    const where = document.createElement("code");
    where.textContent = `/cvmfs/neurodesk.ardc.edu.au/containers/${build}/README.md`;
    bar.append(where);
    panel.append(bar, view.element);
    this.openPanelTab({
      key,
      label: `${build.split("_")[0]} README`,
      title: `README of ${build}`,
      panel,
      view,
    });
  }

  seedKnownPorts(ports: Iterable<number>): void {
    for (const port of ports) this.knownPorts.add(port);
  }

  async watchPorts(): Promise<void> {
    const runtime = this.host.getRuntime();
    if (!runtime || document.hidden) return;
    let ports: number[];
    try {
      ports = await runtime.listeningPorts();
    } catch {
      return;
    }
    for (const port of ports) {
      if (this.knownPorts.has(port)) continue;
      this.knownPorts.add(port);
      toast(`A server is listening on port ${port}.`, "info", { label: "Open", run: () => this.openWeb(port) });
    }
    for (const port of [...this.knownPorts]) if (!ports.includes(port)) this.knownPorts.delete(port);
    this.portList.replaceChildren(
      ...ports.map((port) => {
        const chip = button(`⇄ ${port}`, `Open localhost:${port} in a tab`, () => this.openWeb(port));
        chip.className = "port";
        return chip;
      }),
    );
  }
}
