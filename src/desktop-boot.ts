import { Workspace } from "./app/files.ts";
import { archiveOverlay, rawRoot } from "./archives/overlay.ts";
import { setupCacheManager } from "./cache-manager.ts";
import { availabilityFiles, createApplicationCatalog, createLinuxEmuApplicationCatalog } from "./applications.ts";
import { isLinuxEmu, setEngine } from "./engine.ts";
import { createKernel as createLinuxEmuKernel } from "./linuxemu/web.ts";
import { attachLinuxEmuDesktopUi } from "./linuxemu/desktop-ui.ts";
import { enableLinuxEmuTouchControls } from "./linuxemu/touch-controls.ts";
import { installLinuxEmuModules } from "./linuxemu/modules.ts";
import { transferIndicator } from "./transfers.ts";
import { desktopImage } from "./desktop-image.ts";
import {
  extractApplicationsFromMenuTarGz,
  fetchMenuBundleBytes,
  restoreApplicationMenu,
  type MenuBundle,
  type PrefetchedMenuBundle,
} from "./menu-bundle.ts";
import { enableDesktopLaunchers, enableDesktopReadyLauncher, waitForDesktop } from "./desktop-session.ts";
import { enableTouchControls } from "./touch-controls.ts";
import { attachDesktop, desktopSize, type AttachedDesktop } from "./display.ts";
import { bootProgress } from "./boot-progress.ts";
import { prepareCpus } from "./cpus.ts";
import { enableFolderSharing } from "./sharing.ts";
import { createDesktopMountableRuntime, mountDesktopDataPanel } from "./desktop-data-panel.ts";
import { LazyLocalMounts } from "./storage/local-mounts-lazy.ts";
import { LocalMemoryFs } from "./storage/memory-fs.ts";
import { OpfsPersistence } from "./storage/opfs.ts";
import kernelWasm from "virtual:desktop-kernel";
import { createKernel, type KernelHandle, type WorkerKernel } from "unkernel/web";
import { Cvmfs } from "./cvmfs/filesystem.ts";
import { installNiimathGzip } from "./container/niimath-gzip.ts";
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";
import type { DesktopE2EHost } from "./desktop-e2e-hooks.ts";
import { errorText } from "./desktop-shell.ts";

export interface DesktopShellDeps {
  appendLog: (message: string) => void;
}

export interface DesktopRuntime {
  boot(): Promise<void>;
  beforeNavigate(): Promise<boolean>;
  collectDiagnosticsJson(): Promise<string>;
  e2eHost: DesktopE2EHost;
}

const memoryFallbackMiB = Object.freeze([
  3072, 2560, 2048, 1792, 1536, 1280, 1024, 768, 512, 384, 256, 192, 128, 96, 64,
]);

/**
 * Deferred Full Desktop runtime controller loaded dynamically by `src/main.ts`
 * so `index.html` paints its toolbar, view switcher, and boot splash immediately.
 */
