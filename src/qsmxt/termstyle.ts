/**
 * The terminals' look, one with the page: the page's colour tokens (sent to the TUI too, as its
 * `theme`, so it draws in them), JetBrains Mono (self-hosted in public/fonts, OFL; preloaded by
 * qsmxt.html), and the WebGL renderer with its own box-drawing glyphs, so the TUI's lines join up
 * pixel-perfect. Without WebGL (or when its context is lost) xterm.js keeps its DOM renderer.
 */
import type { ITerminalOptions, ITheme, Terminal } from "@xterm/xterm";
import { WebglAddon } from "@xterm/addon-webgl";

/** The page's colour tokens (../app/style.css's custom properties, and the QSMxT purple). */
export interface Tokens {
  background: string;
  surface: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  success: string;
  warning: string;
  danger: string;
}

/** The tokens as the page's stylesheet has them now. */
export function tokens(): Tokens {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: v("--bg", "#111318"),
    surface: v("--panel", "#1a1d24"),
    border: v("--line", "#2c313b"),
    text: v("--text", "#e6e8ec"),
    muted: v("--muted", "#9aa1ad"),
    accent: "#9d6bff",
    success: v("--ok", "#4cc38a"),
    warning: "#f5c46b",
    danger: v("--bad", "#ff6b6b"),
  };
}

export const FONT = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

/** xterm.js's colours: the background is the panel's, so there is no seam; the ANSI ones are the page's. */
export function xtermTheme(t: Tokens = tokens()): ITheme {
  return {
    background: t.background, foreground: t.text, cursor: t.accent, cursorAccent: t.background,
    selectionBackground: "rgba(157, 107, 255, 0.35)",
    black: t.background, red: t.danger, green: t.success, yellow: t.warning, blue: "#5aa9ff", magenta: t.accent, cyan: "#4fd1e8", white: t.text,
    brightBlack: t.muted, brightRed: "#ff8f8f", brightGreen: "#7ddcaa", brightYellow: "#f8d48f", brightBlue: "#8cc4ff", brightMagenta: "#bb98ff", brightCyan: "#80e0f0", brightWhite: "#ffffff",
  };
}

/** The options every terminal on the page starts with. */
export function terminalOptions(): ITerminalOptions {
  return {
    fontFamily: FONT, fontSize: 13, lineHeight: 1.12, letterSpacing: 0,
    cursorBlink: true, convertEol: true, allowProposedApi: true, scrollback: 5000,
    customGlyphs: true, theme: xtermTheme(),
  };
}

/**
 * Draws `term` (opened already) with WebGL, falling back to the DOM renderer when WebGL is not
 * there or its context is lost. Returns whether WebGL is in use.
 */
export function useWebgl(term: Terminal): boolean {
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
    return true;
  } catch (error) {
    console.info("WebGL terminal renderer not available; using the DOM renderer", error);
    return false;
  }
}

/** Measures `term` again once the web font has loaded (it was preloaded, so this is quick). */
export function whenFontReady(term: Terminal, refit: () => void): void {
  void document.fonts.load(`13px ${FONT}`).then(() => {
    term.options.fontFamily = FONT;
    refit();
  }, () => {});
}
