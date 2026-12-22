import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, ICommandPalette, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import type { Session } from "@jupyterlab/services";
import { Widget } from "@lumino/widgets";
import { DRIVE_NAME, errorMessage, getBridge } from "./bridge.ts";

import { CMD_PIN_NOTEBOOK_CONTAINER } from "./command-ids.ts";
export { CMD_PIN_NOTEBOOK_CONTAINER };

export interface NeurodeskPinMetadata {
  tool?: string;
  version?: string;
  build?: string;
}

interface SessionManagerLike {
  running(): IterableIterator<Session.IModel>;
  runningChanged: { connect(slot: () => void): void };
}

interface NotebookModelLike {
  getMetadata?(key: string): unknown;
  setMetadata?(key: string, value: unknown): void;
  deleteMetadata?(key: string): void;
  sharedModel?: {
    getMetadata?(key?: string): unknown;
    setMetadata?(key: string, value: unknown): void;
    deleteMetadata?(key: string): void;
  };
  toJSON?(): unknown;
}

interface DocumentWidgetLike {
  context?: {
    path?: string;
    model?: NotebookModelLike;
    save?: () => Promise<void>;
  };
  sessionContext?: {
    session?: { kernel?: { id?: string } | null } | null;
    restartKernel?: () => Promise<void>;
  };
}

let activeApp: JupyterFrontEnd | undefined;
let sessionManager: SessionManagerLike | undefined;
const kernelToNotebookPath = new Map<string, string>();
const pinChangeListeners = new Set<(notebookPath: string, kernelIds: string[]) => void>();

export function normalizeNotebookPath(path: string): string {
  const prefix = `${DRIVE_NAME}:`;
  const withoutDrive = path.startsWith(prefix) ? path.slice(prefix.length) : path;
  return withoutDrive.replace(/^\/+|\/+$/g, "");
}

export function sanitizePinMetadata(raw: unknown): NeurodeskPinMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const tool = typeof obj.tool === "string" ? obj.tool.trim() : "";
  const version = typeof obj.version === "string" ? obj.version.trim() : "";
  const build = typeof obj.build === "string" ? obj.build.trim() : "";
  if (!tool && !version && !build) return undefined;
  const out: NeurodeskPinMetadata = {};
  if (tool) out.tool = tool;
  if (version) out.version = version;
  if (build) out.build = build;
  return out;
}

function syncSessions(): void {
  if (!sessionManager) return;
  const seen = new Set<string>();
  for (const model of sessionManager.running()) {
    const kid = model.kernel?.id;
    const rawPath = model.path;
    if (!kid || !rawPath) continue;
    const norm = normalizeNotebookPath(rawPath);
    if (norm.toLowerCase().endsWith(".ipynb")) {
      kernelToNotebookPath.set(kid, norm);
      seen.add(kid);
    }
  }
  for (const kid of [...kernelToNotebookPath.keys()]) {
    if (!seen.has(kid)) kernelToNotebookPath.delete(kid);
  }
}

export function onNotebookPinChanged(
  listener: (notebookPath: string, kernelIds: string[]) => void,
): () => void {
  pinChangeListeners.add(listener);
  return () => pinChangeListeners.delete(listener);
}

/** Resolves the workspace-relative `.ipynb` path associated with a kernel ID, if any. */
export function resolveNotebookPathForKernel(kernelId: string): string | undefined {
  if (sessionManager) {
    for (const model of sessionManager.running()) {
      if (model.kernel?.id === kernelId && model.path) {
        const norm = normalizeNotebookPath(model.path);
        if (norm.toLowerCase().endsWith(".ipynb")) {
          kernelToNotebookPath.set(kernelId, norm);
          return norm;
        }
      }
    }
  }
  return kernelToNotebookPath.get(kernelId);
}

function findOpenNotebookWidget(nbPath: string): DocumentWidgetLike | undefined {
  if (!activeApp) return undefined;
  const target = normalizeNotebookPath(nbPath);
  for (const widget of activeApp.shell.widgets("main")) {
    const doc = widget as unknown as DocumentWidgetLike;
    const widgetPath = doc.context?.path ? normalizeNotebookPath(doc.context.path) : "";
    if (widgetPath === target) return doc;
  }
  return undefined;
}

function readPinFromModel(model: NotebookModelLike | undefined): NeurodeskPinMetadata | undefined {
  if (!model) return undefined;
  try {
    if (typeof model.getMetadata === "function") {
      return sanitizePinMetadata(model.getMetadata("neurodesk"));
    }
    if (typeof model.sharedModel?.getMetadata === "function") {
      return sanitizePinMetadata(model.sharedModel.getMetadata("neurodesk"));
    }
    if (typeof model.toJSON === "function") {
      const json = model.toJSON() as { metadata?: { neurodesk?: unknown } } | null;
      return sanitizePinMetadata(json?.metadata?.neurodesk);
    }
  } catch {}
  return undefined;
}

