import * as vscode from "vscode";
import { createDisplayBridge, type DisplayBridgeController } from "../app/display-bridge.ts";
import type { Workspace } from "../app/files.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { Catalogue } from "./containers.ts";
import { workspaceRelPathFromUri } from "./local-folders.ts";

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

  vscode.commands.registerCommand("neurodesk.openInGuiApp", async (arg?: vscode.Uri | TreeArg) => {
    if (!displayWanted) {
      void vscode.window.showErrorMessage("GUI Display is disabled for this session (remove ?gui=0 to enable X11).");
      return;
    }
    try {
      let relPath: string | undefined;
      let guestPath: string | undefined;
      let boundMountRoot: string | undefined;
      let boundMountId: number | undefined;
      let boundMemoryIno: number | bigint | undefined;
      let boundFileSize: number | undefined;
      let boundFileMtimeMs: number | undefined;
      let boundFileHandle: FileSystemFileHandle | undefined;
      let scopedBuild: Build | undefined;

      const resolveMountedFileHandle = async (rel: string): Promise<FileSystemFileHandle | undefined> => {
        const segs = rel.split("/").filter(Boolean);
        if (segs.length < 2) return undefined;
        let dir = localMounts.getHandle(segs[0]);
        if (!dir) return undefined;
        try {
          for (let i = 1; i < segs.length - 1; i++) {
            dir = await dir.getDirectoryHandle(segs[i], { create: false });
          }
          return await dir.getFileHandle(segs[segs.length - 1], { create: false });
        } catch {
          return undefined;
        }
      };

      const { defaultGuiAppForFile, guestPathFor, guiApps } = await import("../app/gui-apps.ts");

      if (arg instanceof vscode.Uri) {
        relPath = workspaceRelPathFromUri(arg);
        guestPath = guestPathFor(relPath);
        const rootSeg = relPath.split("/")[0] ?? "";
        // Capture mount / in-memory / FSAA handle identity BEFORE awaiting `workspace.stat`.
        const mount = localMounts.get(rootSeg);
        if (mount) {
          boundMountRoot = rootSeg;
          boundMountId = mount.mountId;
          boundFileHandle = await resolveMountedFileHandle(relPath);
        } else {
          boundMemoryIno = workspace.memory.stat(`/${relPath}`)?.ino;
        }
        let st: { type: string; ino?: number | bigint; size?: number; mtimeMs?: number };
        try {
          st = await workspace.stat(relPath);
        } catch (err) {
          const code = err && typeof err === "object" ? (err as { code?: string; name?: string }).code : undefined;
          const name = err instanceof Error ? err.name : undefined;
          if (code === "ENOENT" || name === "NotFoundError") {
            throw new Error(`File "/data/${relPath}" was not found in the workspace.`);
          }
          throw err;
        }
        if (st.type === "dir") {
          throw new Error(`Cannot open directory "/data/${relPath}" in a GUI app; select a regular file.`);
        }
        if (st.type !== "file") {
          throw new Error(`Refusing to open non-regular entry "/data/${relPath}" (${st.type}) in a GUI app.`);
        }
        boundFileSize = st.size;
        boundFileMtimeMs = st.mtimeMs;
        // Re-verify identity immediately after stat to reject races during the stat await.
        if (boundMountRoot !== undefined && boundMountId !== undefined) {
          const postMount = localMounts.get(boundMountRoot);
          if (!postMount || postMount.mountId !== boundMountId) {
            throw new Error(`Local folder "${boundMountRoot}" changed or was unmounted during GUI file validation.`);
          }
          if (boundFileHandle && typeof boundFileHandle.isSameEntry === "function") {
            const postHandle = await resolveMountedFileHandle(relPath);
            if (!postHandle || !(await boundFileHandle.isSameEntry(postHandle))) {
              throw new Error(`File "/data/${relPath}" was replaced during GUI file validation; please retry.`);
            }
          }
        } else {
          if (workspace.folders.has(rootSeg)) {
            throw new Error(`Workspace path "/data/${relPath}" is now shadowed by a mounted local folder.`);
          }
          const postMem = workspace.memory.stat(`/${relPath}`);
          if (!postMem || postMem.type !== "file") {
            throw new Error(`File "/data/${relPath}" changed during GUI file validation; please retry.`);
          }
          if (postMem.ino !== undefined && postMem.ino !== boundMemoryIno) {
            throw new Error(`File "/data/${relPath}" was replaced during GUI file validation; please retry.`);
          }
        }
      } else if (arg && typeof arg === "object") {
        if (arg.kind === "build" && arg.build) scopedBuild = arg.build;
        else if (arg.kind === "tool" && arg.builds?.[0]) scopedBuild = arg.builds[0];
      }

      if (noboot) {
        throw new Error("Container runtime is paused (?noboot=1). Remove ?noboot=1 to discover and launch GUI apps.");
      }

      const { tools, apps } = await catalogue;
      const candidates: Array<{ build: string; tool: string; label: string; exec: string }> = [];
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
        const preferred = relPath ? defaultGuiAppForFile(candidates, relPath) : undefined;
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
            title: relPath ? `Open /data/${relPath} in GUI App` : "Launch GUI App",
            placeHolder: "Select a graphical container application",
            matchOnDescription: true,
          },
        );
        if (!picked) return;
        chosen = picked.candidate;
      }

      const targetRel = relPath;
      const assertFileBinding = targetRel
        ? () => {
            const rootSeg = targetRel.split("/")[0] ?? "";
            if (boundMountRoot !== undefined && boundMountId !== undefined) {
              const currentMount = localMounts.get(boundMountRoot);
              if (!currentMount || currentMount.mountId !== boundMountId) {
                throw new Error(`Local folder "${boundMountRoot}" changed or was unmounted before GUI launch.`);
              }
            } else {
              if (workspace.folders.has(rootSeg)) {
                throw new Error(`Workspace path "/data/${targetRel}" is now shadowed by a mounted local folder.`);
              }
              const st = workspace.memory.stat(`/${targetRel}`);
              if (!st) {
                throw new Error(`File "/data/${targetRel}" is no longer present in the workspace.`);
              }
              if (st.type !== "file") {
                throw new Error(`Refusing to open non-regular entry "/data/${targetRel}" (${st.type}) in a GUI app.`);
              }
              if (st.ino !== undefined && st.ino !== boundMemoryIno) {
                throw new Error(`File "/data/${targetRel}" was replaced before GUI launch; please retry.`);
              }
            }
          }
        : undefined;

      const revalidateFile = targetRel
        ? async () => {
            assertFileBinding?.();
            const st = await workspace.stat(targetRel).catch(() => undefined);
            if (!st) {
              throw new Error(`File "/data/${targetRel}" is no longer present in the workspace.`);
            }
            if (st.type !== "file") {
              throw new Error(`Refusing to open non-regular entry "/data/${targetRel}" (${st.type}) in a GUI app.`);
            }
            if (
              (boundFileSize !== undefined && (st.size ?? 0) !== boundFileSize) ||
              (boundFileMtimeMs !== undefined &&
                st.mtimeMs !== undefined &&
                Math.trunc(st.mtimeMs) !== Math.trunc(boundFileMtimeMs))
            ) {
              throw new Error(`File "/data/${targetRel}" changed or was replaced before GUI launch; please retry.`);
            }
            if (boundFileHandle && typeof boundFileHandle.isSameEntry === "function") {
              const currentHandle = await resolveMountedFileHandle(targetRel);
              if (!currentHandle || !(await boundFileHandle.isSameEntry(currentHandle))) {
                throw new Error(`File "/data/${targetRel}" was replaced before GUI launch; please retry.`);
              }
            }
            assertFileBinding?.();
          }
        : undefined;

      if (revalidateFile) {
        await revalidateFile();
      }

      await displayBridge.launchGuiApp(
        chosen.build,
        chosen.exec,
        guestPath ? [guestPath] : [],
        revalidateFile || assertFileBinding
          ? { beforeSpawn: revalidateFile, assertReady: assertFileBinding, afterSpawn: revalidateFile }
          : undefined,
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        void vscode.window.showErrorMessage(`GUI app launch failed: ${errorText(error)}`);
      }
    }
  });

  return {
    bridge: displayBridge,
    isHostLoaded: () => displayBridge.isHostLoaded(),
  };
}
