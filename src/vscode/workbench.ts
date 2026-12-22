import { initialize, LogLevel, type IWorkbenchConstructionOptions } from "@codingame/monaco-vscode-api";
import { registerServiceInitializeParticipant } from "@codingame/monaco-vscode-api/lifecycle";
import { ILifecycleService } from "@codingame/monaco-vscode-api/services";
import getConfigurationServiceOverride, { initUserConfiguration } from "@codingame/monaco-vscode-configuration-service-override";
import getDialogsServiceOverride from "@codingame/monaco-vscode-dialogs-service-override";
import getEnvironmentServiceOverride from "@codingame/monaco-vscode-environment-service-override";
import getExplorerServiceOverride from "@codingame/monaco-vscode-explorer-service-override";
import getExtensionServiceOverride from "@codingame/monaco-vscode-extensions-service-override";
import { registerFileSystemOverlay } from "@codingame/monaco-vscode-files-service-override";
import getKeybindingsServiceOverride from "@codingame/monaco-vscode-keybindings-service-override";
import getLanguagesServiceOverride from "@codingame/monaco-vscode-languages-service-override";
import getLifecycleServiceOverride from "@codingame/monaco-vscode-lifecycle-service-override";
import getLogServiceOverride from "@codingame/monaco-vscode-log-service-override";
import getMarkersServiceOverride from "@codingame/monaco-vscode-markers-service-override";
import getModelServiceOverride from "@codingame/monaco-vscode-model-service-override";
import getNotebookServiceOverride from "@codingame/monaco-vscode-notebook-service-override";
import getNotificationsServiceOverride from "@codingame/monaco-vscode-notifications-service-override";
import getOutlineServiceOverride from "@codingame/monaco-vscode-outline-service-override";
import getOutputServiceOverride from "@codingame/monaco-vscode-output-service-override";
import getPreferencesServiceOverride from "@codingame/monaco-vscode-preferences-service-override";
import getQuickAccessServiceOverride from "@codingame/monaco-vscode-quickaccess-service-override";
import getSearchServiceOverride from "@codingame/monaco-vscode-search-service-override";
import getStorageServiceOverride from "@codingame/monaco-vscode-storage-service-override";
import getTerminalServiceOverride from "@codingame/monaco-vscode-terminal-service-override";
import getTextmateServiceOverride from "@codingame/monaco-vscode-textmate-service-override";
import getThemeServiceOverride from "@codingame/monaco-vscode-theme-service-override";
import getStatusBarServiceOverride from "@codingame/monaco-vscode-view-status-bar-service-override";
import getWorkbenchServiceOverride from "@codingame/monaco-vscode-workbench-service-override";
import getWorkingCopyServiceOverride from "@codingame/monaco-vscode-working-copy-service-override";
import * as vscode from "vscode";
import "vscode/localExtensionHost";

// Built-in extensions: themes, file icons, grammars and notebook output renderers.
import "@codingame/monaco-vscode-theme-defaults-default-extension";
import "@codingame/monaco-vscode-theme-seti-default-extension";
import "@codingame/monaco-vscode-ini-default-extension";
import "@codingame/monaco-vscode-json-default-extension";
import "@codingame/monaco-vscode-julia-default-extension";
import "@codingame/monaco-vscode-log-default-extension";
import "@codingame/monaco-vscode-markdown-basics-default-extension";
import "@codingame/monaco-vscode-notebook-renderers-default-extension";
import "@codingame/monaco-vscode-python-default-extension";
import "@codingame/monaco-vscode-r-default-extension";
import "@codingame/monaco-vscode-shellscript-default-extension";
import "@codingame/monaco-vscode-yaml-default-extension";

import { DATA, type WorkspaceProvider } from "./files.ts";
import type { ContainerTerminals } from "./terminal.ts";

