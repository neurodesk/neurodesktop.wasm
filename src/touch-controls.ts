import type { KernelHandle } from "unkernel/web";

// Mobile IMEs commit text (sometimes a whole word) without DOM key codes.
// Send commits to the focused X11 client; keep terminal shortcuts as keys.
export function enableTouchControls(vm: KernelHandle, canvas: HTMLCanvasElement, signal: AbortSignal, log: (message: string) => void, openMenu?: () => void) {
  const menu = document.querySelector<HTMLButtonElement>("#guest-menu")!;
  const keyboard = document.querySelector<HTMLButtonElement>("#guest-keyboard")!;
  const tools = document.querySelector<HTMLElement>("#keyboard-tools")!;
  const field = document.querySelector<HTMLTextAreaElement>("#guest-input")!;
  const ctrl = document.querySelector<HTMLButtonElement>("#guest-ctrl")!;
  const options = { signal };
  const env = { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority", LANG: "C.UTF-8" };
  let pending = Promise.resolve();
  async function run(program: string, args: string[], input?: string) {
    const result = await vm.exec(program, args, { user: "user", env, signal, input });
    if (result.exitCode) throw Error(result.stderr || "Guest input failed");
    return result.stdout;
  }
  function enqueue(action: () => Promise<unknown>) {
    pending = pending.then(async () => { if (!signal.aborted) await action(); })
      .catch(error => { if (!signal.aborted) log(`\nDesktop input: ${error}\n`); });
  }
  const sendKey = (name: string) => run("/usr/bin/xdotool", ["key", "--clearmodifiers", name]);
  const type = (value: string) => run("/usr/bin/xdotool", ["type", "--clearmodifiers", "--delay", "1", "--file", "-"], value);
  // XTEST sends keycodes. If xdotool temporarily binds and immediately clears
  // an unmapped character, a busy X client can see an empty mapping at delivery.
  // Use only unassigned X keycodes and keep their mappings between commits.
  let slots: number[] | undefined;
  const mapped = new Map<number, string>();
  async function typeText(value: string) {
    if (/[^\x00-\x7f]/.test(value) && !slots) {
      const map = await run("/usr/bin/xmodmap", ["-pke"]);
      slots = [...map.matchAll(/^keycode\s+(\d+) = *$/gm)].map(row => Number(row[1])).reverse();
    }
    let batch = "";
    const needed = new Set<string>();
    async function flushBatch() {
      if (!batch) return;
      const occupied = new Set(mapped.values());
      const free = (slots ?? []).filter(code => !needed.has(mapped.get(code) ?? ""));
      const args: string[] = [];
      for (const ch of needed) {
        if (occupied.has(ch)) continue;
        const code = free.shift();
        if (code === undefined) throw Error("No spare X11 keycode for text input");
        args.push("-e", `keycode ${code} = U${ch.codePointAt(0)!.toString(16).padStart(4, "0")}`);
        mapped.set(code, ch);
      }
      if (args.length) {
        try { await run("/usr/bin/xmodmap", args); }
        catch (error) { mapped.clear(); throw error; }
      }
      await type(batch);
      batch = "";
      needed.clear();
    }
    for (const ch of value.replaceAll("\r\n", "\n")) {
      if ("\n\r\t".includes(ch)) {
        await flushBatch();
        await sendKey(ch === "\t" ? "Tab" : "Return");
        continue;
      }
      const unicode = ch.codePointAt(0)! > 127;
      if (batch.length >= 512 || (unicode && !needed.has(ch) && needed.size === slots?.length)) await flushBatch();
      if (unicode) needed.add(ch);
      batch += ch;
    }
    await flushBatch();
  }
  function key(name: string) {
    const chord = ctrl.getAttribute("aria-pressed") === "true" ? "ctrl+" + name : name;
    ctrl.setAttribute("aria-pressed", "false");
    enqueue(() => sendKey(chord));
  }
  function text(value: string) {
    if (value === " ") { key("space"); return; }
    if (ctrl.getAttribute("aria-pressed") === "true" && /^[a-zA-Z0-9]/.test(value)) {
      key(value[0].toLowerCase());
      value = value.slice(1);
    }
    if (value) enqueue(() => typeText(value));
  }

  const sentinel = "\u200b";
  let composing = false;
  function resetField() {
    field.value = sentinel;
    field.setSelectionRange(1, 1);
  }
  function flush(event?: InputEvent) {
    if (composing || tools.hidden) return;
    const value = field.value.replace(/^\u200b/, "");
    if (event?.inputType === "insertText" && (event.data === " " || event.data === "\u00a0") && (!value || value === event.data)) key("space");
    else if (!field.value) key("BackSpace");
    else text(value);
    resetField();
  }

  let keyboardRaised = false;
  let compact = false;
  let hiddenPanel: { id: string; desktop?: string } | undefined;
  async function fitPanel() {
    if (compact && !hiddenPanel) {
      const id = (await run("/bin/sh", ["-c",
        'for id in $(xdotool search --onlyvisible --name "^panel$"); do ' +
        'if xprop -id "$id" _NET_WM_WINDOW_TYPE | grep -qw _NET_WM_WINDOW_TYPE_DOCK; then echo "$id"; break; fi; done'])).trim();
      if (id && compact) {
        const property = await run("/usr/bin/xprop", ["-id", id, "_NET_WM_DESKTOP"]);
        const desktop = property.match(/= (\d+)/)?.[1];
        await run("/usr/bin/xdotool", ["windowunmap", "--sync", id]);
        hiddenPanel = { id, desktop };
      }
    } else if (!compact && hiddenPanel) {
      // Openbox treats a remapped dock as new and otherwise puts it on
      // only the current workspace. Restore its original desktop membership.
      const { id, desktop } = hiddenPanel;
      try {
        if (desktop) await run("/usr/bin/xprop", ["-id", id, "-f", "_NET_WM_DESKTOP", "32c", "-set", "_NET_WM_DESKTOP", desktop]);
      } finally {
        await run("/usr/bin/xdotool", ["windowmap", "--sync", id]);
      }
      hiddenPanel = undefined;
    }
  }
  function fitViewport() {
    const height = window.visualViewport?.height;
    const covered = window.innerHeight - (height ?? window.innerHeight);
    document.body.toggleAttribute("data-soft-keyboard", !tools.hidden && covered > 100);
    const nextCompact = !tools.hidden && !!height && height < 480;
    if (compact !== nextCompact) {
      compact = nextCompact;
      document.body.toggleAttribute("data-compact-keyboard", compact);
      enqueue(fitPanel);
    }
    if (!tools.hidden && height) {
      if (keyboardRaised && covered < 60 && window.visualViewport?.scale === 1) {
        close();
        canvas.focus({ preventScroll: true });
        return;
      }
      if (covered > 100) keyboardRaised = true;
      document.body.style.setProperty("--desktop-viewport", height + "px");
    }
    else document.body.style.removeProperty("--desktop-viewport");
  }
  function close() {
    keyboardRaised = false;
    tools.hidden = true;
    keyboard.setAttribute("aria-expanded", "false");
    ctrl.setAttribute("aria-pressed", "false");
    composing = false;
    fitViewport();
  }
  keyboard.disabled = menu.disabled = false;
  keyboard.addEventListener("click", () => {
    if (!tools.hidden) { close(); canvas.focus(); return; }
    tools.hidden = false;
    keyboard.setAttribute("aria-expanded", "true");
    resetField();
    // iOS requires synchronous focus during the user's tap.
    field.focus({ preventScroll: true });
    fitViewport();
  }, options);
  menu.addEventListener("click", () => {
    close();
    canvas.focus();
    if (openMenu) openMenu();
    else enqueue(() => run("/usr/bin/lxpanelctl", ["menu"]));
  }, options);
  window.visualViewport?.addEventListener("resize", fitViewport, options);
  field.addEventListener("compositionstart", () => { composing = true; }, options);
  field.addEventListener("compositionend", () => {
    composing = false;
    // Some keyboards send the final input event after compositionend.
    setTimeout(() => { if (field.value !== sentinel) flush(); }, 0);
  }, options);
  field.addEventListener("input", event => { if (!(event as InputEvent).isComposing) flush(event as InputEvent); }, options);
  field.addEventListener("beforeinput", event => {
    if (event.isComposing || composing || !event.cancelable) return;
    // Handle a soft-keyboard space at commit time. WebKit can represent it
    // as a nonbreaking space; a shell needs an ordinary X11 space key.
    if (event.inputType === "insertText" && (event.data === " " || event.data === "\u00a0")) {
      event.preventDefault();
      key("space");
      return;
    }
    const name = ({ deleteContentBackward: "BackSpace", deleteContentForward: "Delete",
      insertLineBreak: "Return", insertParagraph: "Return" } as Record<string, string>)[event.inputType];
    if (name) { event.preventDefault(); key(name); }
  }, options);
  const special: Record<string, string> = { " ": "space", Spacebar: "space", Enter: "Return", Backspace: "BackSpace", Tab: "Tab", Escape: "Escape",
    ArrowLeft: "Left", ArrowDown: "Down", ArrowUp: "Up", ArrowRight: "Right", Home: "Home", End: "End", Delete: "Delete" };
  field.addEventListener("keydown", event => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    const name = special[event.key];
    if (name || (event.ctrlKey && /^[a-z0-9]$/i.test(event.key))) {
      event.preventDefault();
      if (event.ctrlKey) ctrl.setAttribute("aria-pressed", "true");
      key(name || event.key.toLowerCase());
    }
  }, options);
  tools.addEventListener("pointerdown", event => { if ((event.target as Element).closest("button")) event.preventDefault(); }, options);
  tools.addEventListener("click", event => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    if (button.id === "keyboard-done") { close(); canvas.focus(); return; }
    if (button === ctrl) ctrl.setAttribute("aria-pressed", String(ctrl.getAttribute("aria-pressed") !== "true"));
    else if (button.dataset.key) key(button.dataset.key);
    field.focus({ preventScroll: true });
  }, options);
  document.addEventListener("focusin", event => {
    if (!tools.hidden && !tools.contains(event.target as Node) && event.target !== keyboard) close();
  }, options);
  signal.addEventListener("abort", () => { close(); keyboard.disabled = menu.disabled = true; }, { once: true });
}
