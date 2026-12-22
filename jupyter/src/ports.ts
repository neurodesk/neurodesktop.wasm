import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette, InputDialog, MainAreaWidget, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge } from "./bridge.ts";

import { CMD_OPEN_GUEST_PORT } from "./command-ids.ts";
export { CMD_OPEN_GUEST_PORT };

/** Ports explicitly confirmed by the user in this session. */
const trustedPorts = new Set<number>();

class GuestPortWidget extends Widget {
  private readonly _frame: HTMLIFrameElement;

  constructor(port: number, url: string) {
    super();
    this.addClass("nd-guest-port");
    this.node.style.cssText =
      "display:flex;flex-direction:column;width:100%;height:100%;background:var(--jp-layout-color0);";

    const bar = document.createElement("div");
    bar.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-bottom:1px solid var(--jp-border-color2);background:var(--jp-layout-color1);font-size:12px;";

    const label = document.createElement("span");
    label.style.fontFamily = "var(--jp-code-font-family)";
    label.textContent = `Guest server · localhost:${port}`;

    const btns = document.createElement("div");
    btns.style.cssText = "display:flex;gap:6px;";

    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.textContent = "Reload";
    reloadBtn.style.cssText =
      "padding:3px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
    reloadBtn.addEventListener("click", () => {
      this._frame.src = url;
    });

    const extBtn = document.createElement("button");
    extBtn.type = "button";
    extBtn.textContent = "Open in Browser Tab";
    extBtn.style.cssText =
      "padding:3px 8px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
    extBtn.addEventListener("click", () => {
      window.open(url, "_blank", "noopener");
    });

    btns.append(reloadBtn, extBtn);
    bar.append(label, btns);

    this._frame = document.createElement("iframe");
    this._frame.src = url;
    this._frame.title = `Guest server on port ${port}`;
    this._frame.style.cssText = "flex:1 1 auto;width:100%;border:0;background:#fff;";

    this.node.append(bar, this._frame);
  }
}

export const neurodeskPortsPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:guest-ports",
  description: "Opens web servers running inside the Neurodesk Linux VM in a JupyterLab tab or browser window.",
  autoStart: true,
  optional: [ICommandPalette],
  activate: (app: JupyterFrontEnd, palette: ICommandPalette | null) => {
    app.commands.addCommand(CMD_OPEN_GUEST_PORT, {
      label: "Open Guest Web Server…",
      caption: "Open a listening TCP port from the Neurodesk Linux VM",
      execute: async (args) => {
        let port = typeof args.port === "number" ? args.port : Number(args.port);
        const external = args.external === true;
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          const ports = await getBridge().listeningPorts().catch(() => [] as number[]);
          const reply = await InputDialog.getText({
            title: "Open Guest Web Server",
            label: ports.length
              ? `Detected listening ports: ${ports.join(", ")}. Enter port number:`
              : "Enter TCP port listening inside the Neurodesk VM (e.g. 8000, 8050, 8888):",
            text: ports.length ? String(ports[0]) : "8000",
          });
          if (!reply.button.accept || !reply.value?.trim()) return;
          port = Number(reply.value.trim());
        }
        if (!trustedPorts.has(port)) {
          const confirm = await showDialog({
            title: `Open Guest Web Server on localhost:${port}?`,
            body:
              "Guest web servers are routed through this page's Service Worker on the Neurodesk origin (required on static hosting so scripts, modules, and API calls reach the container). Only open servers you started and trust—they share browser origin storage and access with JupyterLab.",
            buttons: [
              Dialog.cancelButton(),
              Dialog.okButton({ label: `Open localhost:${port}` }),
            ],
          });
          if (!confirm.button.accept) return;
          trustedPorts.add(port);
        }
        try {
          const url = await getBridge().guestPortUrl(port);
          if (external) {
            window.open(url, "_blank", "noopener");
            return;
          }
          const content = new GuestPortWidget(port, url);
          const widget = new MainAreaWidget({ content });
          widget.id = `neurodesk-guest-port-${port}-${Date.now()}`;
          widget.title.label = `localhost:${port}`;
          widget.title.caption = `Guest web server on port ${port}`;
          widget.title.closable = true;
          app.shell.add(widget, "main");
          app.shell.activateById(widget.id);
        } catch (err) {
          await showErrorMessage("Could Not Open Guest Port", errorMessage(err));
        }
      },
    });

    palette?.addItem({ command: CMD_OPEN_GUEST_PORT, category: "Neurodesk" });
  },
};