function createWorkbenchWorker(label: string): Worker {
  switch (label) {
    case "TextMateWorker":
      return new Worker(
        new URL("@codingame/monaco-vscode-textmate-service-override/worker", import.meta.url),
        { type: "module" },
      );
    case "OutputLinkDetectionWorker":
      return new Worker(
        new URL("@codingame/monaco-vscode-output-service-override/worker", import.meta.url),
        { type: "module" },
      );
    case "NotebookEditorWorker":
      return new Worker(
        new URL("@codingame/monaco-vscode-notebook-service-override/worker", import.meta.url),
        { type: "module" },
      );
    case "LocalFileSearchWorker":
      return new Worker(
        new URL("@codingame/monaco-vscode-search-service-override/worker", import.meta.url),
        { type: "module" },
      );
    default:
      return new Worker(
        new URL("monaco-editor/esm/vs/editor/editor.worker.js", import.meta.url),
        { type: "module" },
      );
  }
}

const settings = {
  "workbench.colorTheme": "Default Dark Modern",
  "workbench.iconTheme": "vs-seti",
  "workbench.startupEditor": "none",
  "window.title": "Neurodesk${separator}${activeEditorShort}",
  "terminal.integrated.tabs.title": "${sequence}",
  "files.autoSave": "off",
  "editor.fontSize": 13,
  "notebook.output.textLineLimit": 60,
};

/**
 * Starts the VS Code workbench in `container` with /data as its folder.
 * The workspace provider and terminal backend come from the page.
 */
export async function startWorkbench(container: HTMLElement, files: WorkspaceProvider, terminals: ContainerTerminals): Promise<void> {
  // Monaco's BrowserLifecycleService cancels pending workbench promises with CancellationError("Canceled")
  // inside `onUnload()`. Hook `ILifecycleService.onWillShutdown` synchronously during service startup
  // (the same synchronous turn `ILifecycleService` is constructed, before `initialize()` awaits) so
  // `unloading` flips true ONLY when Monaco actually commits shutdown — covering startup unloads,
  // unvetoed beforeunload, and pagehide after a vetoed prompt, while staying false if the user chooses Stay.
  let unloading = false;
  registerServiceInitializeParticipant(async (accessor) => {
    accessor.get(ILifecycleService).onWillShutdown(() => {
      unloading = true;
    });
  });
  window.addEventListener("pagehide", () => {
    unloading = true;
  });
  window.addEventListener("pageshow", () => {
    unloading = false;
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as { name?: unknown; message?: unknown } | undefined;
    if (unloading && reason?.name === "Canceled" && reason?.message === "Canceled") {
      event.preventDefault();
    }
  });
  window.MonacoEnvironment = {
    getWorker: (_moduleId, label) => createWorkbenchWorker(label),
  };
  registerFileSystemOverlay(1, files);
  await initUserConfiguration(JSON.stringify(settings, null, 2));

  const options: IWorkbenchConstructionOptions = {
    workspaceProvider: {
      trusted: true,
      workspace: { folderUri: DATA },
      open: async () => false,
    },
    productConfiguration: { nameShort: "Neurodesk", nameLong: "Neurodesk" },
    windowIndicator: { label: "$(beaker) Neurodesk", tooltip: "Neurodesk containers in your browser", command: "neurodesk.openTerminal" },
    developmentOptions: { logLevel: LogLevel.Warning },
  };
  await initialize({
    ...getLogServiceOverride(),
    ...getExtensionServiceOverride(),
    ...getModelServiceOverride(),
    ...getNotificationsServiceOverride(),
    ...getDialogsServiceOverride(),
    ...getConfigurationServiceOverride(),
    ...getKeybindingsServiceOverride(),
    ...getTextmateServiceOverride(),
    ...getThemeServiceOverride(),
    ...getLanguagesServiceOverride(),
    ...getPreferencesServiceOverride(),
    ...getStatusBarServiceOverride(),
    ...getOutputServiceOverride(),
    ...getTerminalServiceOverride(terminals),
    ...getStorageServiceOverride(),
    ...getLifecycleServiceOverride(),
    ...getEnvironmentServiceOverride(),
    ...getWorkingCopyServiceOverride(),
    ...getExplorerServiceOverride(),
    ...getSearchServiceOverride(),
    ...getMarkersServiceOverride(),
    ...getOutlineServiceOverride(),
    ...getNotebookServiceOverride(),
    ...getWorkbenchServiceOverride(),
    ...getQuickAccessServiceOverride({ isKeybindingConfigurationVisible: () => true, shouldUseGlobalPicker: () => true }),
  }, container, options, { userHome: vscode.Uri.file("/data") });
}
