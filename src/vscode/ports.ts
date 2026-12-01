import * as vscode from "vscode";
import { guestUrl, serveGuest } from "../container/guest.ts";
import type { ContainerRuntime } from "../container/runtime.ts";

const POLL_MS = 3000;

/**
 * Watches the guest for listening TCP ports and offers to open each new one
 * in a browser tab, served through the service worker. A status bar item lists them.
 */
export function registerPorts(runtime: Promise<ContainerRuntime>): void {
  const proxy = serveGuest(() => runtime);
  const known = new Set<number>();
  let ports: number[] = [];

  const item = vscode.window.createStatusBarItem("neurodesk.ports", vscode.StatusBarAlignment.Left, 98);
  item.name = "Container web servers";
  item.command = "neurodesk.openPort";

  const open = async (port: number) => {
    if (!(await proxy)) {
      void vscode.window.showErrorMessage("This browser cannot show servers from the containers (no service worker; private windows often block them).");
      return;
    }
    const url = guestUrl(port);
    // A click a moment ago still counts as user activation, so this is not blocked as a pop-up.
    if (!window.open(url, "_blank")) await vscode.env.openExternal(vscode.Uri.parse(url));
  };

  vscode.commands.registerCommand("neurodesk.openPort", async (port?: number) => {
    if (typeof port !== "number") {
      if (!ports.length) {
        void vscode.window.showInformationMessage("No server is listening in the containers. Start one, for example python3 -m http.server 8000.");
        return;
      }
      const picked = await vscode.window.showQuickPick(ports.map((value) => ({ label: `localhost:${value}`, port: value })), {
        title: "Open a server running in the containers",
        placeHolder: "Opens in a new browser tab; keep this page open while you use it",
      });
      if (!picked) return;
      port = picked.port;
    }
    await open(port);
  });

  const poll = async () => {
    if (document.hidden) return;
    let ready: ContainerRuntime;
    try {
      ready = await runtime;
      ports = await ready.listeningPorts();
    } catch {
      return;
    }
    for (const port of ports) {
      if (known.has(port)) continue;
      known.add(port);
      void vscode.window.showInformationMessage(`A server is listening on port ${port} in the containers.`, "Open in Browser")
        .then((choice) => { if (choice) void open(port); });
    }
    for (const port of [...known]) if (!ports.includes(port)) known.delete(port);
    if (ports.length) {
      item.text = `$(radio-tower) ${ports.join(", ")}`;
      item.tooltip = `Servers listening in the containers. Click to open one in a browser tab.`;
      item.show();
    } else {
      item.hide();
    }
  };
  void runtime.then(() => setInterval(() => void poll(), POLL_MS), () => {});
}
