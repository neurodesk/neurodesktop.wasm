import * as vscode from "vscode";
import { formatSize } from "../app/files.ts";
import type { VsCodeRuntimeSession } from "./runtime-session.ts";

export interface RuntimeStatusDeps {
  noboot: boolean;
  errorText: (error: unknown) => string;
}

export function registerRuntimeStatus(session: VsCodeRuntimeSession, deps: RuntimeStatusDeps): void {
  const { noboot, errorText } = deps;
  const status = vscode.window.createStatusBarItem("neurodesk.runtime", vscode.StatusBarAlignment.Left, 100);
  status.name = "Neurodesk runtime";
  status.text = noboot
    ? "$(debug-pause) Runtime paused (?noboot=1)"
    : "$(loading~spin) Booting Linux and mounting CVMFS…";
  status.command = "neurodesk.showLog";
  status.show();

  const traffic = vscode.window.createStatusBarItem("neurodesk.traffic", vscode.StatusBarAlignment.Left, 99);
  traffic.name = "CVMFS traffic";
  traffic.tooltip =
    "Data fetched from the Neurodesk CVMFS mirror this session. The first use of a program downloads its files.";
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  session.setTrafficSink((stats) => {
    const text = `${stats.requests.toLocaleString()} objects · ${formatSize(stats.bytes)}`;
    // Stay "loading" across the short gaps between requests, so the icon does not flicker.
    if (stats.active > 0) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
      traffic.text = `$(cloud-download~spin) ${text}`;
    } else {
      traffic.text = traffic.text.includes("~spin") ? `$(cloud-download~spin) ${text}` : `$(cloud-download) ${text}`;
      quietTimer ??= setTimeout(() => {
        quietTimer = undefined;
        traffic.text = traffic.text.replace("~spin", "");
      }, 1500);
    }
    traffic.show();
  });

  session.runtime.then(
    (ready) => {
      const laggingRev = ready.cvmfs.laggingMirrors[0]?.revision;
      status.text =
        ready.cvmfs.mode === "offline"
          ? `$(cloud-offline) Offline (cached CVMFS r${ready.cvmfs.snapshot.revision})`
          : ready.cvmfs.mode === "cached-lagging"
            ? `$(cloud) Cached CVMFS r${ready.cvmfs.snapshot.revision} (mirrors r${laggingRev ?? "?"})`
            : `$(vm-active) CVMFS revision ${ready.cvmfs.snapshot.revision}`;
      status.tooltip =
        ready.cvmfs.mode === "offline"
          ? `CVMFS mirrors unreachable — running from cryptographically verified cached snapshot r${ready.cvmfs.snapshot.revision}. Click for the kernel log.`
          : ready.cvmfs.mode === "cached-lagging"
            ? `Running from verified cached CVMFS snapshot r${ready.cvmfs.snapshot.revision} with online lagging mirror(s) at r${laggingRev ?? "?"} as SHA-1-verified object sources. Click for the kernel log.`
            : `Container runtime ready in ${((performance.now() - session.startedAt) / 1000).toFixed(1)} s. Click for the kernel log.`;
    },
    (error) => {
      status.text = "$(error) Container runtime failed";
      status.tooltip = errorText(error);
      void vscode.window.showErrorMessage(`The container runtime did not start: ${errorText(error)}`);
    },
  );

  const output = vscode.window.createOutputChannel("Neurodesk kernel");
  vscode.commands.registerCommand("neurodesk.showLog", () => {
    output.replace(session.getLog().join("\n"));
    output.show();
  });
}
