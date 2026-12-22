import { archiveOverlay, rawRoot } from "./archives/overlay.ts";
import { setupCacheManager } from "./cache-manager.ts";
import { availabilityFiles, createApplicationCatalog, createLinuxEmuApplicationCatalog } from "./applications.ts";
import { isLinuxEmu, setEngine } from "./engine.ts";
import { createKernel as createLinuxEmuKernel, type KernelHandle as LinuxEmuHandle } from "./linuxemu/web.ts";
import { attachLinuxEmuDesktopUi } from "./linuxemu/desktop-ui.ts";
import { enableLinuxEmuTouchControls } from "./linuxemu/touch-controls.ts";
import { installLinuxEmuModules } from "./linuxemu/modules.ts";
import { transferIndicator } from "./transfers.ts";
import { desktopImage } from "./desktop-image.ts";
import { restoreApplicationMenu, type MenuBundle } from "./menu-bundle.ts";
import { enableDesktopLaunchers, enableDesktopReadyLauncher, waitForDesktop } from "./desktop-session.ts";
import { enableTouchControls } from "./touch-controls.ts";
import { attachDesktop, desktopSize } from "./display.ts";
import { bootProgress } from "./boot-progress.ts";
import { prepareCpus } from "./cpus.ts";
import { enableFolderSharing } from "./sharing.ts";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import kernelWasm from "virtual:desktop-kernel";
import { createKernel, type KernelHandle, type WorkerKernel } from "unkernel/web";
import { Cvmfs } from "./cvmfs/filesystem.ts";
import { installNiimathGzip } from "./container/niimath-gzip.ts";
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";

import { addViewSwitcher } from "./views.ts";
import "./style.css";