/** Reads `metadata.neurodesk` for a workspace notebook path (live open model first, then `/data` file). */
export async function readNotebookPin(nbPath: string): Promise<NeurodeskPinMetadata | undefined> {
  const norm = normalizeNotebookPath(nbPath);
  if (!norm || !norm.toLowerCase().endsWith(".ipynb")) return undefined;

  const openWidget = findOpenNotebookWidget(norm);
  if (openWidget?.context?.model) {
    return readPinFromModel(openWidget.context.model);
  }

  try {
    const bytes = await getBridge().read(norm);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
      metadata?: { neurodesk?: unknown };
    };
    return sanitizePinMetadata(parsed?.metadata?.neurodesk);
  } catch {
    return undefined;
  }
}

export interface KernelPinResolution {
  notebookPath?: string;
  pin?: NeurodeskPinMetadata;
  build?: string;
  notice?: string;
}

function inferToolFromBuildId(buildId: string): string | undefined {
  const idx = buildId.indexOf("_");
  if (idx <= 0) return undefined;
  return buildId.slice(0, idx).trim() || undefined;
}

/**
 * Resolves the pinned container build for a kernel's attached notebook, if `metadata.neurodesk`
 * is present. Falls back gracefully to the latest arm64 build of `tool` if an exact dated `build`
 * or `version` is no longer on CVMFS, returning a visible notice.
 */
export async function resolvePinnedContainerForKernel(kernelId: string): Promise<KernelPinResolution> {
  const nbPath = resolveNotebookPathForKernel(kernelId);
  if (!nbPath) return {};
  const pin = await readNotebookPin(nbPath);
  if (!pin) return { notebookPath: nbPath };

  const bridge = getBridge();
  let staleBuildNotice = "";

  // 1. Exact build ID requested
  if (pin.build) {
    try {
      const exact = await bridge.resolveBuild(pin.build);
      return { notebookPath: nbPath, pin, build: exact };
    } catch {
      staleBuildNotice = `Pinned build "${pin.build}" is unavailable on CVMFS`;
    }
  }

  const PIN_HINT = 'Use "Pin Container to Active Notebook…" to update or unpin.';
  const resolveToolOrHint = async (targetTool: string): Promise<string> => {
    try {
      return await bridge.resolveBuild(targetTool);
    } catch (err) {
      throw new Error(`${errorMessage(err)} ${PIN_HINT}`);
    }
  };

  // 2. Fall through to requested tool (+ optional version before latest)
  const tool = pin.tool || (pin.build ? inferToolFromBuildId(pin.build) : undefined);
  if (!tool) {
    throw new Error(
      `Pinned container "${pin.build ?? pin.version ?? ""}" has no arm64 build on CVMFS. ${PIN_HINT}`,
    );
  }

  if (pin.version) {
    let catalogTools;
    let catalogErr: string | undefined;
    try {
      catalogTools = await bridge.catalog();
    } catch (err) {
      catalogErr = errorMessage(err);
    }
    if (catalogTools) {
      const entry = catalogTools.find((t) => t.tool === tool);
      if (entry) {
        const matching = entry.builds.find((b) => b.version === pin.version);
        if (matching) {
          return {
            notebookPath: nbPath,
            pin,
            build: matching.id,
            notice: staleBuildNotice
              ? `[neurodesk] ${staleBuildNotice}; fell back to matching ${tool} ${pin.version} ("${matching.id}").\n`
              : undefined,
          };
        }
        return {
          notebookPath: nbPath,
          pin,
          build: entry.latestBuild,
          notice: staleBuildNotice
            ? `[neurodesk] ${staleBuildNotice} and ${tool} ${pin.version} was not found; fell back to "${entry.latestBuild}".\n`
            : `[neurodesk] Pinned ${tool} ${pin.version} is unavailable on CVMFS; fell back to "${entry.latestBuild}".\n`,
        };
      }
      throw new Error(`Pinned container tool "${tool}" has no arm64 build on CVMFS. ${PIN_HINT}`);
    }
    const resolved = await resolveToolOrHint(tool);
    return {
      notebookPath: nbPath,
      pin,
      build: resolved,
      notice: `[neurodesk] Could not verify version "${pin.version}" for ${tool} (${catalogErr ?? "catalog unavailable"}); using "${resolved}".\n`,
    };
  }

  const resolved = await resolveToolOrHint(tool);
  return {
    notebookPath: nbPath,
    pin,
    build: resolved,
    notice: staleBuildNotice
      ? `[neurodesk] ${staleBuildNotice}; fell back to "${resolved}".\n`
      : undefined,
  };
}

