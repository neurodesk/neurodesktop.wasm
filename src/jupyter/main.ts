import { installPreloadRecovery } from "../preload-recovery.ts";
import { addViewSwitcher } from "../views.ts";
import type { JupyterHostHandle } from "./host-main.ts";
import "./style.css";

installPreloadRecovery();

const headerLeft = document.querySelector<HTMLElement>(".header-left")!;
const heading = document.querySelector<HTMLElement>("h1")!;
const loadingEl = document.querySelector<HTMLElement>("#loading")!;
const initialContainer = new URLSearchParams(location.search).get("container")?.trim() || "fsl";

let hostRef: JupyterHostHandle | undefined;
const hostPromise = import("./host-main.ts").then(({ initJupyterHost }) => {
  const host = initJupyterHost();
  hostRef = host;
  return host;
});

addViewSwitcher(headerLeft, "jupyter", heading, {
  beforeNavigate: async () => (await hostPromise.catch(() => undefined))?.beforeNavigate() ?? true,
  getState: () => hostRef?.getViewState() ?? { container: initialContainer },
});

void hostPromise.then(
  (host) => host.start(),
  (error) => {
    const msg = error instanceof Error ? error.message : String(error);
    loadingEl.textContent = `Could not load JupyterLite host (${msg}). Reload the page to retry.`;
  },
);
