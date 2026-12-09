import { archiveOverlay, rawRoot } from "./archives/overlay.ts";
import { setupCacheManager } from "./cache-manager.ts";
import { availabilityFiles, createApplicationCatalog } from "./applications.ts";
import { transferIndicator } from "./transfers.ts";
import { desktopImage } from "./desktop-image.ts";
import { restoreApplicationMenu, type MenuBundle } from "./menu-bundle.ts";
import { enableDesktopLaunchers, enableDesktopReadyLauncher, waitForDesktop } from "./desktop-session.ts";
import { enableTouchControls } from "./touch-controls.ts";
import { attachDesktop, desktopSize, type AttachedDesktop } from "./display.ts";
import { bootProgress } from "./boot-progress.ts";
import { prepareCpus } from "./cpus.ts";
import { enableFolderSharing } from "./sharing.ts";
import kernelWasm from "virtual:desktop-kernel";
import { createKernel, type KernelHandle, type WorkerKernel } from "unkernel/web";
import { Cvmfs } from "./cvmfs/filesystem.ts";
import { installNiimathGzip } from "./container/niimath-gzip.ts";
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";

import { addViewSwitcher } from "./views.ts";
import "./style.css";

const cacheManager = setupCacheManager(repository);
const activity = transferIndicator();
const topbar = document.querySelector<HTMLElement>(".topbar")!;
const controls = topbar.querySelector<HTMLElement>(".controls")!;
addViewSwitcher(topbar, "desktop", controls);
const shareControls = controls.querySelector<HTMLElement>("#share-controls")!;
const displayScaleButton = controls.querySelector<HTMLButtonElement>("#display-scale")!;
const sessionPanel = controls.querySelector<HTMLElement>("#diagnostics .panel")!;
const copyDiagnosticsButton = sessionPanel.querySelector<HTMLButtonElement>("#copy-diagnostics")!;
const diagnosticsStatus = sessionPanel.querySelector<HTMLElement>("#diagnostics-status")!;
const compactShareToolbar = matchMedia("(max-width: 68rem)");
const narrowScaleToolbar = matchMedia("(max-width: 30rem)");
function arrangeToolbar() {
  if (compactShareToolbar.matches) sessionPanel.prepend(shareControls);
  else {
    controls.querySelector("#transfers")!.before(shareControls);
  }
  if (narrowScaleToolbar.matches) sessionPanel.querySelector(".diagnostics-actions")!.append(displayScaleButton);
  else {
    controls.querySelector(".launchers")!.after(displayScaleButton);
  }
}
compactShareToolbar.addEventListener("change", arrangeToolbar);
narrowScaleToolbar.addEventListener("change", arrangeToolbar);
arrangeToolbar();
const desktop = document.querySelector<HTMLElement>("#desktop")!;
const overlay = document.querySelector<HTMLElement>("#boot")!;
const status = document.querySelector<HTMLElement>("#status")!;
const repoStatus = document.querySelector<HTMLElement>("#repository")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const log = document.querySelector<HTMLElement>("#log")!;

const progressBar = document.querySelector<HTMLProgressElement>("#boot-progress")!;
const streamLabel = document.querySelector<HTMLElement>("#desktop-transfer")!;
const streamBar = document.querySelector<HTMLProgressElement>("#desktop-progress")!;
const progress = bootProgress(progressBar, status);
const diagnostics = document.querySelector<HTMLDetailsElement>("#diagnostics")!;
let transcript = "";
let logFrame = 0;
function appendLog(message: string): void {
  transcript = (transcript + message).slice(-20_000);
  if (diagnostics.open && !logFrame) {
    logFrame = requestAnimationFrame(() => { log.textContent = transcript; logFrame = 0; });
  }
}
diagnostics.addEventListener("toggle", () => { if (diagnostics.open) log.textContent = transcript; });

let activeCvmfs: Cvmfs | undefined;
let attachedDesktop: AttachedDesktop | undefined;
let desktopScaleMode: "fit" | "1:1" = "fit";

function currentScaleDpr(): number {
  if (desktopScaleMode !== "1:1") return 1;
  const raw = Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  return Math.min(3, raw);
}

