/**
 * Minimal deterministic DOM shim for unit-testing UI controllers (`desktop-shell`,
 * `ShellController`, `ToolPanelController`, `storage-panel`) directly in Node without
 * adding external DOM packages.
 */

type ListenerEntry = { fn: (ev: unknown) => void; capture: boolean; once: boolean };

export class MiniElement {
  readonly tagName: string;
  id = "";
  className = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  title = "";
  type = "";
  value = "";
  private _textContent = "";
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: MiniElement[] = [];
  parentElement: MiniElement | null = null;
  private readonly listeners = new Map<string, ListenerEntry[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    this._textContent = val ?? "";
    this.children.length = 0;
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...names: string[]) => {
        const set = new Set(tokens());
        for (const n of names) set.add(n);
        this.className = [...set].join(" ");
      },
      remove: (...names: string[]) => {
        const set = new Set(tokens());
        for (const n of names) set.delete(n);
        this.className = [...set].join(" ");
      },
      toggle: (name: string, force?: boolean) => {
        const set = new Set(tokens());
        const present = set.has(name);
        const next = force !== undefined ? force : !present;
        if (next) set.add(name);
        else set.delete(name);
        this.className = [...set].join(" ");
        return next;
      },
      contains: (name: string) => tokens().includes(name),
    };
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
    if (name === "class") this.className = String(value);
    if (name === "title") this.title = String(value);
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = String(value);
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  append(...nodes: Array<MiniElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this._textContent += node;
      } else if (node) {
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }

  appendChild(node: MiniElement): MiniElement {
    this.append(node);
    return node;
  }

  add(option: MiniElement): void {
    this.append(option);
  }

  replaceChildren(...nodes: Array<MiniElement | string>): void {
    this._textContent = "";
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const child of this.children) {
      if (child.contains(other)) return true;
    }
    return false;
  }

  addEventListener(
    type: string,
    fn: (ev: unknown) => void,
    options?: boolean | { capture?: boolean; once?: boolean },
  ): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const once = typeof options === "object" && Boolean(options?.once);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture, once });
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void, options?: boolean | { capture?: boolean }): void {
    const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((e) => e.fn === fn && e.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatch(type: string, extra: Record<string, unknown> = {}): void {
    let stopped = false;
    let immediateStopped = false;
    let defaultPrevented = false;
    const event = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() {
        defaultPrevented = true;
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
      stopPropagation() {
        stopped = true;
      },
      stopImmediatePropagation() {
        stopped = true;
        immediateStopped = true;
      },
      ...extra,
    };
    const list = [...(this.listeners.get(type) ?? [])];
    const invoke = (entry: ListenerEntry) => {
      if (entry.once) this.removeEventListener(type, entry.fn, entry.capture);
      entry.fn(event);
    };
    // Run capture listeners first, then bubble/target listeners.
    for (const entry of list.filter((e) => e.capture)) {
      if (immediateStopped) break;
      invoke(entry);
    }
    if (!immediateStopped && !stopped) {
      for (const entry of list.filter((e) => !e.capture)) {
        if (immediateStopped) break;
        invoke(entry);
      }
    }
  }

  click(): void {
    if (this.disabled) return;
    this.dispatch("click");
  }

  showModal(): void {
    this.open = true;
    this.hidden = false;
  }

  close(): void {
    this.open = false;
  }

  focus(): void {}

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const parts = selector.trim().split(/\s+/);
    const matchesSimple = (el: MiniElement, sel: string): boolean => {
      if (sel.startsWith("#")) return el.id === sel.slice(1);
      if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
      const attrMatch = /^\[([^=\]]+)(?:=["']?([^"'\]]+)["']?)?\]$/.exec(sel);
      if (attrMatch) {
        const val = el.getAttribute(attrMatch[1]!);
        return attrMatch[2] !== undefined ? val === attrMatch[2] : val !== null;
      }
      return el.tagName.toLowerCase() === sel.toLowerCase();
    };
    const walk = (root: MiniElement, idx: number, out: MiniElement[]) => {
      for (const child of root.children) {
        if (matchesSimple(child, parts[idx]!)) {
          if (idx === parts.length - 1) out.push(child);
          else walk(child, idx + 1, out);
        }
        walk(child, idx, out);
      }
    };
    const results: MiniElement[] = [];
    walk(this, 0, results);
    return results;
  }
}

export interface MiniDomFixture {
  document: Record<string, unknown>;
  root: MiniElement;
  byId: Map<string, MiniElement>;
  register: (tag: string, id: string, init?: (el: MiniElement) => void) => MiniElement;
  restore: () => void;
}

export function installMiniDom(): MiniDomFixture {
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevOption = Object.getOwnPropertyDescriptor(globalThis, "Option");
  const prevHistory = Object.getOwnPropertyDescriptor(globalThis, "history");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

  const root = new MiniElement("body");
  const byId = new Map<string, MiniElement>();
  const docListeners = new Map<string, ListenerEntry[]>();

  const register = (tag: string, id: string, init?: (el: MiniElement) => void): MiniElement => {
    const el = new MiniElement(tag);
    el.id = id;
    init?.(el);
    byId.set(id, el);
    root.append(el);
    return el;
  };

  const doc = {
    body: root,
    documentElement: root,
    visibilityState: "visible",
    createElement(tag: string) {
      return new MiniElement(tag);
    },
    querySelector(selector: string): MiniElement | null {
      const trimmed = selector.trim();
      if (trimmed.startsWith("#") && !trimmed.includes(" ")) {
        return byId.get(trimmed.slice(1)) ?? root.querySelector(trimmed);
      }
      return root.querySelector(trimmed);
    },
    querySelectorAll(selector: string): MiniElement[] {
      return root.querySelectorAll(selector);
    },
    addEventListener(type: string, fn: (ev: unknown) => void, options?: boolean | { capture?: boolean; once?: boolean }) {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      const once = typeof options === "object" && Boolean(options?.once);
      const list = docListeners.get(type) ?? [];
      list.push({ fn, capture, once });
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void, options?: boolean | { capture?: boolean }) {
      const capture = typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.findIndex((e) => e.fn === fn && e.capture === capture);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  class FakeOption extends MiniElement {
    constructor(text = "", value = text) {
      super("option");
      this.textContent = text;
      this.value = value;
    }
  }

  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: doc });
  Object.defineProperty(globalThis, "Option", { configurable: true, writable: true, value: FakeOption });
  Object.defineProperty(globalThis, "history", {
    configurable: true,
    writable: true,
    value: { replaceState() {} },
  });
  if (typeof globalThis.window === "undefined") {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: globalThis,
    });
  }

  const restore = () => {
    const restoreProp = (key: string, desc: PropertyDescriptor | undefined) => {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    };
    restoreProp("document", prevDoc);
    restoreProp("Option", prevOption);
    restoreProp("history", prevHistory);
    restoreProp("window", prevWindow);
  };

  return { document: doc, root, byId, register, restore };
}
