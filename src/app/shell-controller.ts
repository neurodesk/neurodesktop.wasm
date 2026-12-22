import type { ModuleSystem } from "../container/modules.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import { $ } from "./dom.ts";
import type { Workspace } from "./files.ts";
import type { AppInfo } from "./gui-apps.ts";
import type { ShellTerminal } from "./terminal.ts";

export interface ShellControllerHost {
  workspace: Workspace;
  getRuntime: () => ContainerRuntime | undefined;
  getCatalogue: () => Map<string, Build[]>;
  getApps: () => Record<string, AppInfo>;
  getSelectedTool: () => string | undefined;
  getSelectedBuild: () => string | undefined;
  refreshSoon: (delay?: number) => void;
  /** Optional seam for unit tests to inject a terminal factory without importing CSS/DOM xterm. */
  loadTerminal?: (
    container: HTMLElement,
    options: { onOutput: () => void },
  ) => Promise<Pick<ShellTerminal, "running" | "type" | "detachForSwitch" | "failStart" | "start">>;
  /** Optional seam for unit tests to inject a ModuleSystem factory. */
  loadModules?: (
    runtime: ContainerRuntime,
    options: { files: Workspace; info: (tool: string) => AppInfo | undefined },
  ) => Promise<Pick<ModuleSystem, "shell">>;
}

type ShellTerminalLike = Pick<ShellTerminal, "running" | "type" | "detachForSwitch" | "failStart" | "start">;
type ModuleSystemLike = Pick<ModuleSystem, "shell">;

/**
 * Manages `containers.html`'s shell panel with lazy-loaded `ShellTerminal` (xterm.js + CSS)
 * and `ModuleSystem`, showing a lightweight HTML placeholder until the first shell starts.
 * Buffers typed commands during dynamic imports and guards against stale tool/mode switches.
 */
export class ShellController {
  private readonly host: ShellControllerHost;
  private readonly containerEl = $("#terminal");
  private readonly buildLabelEl = $("#terminal-build");
  private shellTerminal: ShellTerminalLike | undefined;
  private terminalLoading: Promise<ShellTerminalLike> | undefined;
  private modules: ModuleSystemLike | undefined;
  private modulesRuntime: ContainerRuntime | undefined;
  private shellBuild: string | undefined;
  /** The per-container shell (the default) or the Modules shell, outside the containers, with `module load`. */
  private shellMode: "container" | "modules" = "container";
  private shellGeneration = 0;
  private awaitingShellStart = false;
  private preLoadPending: string[] = [];

  constructor(host: ShellControllerHost) {
    this.host = host;
    const placeholder = document.createElement("p");
    placeholder.className = "terminal-placeholder";
    placeholder.textContent = "The terminal opens once the container runtime has started.";
    this.containerEl.replaceChildren(placeholder);

    for (const toggle of document.querySelectorAll<HTMLButtonElement>("#shell-mode button")) {
      toggle.addEventListener("click", () =>
        this.setShellMode(toggle.dataset.mode === "modules" ? "modules" : "container"),
      );
    }
    $("#restart").addEventListener("click", () => {
      if (this.shellMode === "modules") void this.startModulesShell();
      else {
        const build = this.host.getSelectedBuild();
        if (build) void this.startShell(build);
      }
    });
    // Types `module load tool/version` for the selected build in the Modules shell.
    $("#load-module").addEventListener("click", () => {
      const runtime = this.host.getRuntime();
      const selectedTool = this.host.getSelectedTool();
      const selectedBuild = this.host.getSelectedBuild();
      const build = this.host.getCatalogue().get(selectedTool ?? "")?.find((entry) => entry.id === selectedBuild);
      if (!runtime || !build) return;
      if (this.shellMode !== "modules" || !this.shellTerminal?.running) {
        this.setShellMode("modules");
      }
      this.typeInTerminal(`module load ${build.tool}/${build.version}\r`);
    });
  }

  get mode(): "container" | "modules" {
    return this.shellMode;
  }

  get currentBuild(): string | undefined {
    return this.shellBuild;
  }

  private async ensureTerminal(): Promise<ShellTerminalLike> {
    if (this.shellTerminal) return this.shellTerminal;
    if (!this.terminalLoading) {
      const loader = this.host.loadTerminal
        ? this.host.loadTerminal(this.containerEl, {
            onOutput: () => this.host.refreshSoon(800),
          })
        : import("./terminal.ts").then(({ ShellTerminal }) => {
            this.containerEl.replaceChildren();
            return new ShellTerminal(this.containerEl, {
              // Pick up files the shell writes into mounted folders.
              onOutput: () => this.host.refreshSoon(800),
            });
          });
      this.terminalLoading = loader
        .then((instance) => {
          this.shellTerminal = instance;
          if (this.shellMode === "container" && !this.host.getSelectedBuild() && !this.awaitingShellStart) {
            instance.detachForSwitch("Select a container to start a shell.", false);
          }
          return instance;
        })
        .catch((err) => {
          this.terminalLoading = undefined;
          throw err;
        });
    }
    return this.terminalLoading;
  }

