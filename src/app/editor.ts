import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";

export interface MountedCodeEditor {
  measure(): void;
  focus(): void;
  save(): void;
  destroy(): void;
}

export function mountCodeEditor(
  element: HTMLElement,
  name: string,
  bytes: Uint8Array,
  save: (bytes: Uint8Array) => void,
  changed: (dirty: boolean) => void,
): MountedCodeEditor {
  const language = new Compartment();
  let saved = "";
  let destroyed = false;

  const doSave = () => {
    if (destroyed) return false;
    saved = view.state.doc.toString();
    save(new TextEncoder().encode(saved));
    changed(false);
    return true;
  };

  element.replaceChildren();
  const view = new EditorView({
    parent: element,
    state: EditorState.create({
      doc: new TextDecoder().decode(bytes),
      extensions: [
        basicSetup,
        oneDark,
        Prec.highest(keymap.of([indentWithTab, { key: "Mod-s", run: doSave, preventDefault: true }])),
        language.of([]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) changed(update.state.doc.toString() !== saved);
        }),
      ],
    }),
  });
  saved = view.state.doc.toString();

  // Shell scripts without an extension are common in containers.
  const description =
    LanguageDescription.matchFilename(languages, name) ??
    (/^#!.*\b(ba|z|da)?sh\b/.test(saved) ? LanguageDescription.matchLanguageName(languages, "shell") : null);
  void description?.load().then((support) => {
    if (!destroyed) view.dispatch({ effects: language.reconfigure(support) });
  });

  return {
    measure: () => { if (!destroyed) view.requestMeasure(); },
    focus: () => { if (!destroyed) view.focus(); },
    save: () => { void doSave(); },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      view.destroy();
    },
  };
}