displayScaleButton.addEventListener("click", () => {
  desktopScaleMode = desktopScaleMode === "fit" ? "1:1" : "fit";
  desktop.dataset.scale = desktopScaleMode;
  displayScaleButton.textContent = desktopScaleMode === "1:1" ? "1:1" : "Fit";
  displayScaleButton.setAttribute("aria-pressed", String(desktopScaleMode === "1:1"));
  attachedDesktop?.requestResize();
  const screenCanvas = document.querySelector<HTMLCanvasElement>("#screen");
  screenCanvas?.focus({ preventScroll: true });
});

async function collectSanitizedDesktopDiagnosticsJson(): Promise<string> {
  const [{ buildSanitizedDiagnosticsReport, cvmfsDiagnosticsFromRuntime, probeWebGpuMainThread }, { getCvmfsBudgetPreset }] =
    await Promise.all([import("./diagnostics.ts"), import("./cvmfs/cache.ts")]);
  const [webgpu, disk, estimate, persisted] = await Promise.all([
    probeWebGpuMainThread(),
    cacheManager.storage.catch(() => undefined),
    navigator.storage?.estimate?.().catch(() => undefined),
    navigator.storage?.persisted?.().catch(() => undefined),
  ]);
  const cvmfsStats = disk ? await disk.stats().catch(() => ({ count: 0, bytes: 0 })) : { count: 0, bytes: 0 };
  const cvmfs = cvmfsDiagnosticsFromRuntime(
    activeCvmfs ? { cvmfs: activeCvmfs } : undefined,
    repository,
  );
  const report = buildSanitizedDiagnosticsReport({
    view: "desktop",
    appVersion: "1.0.0",
    webgpu,
    cvmfs,
    storage: {
      opfsState: "n/a",
      persistEnabled: false,
      storagePersisted: persisted,
      opfsFiles: 0,
      opfsBytes: 0,
      usageBytes: estimate?.usage,
      quotaBytes: estimate?.quota,
      cvmfsObjects: cvmfsStats.count,
      cvmfsBytes: cvmfsStats.bytes,
      cvmfsBudgetPreset: getCvmfsBudgetPreset(),
      archiveRangeEntries: 0,
      mlCacheEntries: 0,
      mlCacheBytes: 0,
      mlCacheUnknownSizeEntries: 0,
    },
  });
  return JSON.stringify(report, null, 2);
}