/** Writes or clears `metadata.neurodesk` in a notebook (live model + saved `.ipynb`). */
export async function writeNotebookPin(
  nbPath: string,
  pin: NeurodeskPinMetadata | undefined,
): Promise<void> {
  const norm = normalizeNotebookPath(nbPath);
  if (!norm || !norm.toLowerCase().endsWith(".ipynb")) {
    throw new Error("Container pinning requires a .ipynb notebook path.");
  }

  const sanitized = pin ? sanitizePinMetadata(pin) : undefined;
  const openWidget = findOpenNotebookWidget(norm);
  const model = openWidget?.context?.model;

  if (model && (typeof model.setMetadata === "function" || typeof model.sharedModel?.setMetadata === "function")) {
    if (sanitized) {
      if (typeof model.setMetadata === "function") {
        model.setMetadata("neurodesk", sanitized);
      } else {
        model.sharedModel!.setMetadata!("neurodesk", sanitized);
      }
    } else {
      if (typeof model.deleteMetadata === "function") {
        model.deleteMetadata("neurodesk");
      } else {
        model.sharedModel?.deleteMetadata?.("neurodesk");
      }
    }
    if (typeof openWidget?.context?.save === "function") {
      await openWidget.context.save();
    }
  } else {
    const bridge = getBridge();
    const bytes = await bridge.read(norm);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const metadata = (
      parsed.metadata && typeof parsed.metadata === "object" && !Array.isArray(parsed.metadata)
        ? { ...(parsed.metadata as Record<string, unknown>) }
        : {}
    );
    if (sanitized) {
      metadata.neurodesk = sanitized;
    } else {
      delete metadata.neurodesk;
    }
    parsed.metadata = metadata;
    const encoded = new TextEncoder().encode(`${JSON.stringify(parsed, null, 1)}\n`);
    await bridge.write(norm, encoded);
  }

  // Notify kernel manager so bound builds for this notebook clear before next restart/run.
  syncSessions();
  const affectedKernels: string[] = [];
  for (const [kid, path] of kernelToNotebookPath.entries()) {
    if (path === norm) affectedKernels.push(kid);
  }
  for (const listener of pinChangeListeners) {
    try {
      listener(norm, affectedKernels);
    } catch {}
  }
}

function getActiveNotebookInfo(): { path: string; widget?: DocumentWidgetLike } | undefined {
  const current = activeApp?.shell.currentWidget as unknown as DocumentWidgetLike | null;
  const currentPath = current?.context?.path ? normalizeNotebookPath(current.context.path) : "";
  if (currentPath.toLowerCase().endsWith(".ipynb")) {
    return { path: currentPath, widget: current ?? undefined };
  }
  if (activeApp) {
    for (const w of activeApp.shell.widgets("main")) {
      const doc = w as unknown as DocumentWidgetLike;
      const p = doc.context?.path ? normalizeNotebookPath(doc.context.path) : "";
      if (p.toLowerCase().endsWith(".ipynb")) {
        return { path: p, widget: doc };
      }
    }
  }
  return undefined;
}

class PinNotebookDialogBody extends Widget {
  readonly pathInput: HTMLInputElement;
  readonly toolInput: HTMLInputElement;
  readonly versionInput: HTMLInputElement;
  readonly buildInput: HTMLInputElement;

  constructor(initialPath: string, currentPin: NeurodeskPinMetadata | undefined, defaultContainer: string) {
    super();
    this.node.style.cssText = "display:flex;flex-direction:column;gap:8px;min-width:340px;font-size:12px;";

    const intro = document.createElement("div");
    intro.style.color = "var(--jp-ui-font-color2)";
    intro.textContent =
      "Stores metadata.neurodesk inside the .ipynb so Neurodesk Container kernels launch the pinned build automatically. Saving a pin also saves the open notebook.";
    this.node.append(intro);

    const inputCss =
      "width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

    const addField = (label: string, value: string, placeholder: string): HTMLInputElement => {
      const wrap = document.createElement("label");
      wrap.style.cssText = "display:flex;flex-direction:column;gap:3px;";
      const span = document.createElement("span");
      span.style.fontWeight = "600";
      span.textContent = label;
      const input = document.createElement("input");
      input.type = "text";
      input.value = value;
      input.placeholder = placeholder;
      input.style.cssText = inputCss;
      wrap.append(span, input);
      this.node.append(wrap);
      return input;
    };

    // When editing an existing pin, preserve its exact fields (including empty ones)
    // so saving never silently replaces a tool/version pin with the global container selection.
    const defaultTool = currentPin
      ? (currentPin.tool ?? "")
      : (!defaultContainer.includes("_") ? defaultContainer : inferToolFromBuildId(defaultContainer) ?? "");
    const defaultBuild = currentPin
      ? (currentPin.build ?? "")
      : (defaultContainer.includes("_") ? defaultContainer : "");

    this.pathInput = addField("Notebook path (in /data)", initialPath, "analysis.ipynb");
    this.toolInput = addField("Container tool name", defaultTool, "e.g. fsl, niimath, ants");
    this.versionInput = addField("Version (optional)", currentPin?.version ?? "", "e.g. 6.0.7.16");
    this.buildInput = addField("Exact CVMFS build ID (optional)", defaultBuild, "e.g. fsl_6.0.7.16_20250101");
  }
}

