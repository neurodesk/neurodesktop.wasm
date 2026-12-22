import type { Build, ContainerRuntime } from "../container/runtime.ts";
import { $, button, errorText } from "./dom.ts";
import type { Workspace } from "./files.ts";
import type { ToolForm } from "./form.ts";
import { guiApps, parseArgv, type AppInfo } from "./gui-apps.ts";
import { toast } from "./ui.ts";

export type FormModule = typeof import("./form.ts");

export interface ToolPanelHost {
  workspace: Workspace;
  getRuntime: () => ContainerRuntime | undefined;
  refresh: () => Promise<void>;
  openFile: (path: string) => Promise<void>;
  updateSaveArchiveButton: () => void;
  launchApp: (build: string, label: string, exec: string, args: string[]) => Promise<void>;
  startShellForBuild: (build: string) => void;
  typeInTerminal: (text: string) => void;
}

/**
 * Owns `containers.html`'s container catalogue, tool search list, build selector,
 * lazy Boutiques tool forms, command chips, and tool-scoped GUI launch chips.
 */
export class ToolPanelController {
  private readonly host: ToolPanelHost;
  private readonly toolList = $("#tool-list");
  private readonly search = $<HTMLInputElement>("#search");
  private readonly buildSelect = $<HTMLSelectElement>("#build");
  private readonly runButton = $<HTMLButtonElement>("#run");
  private readonly output = $("#console");

  catalogue = new Map<string, Build[]>();
  apps: Record<string, AppInfo> = {};
  selectedTool: string | undefined;
  selectedBuild: string | undefined;
  running = false;
  private formMod: FormModule | undefined;
  private form: ToolForm | undefined;
  private toolSelectGen = 0;

  constructor(host: ToolPanelHost) {
    this.host = host;
    this.search.addEventListener("input", () => this.renderToolList());
    this.buildSelect.addEventListener("change", () => {
      void this.selectBuild(this.buildSelect.value).catch((err) => toast(errorText(err)));
      this.host.updateSaveArchiveButton();
    });
    this.runButton.addEventListener("click", () => void this.runCurrentForm());
  }

  setFormModule(mod: FormModule): void {
    this.formMod = mod;
  }

  setWorkspaceFiles(files: string[]): void {
    this.form?.setFiles(files);
  }

  renderToolList(): void {
    const query = this.search.value.trim().toLowerCase();
    const items: HTMLElement[] = [];
    const formsMap = this.formMod?.toolForms;
    for (const [tool, builds] of this.catalogue) {
      const info = this.apps[`${tool}_arm64`];
      const haystack = `${tool} ${info?.categories?.join(" ") ?? ""} ${info?.description ?? ""}`.toLowerCase();
      if (query && !haystack.includes(query)) continue;
      const item = document.createElement("li");
      const pickBtn = button("", info?.description?.slice(0, 200) ?? tool, () => {
        void this.selectTool(tool).catch((err) => toast(errorText(err)));
      });
      pickBtn.className = tool === this.selectedTool ? "current" : "";
      const name = document.createElement("span");
      name.textContent = tool;
      const meta = document.createElement("span");
      meta.className = "muted";
      meta.textContent = `${formsMap?.has(tool) ? "form · " : ""}${builds[0].version}`;
      pickBtn.append(name, meta);
      item.append(pickBtn);
      items.push(item);
    }
    this.toolList.replaceChildren(...items);
  }