export function initDesktopRuntime(shell: DesktopShellDeps): DesktopRuntime {
  const { appendLog } = shell;
  const activity = transferIndicator();
  const cacheManager = setupCacheManager(repository, activity);

  const desktop = document.querySelector<HTMLElement>("#desktop")!;
  const overlay = document.querySelector<HTMLElement>("#boot")!;
  const status = document.querySelector<HTMLElement>("#status")!;
  const repoStatus = document.querySelector<HTMLElement>("#repository")!;
  const retry = document.querySelector<HTMLButtonElement>("#retry")!;
  const displayScaleButton = document.querySelector<HTMLButtonElement>("#display-scale")!;
  const progressBar = document.querySelector<HTMLProgressElement>("#boot-progress")!;
  const streamLabel = document.querySelector<HTMLElement>("#desktop-transfer")!;
  const streamBar = document.querySelector<HTMLProgressElement>("#desktop-progress")!;
  const persistStatus = document.querySelector<HTMLElement>("#persist-status");
  const progress = bootProgress(progressBar, status);

  const workspace = new Workspace(new LocalMemoryFs());
  const localMounts = new LazyLocalMounts({ workspace });
  localMounts.prewarm();

  let dataMountFailed = false;
  let dataPanel: ReturnType<typeof mountDesktopDataPanel> | undefined;
  const opfs = new OpfsPersistence(workspace, {
    onError: (msg) => {
      appendLog(`\nOPFS /data: ${msg}\n`);
      dataPanel?.syncPersistUi();
    },
    onStateChange: () => dataPanel?.syncPersistUi(),
  });

  dataPanel = mountDesktopDataPanel({
    workspace,
    opfs,
    localMounts,
    isDataMountFailed: () => dataMountFailed,
    getActiveDiskCache: () => cacheManager.storage.catch(() => undefined),
    appendLog,
  });

  const opfsInitPromise = opfs
    .initOnStartup({
      onProgress: (msg) => {
        if (persistStatus && !dataMountFailed) persistStatus.textContent = msg;
      },
    })
    .catch((err) => {
      appendLog(`\nOPFS startup: ${errorText(err)}\n`);
    })
    .finally(async () => {
      dataPanel?.syncPersistUi();
      await localMounts.restore().catch(() => {});
      dataPanel?.enableMountButton();
      const bundleUrl = new URLSearchParams(location.search).get("bundle")?.trim();
      if (bundleUrl) {
        void import("./storage/hosted-bundle-ui.ts")
          .then(({ handleHostedBundleParam }) =>
            handleHostedBundleParam(bundleUrl, {
              workspace,
              opfs,
              onStatus: (msg) => appendLog(`\nWorkshop bundle: ${msg}\n`),
              onImported: () => dataPanel?.refreshUsage(),
            }),
          )
          .catch((err) => appendLog(`\nWorkshop bundle failed: ${errorText(err)}\n`));
      }
    });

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

  async function collectDiagnosticsJson(): Promise<string> {
    const [
      { buildSanitizedDiagnosticsReport, cvmfsDiagnosticsFromRuntime, probeWebGpuMainThread },
      { getStorageSummary },
    ] = await Promise.all([import("./diagnostics.ts"), import("./storage/storage-summary.ts")]);
    const disk = await cacheManager.storage.catch(() => undefined);
    const [webgpu, storage] = await Promise.all([
      probeWebGpuMainThread(),
      getStorageSummary(repository, opfs, disk),
    ]);
    const cvmfs = cvmfsDiagnosticsFromRuntime(
      activeCvmfs ? { cvmfs: activeCvmfs } : undefined,
      repository,
    );
    const report = buildSanitizedDiagnosticsReport({
      view: "desktop",
      appVersion: "1.0.0",
      webgpu,
      cvmfs,
      storage,
    });
    return JSON.stringify(report, null, 2);
  }

  async function openCvmfs(signal: AbortSignal): Promise<Cvmfs> {
    const [{ default: initSqlJs }, { default: sqliteWasm }] = await Promise.all([
      import("sql.js"),
      import("sql.js/dist/sql-wasm.wasm?url"),
    ]);
    signal.throwIfAborted();
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    return Cvmfs.open({
      repository,
      mirrors,
      masterKey,
      sqlite,
      activity,
      disk: await cacheManager.storage,
      signal,
      onContainerLoading: (build) => cacheManager.containerLoading(build),
    });
  }

  async function mountRepository(
    vm: KernelHandle,
    signal: AbortSignal,
    menuBundle?: MenuBundle,
    preopened?: Promise<Cvmfs>,
    prefetchedMenu?: Promise<PrefetchedMenuBundle>,
  ): Promise<Cvmfs | undefined> {
    let fs: Cvmfs | undefined;
    let bundleMatches = false;
    try {
      cacheManager.loadingStatus("Connecting to CVMFS…");
      fs = await (preopened ?? openCvmfs(signal));
      signal.throwIfAborted();
      repoStatus.textContent = "Mounting CVMFS…";
      cacheManager.loadingStatus("Mounting CVMFS repository…");
      await vm.mount(rawRoot, fs, { readOnly: true, timeout: 180_000 });
      await vm.mount(mountPath, archiveOverlay(fs, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
      signal.throwIfAborted();
      await cacheManager.connected(vm, fs);
      activeCvmfs = fs;
      repoStatus.textContent = "Loading Neurodesk applications…";
      bundleMatches = Boolean(
        menuBundle && menuBundle.catalog === fs.snapshot.rootCatalog && /^[a-f0-9]{64}$/.test(menuBundle.sha256),
      );
      cacheManager.loadingStatus(
        bundleMatches
          ? "Loading Neurodesk application catalog…"
          : "Indexing Neurodesk applications from live CVMFS (this can take ~1 minute after a CVMFS update)…",
      );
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
      if (bundleMatches) {
        try {
          const prefetched = prefetchedMenu
            ? await prefetchedMenu.catch((): PrefetchedMenuBundle => ({ status: "failed" }))
            : undefined;
          await restoreApplicationMenu(vm, fs.snapshot.rootCatalog, menuBundle, signal, prefetched);
        } catch (error) {
          cacheManager.loadingStatus("Indexing Neurodesk applications from live CVMFS…");
          appendLog(`\nLoading menu from CVMFS: ${errorText(error)}\n`);
        }
      }
      signal.throwIfAborted();
      const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], {
        user: "user",
        timeout: 180_000,
        signal,
      });
      if (menu.stdout) appendLog(`\n${menu.stdout}`);
      if (menu.stderr) appendLog(`\n${menu.stderr}`);
      if (menu.exitCode !== 0) throw new Error(`Neurodesk menu setup exited with code ${menu.exitCode}`);
      repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision}`;
      cacheManager.loadingStatus("Finalizing Neurodesk application catalog…");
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
      void localMounts.attachRuntime(undefined).catch(() => {});
      void (vm ? vm.stop().catch(() => {}) : Promise.resolve()).finally(() => void cacheManager.vmStopped());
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
          onProgress: (event) => {
            bootActivity();
            progress.kernel(event as unknown as import("unkernel/web").BootProgress);
          },
          signal: bootDeadline.signal,
          log: (message) => appendLog(`${message}\n`),
          ioActivity: activity,
        });
        vm = leVm as unknown as WorkerKernel;
        void leVm.exited.then((result) => {
          void cacheManager.vmStopped();
          fail(new Error(`Neurodesktop (linuxemu) stopped (${result.reason ?? result.kind}).`));
        });
        const decoder = new TextDecoder();
        void leVm.output
          .pipeTo(
            new WritableStream({
              write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
              close: () => appendLog(decoder.decode()),
            }),
          )
          .catch((error) => appendLog(`\n${errorText(error)}\n`));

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
        catalogPromise.catch(() => {});
        await installLinuxEmuModules(leVm, {
          getCatalog: () => catalogPromise,
          resolveContainerRoot: (buildId, cvmfsRoot) => cacheManager.resolveContainerRoot(buildId, cvmfsRoot),
          mountPath,
        });
        enableFolderSharing(vm, appendLog, session.signal);
        overlay.hidden = true;

        const announcement = document.querySelector<HTMLElement>("#desktop-ready-announcement")!;
        for (const button of card.querySelectorAll<HTMLButtonElement>("[data-desktop-launch]")) {
          const launcher = document.getElementById(button.dataset.desktopLaunch!);
          button.addEventListener("click", () => launcher?.click(), { signal: session.signal });
        }
        document.body.setAttribute("data-desktop-ready", "");
        announcement.textContent = "Desktop ready";
        syncReadyCard();
        const unsubscribe = leVm.onWindowCount?.((count) => {
          windowCount = count;
          syncReadyCard();
        });
        if (unsubscribe) session.signal.addEventListener("abort", unsubscribe, { once: true });
        if (document.activeElement === document.body) canvas.focus({ preventScroll: true });

        // Connect live CVMFS and populate the full x86_64 Neurodesk application catalog
        try {
          const fs = await openCvmfs(session.signal);
          session.signal.throwIfAborted();
          repoStatus.textContent = "Mounting CVMFS…";
          await leVm.mount(mountPath, fs as unknown as import("./linuxemu/types.ts").Fs, { readOnly: true });
          await cacheManager.connected(leVm as unknown as KernelHandle, fs);
          activeCvmfs = fs;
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

      const image = await desktopImage(
        streamLabel,
        streamBar,
        AbortSignal.any([session.signal, bootDeadline.signal]),
        bootActivity,
      );
      // Immediately fetch & preview applications.json from the SHA-256 verified menu bundle
      // while Linux boots so users can browse/search all 340+ Neurodesk apps in <1s.
      const prefetchedMenu: Promise<PrefetchedMenuBundle> | undefined = image.menu
        ? fetchMenuBundleBytes(image.menu, session.signal).then(
            async (bytes): Promise<PrefetchedMenuBundle> => {
              if (!bytes) return { status: "failed" };
              if (!session.signal.aborted) {
                try {
                  const previewBuilds = await extractApplicationsFromMenuTarGz(bytes);
                  if (!session.signal.aborted && previewBuilds.length > 0) {
                    cacheManager.previewCatalog(previewBuilds);
                  }
                } catch {}
              }
              return { status: "ok", bytes };
            },
            (): PrefetchedMenuBundle => ({ status: "failed" }),
          )
        : undefined;
      const touch = matchMedia("(pointer: coarse)").matches;
      vm = await createKernel({
        cpus,
        cmdline: "console=hvc0 rdinit=/init" + (touch ? " neurodesktop.touch=1" : ""),
        kernel: kernelWasm,
        distro: {
          kind: "http",
          url: image.url,
          readOnly: true,
          chunkSize: new URL(image.url).searchParams.has("desktop") ? 16384 : 262144,
        },
        onProgress: (event) => {
          bootActivity();
          progress.kernel(event);
        },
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
      void vm.output
        .pipeTo(
          new WritableStream({
            write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
            close: () => appendLog(decoder.decode()),
          }),
        )
        .catch((error) => appendLog(`\n${errorText(error)}\n`));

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
      // Mount shared OPFS-backed /data workspace before XFCE/apps start so files persist
      // and stay shared across Full Desktop, JupyterLite, Containers, and VS Code.
      await opfsInitPromise;
      try {
        await vm.mount("/data", workspace.memory, { readOnly: false, timeout: 60_000 });
        dataMountFailed = false;
        await localMounts.attachRuntime(createDesktopMountableRuntime(vm, workspace, session.signal)).catch((err) => {
          appendLog(`\nCould not attach local /data folders to desktop VM: ${errorText(err)}\n`);
        });
      } catch (err) {
        dataMountFailed = true;
        appendLog(`\nCould not mount persistent /data workspace: ${errorText(err)}\n`);
        await opfs.suspend("Guest /data mount failed").catch(() => {});
        dataPanel?.syncPersistUi();
      }
      // Start the optional virpipe socket after the command service is available.
      // The native KMS desktop already uses the virtio-gpu render node.
      if (vm.gl) {
        void vm
          .exec("/usr/bin/kwbox", ["vtest", "bridge", "--link", "vsock:2:1019", "--daemon"], {
            user: "root",
            signal: session.signal,
          })
          .then((result) => {
            if (result.exitCode) appendLog(result.stderr);
          })
          .catch((error) => appendLog(errorText(error)));
      }
      progress.finish("kernel", "vm", "guest");
      // Overlap CVMFS discovery/SQLite verification with Xorg/XFCE startup so Applications
      // populate immediately once the desktop becomes interactive.
      cacheManager.loadingStatus("Connecting to CVMFS while desktop starts…");
      const preopenedCvmfs = openCvmfs(session.signal);
      // Prevent unhandled rejection if boot aborts before mountRepository awaits preopenedCvmfs,
      // and close any opened handle if the session aborts before mount completes.
      void preopenedCvmfs.then(
        (fs) => {
          if (session.signal.aborted) fs.close();
        },
        () => {},
      );
      session.signal.addEventListener(
        "abort",
        () => {
          void preopenedCvmfs.then((fs) => fs.close(), () => {});
        },
        { once: true },
      );
      await waitForDesktop(vm, session.signal);
      if (failed) return;
      progress.finish("desktop");
      enableDesktopLaunchers(vm, canvas, session.signal, appendLog);
      image.close();
      activateDesktopSessionUi(vm, canvas, session.signal);
      enableDesktopReadyLauncher(vm, canvas, session.signal, appendLog);
      // Application discovery can finish after the desktop becomes interactive.
      const [filesystem] = await Promise.all([
        mountRepository(vm, session.signal, image.menu, preopenedCvmfs, prefetchedMenu),
        installNiimathGzip(vm, "apptainer"),
      ]);
      if (session.signal.aborted) return;
      if (filesystem) {
        try {
          const catalog = await createApplicationCatalog(vm, filesystem);
          await vm.mount(
            "/run/neurodesk-availability",
            availabilityFiles(
              catalog.builds,
              (id) => {
                document.dispatchEvent(new CustomEvent("neurodesk-unavailable", { detail: id }));
              },
              cacheManager.resolveImage,
            ),
            { readOnly: true, timeout: 180_000 },
          );
          if (!session.signal.aborted) cacheManager.desktopReady(catalog);
        } catch (error) {
          if (session.signal.aborted) return;
          cacheManager.disconnected();
          appendLog(`\nApplication library unavailable: ${errorText(error)}\n`);
        }
      } else {
        cacheManager.disconnected();
      }
    } catch (error) {
      fail(bootDeadline.signal.reason ?? error);
    } finally {
      starting = false;
      clearTimeout(bootTimeout!);
    }
  }

  return {
    boot,
    beforeNavigate: () => opfs.beforeNavigate(),
    collectDiagnosticsJson,
    e2eHost: {
      attachDesktopDisplay,
      activateDesktopSessionUi,
      appendLog,
      setMockCvmfs: (fs) => {
        activeCvmfs = fs;
      },
      workspace,
      localMounts,
      attachDataMountRuntime: (vm, signal) =>
        localMounts.attachRuntime(createDesktopMountableRuntime(vm, workspace, signal)),
      detachDataMountRuntime: () => localMounts.attachRuntime(undefined),
      refreshDataUsage: () => dataPanel?.refreshUsage() ?? Promise.resolve(),
      waitOpfsReady: () => opfsInitPromise.then(() => undefined),
    },
  };
}
