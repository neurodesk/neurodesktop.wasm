import type { PythonKernel } from "../container/kernel.ts";
import type { ContainerRuntime } from "../container/runtime.ts";
import { button, errorText } from "./dom.ts";
import { formatSize, type Workspace } from "./files.ts";
import type { TabManager } from "./tabs.ts";
import { ask, toast } from "./ui.ts";
import { editable, editor, viewFor, type View } from "./viewers.ts";

/** Text formats that also have a rendered view. */
const PREVIEW = /\.(md|markdown|csv|tsv|html?|json)$/i;

export interface FileTabsHost {
  workspace: Workspace;
  tabs: TabManager;
  getRuntime: () => ContainerRuntime | undefined;
  getSelectedBuild: () => string | undefined;
  refreshSoon: (delay?: number) => void;
  appendLog: (message: string) => void;
}

/**
 * Manages file editor / viewer / notebook tabs and lazy per-notebook `PythonKernel`
 * lifecycles with generation guards so closing or restarting a tab while a kernel
 * imports or starts never leaks an orphaned kernel.
 */
export class FileTabsController {
  private readonly host: FileTabsHost;
  private readonly kernels = new Map<string, PythonKernel>();
  private readonly startingKernels = new Map<string, Promise<PythonKernel>>();
  private readonly kernelGenerations = new Map<string, number>();

  constructor(host: FileTabsHost) {
    this.host = host;
  }

  shutdownKernel(path: string): void {
    this.kernelGenerations.set(path, (this.kernelGenerations.get(path) ?? 0) + 1);
    this.kernels.get(path)?.shutdown();
    this.kernels.delete(path);
    this.startingKernels.delete(path);
  }

  private async notebookKernel(path: string, restart = false): Promise<PythonKernel> {
    const existing = this.kernels.get(path);
    if (existing && existing.state !== "dead" && !restart) return existing;
    if (!restart && this.startingKernels.has(path)) return this.startingKernels.get(path)!;

    const gen = (this.kernelGenerations.get(path) ?? 0) + 1;
    this.kernelGenerations.set(path, gen);
    existing?.shutdown();
    this.kernels.delete(path);

    const runtime = this.host.getRuntime();
    const build = this.host.getSelectedBuild();
    if (!runtime || !build) throw new Error("Wait for the container runtime to start");

    const starting = (async () => {
      const { PythonKernel } = await import("../container/kernel.ts");
      if (this.kernelGenerations.get(path) !== gen || this.host.getRuntime() !== runtime) {
        throw new Error("Notebook kernel start was superseded.");
      }
      const kernel = await PythonKernel.start(runtime, build);
      if (this.kernelGenerations.get(path) !== gen || !this.host.tabs.tabs.has(path)) {
        kernel.shutdown();
        throw new Error("Notebook tab was closed or restarted while starting kernel.");
      }
      this.kernels.set(path, kernel);
      return kernel;
    })()
      .catch((error) => {
        if (this.kernelGenerations.get(path) !== gen) throw error;
        throw new Error(
          `${errorText(error)} Pick a container with Python (fsl has numpy, nibabel and matplotlib) and press Restart.`,
        );
      })
      .finally(() => {
        if (this.startingKernels.get(path) === starting) {
          this.startingKernels.delete(path);
        }
      });
    this.startingKernels.set(path, starting);
    return starting;
  }

  /** Opens a file in a tab. Text opens in the editor unless `mode` asks for the rendered view. */
  async openFile(path: string, mode?: "edit" | "view", focus = false): Promise<void> {
    const name = path.split("/").pop()!;
    let bytes: Uint8Array;
    try {
      bytes = await this.host.workspace.read(path);
    } catch (error) {
      this.host.appendLog(`Could not open ${path}: ${errorText(error)}\n`);
      return;
    }
    const isNotebook = /\.ipynb$/i.test(name);
    const canEdit = !isNotebook && editable(name, bytes);
    const editing = canEdit && mode !== "view";
    const dirty = document.createElement("span");
    dirty.className = "dirty";
    let label: HTMLButtonElement | undefined;
    const where = document.createElement("code");
    where.textContent = `/data/${path} · ${formatSize(bytes.length)}`;

    const save = async (contents: Uint8Array) => {
      try {
        await this.host.workspace.write(path, contents);
        where.textContent = `/data/${path} · ${formatSize(contents.length)}`;
        dirty.textContent = "";
        label?.classList.remove("unsaved");
        this.host.refreshSoon();
      } catch (error) {
        toast(`Could not save /data/${path}: ${errorText(error)}`);
      }
    };
    const markChanged = (changed: boolean) => {
      dirty.textContent = changed ? "● unsaved · Ctrl+S saves" : "";
      label?.classList.toggle("unsaved", changed);
    };

    let view: View & { save?: () => void };
    if (isNotebook) {
      try {
        const { notebookView } = await import("./notebook.ts");
        view = notebookView(bytes, {
          kernel: (restart) => this.notebookKernel(path, restart),
          kernelBuild: () => this.kernels.get(path)?.build ?? this.host.getSelectedBuild(),
          save,
          changed: markChanged,
        });
      } catch (error) {
        view = viewFor(name, bytes);
        this.host.appendLog(`${errorText(error)}\n`);
      }
    } else {
      view = editing
        ? editor(name, bytes, (contents) => void save(contents), markChanged)
        : viewFor(name, bytes);
    }

    const panel = document.createElement("div");
    panel.className = "panel";
    const bar = document.createElement("div");
    bar.className = "panel-bar";
    const download = document.createElement("a");
    download.textContent = "Download";
    download.href = URL.createObjectURL(new Blob([bytes.slice()]));
    download.download = name;
    bar.append(where, dirty);
    if (editing || isNotebook) {
      bar.append(button("Save", "Save (Ctrl+S)", () => view.save?.()));
      if (PREVIEW.test(name)) bar.append(button("Preview", "Show the rendered file", () => void this.openFile(path, "view")));
    } else if (canEdit) {
      bar.append(button("Edit", "Edit as text", () => void this.openFile(path, "edit", true)));
    }
    bar.append(
      button("Reload", "Read the file again", () => void this.openFile(path, editing ? "edit" : "view")),
      download,
    );
    panel.append(bar, view.element);

    label = this.host.tabs.openPanelTab({
      key: path,
      label: name,
      title: `/data/${path}`,
      panel,
      view,
      auxClose: true,
      onClose: async () => {
        if (
          label?.classList.contains("unsaved") &&
          !(await ask(`${name} has unsaved changes.`, {
            confirm: "Close without saving",
            cancel: "Keep open",
            danger: true,
          }))
        ) {
          return;
        }
        this.host.tabs.closeTab(path);
      },
    });
    if (focus) view.focus?.();
  }
}
