import {
  createSessionLog,
  latchEarlyClicks,
  showRuntimeLoadFailure,
  wireCopyDiagnostics,
} from "./desktop-shell.ts";
import { installPreloadRecovery } from "./preload-recovery.ts";
import { addViewSwitcher } from "./views.ts";
import "./style.css";

installPreloadRecovery();

const topbar = document.querySelector<HTMLElement>(".topbar")!;
const controls = topbar.querySelector<HTMLElement>(".controls")!;

const shareControls = controls.querySelector<HTMLElement>("#share-controls")!;
const displayScaleButton = controls.querySelector<HTMLButtonElement>("#display-scale")!;
const sessionPanel = controls.querySelector<HTMLElement>("#diagnostics .panel")!;
const copyDiagnosticsButton = sessionPanel.querySelector<HTMLButtonElement>("#copy-diagnostics")!;
const diagnosticsStatus = sessionPanel.querySelector<HTMLElement>("#diagnostics-status")!;

const compactShareToolbar = matchMedia("(max-width: 68rem)");
const narrowScaleToolbar = matchMedia("(max-width: 30rem)");
function arrangeToolbar() {
  if (compactShareToolbar.matches) sessionPanel.prepend(shareControls);
  else controls.querySelector("#transfers")!.before(shareControls);
  if (narrowScaleToolbar.matches) sessionPanel.querySelector(".diagnostics-actions")!.append(displayScaleButton);
  else controls.querySelector(".launchers")!.after(displayScaleButton);
}
compactShareToolbar.addEventListener("change", arrangeToolbar);
narrowScaleToolbar.addEventListener("change", arrangeToolbar);
arrangeToolbar();

const overlay = document.querySelector<HTMLElement>("#boot")!;
const status = document.querySelector<HTMLElement>("#status")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const progressBar = document.querySelector<HTMLProgressElement>("#boot-progress")!;
const streamLabel = document.querySelector<HTMLElement>("#desktop-transfer")!;
const streamBar = document.querySelector<HTMLProgressElement>("#desktop-progress")!;
const diagnostics = document.querySelector<HTMLDetailsElement>("#diagnostics")!;
const logEl = document.querySelector<HTMLElement>("#log")!;

const sessionLog = createSessionLog(diagnostics, logEl);
const earlyClicks = latchEarlyClicks(["#apps-open", "#cache-open"]);

let runtimeRef: Awaited<typeof runtimePromise> | undefined;
const runtimePromise = import("./desktop-boot.ts").then(({ initDesktopRuntime }) => {
  const runtime = initDesktopRuntime({ appendLog: sessionLog.append });
  runtimeRef = runtime;
  return runtime;
});

addViewSwitcher(topbar, "desktop", controls, {
  beforeNavigate: async () => (runtimeRef ? runtimeRef.beforeNavigate() : true),
});

wireCopyDiagnostics(copyDiagnosticsButton, diagnosticsStatus, async () => {
  try {
    const runtime = await runtimePromise;
    return await runtime.collectDiagnosticsJson();
  } catch {
    return JSON.stringify(
      {
        schemaVersion: 1,
        view: "desktop",
        generatedAt: new Date().toISOString(),
        isolation: {
          crossOriginIsolated: globalThis.crossOriginIsolated === true,
          sharedArrayBuffer: typeof SharedArrayBuffer === "function",
        },
        runtimeLoadError: "runtime_load_failed",
      },
      null,
      2,
    );
  }
});

const startupParams = new URLSearchParams(location.search);
const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
const isNoBootE2E = isLoopback && startupParams.get("e2e") === "1" && startupParams.get("noboot") === "1";

void runtimePromise.then(
  async (runtime) => {
    earlyClicks.replay();
    if (isNoBootE2E) {
      const { installDesktopE2EHooks } = await import("./desktop-e2e-hooks.ts");
      installDesktopE2EHooks(runtime.e2eHost);
    } else {
      void runtime.boot();
    }
  },
  (error) => {
    earlyClicks.dispose();
    showRuntimeLoadFailure(error, {
      status,
      retry,
      overlay,
      progressBar,
      streamLabel,
      streamBar,
      appendLog: sessionLog.append,
    });
  },
);
