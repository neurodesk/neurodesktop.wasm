// Linux evdev keycode / mouse button / X11 keysym mapping for linuxemu pure-Ren WM.

export const DOM_BUTTON_TO_LINUX: Record<number, number> = {
  0: 0x110, // BTN_LEFT
  1: 0x112, // BTN_MIDDLE
  2: 0x111, // BTN_RIGHT
};

export function domButtonToLinux(button: number): number | undefined {
  return DOM_BUTTON_TO_LINUX[button];
}

export const DOM_CODE_TO_LINUX: Record<string, number> = {
  Escape: 1, Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6, Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11,
  Minus: 12, Equal: 13, Backspace: 14, Tab: 15,
  KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21, KeyU: 22, KeyI: 23, KeyO: 24, KeyP: 25,
  BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29,
  KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34, KeyH: 35, KeyJ: 36, KeyK: 37, KeyL: 38,
  Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43,
  KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50,
  Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58,
  F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68, F11: 87, F12: 88,
  ControlRight: 97, AltRight: 100, Home: 102, ArrowUp: 103, PageUp: 104,
  ArrowLeft: 105, ArrowRight: 106, End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
};

export function domCodeToLinux(code: string): number | undefined {
  return DOM_CODE_TO_LINUX[code];
}

// Convert Linux evdev keycode -> X11 keysym for our pure-Ren WM / X11 server (FD 23).
const LINUX_TO_KEYSYM: Record<number, number> = {
  1: 0xff1b, 14: 0xff08, 15: 0xff09, 28: 0xff0d, 57: 0x20,
  29: 0xffe3, 97: 0xffe4, 42: 0xffe1, 54: 0xffe2, 56: 0xffe9, 100: 0xffea,
  59: 0xffbe, 60: 0xffbf, 61: 0xffc0, 62: 0xffc1, 63: 0xffc2, 64: 0xffc3,
  65: 0xffc4, 66: 0xffc5, 67: 0xffc6, 68: 0xffc7, 87: 0xffc8, 88: 0xffc9,
  102: 0xff50, 103: 0xff52, 104: 0xff55, 105: 0xff51, 106: 0xff53, 107: 0xff57, 108: 0xff54, 109: 0xff56, 111: 0xffff,
};

const ROW1 = "1234567890-=";
const ROW1_SHIFT = "!@#$%^&*()_+";
const ROW2 = "qwertyuiop[]";
const ROW2_SHIFT = "QWERTYUIOP{}";
const ROW3 = "asdfghjkl;'`";
const ROW3_SHIFT = "ASDFGHJKL:\"~";
const ROW4 = "\\zxcvbnm,./";
const ROW4_SHIFT = "|ZXCVBNM<>?";

export function linuxKeyToKeysym(code: number, shift = false): number {
  if (LINUX_TO_KEYSYM[code]) return LINUX_TO_KEYSYM[code];
  if (code >= 2 && code <= 13) return (shift ? ROW1_SHIFT : ROW1).charCodeAt(code - 2);
  if (code >= 16 && code <= 27) return (shift ? ROW2_SHIFT : ROW2).charCodeAt(code - 16);
  if (code >= 30 && code <= 41) return (shift ? ROW3_SHIFT : ROW3).charCodeAt(code - 30);
  if (code >= 43 && code <= 53) return (shift ? ROW4_SHIFT : ROW4).charCodeAt(code - 43);
  return 0;
}

export interface LinuxKeyStroke {
  code: number;
  shift?: boolean;
}

const CHAR_TO_LINUX: Record<string, LinuxKeyStroke> = {
  " ": { code: 57 },
  "\n": { code: 28 },
  "\r": { code: 28 },
  "\t": { code: 15 },
};

for (let i = 0; i < ROW1.length; i++) {
  CHAR_TO_LINUX[ROW1[i]] = { code: 2 + i };
  CHAR_TO_LINUX[ROW1_SHIFT[i]] = { code: 2 + i, shift: true };
}
for (let i = 0; i < ROW2.length; i++) {
  CHAR_TO_LINUX[ROW2[i]] = { code: 16 + i };
  CHAR_TO_LINUX[ROW2_SHIFT[i]] = { code: 16 + i, shift: true };
}
for (let i = 0; i < ROW3.length; i++) {
  CHAR_TO_LINUX[ROW3[i]] = { code: 30 + i };
  CHAR_TO_LINUX[ROW3_SHIFT[i]] = { code: 30 + i, shift: true };
}
for (let i = 0; i < ROW4.length; i++) {
  CHAR_TO_LINUX[ROW4[i]] = { code: 43 + i };
  CHAR_TO_LINUX[ROW4_SHIFT[i]] = { code: 43 + i, shift: true };
}

export const SPECIAL_KEY_TO_LINUX: Record<string, number> = {
  Escape: 1,
  BackSpace: 14,
  Tab: 15,
  Return: 28,
  space: 57,
  Home: 102,
  Up: 103,
  PageUp: 104,
  Left: 105,
  Right: 106,
  End: 107,
  Down: 108,
  PageDown: 109,
  Delete: 111,
};

export function charToLinuxKey(ch: string): LinuxKeyStroke | undefined {
  return CHAR_TO_LINUX[ch];
}

export function webCpuBlocker(_opts?: { worker?: boolean }): string | null {
  if (typeof SharedArrayBuffer === "undefined") {
    return "SharedArrayBuffer is unavailable (page needs Cross-Origin-Opener-Policy and Cross-Origin-Embedder-Policy headers).";
  }
  if (typeof crossOriginIsolated !== "undefined" && !crossOriginIsolated) {
    return "Page is not cross-origin isolated.";
  }
  return null;
}
