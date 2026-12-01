/** The site's interfaces to Neurodesk, which share a runtime but not a session. */
export const VIEWS = [
  { id: "desktop", label: "Desktop", page: "index.html", title: "The full Neurodesktop: an LXDE desktop with every application" },
  { id: "containers", label: "Containers", page: "containers.html", title: "Run any Neurodesk container with a terminal, files, notebooks and viewers" },
  { id: "vscode", label: "VS Code", page: "vscode.html", title: "Neurodesk containers in a VS Code workbench" },
] as const;

export type ViewId = (typeof VIEWS)[number]["id"];

/** The URL of `view`'s page, next to the current one. */
export function viewUrl(view: (typeof VIEWS)[number]): string {
  return new URL(view.page, location.href.replace(/[^/]*$/, "")).href;
}

const STYLE = `
.view-switcher { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: rgb(127 127 127 / 0.14); font: 500 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif; }
.view-switcher a { padding: 5px 10px; border-radius: 6px; color: inherit; text-decoration: none; opacity: 0.75; white-space: nowrap; }
.view-switcher a:hover { opacity: 1; background: rgb(127 127 127 / 0.16); }
.view-switcher a[aria-current="page"] { opacity: 1; background: rgb(127 127 127 / 0.3); }
`;

/** Adds the switcher between interfaces to `parent`, marking `current`. Each view starts its own session. */
export function addViewSwitcher(parent: HTMLElement, current: ViewId, before: Node | null = null): HTMLElement {
  if (!document.getElementById("view-switcher-style")) {
    const style = document.createElement("style");
    style.id = "view-switcher-style";
    style.textContent = STYLE;
    document.head.append(style);
  }
  const nav = document.createElement("nav");
  nav.className = "view-switcher";
  nav.setAttribute("aria-label", "Neurodesk interfaces");
  for (const view of VIEWS) {
    const link = document.createElement("a");
    link.href = viewUrl(view);
    link.textContent = view.label;
    link.title = `${view.title}. Opens a new session; files in /data stay with this one.`;
    if (view.id === current) link.setAttribute("aria-current", "page");
    nav.append(link);
  }
  parent.insertBefore(nav, before);
  return nav;
}
