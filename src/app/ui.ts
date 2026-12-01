/** In-page replacements for the browser's alert() and confirm(). */

let toasts: HTMLElement | undefined;

/** A short message in the corner that fades on its own. */
export function toast(message: string, kind: "error" | "info" = "error", action?: { label: string; run: () => void }): void {
  if (!toasts) {
    toasts = document.createElement("div");
    toasts.className = "toasts";
    toasts.setAttribute("aria-live", "polite");
    document.body.append(toasts);
  }
  const item = document.createElement("div");
  item.className = `toast ${kind}`;
  item.textContent = message;
  item.addEventListener("click", () => item.remove());
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => action.run());
    item.append(button);
  }
  toasts.append(item);
  setTimeout(() => item.remove(), action ? 15000 : kind === "error" ? 8000 : 4000);
}

export interface ConfirmOptions {
  confirm?: string;
  cancel?: string;
  danger?: boolean;
}

/** Asks a yes/no question in a small dialog. Enter confirms, Escape cancels. */
export function ask(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "ask";
    const text = document.createElement("p");
    text.textContent = message;
    const buttons = document.createElement("div");
    buttons.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = options.cancel ?? "Cancel";
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = options.danger ? "danger" : "primary";
    ok.textContent = options.confirm ?? "OK";
    buttons.append(cancel, ok);
    dialog.append(text, buttons);
    document.body.append(dialog);
    const finish = (answer: boolean) => {
      dialog.close();
      dialog.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish(true));
    cancel.addEventListener("click", () => finish(false));
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(false); });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) finish(false); });
    dialog.showModal();
    ok.focus();
  });
}
