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
      { command: "neurodesk.addExample", title: "Add an example image (MNI152 template)", category: "Neurodesk", icon: "$(sparkle)" },
      { command: "neurodesk.filterContainers", title: "Filter containers…", category: "Neurodesk", icon: "$(filter)" },
      { command: "neurodesk.clearFilter", title: "Clear filter", category: "Neurodesk", icon: "$(clear-all)" },
      { command: "neurodesk.showLog", title: "Show kernel log", category: "Neurodesk" },
      { command: "neurodesk.typeCommand", title: "Type in terminal", category: "Neurodesk" },
    ],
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
        { command: "neurodesk.mountFolder", when: "view == workbench.explorer.fileView", group: "navigation@20" },
        { command: "neurodesk.addExample", when: "view == workbench.explorer.fileView", group: "navigation@21" },
      ],
      "view/item/context": [
        { command: "neurodesk.openTerminal", when: "view == neurodesk.containers && viewItem =~ /^(tool|build)$/", group: "inline" },
        { command: "neurodesk.openTerminal", when: "view == neurodesk.containers && viewItem =~ /^(tool|build)$/", group: "navigation" },
      ],
      commandPalette: [
        { command: "neurodesk.typeCommand", when: "false" },
        { command: "neurodesk.clearFilter", when: "neurodesk.filtered" },
      ],
    },
  },
};
