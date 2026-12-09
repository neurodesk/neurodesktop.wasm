import * as vscode from "vscode";
import type { OpfsPersistence } from "../storage/opfs.ts";
import { VIEWS, viewUrl } from "../views.ts";

export function registerSwitchView(opfs: OpfsPersistence): void {
  const views = vscode.window.createStatusBarItem("neurodesk.views", vscode.StatusBarAlignment.Left, 101);
  views.name = "Neurodesk interfaces";
  views.text = "$(window) VS Code";
  views.tooltip = "Switch to Desktop, Containers, or JupyterLite";
  views.command = "neurodesk.switchView";
  views.show();

  vscode.commands.registerCommand("neurodesk.switchView", async () => {
    const picked = await vscode.window.showQuickPick(
      VIEWS.filter((view) => view.id !== "vscode").map((view) => ({
        label: view.label,
        detail:
          view.id === "desktop"
            ? `${view.title} (separate desktop session; does not share /data)`
            : `${view.title} (shares /data when OPFS persistence is enabled)`,
        view,
      })),
      { title: "Switch Neurodesk interface" },
    );
    if (!picked) return;
    if (opfs.isEnabled()) {
      const res = await opfs.flushNow(5000);
      if (!res.ok) {
        const choice = await vscode.window.showWarningMessage(
          `Could not finish saving ${res.pending || "pending"} change(s) in /data to browser storage (${res.error ?? "unknown error"}). Leave anyway?`,
          { modal: true },
          "Leave anyway",
        );
        if (choice !== "Leave anyway") return;
      }
    }
    location.href = viewUrl(picked.view);
  });
}