  typeInTerminal(text: string): void {
    if (this.shellTerminal && !this.awaitingShellStart) {
      this.shellTerminal.type(text);
    } else if (this.awaitingShellStart) {
      this.preLoadPending.push(text);
    }
  }

  private flushPendingToTerminal(terminal: ShellTerminalLike): void {
    const queued = this.preLoadPending.splice(0);
    for (const text of queued) {
      terminal.type(text);
    }
  }

  async startShell(build: string): Promise<void> {
    const current = this.host.getRuntime();
    if (!current) return;
    const gen = ++this.shellGeneration;
    this.shellBuild = build;
    this.buildLabelEl.textContent = build;
    this.awaitingShellStart = true;
    this.preLoadPending = [];
    // Synchronously detach any previous PTY before awaiting dynamic imports so keystrokes
    // can never reach the old shell while the new shell is loading.
    this.shellTerminal?.detachForSwitch(`Starting a shell in ${build}…`);
    let terminal: ShellTerminalLike;
    try {
      terminal = await this.ensureTerminal();
    } catch (err) {
      if (gen === this.shellGeneration) {
        this.awaitingShellStart = false;
        this.shellBuild = undefined;
        this.buildLabelEl.textContent = "shell unavailable";
        this.shellTerminal?.failStart(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (gen !== this.shellGeneration || this.host.getRuntime() !== current) return;
    this.awaitingShellStart = false;
    // Start drains the PTY until exit; flush queued input right after start() sets `starting = true`.
    const runPromise = terminal.start(build, (cols, rows) => current.shell(build, cols, rows));
    this.flushPendingToTerminal(terminal);
    await runPromise;
  }

  async startModulesShell(): Promise<void> {
    const current = this.host.getRuntime();
    if (!current) return;
    const gen = ++this.shellGeneration;
    this.shellBuild = undefined;
    this.buildLabelEl.textContent = "modules";
    this.awaitingShellStart = true;
    this.preLoadPending = [];
    // Synchronously detach any previous container PTY BEFORE importing `modules.ts` so
    // keystrokes can never be delivered to the previous container while Modules loads.
    this.shellTerminal?.detachForSwitch("Loading the Modules shell…");
    let terminal: ShellTerminalLike;
    let system: ModuleSystemLike;
    try {
      const needModules = !this.modules || this.modulesRuntime !== current;
      const loadModulesPromise: Promise<ModuleSystemLike | undefined> = !needModules
        ? Promise.resolve(undefined)
        : this.host.loadModules
          ? this.host.loadModules(current, {
              files: this.host.workspace,
              info: (tool) => this.host.getApps()[`${tool}_arm64`],
            })
          : import("../container/modules.ts").then(
              ({ ModuleSystem }) =>
                new ModuleSystem(current, {
                  files: this.host.workspace,
                  info: (tool) => this.host.getApps()[`${tool}_arm64`],
                }),
            );
      const [loadedTerminal, loadedModules] = await Promise.all([
        this.ensureTerminal(),
        loadModulesPromise,
      ]);
      terminal = loadedTerminal;
      if (gen !== this.shellGeneration || this.host.getRuntime() !== current) return;
      if (!this.modules || this.modulesRuntime !== current) {
        this.modules = loadedModules!;
        this.modulesRuntime = current;
      }
      system = this.modules;
    } catch (err) {
      if (gen === this.shellGeneration) {
        this.awaitingShellStart = false;
        this.buildLabelEl.textContent = "modules unavailable";
        this.shellTerminal?.failStart(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (gen !== this.shellGeneration || this.host.getRuntime() !== current) return;
    this.awaitingShellStart = false;
    const runPromise = terminal.start("the base system, outside the containers", (cols, rows) =>
      system.shell(cols, rows),
    );
    this.flushPendingToTerminal(terminal);
    await runPromise;
  }

  setShellMode(mode: "container" | "modules"): void {
    if (!this.host.getRuntime()) return;
    for (const toggle of document.querySelectorAll<HTMLButtonElement>("#shell-mode button")) {
      toggle.setAttribute("aria-pressed", String(toggle.dataset.mode === mode));
    }
    if (mode === this.shellMode && (this.shellTerminal?.running || this.awaitingShellStart)) return;
    this.shellMode = mode;
    if (mode === "modules") {
      void this.startModulesShell();
    } else {
      const build = this.host.getSelectedBuild();
      if (build) {
        void this.startShell(build);
      } else {
        // Invalidate any in-flight Modules import/start so commands in Container mode can
        // never be delivered to the base-system Modules shell while no build is selected.
        this.shellGeneration++;
        this.awaitingShellStart = false;
        this.preLoadPending = [];
        this.shellBuild = undefined;
        this.buildLabelEl.textContent = "";
        this.shellTerminal?.detachForSwitch("Select a container to start a shell.", false);
      }
    }
  }
}
