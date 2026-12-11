import { installPreloadRecovery } from "../preload-recovery.ts";
import { addViewSwitcher, sanitizeRelativeWorkspacePath } from "../views.ts";
import type { ContainersRuntimeHandle } from "./containers-boot.ts";
import { $, errorText } from "./dom.ts";
import "./style.css";

installPreloadRecovery();

let appHandle: ContainersRuntimeHandle | undefined;
const runtimeStatus = $("#runtime");
const log = $("#log");

const bootPromise = import("./containers-boot.ts")
  .then(({ initContainersApp }) => {
    appHandle = initContainersApp();
    return appHandle;
  })
  .catch((error) => {
    const msg = errorText(error);
    runtimeStatus.textContent = `Failed to load Containers UI: ${msg}`;
    runtimeStatus.classList.add("failed");
    log.textContent = ((log.textContent ?? "") + `\nContainers bootstrap failed: ${msg}\n`).slice(-20_000);
    return undefined;
  });

addViewSwitcher($("header"), "containers", $("header h1"), {
  beforeNavigate: async () => {
    const app = appHandle ?? (await bootPromise);
    return app ? app.beforeNavigate() : true;
  },
  getState: () => {
    if (appHandle) return appHandle.getViewState();
    const params = new URLSearchParams(location.search);
    return {
      container: params.get("container")?.trim() || undefined,
      file: sanitizeRelativeWorkspacePath(params.get("open") ?? undefined),
    };
  },
});
