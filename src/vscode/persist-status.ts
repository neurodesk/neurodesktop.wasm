import * as vscode from "vscode";
import { isOpfsSupported, type OpfsPersistence } from "../storage/opfs.ts";
import type { WorkspaceProvider } from "./files.ts";

export interface PersistStatusDeps {
  opfs: OpfsPersistence;
  files: WorkspaceProvider;
  errorText: (error: unknown) => string;
}

export function registerPersistStatus(deps: PersistStatusDeps): { update: () => void } {
  const { opfs, files, errorText } = deps;
  const persistItem = vscode.window.createStatusBarItem("neurodesk.persist", vscode.StatusBarAlignment.Left, 100.5);
  persistItem.name = "Persist /data (OPFS)";
  persistItem.command = "neurodesk.togglePersistData";

  const update = () => {
    const st = opfs.state();
    const lockFree = opfs.writerLockAvailable();
    if (!isOpfsSupported()) {
      persistItem.text = "$(database) /data: session";
      persistItem.tooltip = "OPFS persistence is unavailable in this browser.";
      persistItem.command = "neurodesk.togglePersistData";
    } else if (st === "writing") {
      persistItem.text = "$(database) /data: OPFS";
      persistItem.tooltip = "Persisting /data in browser OPFS across reloads and views. Click to disable.";
      persistItem.command = "neurodesk.togglePersistData";
    } else if (st === "readonly" && lockFree) {
      persistItem.text = "$(sync) /data: Reload & Take Lock";
      persistItem.tooltip = "The other Neurodesk tab released the /data write lock. Click to reload this tab and resume saving.";
      persistItem.command = "neurodesk.reloadTakeOpfsLock";
    } else if (st === "readonly") {
      persistItem.text = "$(lock) /data: read-only";
      persistItem.tooltip = "Another Neurodesk tab is saving /data (not saving in this tab). Close the other tab and reload this page to resume saving.";
      persistItem.command = "neurodesk.togglePersistData";
    } else if (st === "error") {
      persistItem.text = "$(warning) /data: OPFS error";
      persistItem.tooltip = opfs.lastError() || "OPFS persistence encountered an error. Click to retry.";
      persistItem.command = "neurodesk.togglePersistData";
    } else {
      persistItem.text = "$(database) /data: session";
      persistItem.tooltip = "Files in /data are session-only. Click to persist across reloads and views (OPFS).";
      persistItem.command = "neurodesk.togglePersistData";
    }
  };
  update();
  persistItem.show();

  vscode.commands.registerCommand("neurodesk.reloadTakeOpfsLock", async () => {
    const free = await opfs.probeWriterLockAvailable();
    update();
    if (!free) {
      void vscode.window.showInformationMessage("Another Neurodesk tab still holds the /data OPFS write lock.");
      return;
    }
    const dirtyCount = vscode.workspace.textDocuments.filter((doc) => doc.isDirty).length;
    const note =
      dirtyCount > 0
        ? ` You have ${dirtyCount} unsaved editor(s) — reloading will discard unsaved in-editor changes.`
        : "";
    const choice = await vscode.window.showWarningMessage(
      `Reload VS Code to take the /data OPFS write lock and resume saving?${note}`,
      { modal: true },
      "Reload & Take Lock",
    );
    if (choice !== "Reload & Take Lock") return;
    const stillFree = await opfs.probeWriterLockAvailable();
    if (!stillFree) {
      update();
      void vscode.window.showWarningMessage("Another tab re-acquired the /data OPFS write lock before reload.");
      return;
    }
    location.reload();
  });

  vscode.commands.registerCommand("neurodesk.togglePersistData", async () => {
    if (!isOpfsSupported()) {
      void vscode.window.showErrorMessage("Origin Private File System (OPFS) is unavailable in this browser.");
      return;
    }
    try {
      if (opfs.isEnabled()) {
        await opfs.disable();
        update();
        void vscode.window.showInformationMessage("Disabled OPFS persistence for /data.");
      } else {
        const { mergedFiles } = await opfs.enableAndSync();
        update();
        if (mergedFiles > 0) files.touched();
        void vscode.window.showInformationMessage(
          mergedFiles > 0
            ? `Enabled OPFS persistence for /data (merged ${mergedFiles} existing file(s)).`
            : "Enabled OPFS persistence for /data across Containers, VS Code, and JupyterLite.",
        );
      }
    } catch (error) {
      update();
      void vscode.window.showErrorMessage(`OPFS persistence failed: ${errorText(error)}`);
    }
  });

  return { update };
}
