import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette, InputDialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { ILauncher } from "@jupyterlab/launcher";
import { errorMessage, getBridge } from "./bridge";

const CMD_GIT_CLONE = "neurodesk:git-clone";
const CMD_SAMPLE_MNI = "neurodesk:load-sample-mni152";
const CMD_EXPORT = "neurodesk:export-workspace";

export const neurodeskCommandsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:commands",
  description: "Adds Neurodesk Git clone, sample neuroimaging volume, and workspace export commands.",
  autoStart: true,
  optional: [ICommandPalette, ILauncher],
  activate: (
    app: JupyterFrontEnd,
    palette: ICommandPalette | null,
    launcher: ILauncher | null,
  ) => {
    const { commands } = app;

    commands.addCommand(CMD_GIT_CLONE, {
      label: "Git: Clone Repository…",
      caption: "Clone a Git repository into /data",
      execute: async (args) => {
        let url = typeof args.url === "string" ? args.url.trim() : "";
        if (!url) {
          const reply = await InputDialog.getText({
            title: "Clone Git Repository into /data",
            label: "Repository HTTPS URL (e.g. https://github.com/org/repo.git)",
            placeholder: "https://github.com/...",
          });
          if (!reply.button.accept || !reply.value?.trim()) return;
          url = reply.value.trim();
        }
        let log = "";
        const code = await getBridge().git(["clone", url], "", (chunk) => {
          log += chunk;
        });
        await commands.execute("filebrowser:refresh").catch(() => {});
        if (code !== 0) {
          await showErrorMessage("Git Clone Failed", log.trim() || `git clone exited with code ${code}`);
          return;
        }
        await showDialog({
          title: "Repository Cloned",
          body: log.trim() || `Cloned ${url} into /data.`,
          buttons: [Dialog.okButton()],
        });
      },
    });

    commands.addCommand(CMD_SAMPLE_MNI, {
      label: "Load Sample Brain Volume (MNI152)",
      caption: "Download MNI152 NIfTI sample into /data and open it in NiiVue",
      execute: async () => {
        try {
          const wsPath = await getBridge().loadSampleVolume();
          await commands.execute("filebrowser:refresh").catch(() => {});
          await commands.execute("docmanager:open", {
            path: wsPath,
            factory: "NiiVue",
          });
        } catch (err) {
          await showErrorMessage("Could not load sample volume", errorMessage(err));
        }
      },
    });

    commands.addCommand(CMD_EXPORT, {
      label: "Export Workspace (/data) as .tar.gz",
      caption: "Download all in-memory /data files as a tar.gz archive",
      execute: async () => {
        try {
          const result = await getBridge().exportWorkspace();
          if (result.skippedMounted.length) {
            await showDialog({
              title: "Workspace Exported",
              body: `Exported ${result.files} file(s). Skipped mounted local folder(s): ${result.skippedMounted.join(", ")}.`,
              buttons: [Dialog.okButton()],
            });
          }
        } catch (err) {
          await showErrorMessage("Export Failed", errorMessage(err));
        }
      },
    });

    for (const command of [CMD_GIT_CLONE, CMD_SAMPLE_MNI, CMD_EXPORT]) {
      palette?.addItem({ command, category: "Neurodesk" });
    }

    if (launcher) {
      launcher.add({ command: CMD_SAMPLE_MNI, category: "Neurodesk", rank: 1 });
      launcher.add({ command: CMD_GIT_CLONE, category: "Neurodesk", rank: 2 });
    }
  },
};
