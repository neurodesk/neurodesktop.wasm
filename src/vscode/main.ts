import { ExtensionHostKind, registerExtension } from "@codingame/monaco-vscode-api/extensions";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { MemoryFs } from "unkernel/web";
import * as vscode from "vscode";
import { formatSize, Workspace } from "../app/files.ts";
import { bootContainerKernel } from "../container/boot.ts";
import { FolderFs } from "../container/folder.ts";
import { ContainerRuntime } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import { registerContainers, type AppInfo, type Catalogue } from "./containers.ts";
import { WorkspaceProvider } from "./files.ts";
import { manifest } from "./manifest.ts";
import { registerNiivueEditor } from "./niivue.ts";
import { registerNotebooks } from "./notebook.ts";
import { registerPorts } from "./ports.ts";
import { ContainerTerminals } from "./terminal.ts";
import { startWorkbench } from "./workbench.ts";
import { VIEWS, viewUrl } from "../views.ts";

const EXAMPLE = "https://niivue.github.io/niivue-demo-images/mni152.nii.gz";
const DEFAULT_TOOL = "niimath";

const workspace = new Workspace(new MemoryFs());
const files = new WorkspaceProvider(workspace);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The container runtime boots alongside the workbench; everything that needs it waits on these.

let reportTraffic: (stats: TrafficStats) => void = () => {};
const log: string[] = [];

const runtime = (async () => {
  const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
  return ContainerRuntime.start({
    sqlite,
    fetch: countingFetch((stats) => reportTraffic(stats)),
    workspace: workspace.memory,
    boot: (mounts) => bootContainerKernel({ mounts, log: (message) => { log.push(message); } }),
  });
})();

async function loadApps(started: ContainerRuntime): Promise<Record<string, AppInfo>> {
  try {
    const path = "/neurocommand/neurodesk/apps.json";
    const size = (await started.cvmfs.getattr(path)).size ?? 0;
    const file = await started.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
    return JSON.parse(new TextDecoder().decode(await file.read(0, size)));
  } catch {
    return {};
  }
}

const catalogue: Promise<Catalogue> = runtime.then(async (started) => {
  const [tools, apps] = await Promise.all([started.tools(), loadApps(started)]);
  return { tools, apps };
});

/** The build the terminal panel's + button opens in: niimath's newest until another is picked. */
const defaultBuild = { id: "" };
void catalogue.then(({ tools }) => {
  defaultBuild.id ||= (tools.get(DEFAULT_TOOL) ?? tools.values().next().value!)[0].id;
}, () => {});

const terminals = new ContainerTerminals({
  runtime,
  defaultBuild: async () => {
    await catalogue;
    return defaultBuild.id;
  },
  activity: () => touchedSoon(),
});

// Shells may write into mounted folders, which do not report changes themselves.
let touchTimer: ReturnType<typeof setTimeout> | undefined;
function touchedSoon(): void {
  clearTimeout(touchTimer);
  touchTimer = setTimeout(() => files.touched(), 800);
}

await startWorkbench(document.querySelector<HTMLElement>("#workbench")!, files, terminals);
await registerExtension(manifest, ExtensionHostKind.LocalProcess, { system: true }).setAsDefaultApi();

// Status bar: the other interfaces, runtime state and CVMFS traffic.

const views = vscode.window.createStatusBarItem("neurodesk.views", vscode.StatusBarAlignment.Left, 101);
views.name = "Neurodesk interfaces";
views.text = "$(window) VS Code";
views.tooltip = "Switch to the Neurodesk desktop or the containers page";
views.command = "neurodesk.switchView";
views.show();
vscode.commands.registerCommand("neurodesk.switchView", async () => {
  const picked = await vscode.window.showQuickPick(
    VIEWS.filter((view) => view.id !== "vscode").map((view) => ({ label: view.label, detail: view.title, view })),
    { title: "Open another Neurodesk interface (a new session; files in /data stay here)" },
  );
  if (picked) location.href = viewUrl(picked.view);
});

const status = vscode.window.createStatusBarItem("neurodesk.runtime", vscode.StatusBarAlignment.Left, 100);
status.name = "Neurodesk runtime";
status.text = "$(loading~spin) Booting Linux and mounting CVMFS…";
status.command = "neurodesk.showLog";
status.show();
const traffic = vscode.window.createStatusBarItem("neurodesk.traffic", vscode.StatusBarAlignment.Left, 99);
traffic.name = "CVMFS traffic";
traffic.tooltip = "Data fetched from the Neurodesk CVMFS mirror this session. The first use of a program downloads its files.";
let quietTimer: ReturnType<typeof setTimeout> | undefined;
reportTraffic = (stats) => {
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
};

const started = performance.now();
runtime.then((ready) => {
  status.text = `$(vm-active) CVMFS revision ${ready.cvmfs.snapshot.revision}`;
  status.tooltip = `Container runtime ready in ${((performance.now() - started) / 1000).toFixed(1)} s. Click for the kernel log.`;
}, (error) => {
  status.text = "$(error) Container runtime failed";
  status.tooltip = errorText(error);
  void vscode.window.showErrorMessage(`The container runtime did not start: ${errorText(error)}`);
});

const output = vscode.window.createOutputChannel("Neurodesk kernel");
vscode.commands.registerCommand("neurodesk.showLog", () => {
  output.replace(log.join("\n"));
  output.show();
});

// Workspace commands.

const picker = (window as unknown as { showDirectoryPicker?: (options: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;

async function mountHandle(handle: FileSystemDirectoryHandle): Promise<string> {
  const ready = await runtime;
  let name = handle.name.replace(/[^\w.+-]/g, "_") || "folder";
  while (workspace.folders.has(name) || workspace.memory.exists(`/${name}`)) name += "_";
  const fs = new FolderFs(handle);
  await ready.mountFolder(name, fs);
  workspace.folders.set(name, fs);
  files.changed(name);
  return name;
}

vscode.commands.registerCommand("neurodesk.mountFolder", async () => {
  if (!picker) {
    void vscode.window.showErrorMessage("This browser cannot share folders (try Chrome or Edge).");
    return;
  }
  try {
    const name = await mountHandle(await picker.call(window, { mode: "readwrite" }));
    void vscode.window.showInformationMessage(`Mounted at /data/${name} in every container.`);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) void vscode.window.showErrorMessage(`Mount failed: ${errorText(error)}`);
  }
});

vscode.commands.registerCommand("neurodesk.addExample", async () => {
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Downloading the MNI152 template…" }, async () => {
    const response = await fetch(EXAMPLE);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const path = await workspace.unique("", "mni152.nii.gz");
    await vscode.workspace.fs.writeFile(vscode.Uri.file(`/data/${path}`), new Uint8Array(await response.arrayBuffer()));
    await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(`/data/${path}`));
  }).then(undefined, (error) => vscode.window.showErrorMessage(`Example failed: ${errorText(error)}`));
});

registerContainers(runtime, catalogue, defaultBuild);
registerNiivueEditor();
registerNotebooks(runtime, catalogue);
registerPorts(runtime);
