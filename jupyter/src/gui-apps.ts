import { Dialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { Widget } from "@lumino/widgets";
import {
  errorMessage,
  getBridge,
  VOLUMETRIC_GUI_EXT_RE,
  type BridgeGuiApp,
  type BridgeGuiFileBinding,
} from "./bridge.ts";

const IMAGE_GUI_PREFERENCE = [/fsleyes/i, /itk-?snap/i, /mrview/i, /freeview/i, /mricrogl/i, /slicer/i];

function pickDefaultAppIndex(apps: readonly BridgeGuiApp[], filePath?: string): number {
  if (!apps.length) return 0;
  if (filePath && VOLUMETRIC_GUI_EXT_RE.test(filePath)) {
    for (const pattern of IMAGE_GUI_PREFERENCE) {
      const idx = apps.findIndex((a) => pattern.test(a.label) || pattern.test(a.exec));
      if (idx >= 0) return idx;
    }
  }
  return 0;
}

class GuiAppPickerBody extends Widget {
  private readonly _select: HTMLSelectElement;
  private readonly _apps: readonly BridgeGuiApp[];

  constructor(apps: readonly BridgeGuiApp[], defaultIndex: number, filePath?: string) {
    super();
    this._apps = apps;
    const root = this.node;
    root.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:340px;font-size:12px;";

    if (filePath) {
      const info = document.createElement("div");
      info.style.cssText = "color:var(--jp-ui-font-color2);word-break:break-all;";
      info.textContent = `File: ${filePath}`;
      root.append(info);
    }

    const label = document.createElement("label");
    label.style.cssText = "display:flex;flex-direction:column;gap:4px;";
    const title = document.createElement("span");
    title.textContent = "Graphical container application:";
    this._select = document.createElement("select");
    this._select.style.cssText =
      "padding:6px 8px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-input-active-background,var(--jp-layout-color0));color:var(--jp-ui-font-color1);font-size:12px;";

    apps.forEach((app, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${app.label} (${app.tool} · ${app.build})`;
      if (idx === defaultIndex) opt.selected = true;
      this._select.append(opt);
    });

    label.append(title, this._select);
    root.append(label);
  }

  getValue(): BridgeGuiApp | undefined {
    const idx = Number.parseInt(this._select.value, 10);
    return Number.isFinite(idx) ? this._apps[idx] : undefined;
  }
}

/**
 * Discovers graphical container applications via the parent Neurodesk bridge,
 * prompts when multiple GUI apps are available, and launches the chosen app on
 * the X11 Display overlay with safe single-argv `/data/...` path passing.
 */
export async function executeOpenInGuiApp(options: {
  filePath?: string;
  build?: string;
} = {}): Promise<{ started: boolean } | undefined> {
  const bridge = getBridge();
  if (!bridge.displayAvailable()) {
    void showErrorMessage(
      "GUI Display Disabled",
      "X11 Display is disabled for this session (remove ?gui=0 to enable graphical apps).",
    );
    return undefined;
  }

  // Preserve selected filename verbatim (do not trim valid trailing whitespace in filenames).
  const filePath = typeof options.filePath === "string" && options.filePath.length > 0 ? options.filePath : undefined;
  const build = options.build?.trim() || undefined;

  // Bind and validate the target file BEFORE displaying any app picker so a remount or file
  // replacement while the user is choosing an application is detected and rejected.
  let fileBinding: BridgeGuiFileBinding | undefined;
  if (filePath !== undefined) {
    try {
      fileBinding = await bridge.prepareGuiFile(filePath);
    } catch (err) {
      void showErrorMessage("Cannot Open File in GUI App", errorMessage(err));
      return undefined;
    }
  }

  let apps: BridgeGuiApp[];
  try {
    apps = await bridge.listGuiApps(build);
  } catch (err) {
    void showErrorMessage("Could Not Discover GUI Apps", errorMessage(err));
    return undefined;
  }

  if (!apps.length) {
    void showErrorMessage(
      "No GUI Apps Available",
      build
        ? `Container "${build}" does not publish any graphical desktop entries in apps.json.`
        : "No graphical applications were found in the Neurodesk CVMFS catalog.",
    );
    return undefined;
  }

  let chosen: BridgeGuiApp | undefined;
  if (apps.length === 1) {
    chosen = apps[0];
  } else {
    const defaultIndex = pickDefaultAppIndex(apps, filePath);
    const body = new GuiAppPickerBody(apps, defaultIndex, filePath);
    const result = await showDialog<BridgeGuiApp | undefined>({
      title: filePath ? "Open in GUI App" : `Launch GUI App${build ? ` (${build})` : ""}`,
      body,
      buttons: [Dialog.cancelButton(), Dialog.okButton({ label: "Launch" })],
    });
    if (!result.button.accept || !result.value) return undefined;
    chosen = result.value;
  }

  try {
    if (filePath !== undefined) {
      const opened = await bridge.openInGuiApp(filePath, chosen, fileBinding);
      return { started: opened.started };
    }
    return await bridge.launchGuiApp(chosen.build, chosen.exec, []);
  } catch (err) {
    void showErrorMessage("GUI App Launch Failed", errorMessage(err));
    return undefined;
  }
}
