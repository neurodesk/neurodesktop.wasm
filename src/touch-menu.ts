import type { Fs, KernelHandle } from "unkernel/web";
import { launchDesktopEntry } from "./applications.ts";
import menuReader from "./touch-menu.py?raw";

interface Item { label: string; icon: string; folder?: string; entry?: string; run?: boolean; children?: Item[] }
interface Level { label: string; top: number; items: Item[]; selected?: number }

export async function setupTouchMenu(vm: KernelHandle, signal: AbortSignal) {
  const dialog = document.querySelector<HTMLDialogElement>("#touch-menu")!;
  const list = dialog.querySelector<HTMLElement>("nav")!;
  const title = dialog.querySelector<HTMLElement>("h2")!;
  const back = dialog.querySelector<HTMLButtonElement>("#touch-menu-back")!;
  const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
  const env = { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority", XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "C.UTF-8" };
  const stack: Level[] = [];
  const search = dialog.querySelector<HTMLInputElement>("#touch-menu-search")!;
  const arch = dialog.querySelector<HTMLSelectElement>("#touch-menu-arch")!;
  let icons: Record<string, string> = {};
  let revision = "";
  let root: Item[] = [];
  let results: { item: Item; terms: string; architecture: string }[] = [];
  let generation = 0;

  function indexMenu(items: Item[]) {
    const entries = new Map<string, { item: Item; terms: Set<string>; architecture: string }>();
    function visit(rows: Item[], parents: string[]) {
      for (const item of rows) {
        if (item.children) { visit(item.children, [...parents, item.label]); continue; }
        const id = item.entry ?? item.label;
        if (!entries.has(id)) {
          const native = item.entry?.includes("/neurodesk-arm64/applications/");
          const architecture = native ? (id.split("/").pop()!.startsWith("x86-") ? "x86_64" : "arm64") : "";
          entries.set(id, { item, terms: new Set([item.label, architecture]), architecture });
        }
        for (const parent of parents) entries.get(id)!.terms.add(parent);
      }
    }
    visit(items, []);
    return Array.from(entries.values(), ({ item, terms, architecture }) =>
      ({ item, terms: Array.from(terms).join(" ").toLowerCase(), architecture }))
      .sort((a, b) => a.item.label.localeCompare(b.item.label, undefined, { numeric: true }));
  }

  function message(text: string) { status.textContent = text; status.hidden = !text; }
  function render(resetFocus = false) {
    if (!stack.length) return;
    const level = stack[stack.length - 1];
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const filtering = !!(terms.length || arch.value);
    const items = filtering ? results.filter(row => (!arch.value || arch.value === row.architecture)
      && terms.every(term => row.terms.includes(term))).map(row => row.item) : level.items;
    title.textContent = filtering ? "Search results" : level.label;
    back.hidden = !filtering && stack.length === 1;
    list.replaceChildren();
    message(items.length ? "" : filtering ? "No matching applications." : "This folder is empty.");
    function append(start: number) {
      const end = filtering ? Math.min(items.length, start + 60) : items.length;
      for (let index = start; index < end; index++) {
        const item = items[index];
        const row = document.createElement("button");
        row.type = "button";
        const icon = icons[item.icon];
        if (icon) {
          const image = document.createElement("img");
          image.alt = "";
          image.loading = "lazy";
          image.src = icon;
          row.append(image);
        }
        row.append(document.createTextNode(item.label));
        if (item.folder) row.dataset.folder = item.folder;
        row.addEventListener("click", async () => {
          if (item.children) {
            level.top = list.scrollTop;
            level.selected = index;
            stack.push({ label: item.label, items: item.children, top: 0 });
            render(true);
            return;
          }
          row.disabled = true;
          try {
            if (item.entry) await launchDesktopEntry(vm, item.entry);
            else if (item.run) {
              const result = await vm.exec("/usr/bin/lxpanelctl", ["run"], { user: "user", env, signal });
              if (result.exitCode) throw Error(result.stderr);
            }
            if (stack.at(-1) === level) dialog.close();
          } catch (error) { if (stack.at(-1) === level) message(String(error)); }
          finally { row.disabled = false; }
        });
        list.append(row);
      }
      if (end < items.length) {
        const more = document.createElement("button");
        more.textContent = "Show more results";
        more.onclick = () => {
          more.remove();
          append(end);
          (list.children[end] as HTMLElement).focus({ preventScroll: true });
        };
        list.append(more);
      }
    }
    append(0);
    list.scrollTop = filtering ? 0 : level.top;
    if (resetFocus) {
      const selected = !filtering && level.selected !== undefined && list.children[level.selected];
      (selected instanceof HTMLElement ? selected : title).focus({ preventScroll: true });
    }
  }
  function viewport() {
    const view = window.visualViewport;
    if (!dialog.open || !view || view.scale !== 1) return;
    dialog.style.setProperty("--menu-height", view.height + "px");
    dialog.style.setProperty("--menu-covered", Math.max(0, window.innerHeight - view.height - view.offsetTop) + "px");
  }
  async function populate() {
    const request = ++generation;
    try {
      const result = await vm.exec("/usr/bin/python3", ["-", revision], { user: "user", env, input: menuReader, signal, timeout: 30_000 });
      if (!dialog.open || request !== generation) return;
      if (result.exitCode) throw Error(result.stderr);
      const data = JSON.parse(result.stdout);
      if (data.revision !== revision) {
        root = data.entries;
        results = indexMenu(root);
        icons = data.icons;
        revision = data.revision;
      }
      stack.push({ label: "Desktop menu", items: root, top: 0 });
      render();
    } catch (error) {
      if (!dialog.open || request !== generation) return;
      message("Could not read the desktop menu.");
      console.error("LXDE menu", error);
      const retry = document.createElement("button");
      retry.textContent = "Retry";
      retry.onclick = () => { retry.disabled = true; void populate(); };
      list.replaceChildren(retry);
    }
  }
  function open() {
    if (dialog.open || signal.aborted) return;
    stack.length = 0;
    search.value = arch.value = "";
    title.textContent = "Desktop menu";
    back.hidden = true;
    list.replaceChildren();
    message("Loading menu…");
    dialog.showModal();
    viewport();
    void populate();
  }
  window.visualViewport?.addEventListener("resize", viewport, { signal });
  window.visualViewport?.addEventListener("scroll", viewport, { signal });
  list.addEventListener("scroll", () => {
    const level = stack.at(-1);
    if (level && !search.value.trim() && !arch.value) level.top = list.scrollTop;
  }, { signal });
  search.addEventListener("input", () => render(), { signal });
  arch.addEventListener("change", () => render(), { signal });
  back.addEventListener("click", () => {
    if (search.value.trim() || arch.value) search.value = arch.value = "";
    else if (stack.length > 1) stack.pop();
    render(true);
  }, { signal });
  dialog.querySelector("#touch-menu-close")!.addEventListener("click", () => dialog.close(), { signal });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
  }, { signal });
  // The panel starts a desktop entry that reads this file. Looking it up
  // while drawing icons must never activate the menu.
  const missing = () => Object.assign(Error("Missing menu control"), { code: "ENOENT" });
  await vm.mount("/run/neurodesk-touch", {
    getattr: async path => {
      if (path === "/") return { type: "dir", mode: 0o555 };
      if (path === "/menu") return { type: "file", mode: 0o444, size: 1 };
      throw missing();
    },
    readdir: async () => [{ type: "file", name: "menu" }],
    open: async path => {
      if (path !== "/menu") throw missing();
      open();
      return { read: async (offset, length) => offset === 0 && length ? Uint8Array.of(10) : new Uint8Array() };
    },
  } satisfies Fs, { readOnly: true });
  return open;
}