const activity = transferIndicator();
const cacheManager = setupCacheManager(repository, activity);
const topbar = document.querySelector<HTMLElement>(".topbar")!;
const controls = topbar.querySelector<HTMLElement>(".controls")!;
addViewSwitcher(topbar, "desktop", controls);
const share = controls.querySelector<HTMLButtonElement>("#share")!;
const sessionPanel = controls.querySelector<HTMLElement>("#diagnostics .panel")!;
const narrowToolbar = matchMedia("(max-width: 30rem)");
function arrangeToolbar() {
  if (narrowToolbar.matches) sessionPanel.prepend(share);
  else {
    controls.querySelector("#transfers")!.before(share);
  }
}
narrowToolbar.addEventListener("change", arrangeToolbar);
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function mountRepository(vm: KernelHandle, signal: AbortSignal, menuBundle?: MenuBundle): Promise<Cvmfs | undefined> {
  let fs: Cvmfs | undefined;
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite, activity, disk: await cacheManager.storage,
      onContainerLoading: build => cacheManager.containerLoading(build) });
    signal.throwIfAborted();
    repoStatus.textContent = "Mounting CVMFS…";
    await vm.mount(rawRoot, fs, { readOnly: true, timeout: 180_000 });
    await vm.mount(mountPath, archiveOverlay(fs, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
    signal.throwIfAborted();
    await cacheManager.connected(vm, fs);
    repoStatus.textContent = "Loading Neurodesk applications…";
  } catch (error) {
    fs?.close();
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
    session.abort();
    void vm?.stop();
    status.textContent = errorText(error);
    appendLog(`\n${errorText(error)}\n`);
    progressBar.hidden = streamLabel.hidden = streamBar.hidden = true;
    overlay.hidden = false;
    retry.hidden = false;
    if (isLinuxEmu() && !document.getElementById("fallback-unkernel")) {
      const fallbackBtn = document.createElement("button");
      fallbackBtn.id = "fallback-unkernel";
      fallbackBtn.type = "button";
      fallbackBtn.textContent = "Switch to ARM64 (unkernel)";
      fallbackBtn.addEventListener("click", () => setEngine("unkernel", true), { once: true });
      retry.insertAdjacentElement("afterend", fallbackBtn);
    }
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

    // Opt-in linuxemu (x86_64 + pure-Ren WebGPU WM + OpenGL/Vulkan + Multi-vCPU SMP)
    if (isLinuxEmu()) {
      document.body.classList.add("engine-linuxemu");
      const size = desktopSize(desktop);
      const leVm = await createLinuxEmuKernel({
        cpus,
        display: size,
        onProgress: event => { bootActivity(); progress.kernel(event as unknown as import("unkernel/web").BootProgress); },
        signal: bootDeadline.signal,
        log: (message) => appendLog(`${message}\n`),
        ioActivity: activity,
      });
      vm = leVm as unknown as WorkerKernel;
      void leVm.exited.then((result) => fail(new Error(`Neurodesktop (linuxemu) stopped (${result.reason ?? result.kind}).`)));
      const decoder = new TextDecoder();
      void leVm.output.pipeTo(new WritableStream({
        write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
        close: () => appendLog(decoder.decode()),
      })).catch((error) => appendLog(`\n${errorText(error)}\n`));

      starting = false;
      clearTimeout(bootTimeout!);
      const online = (await leVm.stats()).cpus;
      const archEl = document.querySelector(".architecture");
      if (archEl) archEl.textContent = "Linux x86_64";
      document.querySelector("#memory")!.textContent = `x86_64 · ${leVm.memoryMiB} MiB · ${online} vCPU${online === 1 ? "" : "s"} · WebGPU`;
      const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;
      await leVm.attachCanvas!(canvas);
      attachDesktop(leVm, canvas, session.signal);
      progress.finish("kernel", "vm", "guest", "desktop");

      const card = document.querySelector<HTMLElement>("#desktop-ready")!;
      let windowCount = 0;
      function syncReadyCard() {
        const busy = windowCount > 0;
        if (busy && card.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        card.hidden = busy;
      }
      const ui = attachLinuxEmuDesktopUi(leVm, canvas, session.signal, appendLog);
      enableLinuxEmuTouchControls(leVm, canvas, session.signal);
      let resolveCatalog!: (cat: import("./applications.ts").ApplicationCatalog) => void;
      let rejectCatalog!: (err: unknown) => void;
      const catalogPromise = new Promise<import("./applications.ts").ApplicationCatalog>((res, rej) => {
        resolveCatalog = res;
        rejectCatalog = rej;
      });
      // Prevent unhandled rejection if CVMFS fails before any `ml` call
      catalogPromise.catch(() => {});
      await installLinuxEmuModules(leVm, {
        getCatalog: () => catalogPromise,
        resolveContainerRoot: (buildId, cvmfsRoot) => cacheManager.resolveContainerRoot(buildId, cvmfsRoot),
        mountPath,
      });
      enableFolderSharing(vm, appendLog);
      overlay.hidden = true;

      const announcement = document.querySelector<HTMLElement>("#desktop-ready-announcement")!;
      for (const button of card.querySelectorAll<HTMLButtonElement>("[data-desktop-launch]")) {
        const launcher = document.getElementById(button.dataset.desktopLaunch!);
        button.addEventListener("click", () => launcher?.click(), { signal: session.signal });
      }
      document.body.setAttribute("data-desktop-ready", "");
      announcement.textContent = "Desktop ready";
      syncReadyCard();
      const unsubscribe = leVm.onWindowCount?.(count => {
        windowCount = count;
        syncReadyCard();
      });
      if (unsubscribe) session.signal.addEventListener("abort", unsubscribe, { once: true });
      if (document.activeElement === document.body) canvas.focus({ preventScroll: true });

      // Connect live CVMFS and populate the full x86_64 Neurodesk application catalog
      try {
        const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
        const fs = await Cvmfs.open({
          repository, mirrors, masterKey, sqlite, activity, disk: await cacheManager.storage,
          onContainerLoading: build => cacheManager.containerLoading(build),
        });
        session.signal.throwIfAborted();
        repoStatus.textContent = "Mounting CVMFS…";
        await leVm.mount(mountPath, fs as unknown as import("./linuxemu/types.ts").Fs, { readOnly: true });
        await cacheManager.connected(leVm as unknown as KernelHandle, fs);
        repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision} (x86_64)`;
        const catalog = await createLinuxEmuApplicationCatalog(fs, mountPath, async (buildId, cvmfsRoot, launcher) => {
          const croot = await cacheManager.resolveContainerRoot(buildId, cvmfsRoot);
          if (launcher?.exec) {
            const safeLabel = launcher.label.replace(/'/g, "'\\''");
            const safeBuild = buildId.replace(/'/g, "'\\''");
            const execCmd = launcher.exec.trim();
            const isSimple = execCmd.length > 0 && !/[;|&<>`$\n]/.test(execCmd) && !/^[^\s]*=/.test(execCmd);
            const runLine = isSimple
              ? `set -- ${execCmd}; _bin=$(command -v "$1" 2>/dev/null || printf '%s' "$1"); shift; "$_bin" "$@"`
              : execCmd;
            await ui.openTerminal({
              title: `${launcher.label} · ${buildId}`,
              containerRoot: croot,
              cmd: "/.singularity.d/actions/exec",
              args: [
                "/bin/sh",
                "-c",
                `printf 'Launching %s (%s)...\\n' '${safeLabel}' '${safeBuild}'; export PATH="$PATH:/run/ren-apps"; export LD_LIBRARY_PATH="/run/ren-gl:/run/ren-vk\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"; cd /data; ${runLine}; rc=$?; if [ "$rc" -ne 0 ]; then printf '\\n[%s exited with code %d]\\n' '${safeLabel}' "$rc"; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi; fi`,
              ],
            });
          } else {
            await ui.openTerminal({
              title: `${buildId} (x86_64)`,
              containerRoot: croot,
              cmd: "/.singularity.d/actions/exec",
              args: ["/bin/sh", "-c", 'export PATH="$PATH:/run/ren-apps"; export LD_LIBRARY_PATH="/run/ren-gl:/run/ren-vk${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"; cd /data; if command -v bash >/dev/null; then exec bash --norc -i; else exec sh -i; fi'],
            });
          }
        });
        if (!session.signal.aborted) {
          resolveCatalog(catalog);
          cacheManager.desktopReady(catalog);
        }
      } catch (error) {
        rejectCatalog(error);
        if (!session.signal.aborted) {
          cacheManager.disconnected();
          repoStatus.textContent = "CVMFS unavailable";
          appendLog(`\n${errorText(error)}\n`);
        }
      }
      return;
    }

    const touch = matchMedia("(pointer: coarse)").matches;
    const mobile = touch || /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent ?? "");
    const explicitCpus = Number(new URLSearchParams(location.search).get("cpus"));
    const unkernelCpus = mobile && !(Number.isInteger(explicitCpus) && explicitCpus > 0) ? 1 : cpus;
    const image = await desktopImage(streamLabel, streamBar,
      AbortSignal.any([session.signal, bootDeadline.signal]), bootActivity, mobile);
    vm = await createKernel({
      cpus: unkernelCpus,
      cmdline: "console=hvc0 rdinit=/init" + (touch ? " neurodesktop.touch=1" : ""),
      kernel: kernelWasm,
      distro: { kind: "http", url: image.url, readOnly: true, chunkSize: new URL(image.url).searchParams.has("desktop") ? 16384 : 262144 },
      onProgress: event => { bootActivity(); progress.kernel(event); },
      worker: true,
      memoryMiB: mobile ? 256 : 4096,
      memoryFallbackMiB: mobile ? [192, 128, 96, 64] : [...memoryFallbackMiB],
      display: desktopSize(desktop),
      gpu: true,
      gl: typeof WebGL2RenderingContext !== "undefined" ? { forwarder: false } : false,
      vk: !mobile && "gpu" in navigator,
      signal: bootDeadline.signal,
      log: (message) => appendLog(`${message}\n`),
    });
    void vm.exited.then((result) => fail(new Error(`Neurodesktop stopped (${result.reason ?? result.kind}).`)));
    const decoder = new TextDecoder();
    void vm.output.pipeTo(new WritableStream({
      write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
      close: () => appendLog(decoder.decode()),
    })).catch((error) => appendLog(`\n${errorText(error)}\n`));

    starting = false;
    clearTimeout(bootTimeout!);
    const online = (await vm.stats()).cpus;
    document.querySelector("#memory")!.textContent = `${vm.memoryMiB} MiB RAM · ${online} vCPU${online === 1 ? "" : "s"}`;
    const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;
    attachDesktop(vm, canvas, session.signal);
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
    enableTouchControls(vm, canvas, session.signal, appendLog);
    enableFolderSharing(vm, appendLog);
    image.close();
    overlay.hidden = true;
    enableDesktopReadyLauncher(vm, canvas, session.signal, appendLog);
    if (document.activeElement === document.body) canvas.focus({ preventScroll: true });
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

void boot();