export const neurodeskPinningPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:pinning",
  description: "Tracks notebook metadata.neurodesk container pins and adds Pin Container command.",
  autoStart: true,
  optional: [ICommandPalette],
  activate: (app: JupyterFrontEnd, palette: ICommandPalette | null) => {
    activeApp = app;
    sessionManager = app.serviceManager.sessions as unknown as SessionManagerLike;
    sessionManager.runningChanged.connect(syncSessions);
    syncSessions();

    app.commands.addCommand(CMD_PIN_NOTEBOOK_CONTAINER, {
      label: "Pin Container to Active Notebook…",
      caption: "Save metadata.neurodesk in the active .ipynb so its kernel always boots the pinned container",
      execute: async (args) => {
        const argPath = typeof args.path === "string" ? args.path.trim() : "";
        const argTool = typeof args.tool === "string" ? args.tool.trim() : "";
        const argVersion = typeof args.version === "string" ? args.version.trim() : "";
        const argBuild = typeof args.build === "string" ? args.build.trim() : "";
        const argClear = args.clear === true;

        // Programmatic invocation (e.g. smoke tests or scripts)
        if (argPath && (argClear || argTool || argBuild || argVersion)) {
          const pin = argClear ? undefined : sanitizePinMetadata({ tool: argTool, version: argVersion, build: argBuild });
          await writeNotebookPin(argPath, pin);
          return { path: normalizeNotebookPath(argPath), pin: pin ?? null };
        }

        const active = getActiveNotebookInfo();
        const initialPath = argPath || active?.path || "";
        const currentPin = initialPath ? await readNotebookPin(initialPath) : undefined;
        const body = new PinNotebookDialogBody(initialPath, currentPin, getBridge().selectedContainer());

        const buttons = [
          Dialog.cancelButton(),
          ...(currentPin ? [Dialog.warnButton({ label: "Unpin" })] : []),
          Dialog.okButton({ label: "Pin Container" }),
        ];

        const result = await showDialog({
          title: "Pin Neurodesk Container to Notebook",
          body,
          buttons,
        });
        if (!result.button.accept) return;

        const targetPath = normalizeNotebookPath(body.pathInput.value.trim());
        if (!targetPath) {
          void showErrorMessage("Pin Container Failed", "Enter a .ipynb notebook path in /data.");
          return;
        }

        const isUnpin = result.button.label === "Unpin";
        const newPin = isUnpin
          ? undefined
          : sanitizePinMetadata({
              tool: body.toolInput.value,
              version: body.versionInput.value,
              build: body.buildInput.value,
            });
        if (!isUnpin && !newPin) {
          void showErrorMessage("Pin Container Failed", "Specify at least a container tool name or exact build ID.");
          return;
        }

        try {
          await writeNotebookPin(targetPath, newPin);
          const widget = findOpenNotebookWidget(targetPath);
          if (widget?.sessionContext?.session?.kernel) {
            const restart = await showDialog({
              title: isUnpin ? "Container Pin Removed" : "Container Pinned",
              body: isUnpin
                ? `Removed metadata.neurodesk from ${targetPath}. Restart the notebook kernel now to use the default container?`
                : `Pinned ${newPin?.build ?? newPin?.tool} to ${targetPath}. Restart the notebook kernel now so it boots the pinned container?`,
              buttons: [Dialog.cancelButton({ label: "Later" }), Dialog.okButton({ label: "Restart Kernel" })],
            });
            if (restart.button.accept) {
              await widget.sessionContext.restartKernel?.();
            }
          }
        } catch (err) {
          void showErrorMessage("Pin Container Failed", errorMessage(err));
        }
      },
    });

    if (palette) {
      palette.addItem({ command: CMD_PIN_NOTEBOOK_CONTAINER, category: "Neurodesk" });
    }
  },
};
