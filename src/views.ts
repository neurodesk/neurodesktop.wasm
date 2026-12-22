import { getEngine, isLinuxEmu, setEngine } from "./engine.ts";

/** The site's interfaces to Neurodesk. All four interfaces share persisted /data when enabled. */
export const VIEWS = [
  { id: "desktop", label: "Desktop", page: "index.html", title: "The Neurodesktop graphical session with applications, terminal and files" },
  { id: "containers", label: "Containers", page: "containers.html", title: "Run any Neurodesk container with a terminal, files, notebooks and viewers" },
  { id: "vscode", label: "VS Code", page: "vscode.html", title: "Neurodesk containers in a VS Code workbench" },
  { id: "jupyter", label: "JupyterLite", page: "jupyter.html", title: "Full JupyterLab in the browser with Pyodide and Neurodesk container kernels" },
] as const;

export type ViewId = (typeof VIEWS)[number]["id"];

export interface ViewSwitchState {
  /** Active container tool/build name (carried across Containers, JupyterLite, and VS Code). */
  container?: string;
  /** Active workspace-relative file path under /data (e.g. `tutorials/demo.ipynb`). */
  file?: string;
}

const VALID_CONTAINER_RE = /^[A-Za-z0-9._+-]{1,128}$/;

export function sanitizeRelativeWorkspacePath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.includes("\\") || /[\0-\x1f]/.test(raw)) {
    return undefined;
  }
  const hadLeadingSlash = raw.startsWith("/");
  let clean = raw.replace(/^\/+/, "");
  if (hadLeadingSlash && clean.startsWith("data/")) {
    clean = clean.slice("data/".length);
  }
  if (!clean) return undefined;
  const segs = clean.split("/");
  if (segs.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return undefined;
  }
  return clean;
}

/**
 * Builds a stateful navigation URL for switching to `target` while carrying over
 * the active container and/or workspace file when supported by the target view.
 */
export function buildStatefulViewUrl(
  target: ViewId,
  baseUrl: URL | string,
  state?: ViewSwitchState,
): string {
  const url = new URL(typeof baseUrl === "string" ? baseUrl : baseUrl.href);
  if (!state || target === "desktop") return url.href;
  const container = state.container?.trim();
  if (container && VALID_CONTAINER_RE.test(container)) {
    url.searchParams.set("container", container);
  }
  const file = sanitizeRelativeWorkspacePath(state.file);
  if (file) {
    url.searchParams.set("open", file);
  }
  return url.href;
}

/** The URL of `view`'s page, next to the current one. */
export function viewUrl(view: (typeof VIEWS)[number], state?: ViewSwitchState): string {
  return buildStatefulViewUrl(view.id, new URL(view.page, location.href), state);
}

const STYLE = `
.view-switcher { position: relative; min-width: 44px; flex: 0 1 auto; }
.view-switcher summary {
  display: flex; align-items: center; justify-content: flex-start; gap: 5px;
  min-width: 44px; min-height: 44px; padding: 0 3px; border: 0; border-radius: 4px;
  background: transparent; cursor: pointer; list-style: none;
}
.view-switcher summary::-webkit-details-marker { display: none; }
.view-switcher summary::after { content: ""; width: 5px; height: 5px; flex: none; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: translateY(-1px) rotate(45deg); }
.view-switcher img { display: block; width: clamp(58px, 18vw, 154px); height: auto; }
.view-switcher .view-links {
  position: absolute; z-index: 65; inset: calc(100% + 2px) auto auto 0;
  display: grid; padding: 4px; width: 12rem; border: 1px solid #50535a; border-radius: 6px;
  background: #181b20; color: #f4f4f4; box-shadow: 0 6px 20px rgb(0 0 0 / .4);
}
.view-links a { display: flex; align-items: center; justify-content: space-between; min-height: 44px; padding: 0 12px; border-radius: 3px; color: inherit; text-decoration: none; font: 500 14px system-ui, sans-serif; }
.view-links a:is(:hover,:focus-visible) { background: #31353d; }
.view-links a[aria-current="page"]::after { content: "✓"; color: #94bc61; }
.view-links a.view-link-divider { border-top: 1px solid #42444a; }
.view-links .view-section {
  margin-top: 4px; padding: 8px 12px 4px; border-top: 1px solid #42444a;
  font: 600 11px system-ui, sans-serif; letter-spacing: .04em; text-transform: uppercase; color: #9aa0ad;
}
.view-links button.view-engine {
  display: flex; align-items: center; justify-content: space-between; width: 100%;
  min-height: 40px; padding: 0 12px; border: 0; border-radius: 3px; background: transparent;
  color: inherit; text-align: left; cursor: pointer; font: 500 13px system-ui, sans-serif;
}
.view-links button.view-engine:is(:hover,:focus-visible) { background: #31353d; }
.view-links button.view-engine[aria-pressed="true"]::after { content: "✓"; color: #94bc61; }
.view-engine-pill {
  margin-left: 6px; padding: 3px 9px; border-radius: 999px;
  background: #94bc6115; border: 1px solid #94bc6155; color: #b5d88a;
  font: 500 12px "Open Sans", system-ui, sans-serif; white-space: nowrap;
}
.view-switcher:has(.view-engine-pill) .view-links {
  width: min(17rem, 94vw); max-height: calc(100dvh - 4rem); overflow: auto;
  padding: 6px; background: #171516; border-color: var(--line, #434343); border-radius: 10px;
  box-shadow: 0 12px 32px #0008;
}
.view-switcher:has(.view-engine-pill) .view-links :is(a, button) { font-family: inherit; border-radius: 6px; }
.view-switcher:has(.view-engine-pill) .view-links :is(a, button):is(:hover,:focus-visible) { background: #ffffff10; }
.view-switcher:has(.view-engine-pill) button[aria-pressed="true"] { background: #94bc611a; color: #b5d88a; }
@media (max-width: 65rem) { .view-engine-pill { display: none; } }
`;

