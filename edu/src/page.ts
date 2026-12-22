// Loaded (deferred) on interactive NeurodeskEDU pages only. It loads
// nothing else until the reader starts a kernel or opens the workspace.
//
// - After the runtime reloads the page to make it cross-origin isolated,
//   this starts the kernel again, so the reader's click still counts.
// - It adds a small Workspace button that opens a terminal and file browser.

const AUTOSTART = "nd-autostart";
const AUTOSTART_DOCK = "nd-autostart-dock";
const script = document.currentScript as HTMLScriptElement | null;
const entry = new URL("edu.js", script?.src ?? document.baseURI);

function launchButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(".myst-jp-nb-toolbar-power-btn");
}

function autostart(): void {
  let wanted: string | null = null;
  try {
    wanted = sessionStorage.getItem(AUTOSTART);
    if (wanted === location.pathname) sessionStorage.removeItem(AUTOSTART);
  } catch {
    return;
  }
  if (wanted !== location.pathname) return;
  const started = Date.now();
  const timer = setInterval(() => {
    const button = launchButton();
    // Wait for React to hydrate the button before clicking it.
    if (button && Object.keys(button).some((key) => key.startsWith("__react"))) {
      clearInterval(timer);
      // Give the page a moment to finish hydrating, or the click can be lost.
      setTimeout(() => button.click(), 2000);
    } else if (Date.now() - started > 30_000) {
      clearInterval(timer);
    }
  }, 250);
}

const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/>'
  + '<path d="m7 9 3 3-3 3M12 15h5"/></svg>';

/** Whether the page was reloaded for isolation after the reader opened the workspace. */
function reopenDock(): boolean {
  try {
    const wanted = sessionStorage.getItem(AUTOSTART_DOCK) === location.pathname;
    if (wanted) sessionStorage.removeItem(AUTOSTART_DOCK);
    return wanted;
  } catch {
    return false;
  }
}

function workspaceButton(): void {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "nd-workspace-button";
  button.title = "Open a terminal and the files in /data (starts the in-browser runtime)";
  button.innerHTML = `${ICON}<span>Workspace</span>`;
  const style = document.createElement("style");
  style.textContent = `.nd-workspace-button{position:fixed;right:1rem;bottom:1rem;z-index:35;display:flex;align-items:center;gap:.4rem;
    padding:.4rem .8rem;border:1px solid var(--myst-color-border,#d1d5db);border-radius:999px;background:var(--myst-color-bg,#fff);
    color:var(--myst-color-text,#111827);box-shadow:0 2px 8px rgb(0 0 0 / .12);font:inherit;font-size:.85rem;cursor:pointer}
    .nd-workspace-button:hover{border-color:var(--myst-color-link,#2563eb)}
    .nd-workspace-button[hidden],body.nd-dock-open .nd-workspace-button{display:none}`;
  button.addEventListener("click", () => {
    button.disabled = true;
    import(/* @vite-ignore */ entry.href)
      .then((runtime: { toggleDock: () => Promise<void> }) => runtime.toggleDock())
      .catch((error: unknown) => console.error("Could not open the workspace", error))
      .finally(() => { button.disabled = false; });
  });
  // MyST changes pages without reloading: show the button only on interactive ones.
  // Whenever the document is cross-origin isolated, mark cross-origin and sandboxed
  // iframes (such as YouTube on the homepage or opaque sandbox="allow-scripts" widgets,
  // which service workers cannot intercept) credentialless so COEP does not block them.
  const sync = () => {
    const interactive = Boolean(document.querySelector(".nd-interactive"));
    button.hidden = !interactive;
    if (crossOriginIsolated) {
      for (const frame of document.querySelectorAll<HTMLIFrameElement>("iframe[src]")) {
        if (frame.hasAttribute("credentialless")) continue;
        try {
          const url = new URL(frame.src, location.href);
          const needsCredentialless = url.origin !== location.origin || frame.hasAttribute("sandbox") || frame.hasAttribute("data-nd-widget");
          if (needsCredentialless) {
            frame.setAttribute("credentialless", "");
            frame.src = frame.src;
          }
        } catch {
          // Ignore malformed iframe URLs.
        }
      }
    }
  };
  sync();
  new MutationObserver(sync).observe(document.body, { childList: true, subtree: true });
  document.head.append(style);
  document.body.append(button);
  if (reopenDock()) button.click();
}

/** Calls `then` once React has hydrated the page; nodes added earlier would break hydration. */
function afterHydration(then: () => void): void {
  const started = Date.now();
  const timer = setInterval(() => {
    const header = document.querySelector(".myst-fm-block-header, .myst-jp-nb-toolbar-power-btn, article, main");
    if ((header && Object.keys(header).some((key) => key.startsWith("__react"))) || Date.now() - started > 15_000) {
      clearInterval(timer);
      then();
    }
  }, 250);
}

autostart();
afterHydration(workspaceButton);