copyDiagnosticsButton.addEventListener("click", () => {
  copyDiagnosticsButton.disabled = true;
  diagnosticsStatus.textContent = "Collecting…";
  // Start clipboard write synchronously in the user click gesture using a promise-backed
  // ClipboardItem (required by Safari/WebKit when collection awaits async probes).
  let collectionError: unknown;
  const payloadPromise = collectSanitizedDesktopDiagnosticsJson().catch((error) => {
    collectionError = error;
    throw error;
  });
  const writePromise =
    typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function"
      ? navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": payloadPromise.then((text) => new Blob([text], { type: "text/plain" })),
          }),
        ])
      : payloadPromise.then((text) => navigator.clipboard.writeText(text));
  void writePromise
    .then(() => {
      diagnosticsStatus.textContent = "Copied sanitized diagnostics JSON.";
    })
    .catch((error) => {
      diagnosticsStatus.textContent = `Could not copy diagnostics: ${errorText(collectionError ?? error)}`;
    })
    .finally(() => {
      copyDiagnosticsButton.disabled = false;
    });
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function mountRepository(vm: KernelHandle, signal: AbortSignal, menuBundle?: MenuBundle): Promise<Cvmfs | undefined> {
  let fs: Cvmfs | undefined;
  try {
    const [{ default: initSqlJs }, { default: sqliteWasm }] = await Promise.all([
      import("sql.js"),
      import("sql.js/dist/sql-wasm.wasm?url"),
    ]);
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite, activity, disk: await cacheManager.storage,
      onContainerLoading: build => cacheManager.containerLoading(build) });
    signal.throwIfAborted();
    repoStatus.textContent = "Mounting CVMFS…";
    await vm.mount(rawRoot, fs, { readOnly: true, timeout: 180_000 });
    await vm.mount(mountPath, archiveOverlay(fs, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
    signal.throwIfAborted();
    await cacheManager.connected(vm, fs);
    activeCvmfs = fs;
    repoStatus.textContent = "Loading Neurodesk applications…";
  } catch (error) {
    fs?.close();
    if (activeCvmfs === fs) activeCvmfs = undefined;
    if (signal.aborted) return;
    cacheManager.disconnected();
    repoStatus.textContent = "CVMFS unavailable";
    appendLog(`\n${errorText(error)}\n`);
    return;
  }
  try {
    try { await restoreApplicationMenu(vm, fs.snapshot.rootCatalog, menuBundle, signal); }
    catch (error) { appendLog(`\nLoading menu from CVMFS: ${errorText(error)}\n`); }
    signal.throwIfAborted();
    const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], {
      user: "user", timeout: 180_000,
      signal,
    });
    if (menu.stdout) appendLog(`\n${menu.stdout}`);
    if (menu.stderr) appendLog(`\n${menu.stderr}`);
    if (menu.exitCode !== 0) throw new Error(`Neurodesk menu setup exited with code ${menu.exitCode}`);
    repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision}`;
    return fs;
  } catch (error) {
    if (signal.aborted) return;
    repoStatus.textContent = "Application catalog unavailable";
    appendLog(`\n${errorText(error)}\n`);
  }
}

function attachDesktopDisplay(vm: WorkerKernel, signal: AbortSignal): HTMLCanvasElement {
  const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;
  desktop.dataset.scale = desktopScaleMode;
  attachedDesktop = attachDesktop(vm, canvas, signal, {
    size: (host) => desktopSize(host, { scaleMode: desktopScaleMode }),
    dpr: currentScaleDpr,
  });
  displayScaleButton.disabled = false;
  return canvas;
}

function activateDesktopSessionUi(vm: WorkerKernel, canvas: HTMLCanvasElement, signal: AbortSignal): void {
  enableTouchControls(vm, canvas, signal, appendLog);
  enableFolderSharing(vm, appendLog, signal);
  overlay.hidden = true;
  if (document.activeElement === document.body) canvas.focus({ preventScroll: true });
}

const memoryFallbackMiB = Object.freeze([
  3072, 2560, 2048, 1792, 1536, 1280, 1024, 768, 512, 384, 256, 192, 128, 96, 64,
]);

async function boot(): Promise<void> {
  let vm: WorkerKernel | undefined;
  let failed = false;
  const session = new AbortController();
  const bootDeadline = new AbortController();
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    activeCvmfs = undefined;
    attachedDesktop = undefined;
    displayScaleButton.disabled = true;
    session.abort();
    void (vm ? vm.stop().catch(() => {}) : Promise.resolve()).finally(() => void cacheManager.vmStopped());
    status.textContent = errorText(error);
    appendLog(`\n${errorText(error)}\n`);
    progressBar.hidden = streamLabel.hidden = streamBar.hidden = true;
    overlay.hidden = false;
    retry.hidden = false;
  };

  retry.addEventListener("click", () => location.reload(), { once: true });
  // A slow radio may make steady progress for several minutes.
  let bootTimeout: ReturnType<typeof setTimeout>;
  let starting = true;
  function bootActivity() {
    if (!starting) return;
    clearTimeout(bootTimeout);
    bootTimeout = setTimeout(() => bootDeadline.abort(new Error("No startup progress for two minutes.")), 120_000);
  }
  bootActivity();
  try {
    const cpus = await prepareCpus(appendLog);
    if (!cpus) return;
    progress.finish("workers");
    const image = await desktopImage(streamLabel, streamBar,
      AbortSignal.any([session.signal, bootDeadline.signal]), bootActivity);
    const touch = matchMedia("(pointer: coarse)").matches;
    vm = await createKernel({
      cpus,
      cmdline: "console=hvc0 rdinit=/init" + (touch ? " neurodesktop.touch=1" : ""),
      kernel: kernelWasm,
      distro: { kind: "http", url: image.url, readOnly: true, chunkSize: new URL(image.url).searchParams.has("desktop") ? 16384 : 262144 },
      onProgress: event => { bootActivity(); progress.kernel(event); },
      worker: true,
      memoryMiB: 4096,
      memoryFallbackMiB: [...memoryFallbackMiB],
      display: desktopSize(desktop),
      gpu: true,
      gl: typeof WebGL2RenderingContext !== "undefined" ? { forwarder: false } : false,
      vk: "gpu" in navigator,
      signal: bootDeadline.signal,
      log: (message) => appendLog(`${message}\n`),
    });
    void vm.exited.then((result) => {
      void cacheManager.vmStopped();
      fail(new Error(`Neurodesktop stopped (${result.reason ?? result.kind}).`));
    });
    const decoder = new TextDecoder();
    void vm.output.pipeTo(new WritableStream({
      write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
      close: () => appendLog(decoder.decode()),
    })).catch((error) => appendLog(`\n${errorText(error)}\n`));

    starting = false;
    clearTimeout(bootTimeout!);
    // Prewarm CVMFS verification & SQLite chunks in the background while the desktop boots.
    void import("sql.js").catch(() => {});
    void import("node-forge").catch(() => {});
    const online = (await vm.stats()).cpus;
    document.querySelector("#memory")!.textContent = `${vm.memoryMiB} MiB RAM · ${online} vCPU${online === 1 ? "" : "s"}`;
    const canvas = attachDesktopDisplay(vm, session.signal);
    // The filesystem is range-read on demand. A cold CDN boot can take
    // longer to reach the first guest command than the SDK's default 30 s.
    const ready = await vm.exec("/bin/true", [], { user: "user", timeout: 600_000, signal: session.signal });
    if (ready.exitCode) throw new Error("Guest services failed to start.");
    // Start the optional virpipe socket after the command service is available.
    // The native KMS desktop already uses the virtio-gpu render node.
    if (vm.gl) void vm.exec("/usr/bin/kwbox", ["vtest", "bridge", "--link", "vsock:2:1019", "--daemon"], {
      user: "root", signal: session.signal,
    }).then(result => { if (result.exitCode) appendLog(result.stderr); }).catch(error => appendLog(errorText(error)));
    progress.finish("kernel", "vm", "guest");
    await waitForDesktop(vm, session.signal);
    if (failed) return;
    progress.finish("desktop");
    enableDesktopLaunchers(vm, canvas, session.signal, appendLog);
    image.close();
    activateDesktopSessionUi(vm, canvas, session.signal);
    enableDesktopReadyLauncher(vm, canvas, session.signal, appendLog);
    // Application discovery can finish after the desktop becomes interactive.
    const [filesystem] = await Promise.all([
      mountRepository(vm, session.signal, image.menu),
      installNiimathGzip(vm, "apptainer"),
    ]);
    if (session.signal.aborted) return;
    if (filesystem) {
      try {
        const catalog = await createApplicationCatalog(vm, filesystem);
        await vm.mount("/run/neurodesk-availability", availabilityFiles(catalog.builds, id => {
          document.dispatchEvent(new CustomEvent("neurodesk-unavailable", { detail: id }));
        }, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
        if (!session.signal.aborted) cacheManager.desktopReady(catalog);
      }
      catch (error) {
        if (session.signal.aborted) return;
        cacheManager.disconnected();
        appendLog(`\nApplication library unavailable: ${errorText(error)}\n`);
      }
    } else cacheManager.disconnected();
  } catch (error) {
    fail(bootDeadline.signal.reason ?? error);
  } finally {
    starting = false;
    clearTimeout(bootTimeout!);
  }
}

const startupParams = new URLSearchParams(location.search);
const isLoopback = location.hostname === "127.0.0.1" || location.hostname === "localhost";
if (isLoopback && startupParams.get("e2e") === "1" && startupParams.get("noboot") === "1") {
  void import("./desktop-e2e-hooks.ts").then(({ installDesktopE2EHooks }) => {
    installDesktopE2EHooks({
      attachDesktopDisplay,
      activateDesktopSessionUi,
      appendLog,
      setMockCvmfs: (fs) => {
        activeCvmfs = fs;
      },
    });
  });
} else {
  void boot();
}
