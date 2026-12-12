import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";
import * as vscode from "vscode";
import { registerContainers } from "./containers.ts";
import { registerVsCodeDisplay } from "./display.ts";
import { registerEegEditor } from "./eeg.ts";
import { WorkspaceProvider } from "./files.ts";
import { registerVsCodeLocalFolders } from "./local-folders.ts";
import { manifest } from "./manifest.ts";
import { registerNiivueEditor } from "./niivue.ts";
import { registerNotebooks } from "./notebook.ts";
import { registerPersistStatus } from "./persist-status.ts";
import { registerPorts } from "./ports.ts";
import { createVsCodeRuntimeSession } from "./runtime-session.ts";
import { registerRuntimeStatus } from "./runtime-status.ts";
import type { VsCodeShellContext } from "./shell-context.ts";
import type { VsCodeStorageCommandDeps } from "./storage-commands.ts";
import { sanitizeRelativeWorkspacePath } from "../views.ts";
import { registerSwitchView } from "./switch-view.ts";
import { ContainerTerminals } from "./terminal.ts";
import { startWorkbench } from "./workbench.ts";

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Deferred VS Code workbench composition root loaded dynamically by `src/vscode/main.ts`
 * in parallel with OPFS startup lock acquisition and remembered-folder restoration.
 */
