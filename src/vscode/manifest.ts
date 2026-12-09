import type { IExtensionManifest } from "@codingame/monaco-vscode-api/extensions";

/** The page's own extension: Neurodesk's commands, side bar view and menus. */
export const manifest: IExtensionManifest = {
  name: "neurodesk",
  publisher: "neurodesk",
  displayName: "Neurodesk",
  version: "1.0.0",
  engines: { vscode: "*" },
  contributes: {
    commands: [
      { command: "neurodesk.openTerminal", title: "Open terminal in container…", category: "Neurodesk", icon: "$(terminal)" },
      { command: "neurodesk.mountFolder", title: "Mount a local folder at /data/…", category: "Neurodesk", icon: "$(folder-library)" },
      { command: "neurodesk.manageLocalFolders", title: "Manage mounted & remembered local folders…", category: "Neurodesk", icon: "$(folder-opened)" },
      { command: "neurodesk.copyLocalToWorkspace", title: "Copy Local Folder/File to /data…", category: "Neurodesk", icon: "$(copy)" },
      { command: "neurodesk.exportToLocalFolder", title: "Export /data File/Folder to Local Folder…", category: "Neurodesk", icon: "$(export)" },
      { command: "neurodesk.openDisplay", title: "Open GUI Display (X11)", category: "Neurodesk", icon: "$(device-desktop)" },
      { command: "neurodesk.stopDisplay", title: "Stop GUI Display (X11)", category: "Neurodesk", icon: "$(debug-stop)" },
      { command: "neurodesk.restartDisplay", title: "Restart GUI Display (X11)", category: "Neurodesk", icon: "$(debug-restart)" },
      { command: "neurodesk.openInGuiApp", title: "Open in GUI App…", category: "Neurodesk", icon: "$(window)" },
      { command: "neurodesk.addExample", title: "Add an example image (MNI152 template)", category: "Neurodesk", icon: "$(sparkle)" },
      { command: "neurodesk.filterContainers", title: "Filter containers…", category: "Neurodesk", icon: "$(filter)" },
      { command: "neurodesk.clearFilter", title: "Clear filter", category: "Neurodesk", icon: "$(clear-all)" },
      { command: "neurodesk.showLog", title: "Show kernel log", category: "Neurodesk" },
      { command: "neurodesk.togglePersistData", title: "Toggle /data browser persistence (OPFS)", category: "Neurodesk", icon: "$(database)" },
      { command: "neurodesk.manageStorage", title: "Manage storage, CVMFS cache & container source…", category: "Neurodesk", icon: "$(archive)" },
      { command: "neurodesk.showDiagnostics", title: "Show System Diagnostics…", category: "Neurodesk", icon: "$(pulse)" },
      { command: "neurodesk.browseWebapps", title: "Browse Neurodesk Webapps (webapps.neurodesk.org)", category: "Neurodesk", icon: "$(globe)" },
      { command: "neurodesk.switchView", title: "Switch to another Neurodesk interface…", category: "Neurodesk" },
      { command: "neurodesk.typeCommand", title: "Type in terminal", category: "Neurodesk" },
      { command: "neurodesk.newNotebook", title: "New Jupyter notebook", category: "Neurodesk", icon: "$(notebook)" },
      { command: "neurodesk.selectNotebookContainer", title: "Run notebook in container…", category: "Neurodesk", icon: "$(package)" },
      { command: "neurodesk.openPort", title: "Open a server running in the containers…", category: "Neurodesk", icon: "$(radio-tower)" },
      { command: "neurodesk.restartKernel", title: "Restart notebook kernel", category: "Neurodesk", icon: "$(debug-restart)" },
    ],
    notebooks: [{
      type: "neurodesk-jupyter",
      displayName: "Jupyter Notebook (Neurodesk)",
      selector: [{ filenamePattern: "*.ipynb" }],
      priority: "default",
    }],
    viewsContainers: {
      activitybar: [{ id: "neurodesk", title: "Neurodesk", icon: "$(beaker)" }],
    },
    views: {
      neurodesk: [{ id: "neurodesk.containers", name: "Containers" }],
    },
    menus: {
      "view/title": [
        { command: "neurodesk.filterContainers", when: "view == neurodesk.containers", group: "navigation@1" },
        { command: "neurodesk.clearFilter", when: "view == neurodesk.containers && neurodesk.filtered", group: "navigation@2" },
        { command: "neurodesk.openTerminal", when: "view == neurodesk.containers", group: "navigation@3" },
        { command: "neurodesk.openDisplay", when: "view == neurodesk.containers && neurodesk.display", group: "navigation@4" },
        { command: "neurodesk.mountFolder", when: "view == workbench.explorer.fileView", group: "navigation@20" },
        { command: "neurodesk.addExample", when: "view == workbench.explorer.fileView", group: "navigation@21" },
        { command: "neurodesk.newNotebook", when: "view == workbench.explorer.fileView", group: "navigation@19" },
      ],
      "notebook/toolbar": [
        { command: "neurodesk.selectNotebookContainer", when: "notebookType == neurodesk-jupyter", group: "navigation/execute@10" },
        { command: "neurodesk.restartKernel", when: "notebookType == neurodesk-jupyter", group: "navigation/execute@11" },
      ],
      "view/item/context": [
        { command: "neurodesk.openTerminal", when: "view == neurodesk.containers && viewItem =~ /^(tool|build)$/", group: "inline" },
        { command: "neurodesk.openTerminal", when: "view == neurodesk.containers && viewItem =~ /^(tool|build)$/", group: "navigation" },
        { command: "neurodesk.openInGuiApp", when: "view == neurodesk.containers && viewItem =~ /^(tool|build)$/ && neurodesk.display", group: "navigation@2" },
      ],
      "explorer/context": [
        { command: "neurodesk.openInGuiApp", when: "neurodesk.display && !explorerResourceIsFolder", group: "neurodesk@1" },
        { command: "neurodesk.copyLocalToWorkspace", group: "neurodesk@2" },
        { command: "neurodesk.exportToLocalFolder", group: "neurodesk@3" },
      ],
      commandPalette: [
        { command: "neurodesk.typeCommand", when: "false" },
        { command: "neurodesk.clearFilter", when: "neurodesk.filtered" },
        { command: "neurodesk.openDisplay", when: "neurodesk.display" },
        { command: "neurodesk.stopDisplay", when: "neurodesk.display" },
        { command: "neurodesk.restartDisplay", when: "neurodesk.display" },
        { command: "neurodesk.openInGuiApp", when: "neurodesk.display" },
      ],
    },
  },
};
