// Native zero-latency touch keyboard & soft-keyboard accessory bar for linuxemu (x86_64).
//
// Injects keystrokes directly into the lock-free SharedArrayBuffer evdev/X11 input ring (FD 23)
// rather than spawning external `xdotool` processes. Handles iOS Safari / Chrome on iOS quirks:
//   - synchronous focus inside the tap handler to raise the soft keyboard
//   - zero-width-space sentinel so Backspace always fires even on an empty field
//   - iOS Smart Quotes / Smart Dashes / NBSP normalization so shell commands work cleanly
//   - sticky Ctrl modifier button (`#guest-ctrl`) for Ctrl+C/D/Z/L/A/E/etc.
//   - visualViewport resizing so the WebGPU desktop & maximized app fit above the iOS keyboard
//   - chunked delivery for large pastes/dictation so the 256-slot input ring never overflows

import { charToLinuxKey, SPECIAL_KEY_TO_LINUX } from "./input-map.ts";
import type { KernelHandle } from "./types.ts";

const KEY_SHIFT_L = 42;
const KEY_CTRL_L = 29;

function normalizeSmartPunctuation(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2026/g, "...");
}

export function enableLinuxEmuTouchControls(
  vm: KernelHandle,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
): void {
  const input = vm.evdev;
  if (!input) return;

  const keyboard = document.querySelector<HTMLButtonElement>("#guest-keyboard")!;
  const tools = document.querySelector<HTMLElement>("#keyboard-tools")!;
  const field = document.querySelector<HTMLTextAreaElement>("#guest-input")!;
  const ctrl = document.querySelector<HTMLButtonElement>("#guest-ctrl")!;
  const options = { signal };

  // Serialize chunked paste/text commits so long pastes never overflow the 256-slot input ring.
  let sendQueue: Promise<void> = Promise.resolve();

  function pressKey(code: number, mods?: { shift?: boolean; ctrl?: boolean }): void {
    const useCtrl = !!mods?.ctrl;
    const useShift = !!mods?.shift;
    if (useCtrl) input!.key(KEY_CTRL_L, true);
    if (useShift) input!.key(KEY_SHIFT_L, true);
    input!.key(code, true);
    input!.key(code, false);
    if (useShift) input!.key(KEY_SHIFT_L, false);
    if (useCtrl) input!.key(KEY_CTRL_L, false);
  }

  function consumeStickyCtrl(): boolean {
    const active = ctrl.getAttribute("aria-pressed") === "true";
    if (active) ctrl.setAttribute("aria-pressed", "false");
    return active;
  }

  function sendNamedKey(name: string, forceCtrl = false): void {
    const useCtrl = consumeStickyCtrl() || forceCtrl;
    const specialCode = SPECIAL_KEY_TO_LINUX[name];
    if (specialCode !== undefined) {
      pressKey(specialCode, { ctrl: useCtrl });
      return;
    }
    if (name.length === 1) {
      const stroke = charToLinuxKey(useCtrl ? name.toLowerCase() : name);
      if (stroke) pressKey(stroke.code, { shift: !useCtrl && stroke.shift, ctrl: useCtrl });
    }
  }

  function sendText(raw: string): void {
    const normalized = normalizeSmartPunctuation(raw);
    if (!normalized) return;

    if (normalized === " ") {
      sendNamedKey("space");
      return;
    }

    let rest = normalized;
    if (ctrl.getAttribute("aria-pressed") === "true") {
      const first = rest[0];
      const stroke = charToLinuxKey(first.toLowerCase());
      if (stroke) {
        consumeStickyCtrl();
        pressKey(stroke.code, { ctrl: true });
        rest = rest.slice(1);
      }
    }
    if (!rest) return;

    const strokes: Array<{ code: number; shift?: boolean }> = [];
    for (const ch of rest) {
      const stroke = charToLinuxKey(ch);
      if (stroke) strokes.push(stroke);
    }
    if (strokes.length === 0) return;

    // Short commits (typing/autocorrect) go synchronously with 0ms latency.
    if (strokes.length <= 32) {
      for (const s of strokes) pressKey(s.code, { shift: s.shift });
      return;
    }

    // Long pastes chunk across timer ticks so the 256-slot SharedArrayBuffer ring drains cleanly.
    sendQueue = sendQueue.then(async () => {
      for (let i = 0; i < strokes.length && !signal.aborted; i++) {
        pressKey(strokes[i].code, { shift: strokes[i].shift });
        if ((i + 1) % 32 === 0 && i + 1 < strokes.length) {
          await new Promise<void>((r) => setTimeout(r, 16));
        }
      }
    });
  }

  const sentinel = "\u200b";
  let composing = false;

  function resetField(): void {
    field.value = sentinel;
    try {
      field.setSelectionRange(1, 1);
    } catch {}
  }

  function flush(event?: InputEvent): void {
    if (composing || tools.hidden) return;
    const value = field.value.replace(/^\u200b/, "");
    if (event?.inputType === "insertText" && (event.data === " " || event.data === "\u00a0") && (!value || value === event.data)) {
      sendNamedKey("space");
    } else if (!field.value) {
      sendNamedKey("BackSpace");
    } else {
      sendText(value);
    }
    resetField();
  }

  let keyboardRaised = false;
  function fitViewport(): void {
    const height = window.visualViewport?.height;
    const covered = window.innerHeight - (height ?? window.innerHeight);
    document.body.toggleAttribute("data-soft-keyboard", !tools.hidden && covered > 100);
    document.body.toggleAttribute("data-compact-keyboard", !tools.hidden && !!height && height < 480);
    if (!tools.hidden && height) {
      if (keyboardRaised && covered < 60 && window.visualViewport?.scale === 1) {
        close();
        canvas.focus({ preventScroll: true });
        return;
      }
      if (covered > 100) keyboardRaised = true;
      document.body.style.setProperty("--desktop-viewport", `${height}px`);
    } else {
      document.body.style.removeProperty("--desktop-viewport");
    }
  }

  function close(): void {
    keyboardRaised = false;
    tools.hidden = true;
    keyboard.setAttribute("aria-expanded", "false");
    ctrl.setAttribute("aria-pressed", "false");
    composing = false;
    fitViewport();
  }

  keyboard.disabled = false;
  keyboard.addEventListener("click", () => {
    if (!tools.hidden) {
      close();
      canvas.focus({ preventScroll: true });
      return;
    }
    tools.hidden = false;
    keyboard.setAttribute("aria-expanded", "true");
    resetField();
    // iOS requires synchronous focus inside the tap handler to raise the software keyboard.
    field.focus({ preventScroll: true });
    fitViewport();
  }, options);

  window.visualViewport?.addEventListener("resize", fitViewport, options);
  field.addEventListener("compositionstart", () => { composing = true; }, options);
  field.addEventListener("compositionend", () => {
    composing = false;
    setTimeout(() => { if (field.value !== sentinel) flush(); }, 0);
  }, options);
  field.addEventListener("input", (event) => {
    if (!(event as InputEvent).isComposing) flush(event as InputEvent);
  }, options);
  field.addEventListener("beforeinput", (event) => {
    if (event.isComposing || composing || !event.cancelable) return;
    if (event.inputType === "insertText" && (event.data === " " || event.data === "\u00a0")) {
      event.preventDefault();
      sendNamedKey("space");
      return;
    }
    const mapped = ({
      deleteContentBackward: "BackSpace",
      deleteContentForward: "Delete",
      insertLineBreak: "Return",
      insertParagraph: "Return",
    } as Record<string, string>)[event.inputType];
    if (mapped) {
      event.preventDefault();
      sendNamedKey(mapped);
    }
  }, options);

  const specialDomKeys: Record<string, string> = {
    " ": "space",
    Spacebar: "space",
    Enter: "Return",
    Backspace: "BackSpace",
    Tab: "Tab",
    Escape: "Escape",
    ArrowLeft: "Left",
    ArrowDown: "Down",
    ArrowUp: "Up",
    ArrowRight: "Right",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    Delete: "Delete",
  };
  field.addEventListener("keydown", (event) => {
    if (event.isComposing || composing || event.keyCode === 229) return;
    const mapped = specialDomKeys[event.key];
    if (mapped || (event.ctrlKey && /^[a-z0-9[\]\\]$/i.test(event.key))) {
      event.preventDefault();
      sendNamedKey(mapped || event.key.toLowerCase(), event.ctrlKey);
    }
  }, options);

  tools.addEventListener("pointerdown", (event) => {
    if ((event.target as Element).closest("button")) event.preventDefault();
  }, options);
  tools.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button");
    if (!button) return;
    if (button.id === "keyboard-done") {
      close();
      canvas.focus({ preventScroll: true });
      return;
    }
    if (button === ctrl) {
      ctrl.setAttribute("aria-pressed", String(ctrl.getAttribute("aria-pressed") !== "true"));
    } else if (button.dataset.key) {
      sendNamedKey(button.dataset.key);
    }
    field.focus({ preventScroll: true });
  }, options);

  document.addEventListener("focusin", (event) => {
    if (!tools.hidden && !tools.contains(event.target as Node) && event.target !== keyboard) {
      close();
    }
  }, options);

  signal.addEventListener("abort", () => {
    close();
    keyboard.disabled = true;
  }, { once: true });
}
