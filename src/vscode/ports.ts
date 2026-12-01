import * as vscode from "vscode";
import type { ContainerRuntime } from "../container/runtime.ts";

/** Where guest-sw.js serves the guest's web servers: guest/<port>/<path>. */
const guestBase = new URL("guest/", location.href.replace(/[^/]*$/, ""));
const POLL_MS = 3000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Answers the service worker's requests for guest servers with this page's runtime. */
async function startGuestProxy(runtime: Promise<ContainerRuntime>): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  navigator.serviceWorker.addEventListener("message", async (event) => {
    const request = event.data;
    if (request?.type !== "guest-fetch") return;
    const reply = event.ports[0];
    try {
      const response = await (await runtime).fetchGuest(request.port, request.path, {
        method: request.method,
        headers: [...request.headers, ["accept-encoding", "identity"]],
        body: request.body,
      });
      const body = await response.arrayBuffer();
      reply.postMessage({ status: response.status, statusText: response.statusText, headers: [...response.headers], body }, [body]);
    } catch (error) {
      reply.postMessage({ error: errorText(error) });
    }
  });
  navigator.serviceWorker.startMessages();
  try {
    await navigator.serviceWorker.register(new URL("guest-sw.js", guestBase.href.replace(/guest\/$/, "")), { scope: "./" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Watches the guest for listening TCP ports and offers to open each new one
 * in a browser tab, served through guest-sw.js. A status bar item lists them.
 *
 * Tabs, not webviews: webviews live on another origin, where this origin's
 * service worker does not reach (storage partitioning).
 */
export function registerPorts(runtime: Promise<ContainerRuntime>): void {
  const proxy = startGuestProxy(runtime);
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
    const url = new URL(`${port}/`, guestBase).href;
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
