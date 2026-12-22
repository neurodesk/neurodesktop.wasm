import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { ICommandPalette } from "@jupyterlab/apputils";
import { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { ILauncher } from "@jupyterlab/launcher";
import type { Widget } from "@lumino/widgets";
import { DRIVE_NAME, getBridge } from "./bridge.ts";
import {
  BRAIN_ICON,
  DICOM_ICON,
  EXPORT_ICON,
  GIT_ICON,
  SHARE_ICON,
  TUTORIALS_ICON,
} from "./icons.ts";

const CMD_GIT_CLONE = "neurodesk:git-clone";
const CMD_SAMPLE_MNI = "neurodesk:load-sample-mni152";
const CMD_EXPORT = "neurodesk:export-workspace";
const CMD_DICOM_LOCAL = "neurodesk:convert-dicom-local";
const CMD_DICOM_WORKSPACE = "neurodesk:convert-dicom-workspace";
const CMD_OPEN_TUTORIAL = "neurodesk:open-tutorial";
const CMD_SHARE_SESSION = "neurodesk:share-session";
const CMD_EXPORT_SESSION_BUNDLE = "neurodesk:export-session-bundle";
const CMD_IMPORT_SESSION_BUNDLE = "neurodesk:import-session-bundle";
const CMD_SHARE_WORKSHOP_LINK = "neurodesk:share-workshop-link";
const CMD_OFFLINE_READINESS = "neurodesk:offline-readiness";

function stripDrivePrefix(raw: string): string {
  const prefix = `${DRIVE_NAME}:`;
  return (raw.startsWith(prefix) ? raw.slice(prefix.length) : raw).replace(/^\/+|\/+$/g, "");
}

export const neurodeskCommandsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:commands",
  description: "Adds Neurodesk Git clone, sample neuroimaging volume, DICOM conversion, tutorials, sharing, and workspace export commands.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher, IDefaultFileBrowser],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
    fileBrowser: IDefaultFileBrowser | null,
  ) => {
    const { commands } = app;

    commands.addCommand(CMD_GIT_CLONE, {
      label: "Git: Clone Repository…",
      caption: "Clone a Git repository into /data",
      icon: GIT_ICON,
      execute: async (args) => {
        const { runGitCloneDialog } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runGitCloneDialog(commands, args as Record<string, unknown>);
      },
    });

    commands.addCommand(CMD_SAMPLE_MNI, {
      label: "Load Sample Brain Volume (MNI152)",
      caption: "Download MNI152 NIfTI sample into /data and open it in NiiVue",
      icon: BRAIN_ICON,
      execute: async () => {
        const { runLoadSampleMni } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runLoadSampleMni(commands);
      },
    });

    commands.addCommand(CMD_EXPORT, {
      label: "Export Workspace (/data) as .tar.gz",
      caption: "Download all in-memory /data files as a tar.gz archive",
      icon: EXPORT_ICON,
      execute: async () => {
        const { runExportWorkspace } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runExportWorkspace();
      },
    });

    commands.addCommand(CMD_DICOM_LOCAL, {
      label: "DICOM → NIfTI (Pick Local Folder)…",
      caption: "Convert a local DICOM folder to BIDS NIfTI (.nii.gz + .json) using WebAssembly dcm2niix",
      icon: DICOM_ICON,
      execute: async () => {
        const { runDicomLocalConvert } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runDicomLocalConvert(commands);
      },
    });

    commands.addCommand(CMD_DICOM_WORKSPACE, {
      label: "Convert DICOM to NIfTI (WASM)",
      caption: "Convert selected DICOM file or folder in /data via WebAssembly dcm2niix",
      icon: DICOM_ICON,
      execute: async (args) => {
        const { runDicomWorkspaceConvert } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runDicomWorkspaceConvert(commands, fileBrowser, args as Record<string, unknown>);
      },
    });

    commands.addCommand(CMD_OPEN_TUTORIAL, {
      label: "Neurodesk Tutorials…",
      caption: "Open a built-in interactive neuroimaging tutorial notebook",
      icon: TUTORIALS_ICON,
      execute: async (args) => {
        const { runOpenTutorialDialog } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runOpenTutorialDialog(commands, args as Record<string, unknown>);
      },
    });

    commands.addCommand(CMD_SHARE_SESSION, {
      label: "Share Session Link…",
      caption: "Generate a shareable jupyter.html URL with container, notebook, data, or Git repo parameters",
      icon: SHARE_ICON,
      execute: async () => {
        const { runShareSessionDialog } = await import(/* webpackChunkName: "nd-dialogs" */ "./frontend-dialogs.ts");
        await runShareSessionDialog();
      },
    });

    commands.addCommand(CMD_EXPORT_SESSION_BUNDLE, {
      label: "Export Session Bundle (.neurodesk-session.zip)",
      caption: "Download reproducible notebooks, pipelines, NiiVue scene bookmarks, and QC reports as a portable ZIP",
      icon: EXPORT_ICON,
      execute: async () => {
        const { runExportSessionBundleDialog } = await import("./session-bundle-ui.ts");
        await runExportSessionBundleDialog(getBridge());
      },
    });

    commands.addCommand(CMD_IMPORT_SESSION_BUNDLE, {
      label: "Import Session Bundle (.neurodesk-session.zip)…",
      caption: "Validate and import a portable .neurodesk-session.zip bundle into /data with conflict preview",
      icon: EXPORT_ICON,
      execute: async () => {
        const { runImportSessionBundleDialog } = await import("./session-bundle-ui.ts");
        await runImportSessionBundleDialog(getBridge(), () =>
          commands.execute("filebrowser:refresh").then(() => undefined, () => undefined),
        );
      },
    });

    commands.addCommand(CMD_SHARE_WORKSHOP_LINK, {
      label: "Share Workshop Link (?bundle=…)…",
      caption: "Export a .neurodesk-session.zip and build a validated ?bundle= share link for Zenodo, OSF, OpenNeuro, or GitHub",
      icon: SHARE_ICON,
      execute: async () => {
        const { runShareWorkshopLinkDialog } = await import("./session-bundle-ui.ts");
        await runShareWorkshopLinkDialog(getBridge());
      },
    });

    commands.addCommand(CMD_OFFLINE_READINESS, {
      label: "Offline / Air-Gapped Workshop Readiness…",
      caption: "Inspect browser-local offline caches (App Shell, Pyodide, Tutorials, .simg/CVMFS, Local AI) and prepare workshop tutorials",
      icon: TUTORIALS_ICON,
      execute: async () => {
        const { runOfflineReadinessDialog } = await import("./offline-ui.ts");
        await runOfflineReadinessDialog(getBridge(), () =>
          commands.execute("filebrowser:refresh").then(() => undefined, () => undefined),
        );
      },
    });

    app.contextMenu.addItem({
      command: CMD_DICOM_WORKSPACE,
      selector: ".jp-DirListing-item",
      rank: 25,
    });

    for (const command of [
      CMD_GIT_CLONE,
      CMD_SAMPLE_MNI,
      CMD_DICOM_LOCAL,
      CMD_DICOM_WORKSPACE,
      CMD_OPEN_TUTORIAL,
      CMD_SHARE_SESSION,
      CMD_EXPORT_SESSION_BUNDLE,
      CMD_IMPORT_SESSION_BUNDLE,
      CMD_SHARE_WORKSHOP_LINK,
      CMD_OFFLINE_READINESS,
      CMD_EXPORT,
    ]) {
      palette?.addItem({ command, category: "Neurodesk" });
    }

    if (launcher) {
      launcher.add({ command: CMD_SAMPLE_MNI, category: "Neurodesk", rank: 1 });
      launcher.add({ command: CMD_OPEN_TUTORIAL, category: "Neurodesk", rank: 2 });
      launcher.add({ command: CMD_GIT_CLONE, category: "Neurodesk", rank: 4 });
      launcher.add({ command: CMD_DICOM_LOCAL, category: "Neurodesk", rank: 5 });
    }

    type PathChangedSignal = {
      connect: (fn: (_sender: unknown, newPath: string) => void) => void;
      disconnect?: (fn: (_sender: unknown, newPath: string) => void) => void;
    };
    type DocContextLike = {
      path?: string;
      pathChanged?: PathChangedSignal;
    };
    let trackedContext: DocContextLike | undefined;
    const onPathChanged = (_sender: unknown, newPath: string) => {
      const clean = typeof newPath === "string" && newPath.trim() ? stripDrivePrefix(newPath) : undefined;
      getBridge().setActiveFile?.(clean || undefined);
    };
    const reportActiveWidget = (widget: Widget | null | undefined) => {
      if (trackedContext?.pathChanged?.disconnect) {
        trackedContext.pathChanged.disconnect(onPathChanged);
      }
      const ctx = (widget as { context?: DocContextLike } | null | undefined)?.context;
      trackedContext = ctx;
      if (ctx?.pathChanged) {
        ctx.pathChanged.connect(onPathChanged);
      }
      const ctxPath = ctx?.path;
      const clean = typeof ctxPath === "string" && ctxPath.trim() ? stripDrivePrefix(ctxPath) : undefined;
      getBridge().setActiveFile?.(clean || undefined);
    };
    const shellWithSignal = app.shell as {
      currentWidget?: Widget | null;
      currentChanged?: { connect: (fn: (_sender: unknown, args: { newValue?: Widget | null }) => void) => void };
    };
    reportActiveWidget(shellWithSignal.currentWidget);
    shellWithSignal.currentChanged?.connect((_sender, args) => {
      reportActiveWidget(args?.newValue);
    });
  },
};