export async function startVsCode(ctx: VsCodeShellContext): Promise<void> {
  const { workspace, localMounts, opfs } = ctx;
  const files = new WorkspaceProvider(workspace);

  const queryParams = new URLSearchParams(location.search);
  const noboot = queryParams.get("noboot") === "1";
  const displayWanted = queryParams.get("gui") !== "0";

  const session = createVsCodeRuntimeSession({ workspace, localMounts, noboot, displayWanted });

  // Shells may write into mounted folders, which do not report changes themselves.
  let touchTimer: ReturnType<typeof setTimeout> | undefined;
  function touchedSoon(): void {
    clearTimeout(touchTimer);
    touchTimer = setTimeout(() => files.touched(), 800);
  }

  const terminals = new ContainerTerminals({
    runtime: session.runtime,
    defaultBuild: async () => {
      await session.catalogue;
      return session.defaultBuild.id;
    },
    activity: () => touchedSoon(),
  });

  // Register the built-in Neurodesk extension BEFORE initializing the workbench so
  // @codingame/monaco-vscode-api includes it in builtinExtensions and activates it cleanly.
  const neurodeskExtension = registerExtension(manifest, ExtensionHostKind.LocalProcess, { system: true });
  await startWorkbench(document.querySelector<HTMLElement>("#workbench")!, files, terminals);
  await neurodeskExtension.setAsDefaultApi();

  ctx.notices.sink = (msg) => {
    void vscode.window.showWarningMessage(msg);
  };

  const activeWorkspaceFile = (): string | undefined => {
    const activeInput = vscode.window.tabGroups.activeTabGroup?.activeTab?.input as { uri?: vscode.Uri } | undefined;
    const uri = vscode.window.activeTextEditor?.document.uri ?? activeInput?.uri;
    if (uri?.scheme === "file" && uri.path.startsWith("/data/")) {
      return sanitizeRelativeWorkspacePath(uri.path.slice("/data/".length));
    }
    return undefined;
  };
  registerSwitchView(opfs, () => ({
    container: session.defaultBuild.id || queryParams.get("container")?.trim() || undefined,
    file: activeWorkspaceFile(),
  }));
  const persistStatus = registerPersistStatus({ opfs, files, errorText });
  ctx.onPersistStateChange.current = persistStatus.update;

  if (ctx.notices.pending) {
    const pending = ctx.notices.pending;
    ctx.notices.pending = undefined;
    ctx.notices.sink(pending);
  }

  const storageItem = vscode.window.createStatusBarItem("neurodesk.storage", vscode.StatusBarAlignment.Left, 100.2);
  storageItem.name = "Neurodesk storage & cache";
  storageItem.text = "$(archive) Storage";
  storageItem.tooltip = "Inspect OPFS /data, CVMFS cache budget, container source, and saved .simg images";
  storageItem.command = "neurodesk.manageStorage";
  storageItem.show();

  const storageDeps: VsCodeStorageCommandDeps = {
    workspace,
    opfs,
    files,
    getActiveDiskCache: () => session.getActiveDiskCache(),
    getCurrentRuntime: () => session.getCurrentRuntime(),
    updatePersistStatus: persistStatus.update,
    errorText,
  };

  vscode.commands.registerCommand("neurodesk.showDiagnostics", async () => {
    const { showVsCodeDiagnostics } = await import("./storage-commands.ts");
    await showVsCodeDiagnostics(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.manageStorage", async () => {
    const { manageVsCodeStorage } = await import("./storage-commands.ts");
    await manageVsCodeStorage(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.exportSessionBundle", async () => {
    const { exportVsCodeSessionBundle } = await import("./storage-commands.ts");
    await exportVsCodeSessionBundle(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.importSessionBundle", async () => {
    const { importVsCodeSessionBundle } = await import("./storage-commands.ts");
    await importVsCodeSessionBundle(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.shareWorkshopLink", async () => {
    const { openVsCodeWorkshopLinkBuilder } = await import("./storage-commands.ts");
    await openVsCodeWorkshopLinkBuilder(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.offlineReadiness", async () => {
    const { showVsCodeOfflineReadiness } = await import("./storage-commands.ts");
    await showVsCodeOfflineReadiness(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.runAtlasVolumetry", async () => {
    const { runVsCodeAtlasVolumetry } = await import("./storage-commands.ts");
    await runVsCodeAtlasVolumetry(storageDeps);
  });

  vscode.commands.registerCommand("neurodesk.runVolumeMath", async () => {
    const { runVsCodeVolumeMath } = await import("./storage-commands.ts");
    await runVsCodeVolumeMath(storageDeps);
  });

  registerRuntimeStatus(session, { noboot, errorText });

  vscode.commands.registerCommand("neurodesk.browseWebapps", () => {
    void vscode.env.openExternal(vscode.Uri.parse("https://webapps.neurodesk.org/"));
  });

  registerVsCodeLocalFolders({ workspace, localMounts, files, errorText });

  const vsCodeDisplay = registerVsCodeDisplay({
    displayWanted,
    noboot,
    workspace,
    localMounts,
    getCurrentRuntime: () => session.getCurrentRuntime(),
    ensureRuntime: () => session.runtime,
    catalogue: session.catalogue,
    defaultBuild: session.defaultBuild,
    errorText,
  });

  vscode.commands.registerCommand("neurodesk.addExample", async () => {
    await vscode.window
      .withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Downloading the MNI152 template…" },
        async () => {
          const response = await fetch(EXAMPLE);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const path = await workspace.unique("", "mni152.nii.gz");
          await vscode.workspace.fs.writeFile(
            vscode.Uri.file(`/data/${path}`),
            new Uint8Array(await response.arrayBuffer()),
          );
          await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${path}`));
        },
      )
      .then(undefined, (error) => vscode.window.showErrorMessage(`Example failed: ${errorText(error)}`));
  });

  registerContainers(session.runtime, session.catalogue, session.defaultBuild);
  registerNiivueEditor({ workspace, files, opfs });
  registerEegEditor({ workspace, onBeforeNavigate: () => opfs.beforeNavigate() });
  registerNotebooks(session.runtime, session.catalogue);
  registerPorts(session.runtime);

  vscode.commands.registerCommand("neurodesk.openInNiivue", async () => {
    const matches = await workspace.find(/\.(nii(\.gz)?|mgz|mgh|nrrd|nhdr|mha|mhd|head|mif(\.gz)?|gii|obj|stl|vtk|mz3|ply|pial|white|inflated|sphere|smoothwm|trk|tck|trx|niivue\.json)$/i);
    if (!matches.length) {
      void vscode.window.showInformationMessage("No neuroimaging files or .niivue.json bookmarks found in /data.");
      return;
    }
    const picked = await vscode.window.showQuickPick(matches, {
      title: "Open in NiiVue Viewer",
      placeHolder: "Select a volume, mesh, or .niivue.json scene bookmark in /data",
    });
    if (picked) {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${picked}`));
    }
  });

  vscode.commands.registerCommand("neurodesk.openInEeg", async () => {
    const matches = await workspace.find(/\.(edf|bdf|vhdr|fif|set)$/i);
    if (!matches.length) {
      void vscode.window.showInformationMessage("No EEG/MEG files (.edf, .bdf, .vhdr, .fif, .set) found in /data.");
      return;
    }
    const picked = await vscode.window.showQuickPick(matches, {
      title: "Open in EEG Viewer",
      placeHolder: "Select an electrophysiology recording in /data",
    });
    if (picked) {
      await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${picked}`));
    }
  });

  ctx.removeSplash();

  const initialOpen = sanitizeRelativeWorkspacePath(queryParams.get("open") ?? undefined);
  if (initialOpen) {
    void workspace.stat(initialOpen).then((stat) => {
      if (stat?.type === "file") {
        return vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${initialOpen}`));
      }
    }).catch(() => {});
  }

  const bundleUrl = queryParams.get("bundle")?.trim();
  if (bundleUrl) {
    void import("./storage-commands.ts")
      .then(({ importHostedVsCodeSessionBundle }) => importHostedVsCodeSessionBundle(bundleUrl, storageDeps))
      .catch((err) => void vscode.window.showErrorMessage(`Workshop bundle failed: ${errorText(err)}`));
  }

  const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  if (isLoopback && queryParams.get("e2e") === "1") {
    void import("./e2e-hooks.ts").then(({ installVsCodeE2EHooks }) => {
      installVsCodeE2EHooks({
        workspace,
        localMounts,
        files,
        displayBridge: vsCodeDisplay.bridge,
        isDisplayHostLoaded: () => vsCodeDisplay.isHostLoaded(),
        setMockGuiApps: vsCodeDisplay.setMockGuiApps,
      });
    });
  }
}
