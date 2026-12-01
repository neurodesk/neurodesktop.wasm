import "@xterm/xterm/css/xterm.css";
import { Explorer } from "../../src/app/explorer.ts";
import { Workspace } from "../../src/app/files.ts";
import { ShellTerminal } from "../../src/app/terminal.ts";
import { viewFor, type View } from "../../src/app/viewers.ts";
import css from "./dock.css?inline";
import { getHostBuild, getKernel, getRuntime, startedFrom, workspace } from "./session.ts";
import { addStyles, status } from "./ui.ts";

/** The notebook's PATH additions (prelude.py), so the shell finds loaded tools and the download stand-ins. */
const SHELL_SETUP = 'export PATH="/run/nd/front:/run/nd/tools:$PATH:/run/nd/back"';

type Tab = "terminal" | "files";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The MyST theme's colours for xterm.js, which needs them as values. */
function terminalTheme(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const style = getComputedStyle(document.documentElement);
  const dark = document.documentElement.classList.contains("dark");
  const value = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const background = value("--myst-color-bg-secondary", dark ? "#111827" : "#f8fafc");
  const foreground = value("--myst-color-text", dark ? "#e5e7eb" : "#111827");
  return { background, foreground, cursor: foreground, selectionBackground: dark ? "#334155" : "#bfdbfe" };
}

/**
 * The workspace dock: a terminal and a file browser for /data, in a drawer
 * at the bottom of the page. It shares the page's one runtime with the cells.
 */
class Dock {
  private readonly root = element("aside", "nd-dock");
  private readonly panels: Record<Tab, HTMLElement>;
  private readonly tabs: Record<Tab, HTMLButtonElement>;
  private readonly files = new Workspace(workspace);
  private readonly explorer: Explorer;
  private readonly viewer = element("div", "nd-dock-viewer");
  private terminal: ShellTerminal | undefined;
  private view: View | undefined;
  private viewPath: string | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private height = Math.round(window.innerHeight * 0.4);

  constructor() {
    addStyles();
    const style = element("style");
    style.textContent = css;
    document.head.append(style);

    const header = element("div", "nd-dock-header");
    const grip = element("div", "nd-dock-grip");
    grip.title = "Drag to resize";
    this.tabs = { terminal: this.tabButton("Terminal", "terminal"), files: this.tabButton("Files", "files") };
    const spacer = element("div", "nd-dock-spacer");
    const collapse = this.iconButton("Collapse", "▾", () => this.root.classList.toggle("nd-collapsed"));
    const close = this.iconButton("Close", "×", () => this.hide());
    header.append(grip, this.tabs.terminal, this.tabs.files, spacer, collapse, close);

    const terminalPanel = element("div", "nd-dock-panel nd-dock-terminal");
    const filesPanel = element("div", "nd-dock-panel nd-dock-files");
    this.panels = { terminal: terminalPanel, files: filesPanel };

    const toolbar = element("div", "nd-dock-toolbar");
    const upload = this.textButton("Upload", () => picker.click());
    upload.title = "Copy files from this computer into /data";
    const refresh = this.textButton("Refresh", () => void this.explorer.refresh());
    const picker = element("input");
    picker.type = "file";
    picker.multiple = true;
    picker.hidden = true;
    picker.addEventListener("change", () => {
      if (picker.files?.length) void this.addFiles(picker.files);
      picker.value = "";
    });
    toolbar.append(element("span", "nd-dock-path", "/data"), upload, refresh, picker);
    const tree = element("div", "nd-dock-tree");
    const left = element("div", "nd-dock-left");
    left.append(toolbar, tree);
    this.viewer.append(element("p", "nd-dock-hint", "Choose a file to look at it. NIfTI images open in NiiVue."));
    filesPanel.append(left, this.viewer);
    filesPanel.addEventListener("dragover", (event) => {
      event.preventDefault();
      filesPanel.classList.add("nd-over");
    });
    filesPanel.addEventListener("dragleave", () => filesPanel.classList.remove("nd-over"));
    filesPanel.addEventListener("drop", (event) => {
      event.preventDefault();
      filesPanel.classList.remove("nd-over");
      if (event.dataTransfer?.files.length) void this.addFiles(event.dataTransfer.files);
    });

    this.explorer = new Explorer(tree, this.files, {
      open: (path) => void this.open(path),
      terminalHere: (dir) => {
        this.select("terminal");
        this.terminal?.type(`cd '/data${dir ? `/${dir}` : ""}'\r`);
      },
      renamed: () => {},
      deleted: (path) => {
        if (this.viewPath && (this.viewPath === path || this.viewPath.startsWith(`${path}/`))) this.closeView();
      },
      error: (message) => status.show(message, "error"),
      emptyActions: [{ label: "Upload files", run: () => picker.click() }],
    });
    workspace.onChange(() => {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => void this.explorer.refresh(), 400);
    });

