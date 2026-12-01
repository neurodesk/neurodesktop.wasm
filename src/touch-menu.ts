import type { Fs, KernelHandle } from "unkernel/web";
import { launchDesktopEntry } from "./applications.ts";
import menuReader from "./touch-menu.py?raw";

interface Item { label: string; icon: string; folder?: string; entry?: string; run?: boolean }
interface Level { label: string; folder?: string; top: number; items?: Item[]; selected?: number }

export async function setupTouchMenu(vm: KernelHandle, signal: AbortSignal) {
  const dialog = document.querySelector<HTMLDialogElement>("#touch-menu")!;
  const list = dialog.querySelector<HTMLElement>("nav")!;
  const title = dialog.querySelector<HTMLElement>("h2")!;
  const back = dialog.querySelector<HTMLButtonElement>("#touch-menu-back")!;
  const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
  const env = { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority", XDG_RUNTIME_DIR: "/run/user/1000",
    LANG: "C.UTF-8" };
  const stack: Level[] = [];
  const icons = new Map<string, string>();
  function message(text: string) { status.textContent = text; status.hidden = !text; }
  async function show(level: Level) {
    title.textContent = level.label;
    back.hidden = stack.length === 1;
    list.replaceChildren();
    title.focus({ preventScroll: true });
    try {
      if (!level.items) {
        message("Loading menu…");
        const result = await vm.exec("/usr/bin/python3", ["-", ...stack.slice(1).map(row => row.folder!)],
          { user: "user", env, input: menuReader, signal, timeout: 30_000 });
        if (stack.at(-1) !== level || !dialog.open) return;
        if (result.exitCode) throw Error(result.stderr);
        const data: { entries: Item[]; icons: Record<string, string> } = JSON.parse(result.stdout);
        level.items = data.entries;
        for (const [id, uri] of Object.entries(data.icons)) icons.set(id, uri);
      }
      message(level.items.length ? "" : "This folder is empty.");
      for (const [index, item] of level.items.entries()) {
        const row = document.createElement("button");
        row.type = "button";
        const icon = icons.get(item.icon);
        if (icon) {
          const image = document.createElement("img");
          image.alt = "";
          image.src = icon;
          row.append(image);
        }
        row.append(document.createTextNode(item.label));
        if (item.folder) row.dataset.folder = item.folder;
        row.addEventListener("click", async () => {
          if (item.folder) {
            level.top = list.scrollTop;
            level.selected = index;
            const child = { label: item.label, folder: item.folder, top: 0 };
            stack.push(child);
            await show(child);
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
      list.scrollTop = level.top;
      if (level.selected !== undefined) (list.children[level.selected] as HTMLElement)?.focus({ preventScroll: true });
    } catch (error) {
      if (stack.at(-1) !== level) return;
      message("Could not read the desktop menu.");
      console.error("LXDE menu", error);
      const retry = document.createElement("button");
      retry.textContent = "Retry";
      retry.onclick = () => void show(level);
      list.replaceChildren(retry);
    }
  }
  function open() {
    if (dialog.open || signal.aborted) return;
    const root = { label: "Desktop menu", top: 0 };
    stack.splice(0, stack.length, root);
    icons.clear();
    dialog.showModal();
    void show(root);
  }
  back.addEventListener("click", () => { if (stack.length > 1) { stack.pop(); void show(stack.at(-1)!); } }, { signal });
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
