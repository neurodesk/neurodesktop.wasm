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
  const timer = setTimeout(() => item.remove(), action ? 15000 : kind === "error" ? 8000 : 4000);
  (timer as unknown as { unref?: () => void }).unref?.();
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

export interface PickOption<T> {
  label: string;
  meta?: string;
  detail?: string;
  value: T;
  preferred?: boolean;
}

export interface PickDialogOptions<T> {
  title: string;
  subtitle?: string;
  options: readonly PickOption<T>[];
  cancel?: string;
  testId?: string;
}

/**
 * Keyboard-accessible option picker modal. Arrow keys move selection, Enter or click
 * confirms, Escape / Cancel / backdrop click resolves `undefined`.
 */
export function pick<T>(config: PickDialogOptions<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "ask pick";
    if (config.testId) dialog.dataset.testid = config.testId;

    const heading = document.createElement("p");
    heading.className = "pick-title";
    heading.textContent = config.title;
    dialog.append(heading);

    if (config.subtitle) {
      const sub = document.createElement("p");
      sub.className = "pick-subtitle muted";
      sub.textContent = config.subtitle;
      dialog.append(sub);
    }

    const list = document.createElement("div");
    list.className = "pick-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", config.title);

    let finished = false;
    const finish = (value: T | undefined) => {
      if (finished) return;
      finished = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };

    const buttons: HTMLButtonElement[] = [];
    let selectedIndex = Math.max(
      0,
      config.options.findIndex((o) => o.preferred),
    );

    const setActive = (index: number) => {
      if (!buttons.length) return;
      selectedIndex = ((index % buttons.length) + buttons.length) % buttons.length;
      buttons.forEach((btn, i) => {
        const active = i === selectedIndex;
        btn.setAttribute("aria-selected", String(active));
        btn.dataset.selected = String(active);
      });
      buttons[selectedIndex]?.focus();
    };

    config.options.forEach((opt, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pick-item";
      btn.setAttribute("role", "option");
      const top = document.createElement("span");
      top.className = "pick-item-top";
      const lbl = document.createElement("strong");
      lbl.textContent = opt.label;
      top.append(lbl);
      if (opt.meta) {
        const meta = document.createElement("span");
        meta.className = "muted";
        meta.textContent = opt.meta;
        top.append(meta);
      }
      btn.append(top);
      if (opt.detail) {
        const detail = document.createElement("code");
        detail.className = "pick-item-detail muted";
        detail.textContent = opt.detail;
        btn.append(detail);
      }
      btn.addEventListener("click", () => finish(opt.value));
      btn.addEventListener("focus", () => {
        selectedIndex = idx;
        buttons.forEach((b, i) => {
          const active = i === idx;
          b.setAttribute("aria-selected", String(active));
          b.dataset.selected = String(active);
        });
      });
      buttons.push(btn);
      list.append(btn);
    });

    list.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive(selectedIndex + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive(selectedIndex - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        setActive(0);
      } else if (event.key === "End") {
        event.preventDefault();
        setActive(buttons.length - 1);
      }
    });

    const footer = document.createElement("div");
    footer.className = "ask-buttons";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = config.cancel ?? "Cancel";
    cancel.addEventListener("click", () => finish(undefined));
    footer.append(cancel);

    dialog.append(list, footer);
    document.body.append(dialog);
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(undefined);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(undefined);
    });
    dialog.showModal();
    if (buttons.length) {
      setActive(selectedIndex);
    } else {
      cancel.focus();
    }
  });
}