export interface ViewSwitcherOptions {
  /** Called on plain left-click navigation to another view; return false to cancel navigation. */
  beforeNavigate?: (target: ViewId) => Promise<boolean>;
  /** Supplies live container/file context to carry into target view URLs on navigation. */
  getState?: () => ViewSwitchState;
}

/** Adds the shared logo and interface navigation to the top bar. */
export function addViewSwitcher(
  parent: HTMLElement,
  current: ViewId,
  before: Node | null = null,
  options?: ViewSwitcherOptions,
): void {
  if (!document.getElementById("view-switcher-style")) {
    const style = document.createElement("style");
    style.id = "view-switcher-style";
    style.textContent = STYLE;
    document.head.append(style);
  }
  const details = document.createElement("details");
  details.className = "view-switcher";
  details.name = "toolbar-panel";
  const summary = document.createElement("summary");
  summary.setAttribute("aria-label", "Neurodesk interfaces");
  summary.title = "Choose a Neurodesk interface";
  const logo = document.createElement("img");
  logo.src = new URL("brand/neurodesk-wordmark.svg", location.href).href;
  logo.alt = "Neurodesk";
  logo.width = 154;
  logo.height = 23;
  summary.append(logo);
  if (isLinuxEmu()) {
    const pill = document.createElement("span");
    pill.className = "view-engine-pill";
    pill.textContent = "x86_64 · Beta";
    pill.title = "Running opt-in linuxemu x86_64 WebGPU engine (Beta — click to switch)";
    summary.append(pill);
  }
  const nav = document.createElement("nav");
  nav.className = "view-links";
  nav.setAttribute("aria-label", "Neurodesk interfaces");
  let navigating = false;
  const targetLinks: Array<{ view: (typeof VIEWS)[number]; link: HTMLAnchorElement }> = [];
  const refreshLinks = () => {
    const state = options?.getState?.();
    for (const entry of targetLinks) {
      entry.link.href = viewUrl(entry.view, state);
    }
  };
  for (const view of VIEWS) {
    const link = document.createElement("a");
    link.href = viewUrl(view, options?.getState?.());
    link.textContent = view.label;
    link.title = `${view.title}. Shares /data when Persist /data is enabled.`;
    if (view.id === current) {
      link.setAttribute("aria-current", "page");
      link.addEventListener("click", event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        details.open = false;
        summary.focus();
      });
    } else {
      targetLinks.push({ view, link });
      if (options?.beforeNavigate) {
        const beforeNavigate = options.beforeNavigate;
        link.addEventListener("click", event => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          if (navigating) return;
          navigating = true;
          details.open = false;
          const dest = viewUrl(view, options.getState?.());
          link.href = dest;
          void beforeNavigate(view.id)
            .catch(() => true)
            .then((proceed) => {
              if (proceed) {
                location.href = dest;
              } else {
                navigating = false;
              }
            });
        });
      }
    }
    nav.append(link);
  }
  summary.addEventListener("pointerdown", refreshLinks);
  summary.addEventListener("click", refreshLinks);
  details.addEventListener("toggle", () => {
    if (details.open) refreshLinks();
  });
  const webapps = document.createElement("a");
  webapps.className = "view-link-divider";
  webapps.href = "https://webapps.neurodesk.org/";
  webapps.textContent = "Webapps ↗";
  webapps.title = "Client-side neuroimaging webapps on webapps.neurodesk.org (separate browser origin)";
  webapps.target = "_blank";
  webapps.rel = "noopener noreferrer";
  nav.append(webapps);

  const home = document.createElement("a");
  home.href = "https://neurodesk.org/";
  home.textContent = "Neurodesk.org ↗";
  home.target = "_blank";
  home.rel = "noopener noreferrer";
  nav.append(home);

  // Opt-in runtime engine toggle (stored in localStorage["neurodesktop-engine"])
  const curEngine = getEngine();
  const engHdr = document.createElement("div");
  engHdr.className = "view-section";
  engHdr.textContent = "Runtime Engine";
  nav.append(engHdr);
  for (const opt of [
    { id: "unkernel" as const, label: "ARM64 (unkernel)" },
    { id: "linuxemu" as const, label: "x86_64 WebGPU (Beta)" },
  ]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "view-engine";
    btn.textContent = opt.label;
    btn.setAttribute("aria-pressed", String(curEngine === opt.id));
    btn.addEventListener("click", () => {
      if (curEngine === opt.id) { details.open = false; return; }
      setEngine(opt.id, true);
    });
    nav.append(btn);
  }

  details.append(summary, nav);
  document.addEventListener("pointerdown", event => {
    if (details.open && !details.contains(event.target as Node)) details.open = false;
  });
  details.addEventListener("focusout", event => {
    if (event.relatedTarget && !details.contains(event.relatedTarget as Node)) details.open = false;
  });
  details.addEventListener("keydown", event => {
    if (event.key === "Escape") { details.open = false; summary.focus(); }
  });
  parent.insertBefore(details, before);
}
