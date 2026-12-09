import * as vscode from "vscode";
import { createDisplayBridge, type DisplayBridgeController } from "../app/display-bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { GuiFileBinding } from "../app/gui-file-binding.ts";
import type { Build, ContainerRuntime, LaunchOptions } from "../container/runtime.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { Catalogue } from "./containers.ts";
import { workspaceRelPathFromUri } from "./local-folders.ts";

export interface VsCodeGuiAppCandidate {
  build: string;
  tool: string;
  label: string;
  exec: string;
}

export interface VsCodeDisplayOptions {
  displayWanted: boolean;
  noboot: boolean;
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  getCurrentRuntime: () => ContainerRuntime | undefined;
  ensureRuntime: () => Promise<ContainerRuntime>;
  catalogue: Promise<Catalogue>;
  defaultBuild: { id: string };
  errorText: (error: unknown) => string;
}

export interface VsCodeDisplayHandle {
  bridge: DisplayBridgeController;
  isHostLoaded: () => boolean;
  /** Loopback `?e2e=1` seam to seed GUI candidates and capture UI-driven launches without booting Linux. */
  setMockGuiApps: (
    apps: VsCodeGuiAppCandidate[] | undefined,
    onLaunch?: (candidate: VsCodeGuiAppCandidate, args: string[]) => void,
  ) => void;
}

interface TreeArg {
  kind?: string;
  build?: Build;
  builds?: Build[];
}

/**
 * Registers lazy on-demand X11 Display overlay and "Open in GUI App…" commands
 * in `vscode.html`. Neither `display-overlay.ts` nor `gui-apps.ts` is imported
 * statically so zero display or guest X bytes enter `vscode.html`'s initial bundle.
 */
