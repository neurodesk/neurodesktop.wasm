import { installPreloadRecovery } from "../preload-recovery.ts";
import { addViewSwitcher } from "../views.ts";
import type { JupyterHostHandle } from "./host-main.ts";
import "./style.css";

installPreloadRecovery();

const headerLeft = document.querySelector<HTMLElement>(".header-left")!;
const heading = document.querySelector<HTMLElement>("h1")!;
const loadingEl = document.querySelector<HTMLElement>("#loading")!;
const initialContainerParam = new URLSearchParams(location.search).get("container")?.trim() || undefined;

let hostRef: JupyterHostHandle | undefined;
const hostPromise = import("./host-main.ts").then(({ initJupyterHost }) => {
  const host = initJupyterHost();
  hostRef = host;
  return host;
});

addViewSwitcher(headerLeft, "jupyter", heading, {
  beforeNavigate: async () => (hostRef ? hostRef.beforeNavigate() : true),
  getState: () => hostRef?.getViewState() ?? (initialContainerParam ? { container: initialContainerParam } : {}),
});

void hostPromise
  .then((host) => host.start())
  .catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    loadingEl.textContent = `Could not load JupyterLite host (${msg}). Reload the page to retry.`;
  });
