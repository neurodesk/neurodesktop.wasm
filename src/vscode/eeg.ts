import { createInstance, type IEditorGroup } from "@codingame/monaco-vscode-api";
import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  registerEditor, registerEditorPane, RegisteredEditorPriority, SimpleEditorInput, SimpleEditorPane, type EditorInput,
} from "@codingame/monaco-vscode-workbench-service-override";
import * as vscode from "vscode";
import type { Workspace } from "../app/files.ts";
import { buildStatefulViewUrl } from "../views.ts";

export const EEG_EDITOR_ID = "neurodesk.eeg";

/** Electrophysiology file formats opened natively in VS Code's EEG preview tab. */
export const EEG_EDITOR_PATTERNS: readonly string[] = [
  "*.edf",
  "*.bdf",
  "*.vhdr",
  "*.fif",
  "*.set",
];

export interface VsCodeEegDeps {
  workspace: Workspace;
  onBeforeNavigate?: () => Promise<boolean>;
}

let activeEegDeps: VsCodeEegDeps | undefined;

class EegInput extends SimpleEditorInput {
  constructor(resource: URI) {
    super(resource);
    this.setName(resource.path.split("/").pop() ?? resource.path);
    this.setDescription(resource.path);
  }

  get typeId(): string {
    return EEG_EDITOR_ID;
  }
}

class EegPane extends SimpleEditorPane {
  private _renderSeq = 0;

  constructor(group: IEditorGroup) {
    super(EEG_EDITOR_ID, group);
  }

  initialize(): HTMLElement {
    const element = document.createElement("div");
    element.className = "nd-vscode-eeg-pane";
    element.setAttribute("data-testid", "vscode-eeg-pane");
    element.style.cssText = "width:100%;height:100%;background:#141518;overflow:hidden;";
    return element;
  }

  async renderInput(
    input: EditorInput,
    _options?: unknown,
    _context?: unknown,
    token?: { isCancellationRequested?: boolean },
  ): Promise<IDisposable> {
    const seq = ++this._renderSeq;
    const isStale = () => seq !== this._renderSeq || Boolean(token?.isCancellationRequested);
    const noop: IDisposable = { dispose: () => {} };

    const resource = input.resource!;
    const name = resource.path.split("/").pop() ?? "recording.edf";
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.from(resource));
    if (isStale()) return noop;

    const parentDir = resource.path.includes("/")
      ? resource.path.slice(0, resource.path.lastIndexOf("/"))
      : "";
    const readSibling = async (siblingName: string): Promise<Uint8Array | undefined> => {
      if (isStale()) return undefined;
      const cleanSibling = siblingName.replace(/\\/g, "/").split("/").pop();
      if (!cleanSibling) return undefined;
      const siblingPath = parentDir ? `${parentDir}/${cleanSibling}` : `/${cleanSibling}`;
      try {
        return await vscode.workspace.fs.readFile(vscode.Uri.file(siblingPath));
      } catch {
        return undefined;
      }
    };

    const { parseEegPreviewFile, mountEegPreviewWidget } = await import("./eeg-preview.ts");
    if (isStale()) return noop;
    const parsed = await parseEegPreviewFile(name, bytes, readSibling);
    if (isStale()) return noop;

    const relDataPath = resource.path.startsWith("/data/")
      ? resource.path.slice("/data/".length)
      : undefined;

    const handle = mountEegPreviewWidget(this.container, parsed, {
      onOpenInJupyter: relDataPath
        ? () => {
            void (async () => {
              if (activeEegDeps?.onBeforeNavigate) {
                const ok = await activeEegDeps.onBeforeNavigate();
                if (!ok) return;
              }
              location.href = buildStatefulViewUrl("jupyter", new URL("./jupyter.html", location.href), { file: relDataPath });
            })();
          }
        : undefined,
    });

    return {
      dispose: () => {
        if (seq === this._renderSeq) this._renderSeq++;
        handle.dispose();
      },
    };
  }
}

export function registerEegEditor(deps: VsCodeEegDeps): void {
  activeEegDeps = deps;
  registerEditorPane(EEG_EDITOR_ID, "EEG Viewer", EegPane, [EegInput]);
  for (const pattern of EEG_EDITOR_PATTERNS) {
    registerEditor(pattern, {
      id: EEG_EDITOR_ID,
      label: "EEG Viewer",
      priority: { editor: RegisteredEditorPriority.default, diff: RegisteredEditorPriority.option, merge: RegisteredEditorPriority.option },
    }, { singlePerResource: true }, {
      createEditorInput: async ({ resource }) => ({ editor: await createInstance(EegInput, resource) }),
    });
  }
}