export function registerVsCodeDisplay(options: VsCodeDisplayOptions): VsCodeDisplayHandle {
  const {
    displayWanted,
    noboot,
    workspace,
    localMounts,
    getCurrentRuntime,
    ensureRuntime,
    catalogue,
    defaultBuild,
    errorText,
  } = options;

  const ensureBootedRuntime = async (): Promise<ContainerRuntime> => {
    if (noboot) {
      throw new Error("Container runtime is paused (?noboot=1). Remove ?noboot=1 to boot Linux and X11.");
    }
    return await ensureRuntime();
  };

  const displayBridge = createDisplayBridge({
    displayWanted,
    getCurrentRuntime,
    ensureRuntime: ensureBootedRuntime,
    resolveBuild: async (requested) => {
      const target = requested.trim() || defaultBuild.id;
      if (noboot) {
        throw new Error("Container runtime is paused (?noboot=1). Remove ?noboot=1 to launch GUI apps.");
      }
      const { tools } = await catalogue;
      if (target) {
        const byTool = tools.get(target);
        if (byTool?.length) return byTool[0].id;
        for (const builds of tools.values()) {
          const exact = builds.find((b) => b.id === target);
          if (exact) return exact.id;
        }
      }
      const fallback = defaultBuild.id || tools.values().next().value?.[0]?.id;
      if (!fallback) throw new Error("No container builds available in CVMFS.");
      return fallback;
    },
    loadHost: async (onDisplayStop) => {
      const { createDisplayOverlayHost } = await import("../app/display-overlay.ts");
      return createDisplayOverlayHost({
        testId: "vscode-display-overlay",
        inset: "36px 12px 26px 12px",
        onStatus: (text, state) => {
          if (state === "failed") {
            void vscode.window.showErrorMessage(text);
          } else if (text) {
            void vscode.window.showInformationMessage(text);
          }
        },
        onDisplayStop,
      });
    },
  });

  void vscode.commands.executeCommand("setContext", "neurodesk.display", displayWanted);

  if (displayWanted) {
    const displayItem = vscode.window.createStatusBarItem("neurodesk.display", vscode.StatusBarAlignment.Left, 98.5);
    displayItem.name = "Neurodesk GUI Display (X11)";
    displayItem.text = "$(device-desktop) Display";
    displayItem.tooltip = "Open the on-demand X11 Display overlay for graphical Neurodesk container apps";
    displayItem.command = "neurodesk.openDisplay";
    displayItem.show();
  }

  vscode.commands.registerCommand("neurodesk.openDisplay", async () => {
    try {
      await displayBridge.openDisplay();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Could not open GUI Display: ${errorText(error)}`);
      }
    }
  });

  vscode.commands.registerCommand("neurodesk.stopDisplay", async () => {
    try {
      await displayBridge.stopDisplay();
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not stop GUI Display: ${errorText(error)}`);
    }
  });

  vscode.commands.registerCommand("neurodesk.restartDisplay", async () => {
    try {
      await displayBridge.restartDisplay();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`Could not restart GUI Display: ${errorText(error)}`);
      }
    }
  });

  let mockGuiOverride:
    | { apps: VsCodeGuiAppCandidate[]; onLaunch: (candidate: VsCodeGuiAppCandidate, args: string[]) => void }
    | undefined;

  vscode.commands.registerCommand("neurodesk.openInGuiApp", async (arg?: vscode.Uri | TreeArg) => {
    if (!displayWanted) {
      void vscode.window.showErrorMessage("GUI Display is disabled for this session (remove ?gui=0 to enable X11).");
      return;
    }
    try {
      let fileBinding: GuiFileBinding | undefined;
      let scopedBuild: Build | undefined;

      const [{ defaultGuiAppForFile, guiApps }, { buildGuiFileLaunchGuards, resolveGuiFileBinding }] = await Promise.all([
        import("../app/gui-apps.ts"),
        import("../app/gui-file-binding.ts"),
      ]);

      if (arg instanceof vscode.Uri) {
        const relPath = workspaceRelPathFromUri(arg);
        fileBinding = await resolveGuiFileBinding(workspace, relPath, localMounts);
      } else if (arg && typeof arg === "object") {
        if (arg.kind === "build" && arg.build) scopedBuild = arg.build;
        else if (arg.kind === "tool" && arg.builds?.[0]) scopedBuild = arg.builds[0];
      }

      const activeMock = mockGuiOverride;
      if (noboot && !activeMock) {
        throw new Error("Container runtime is paused (?noboot=1). Remove ?noboot=1 to discover and launch GUI apps.");
      }

      const candidates: VsCodeGuiAppCandidate[] = [];
      if (activeMock) {
        const list = scopedBuild
          ? activeMock.apps.filter((c) => c.build === scopedBuild!.id || c.tool === scopedBuild!.tool)
          : activeMock.apps;
        candidates.push(...list.map((c) => ({ ...c })));
      } else {
        const { tools, apps } = await catalogue;
        if (scopedBuild) {
          for (const entry of guiApps(apps, scopedBuild.tool, scopedBuild.id)) {
            candidates.push({ build: scopedBuild.id, tool: scopedBuild.tool, label: entry.label, exec: entry.exec });
          }
        } else {
          for (const [tool, builds] of tools) {
            const newest = builds[0];
            if (!newest) continue;
            for (const entry of guiApps(apps, tool, newest.id)) {
              candidates.push({ build: newest.id, tool, label: entry.label, exec: entry.exec });
            }
          }
          candidates.sort(
            (a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.build.localeCompare(b.build),
          );
        }
      }

      if (!candidates.length) {
        void vscode.window.showInformationMessage(
          scopedBuild
            ? `Container "${scopedBuild.id}" does not publish any graphical apps in apps.json.`
            : "No graphical apps were found in the CVMFS catalog.",
        );
        return;
      }

      let chosen = candidates[0];
      if (candidates.length > 1) {
        const preferred = fileBinding ? defaultGuiAppForFile(candidates, fileBinding.wsPath) : undefined;
        const ordered = preferred
          ? [preferred, ...candidates.filter((c) => c !== preferred)]
          : candidates;
        const picked = await vscode.window.showQuickPick(
          ordered.map((c) => ({
            label: c.label,
            description: `${c.tool} · ${c.build}`,
            detail: c.exec,
            candidate: c,
          })),
          {
            title: fileBinding ? `Open /data/${fileBinding.wsPath} in GUI App` : "Launch GUI App",
            placeHolder: "Select a graphical container application",
            matchOnDescription: true,
          },
        );
        if (!picked) return;
        chosen = picked.candidate;
      }

      let guestArgs: string[] = [];
      let launchOptions: LaunchOptions | undefined;
      if (fileBinding) {
        const fresh = await resolveGuiFileBinding(workspace, fileBinding.wsPath, localMounts);
        const guards = buildGuiFileLaunchGuards({
          workspace,
          localMounts,
          rawPath: fileBinding.wsPath,
          fresh,
          binding: fileBinding,
        });
        await guards.revalidateFile();
        guestArgs = [guards.guestPath];
        launchOptions = guards.launchOptions;
      }

      if (activeMock) {
        activeMock.onLaunch(chosen, guestArgs);
        return;
      }

      await displayBridge.launchGuiApp(chosen.build, chosen.exec, guestArgs, launchOptions);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`GUI app launch failed: ${errorText(error)}`);
      }
    }
  });

  return {
    bridge: displayBridge,
    isHostLoaded: () => displayBridge.isHostLoaded(),
    setMockGuiApps: (apps, onLaunch) => {
      mockGuiOverride = apps && onLaunch ? { apps: apps.map((a) => ({ ...a })), onLaunch } : undefined;
    },
  };
}