  async selectTool(tool: string, build?: string): Promise<void> {
    const builds = this.catalogue.get(tool);
    if (!builds) return;
    const gen = ++this.toolSelectGen;
    this.selectedTool = tool;
    history.replaceState(null, "", `?container=${encodeURIComponent(tool)}`);
    this.renderToolList();
    $("#tool").hidden = false;
    $("#tool-name").textContent = tool;
    const info = this.apps[`${tool}_arm64`];
    $("#tool-description").textContent = info?.description?.replace(/\s+/g, " ").slice(0, 600) ?? "";
    this.buildSelect.replaceChildren(...builds.map((entry) => new Option(`${entry.version} · ${entry.date}`, entry.id)));
    const chosenBuild = build && builds.some((entry) => entry.id === build) ? build : builds[0].id;
    this.buildSelect.value = chosenBuild;
    // Start build selection immediately BEFORE awaiting file discovery so an older tool selection
    // can never finish later and overwrite selectedBuild or a manual version change.
    // Attach a settlement handler immediately so a fast rejection during form/file discovery never
    // surfaces as an unhandledrejection.
    const settledBuild = this.selectBuild(chosenBuild).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    if (!this.formMod) {
      this.formMod = await import("./form.ts");
      if (gen !== this.toolSelectGen) return;
    }
    const { toolForm, toolForms } = this.formMod;
    const descriptors = toolForms.get(tool) ?? [];
    const formHost = $("#tool-form");
    formHost.replaceChildren();
    let currentFiles: string[] = [];

    const mountDescriptor = (idx: number) => {
      const descriptor = descriptors[idx];
      this.form = descriptor ? toolForm(descriptor, () => this.updateRun()) : undefined;
      const nodes: Node[] = [];
      if (descriptors.length > 1) {
        const pickerEl = document.createElement("select");
        pickerEl.setAttribute("aria-label", "Tool form");
        pickerEl.style.marginBottom = "8px";
        descriptors.forEach((d, i) => pickerEl.add(new Option(d.name, String(i))));
        pickerEl.value = String(idx);
        pickerEl.addEventListener("change", () => mountDescriptor(Number(pickerEl.value)));
        nodes.push(pickerEl);
      }
      if (this.form) {
        this.form.setFiles(currentFiles);
        nodes.push(this.form.element);
      }
      formHost.replaceChildren(...nodes);
      this.runButton.hidden = !this.form;
      this.updateRun();
    };

    this.output.hidden = true;
    mountDescriptor(0);
    if (descriptors.length > 0) {
      const found = await this.host.workspace.find(/./);
      if (gen !== this.toolSelectGen) return;
      currentFiles = found;
      if (this.form) this.form.setFiles(currentFiles);
    }
    const buildOutcome = await settledBuild;
    if (!buildOutcome.ok && gen === this.toolSelectGen) {
      throw buildOutcome.error;
    }
  }

  renderGuiApps(build: string): void {
    const runtime = this.host.getRuntime();
    const list = this.selectedTool ? guiApps(this.apps, this.selectedTool, build) : [];
    $("#tool-apps").hidden = !list.length || !runtime?.hasDisplay;
    $("#apps").replaceChildren(
      ...list.map(({ label, exec }) => {
        const chip = button(`▶ ${label}`, `Run ${exec} in /data on the Display tab`, () => {
          const rawArgs = $<HTMLInputElement>("#app-args").value.trim();
          let parsedArgs: string[] = [];
          if (rawArgs) {
            try {
              parsedArgs = parseArgv(rawArgs);
            } catch (error) {
              toast(errorText(error));
              return;
            }
          }
          void this.host.launchApp(build, label, exec, parsedArgs);
        });
        chip.className = "launch";
        return chip;
      }),
    );
  }

  async selectBuild(build: string): Promise<void> {
    this.selectedBuild = build;
    this.host.updateSaveArchiveButton();
    this.renderGuiApps(build);
    const commands = $("#commands");
    commands.replaceChildren();
    this.host.startShellForBuild(build);
    const runtime = this.host.getRuntime();
    if (!runtime) return;
    const names = await runtime.commands(build);
    if (this.selectedBuild !== build) return;
    $("#tool-commands").hidden = !names.length;
    commands.replaceChildren(
      ...names.slice(0, 400).map((name) =>
        button(name, `Type ${name} in the terminal`, () => this.host.typeInTerminal(`${name} `)),
      ),
    );
  }

  updateRun(): void {
    let valid = false;
    try {
      this.form?.argv();
      valid = true;
    } catch {}
    this.runButton.disabled = !this.host.getRuntime() || this.running || !valid;
  }

  private async runCurrentForm(): Promise<void> {
    const runtime = this.host.getRuntime();
    if (!runtime || !this.form || !this.selectedBuild || this.running) return;
    this.running = true;
    this.updateRun();
    this.runButton.textContent = "Running…";
    this.output.hidden = false;
    try {
      const argv = this.form.argv();
      this.output.textContent = `$ ${argv.join(" ")}\n`;
      const result = await runtime.run(this.selectedBuild, argv);
      this.output.textContent += result.stdout + result.stderr;
      this.output.textContent += `[exit ${result.exitCode} · ${(result.milliseconds / 1000).toFixed(1)} s]\n`;
      await this.host.refresh();
      for (const path of result.changed) await this.host.openFile(path);
    } catch (error) {
      this.output.textContent += `${errorText(error)}\n`;
    } finally {
      this.running = false;
      this.runButton.textContent = "Run";
      this.updateRun();
    }
  }
}
