import { createInstance, type IEditorGroup } from "@codingame/monaco-vscode-api";
import type { IDisposable } from "@codingame/monaco-vscode-api/vscode/vs/base/common/lifecycle";
import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  registerEditor, registerEditorPane, RegisteredEditorPriority, SimpleEditorInput, SimpleEditorPane, type EditorInput,
} from "@codingame/monaco-vscode-workbench-service-override";
import * as vscode from "vscode";
import { viewFor } from "../app/viewers.ts";

const EDITOR = "neurodesk.niivue";

/** Every file name NiiVue opens: volumes and meshes (see NIIVUE in viewers.ts). */
const PATTERNS = [
  "nii", "nii.gz", "mgz", "mgh", "nrrd", "nhdr", "mha", "mhd", "head", "mif", "mif.gz",
  "gii", "obj", "stl", "vtk", "mz3", "ply", "pial", "white", "inflated", "sphere", "smoothwm", "trk", "tck", "trx",
].map((extension) => `*.${extension}`);

class NiivueInput extends SimpleEditorInput {
  constructor(resource: URI) {
    super(resource);
    this.setName(resource.path.split("/").pop()!);
    this.setDescription(resource.path);
  }

  get typeId(): string {
    return EDITOR;
  }
}

/** Shows an image or mesh with NiiVue, as the default editor for its file types. */
class NiivuePane extends SimpleEditorPane {
  constructor(group: IEditorGroup) {
    super(EDITOR, group);
  }

  initialize(): HTMLElement {
    const element = document.createElement("div");
    element.style.cssText = "width:100%;height:100%;background:#141518";
    return element;
  }

  async renderInput(input: EditorInput): Promise<IDisposable> {
    const resource = input.resource!;
    const name = resource.path.split("/").pop()!;
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.from(resource));
    const view = viewFor(name, bytes);
    view.element.style.cssText = "width:100%;height:100%;position:relative";
    view.element.querySelector("canvas")?.setAttribute("style", "width:100%;height:100%;display:block");
    this.container.replaceChildren(view.element);
    view.shown?.();
    // NiiVue sizes its canvas from the element, so tell it when the pane changes size.
    const resized = new ResizeObserver(() => view.shown?.());
    resized.observe(this.container);
    return {
      dispose: () => {
        resized.disconnect();
        view.dispose?.();
        view.element.remove();
      },
    };
  }
}

export function registerNiivueEditor(): void {
  registerEditorPane(EDITOR, "NiiVue", NiivuePane, [NiivueInput]);
  for (const pattern of PATTERNS) {
    registerEditor(pattern, {
      id: EDITOR,
      label: "NiiVue",
      priority: { editor: RegisteredEditorPriority.default, diff: RegisteredEditorPriority.option, merge: RegisteredEditorPriority.option },
    }, { singlePerResource: true }, {
      createEditorInput: async ({ resource }) => ({ editor: await createInstance(NiivueInput, resource) }),
    });
  }
}