    this.root.append(header, terminalPanel, filesPanel);
    this.root.style.height = `${this.height}px`;
    this.resizable(grip);
    document.body.append(this.root);
    void this.explorer.refresh();
  }

  private tabButton(label: string, tab: Tab): HTMLButtonElement {
    const button = this.textButton(label, () => this.select(tab));
    button.classList.add("nd-dock-tab");
    button.setAttribute("role", "tab");
    return button;
  }

  private textButton(label: string, run: () => void): HTMLButtonElement {
    const button = element("button", "nd-dock-button", label);
    button.type = "button";
    button.addEventListener("click", run);
    return button;
  }

  private iconButton(title: string, glyph: string, run: () => void): HTMLButtonElement {
    const button = this.textButton(glyph, run);
    button.classList.add("nd-dock-icon");
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
  }

  private resizable(grip: HTMLElement): void {
    grip.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      const startY = event.clientY;
      const startHeight = this.root.offsetHeight;
      const move = (moved: PointerEvent) => {
        this.height = Math.max(160, Math.min(window.innerHeight - 60, startHeight + startY - moved.clientY));
        this.root.style.height = `${this.height}px`;
        this.root.classList.remove("nd-collapsed");
      };
      const up = () => {
        grip.removeEventListener("pointermove", move);
        grip.removeEventListener("pointerup", up);
      };
      grip.addEventListener("pointermove", move);
      grip.addEventListener("pointerup", up);
    });
  }

  show(tab: Tab): void {
    this.root.hidden = false;
    this.root.classList.remove("nd-collapsed");
    document.body.classList.add("nd-dock-open");
    this.select(tab);
  }

  hide(): void {
    this.root.hidden = true;
    document.body.classList.remove("nd-dock-open");
  }

  toggle(): void {
    if (this.root.hidden) this.show("terminal");
    else this.hide();
  }

  private select(tab: Tab): void {
    for (const name of ["terminal", "files"] as Tab[]) {
      this.panels[name].hidden = name !== tab;
      this.tabs[name].setAttribute("aria-selected", String(name === tab));
    }
    if (tab === "terminal") void this.startTerminal();
    else void this.explorer.refresh();
    this.view?.shown?.();
  }

  private async startTerminal(): Promise<void> {
    if (this.terminal) {
      this.terminal.terminal.focus();
      return;
    }
    const font = getComputedStyle(document.documentElement).getPropertyValue("--jp-code-font-family").trim();
    this.terminal = new ShellTerminal(this.panels.terminal, {
      theme: terminalTheme(),
      fontFamily: font || undefined,
      onOutput: () => {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => void this.explorer.refresh(), 800);
      },
    });
    this.terminal.terminal.writeln("\x1b[2mStarting the Neurodesk runtime. The first start takes a minute or two…\x1b[0m");
    startedFrom("dock");
    try {
      // The notebook kernel sets up /run/nd (loaded tools, download stand-ins); share it.
      const [runtime, host] = await Promise.all([getRuntime(), getHostBuild(), getKernel()]);
      await this.terminal.start(host.split("_")[0], (cols, rows) => runtime.shell(host, cols, rows, SHELL_SETUP));
    } catch (error) {
      this.terminal.terminal.writeln(`\r\n\x1b[31m${errorText(error)}\x1b[0m`);
    }
  }

  private async addFiles(files: FileList): Promise<void> {
    const dir = this.explorer.currentDir();
    for (const file of files) {
      try {
        await this.files.write(await this.files.unique(dir, file.name), new Uint8Array(await file.arrayBuffer()));
      } catch (error) {
        status.show(`Could not add ${file.name}: ${errorText(error)}`, "error");
      }
    }
    if (dir) this.explorer.expand(dir);
    await this.explorer.refresh();
  }

  private closeView(): void {
    this.view?.dispose?.();
    this.view = undefined;
    this.viewPath = undefined;
    this.viewer.replaceChildren(element("p", "nd-dock-hint", "Choose a file to look at it. NIfTI images open in NiiVue."));
  }

  private async open(path: string): Promise<void> {
    try {
      const bytes = await this.files.read(path);
      this.view?.dispose?.();
      const name = path.split("/").pop() ?? path;
      this.view = viewFor(name, bytes);
      this.viewPath = path;
      const title = element("div", "nd-dock-view-title");
      title.append(element("span", "", `/data/${path}`));
      const download = this.textButton("Download", () => {
        const link = element("a");
        link.href = URL.createObjectURL(new Blob([bytes.slice()]));
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
      });
      title.append(download);
      this.viewer.replaceChildren(title, this.view.element);
      this.explorer.highlight(path);
      requestAnimationFrame(() => this.view?.shown?.());
    } catch (error) {
      status.show(`Could not open /data/${path}: ${errorText(error)}`, "error");
    }
  }
}

let dock: Dock | undefined;

/** Opens the workspace dock (page.js calls this from its Workspace button). */
export function toggleDock(): void {
  if (!dock) {
    dock = new Dock();
    dock.show("terminal");
  } else {
    dock.toggle();
  }
}
