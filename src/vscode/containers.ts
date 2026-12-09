import { getService } from "@codingame/monaco-vscode-api";
import type { ITerminalInstance } from "@codingame/monaco-vscode-api/vscode/vs/workbench/contrib/terminal/browser/terminal";
import { ITerminalService } from "@codingame/monaco-vscode-terminal-service-override";
import * as vscode from "vscode";
import type { AppInfo } from "../app/gui-apps.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import { CONTAINER_VARIABLE } from "./terminal.ts";

export type { AppInfo };

/** The arm64 builds on CVMFS by tool (newest first), with Neurodesk's descriptions. */
export interface Catalogue {
  tools: Map<string, Build[]>;
  apps: Record<string, AppInfo>;
}

type Node =
  | { kind: "tool"; tool: string; builds: Build[] }
  | { kind: "build"; build: Build; latest: boolean }
  | { kind: "command"; build: Build; name: string };

/** Terminals by build, so a command typed from the side bar goes to a shell in its own build. */
const terminalBuilds = new WeakMap<ITerminalInstance, string>();

/**
 * Opens a shell in `build` as a workbench terminal. This goes through the
 * workbench's terminal service: the in-page extension host cannot create
 * process terminals (vscode.window.createTerminal throws NotSupported).
 */
export async function openTerminal(build: string): Promise<ITerminalInstance> {
  const service = await getService(ITerminalService);
  const terminal = await service.createTerminal({
    config: { name: build.split("_")[0], env: { [CONTAINER_VARIABLE]: build }, icon: new vscode.ThemeIcon("package") },
  });
  terminalBuilds.set(terminal, build);
  service.setActiveInstance(terminal);
  await service.revealActiveTerminal();
  await service.focusActiveInstance();
  return terminal;
}

function describe(build: Build): string {
  return `${build.version} · ${build.date}`;
}

/** The side bar's container list: tools, their builds, and each build's commands. */
class ContainerTree implements vscode.TreeDataProvider<Node> {
  private readonly changes = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changes.event;
  catalogue: Catalogue | undefined;
  query = "";
  private readonly runtime: Promise<ContainerRuntime>;

  constructor(runtime: Promise<ContainerRuntime>) {
    this.runtime = runtime;
  }

  refresh(): void {
    this.changes.fire(undefined);
  }

  /** Tools whose name, categories or description contain the query. */
  matching(): [string, Build[]][] {
    if (!this.catalogue) return [];
    const query = this.query.toLowerCase();
    return [...this.catalogue.tools].filter(([tool]) => {
      const info = this.catalogue!.apps[`${tool}_arm64`];
      return !query || `${tool} ${info?.categories?.join(" ") ?? ""} ${info?.description ?? ""}`.toLowerCase().includes(query);
    });
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "tool") {
      const item = new vscode.TreeItem(node.tool, vscode.TreeItemCollapsibleState.Collapsed);
      const info = this.catalogue?.apps[`${node.tool}_arm64`];
      item.description = node.builds[0].version;
      item.tooltip = new vscode.MarkdownString(`**${node.tool}** ${node.builds[0].version}\n\n${info?.description?.replace(/\s+/g, " ").slice(0, 600) ?? ""}`);
      item.contextValue = "tool";
      item.iconPath = new vscode.ThemeIcon("package");
      return item;
    }
    if (node.kind === "build") {
      const item = new vscode.TreeItem(describe(node.build), vscode.TreeItemCollapsibleState.Collapsed);
      item.description = node.latest ? "latest" : "";
      item.tooltip = `${node.build.id}\nExpand to list its commands.`;
      item.contextValue = "build";
      item.iconPath = new vscode.ThemeIcon("versions");
      return item;
    }
    const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
    item.tooltip = `Type ${node.name} in a ${node.build.tool} terminal`;
    item.iconPath = new vscode.ThemeIcon("symbol-method");
    item.command = { command: "neurodesk.typeCommand", title: "Type in terminal", arguments: [node] };
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) return this.matching().map(([tool, builds]) => ({ kind: "tool", tool, builds }));
    if (node.kind === "tool") return node.builds.map((build, index) => ({ kind: "build", build, latest: index === 0 }));
    if (node.kind === "build") {
      const names = await (await this.runtime).commands(node.build.id);
      return names.slice(0, 400).map((name) => ({ kind: "command", build: node.build, name }));
    }
    return [];
  }
}

/** A build from a node of the tree: a tool's newest build or the build itself. */
function buildOf(node: Node | undefined): Build | undefined {
  if (!node) return undefined;
  return node.kind === "tool" ? node.builds[0] : node.build;
}

/**
 * The Neurodesk side bar view and the commands that open terminals in
 * containers. `defaultBuild` changes to the last container picked, so the
 * terminal panel's + button opens there too.
 */
export function registerContainers(runtime: Promise<ContainerRuntime>, catalogue: Promise<Catalogue>, defaultBuild: { id: string }): void {
  const tree = new ContainerTree(runtime);
  const view = vscode.window.createTreeView("neurodesk.containers", { treeDataProvider: tree, showCollapseAll: true });
  view.message = "Starting the container runtime…";
  const update = () => {
    const count = tree.matching().length;
    view.description = tree.catalogue ? `${count} tools` : "";
    view.message = !tree.catalogue ? "Starting the container runtime…"
      : tree.query ? `${count ? "Showing" : "No"} tools matching “${tree.query}”` : undefined;
    void vscode.commands.executeCommand("setContext", "neurodesk.filtered", Boolean(tree.query));
    tree.refresh();
  };
  void catalogue.then((loaded) => {
    tree.catalogue = loaded;
    update();
  }, (error) => {
    view.message = `The container runtime did not start: ${error instanceof Error ? error.message : error}`;
  });

  const open = (build: Build) => {
    defaultBuild.id = build.id;
    return openTerminal(build.id);
  };

  vscode.commands.registerCommand("neurodesk.openTerminal", async (node?: Node) => {
    const chosen = buildOf(node);
    if (chosen) {
      await open(chosen);
      return;
    }
    const { tools, apps } = await catalogue;
    type Pick = vscode.QuickPickItem & { build: Build };
    const items: Pick[] = [];
    // Every build, newest first, under its tool.
    for (const builds of tools.values()) {
      for (const [index, build] of builds.entries()) {
        items.push({
          label: build.tool,
          description: describe(build),
          detail: index === 0 ? apps[`${build.tool}_arm64`]?.description?.replace(/\s+/g, " ").slice(0, 160) : undefined,
          build,
        });
      }
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: "Open a terminal in a Neurodesk container",
      placeHolder: "Type to search tools and versions",
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (picked) await open(picked.build);
  });

  vscode.commands.registerCommand("neurodesk.filterContainers", async () => {
    const query = await vscode.window.showInputBox({
      title: "Filter containers",
      prompt: "Matches tool names, categories and descriptions",
      value: tree.query,
    });
    if (query === undefined) return;
    tree.query = query.trim();
    update();
  });
  vscode.commands.registerCommand("neurodesk.clearFilter", () => {
    tree.query = "";
    update();
  });

  vscode.commands.registerCommand("neurodesk.typeCommand", async (node: Node) => {
    if (node?.kind !== "command") return;
    const service = await getService(ITerminalService);
    const active = service.activeInstance;
    const terminal = active && terminalBuilds.get(active) === node.build.id ? active : await open(node.build);
    service.setActiveInstance(terminal);
    await service.revealActiveTerminal();
    await terminal.sendText(`${node.name} `, false);
    await service.focusActiveInstance();
  });
}
