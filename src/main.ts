import { archiveOverlay, rawRoot } from "./archives/overlay.ts";
import { setupCacheManager } from "./cache-manager.ts";
import { availabilityFiles, createApplicationCatalog } from "./applications.ts";
import { transferIndicator } from "./transfers.ts";
import { desktopImage } from "./desktop-image.ts";
import { restoreApplicationMenu, type MenuBundle } from "./menu-bundle.ts";
import { setupTouchMenu } from "./touch-menu.ts";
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
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";

import { addViewSwitcher } from "./views.ts";
import "./style.css";

const cacheManager = setupCacheManager(repository);
const activity = transferIndicator();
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

async function mountRepository(vm: KernelHandle, menuBundle?: MenuBundle): Promise<Cvmfs | undefined> {
  let fs: Cvmfs | undefined;
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite, activity, disk: await cacheManager.storage,
      onContainerLoading: build => cacheManager.containerLoading(build) });
    progress.finish("repository");
    await vm.mount(rawRoot, fs, { readOnly: true, timeout: 180_000 });
    await vm.mount(mountPath, archiveOverlay(fs, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
    progress.finish("mount");
    await cacheManager.connected(vm, fs);
    repoStatus.textContent = "Loading Neurodesk applications…";
  } catch (error) {
    progress.finish("repository", "mount", "catalog");
    fs?.close();
    cacheManager.disconnected();
    repoStatus.textContent = "CVMFS unavailable";
    appendLog(`\n${errorText(error)}\n`);
    return;
  }
  try {
    try { await restoreApplicationMenu(vm, fs.snapshot.rootCatalog, menuBundle); }
    catch (error) { appendLog(`\nLoading menu from CVMFS: ${errorText(error)}\n`); }
    const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], {
      user: "user", timeout: 180_000,
      signal: AbortSignal.timeout(180_000),
    });
    if (menu.stdout) appendLog(`\n${menu.stdout}`);
    if (menu.stderr) appendLog(`\n${menu.stderr}`);
    if (menu.exitCode !== 0) throw new Error(`Neurodesk menu setup exited with code ${menu.exitCode}`);
    repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision}`;
    return fs;
  } catch (error) {
    repoStatus.textContent = "Application catalog unavailable";
    appendLog(`\n${errorText(error)}\n`);
  } finally {
    progress.finish("catalog");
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
    vm = await createKernel({
      cpus,
      cmdline: "console=hvc0 rdinit=/init neurodesktop.catalog=wait",
      kernel: kernelWasm,
      distro: { kind: "http", url: image.url, readOnly: true, chunkSize: image.url.includes("&desktop=") ? 16384 : 262144 },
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
    const filesystem = await mountRepository(vm, image.menu);
    const touch = matchMedia("(pointer: coarse)").matches;
    const openTouchMenu = touch ? await setupTouchMenu(vm, session.signal) : undefined;
    const panel = await vm.exec("/bin/bash", ["-c", `
      set -e
      if [[ "$2" == touch ]]; then
        paneldir="$HOME/.config/lxpanel/LXDE/panels"
        mkdir -p "$paneldir" "$HOME/.config/gtk-3.0" "$HOME/.config/openbox"
        # Maximized normal terminals follow Openbox's work area on RandR changes.
        # Auxiliary windows such as terminal preferences keep their default size.
        if [[ ! -e "$HOME/.config/openbox/lxde-rc.xml" ]]; then
          # GIO opens Terminal=true launchers under the Debian alternatives name.
          sed -e '/<\\/applications>/i\\    <application class="Lxterminal" type="normal"><maximized>yes</maximized></application>' \
              -e '/<\\/applications>/i\\    <application class="X-terminal-emulator" type="normal"><maximized>yes</maximized></application>' \
              /etc/xdg/openbox/LXDE/rc.xml > "$HOME/.config/openbox/lxde-rc.xml"
        fi
        if [[ ! -e "$paneldir/panel" ]]; then
          mkdir -p "$HOME/.local/share/applications"
          launcher="$HOME/.local/share/applications/neurodesk-touch-menu.desktop"
          printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=Desktop menu' 'NoDisplay=true' 'Categories=System;' \
            'Icon=/usr/share/lxde/images/lxde-icon.png' 'Exec=/usr/bin/cat /run/neurodesk-touch/menu' > "$launcher"
          awk '
            /^    type = menu$/ {
              print "    type = launchbar"
              print "    Config {"
              print "        Button {"
              print "            id=menu://applications/System/neurodesk-touch-menu.desktop"
              print "        }"
              print "    }"
              replacing = 1
            }
            /^}/ { replacing = 0 }
            replacing { next }
            /^    height=26$/ { print "    height=44"; print "    iconsize=36"; next }
            { print }
          ' /etc/xdg/lxpanel/LXDE/panels/panel > "$paneldir/panel"
        fi
        printf '%s\n' 'menu menuitem { min-height: 44px; }' >> "$HOME/.config/gtk-3.0/gtk.css"
      fi
      touch /run/user/1000/catalog-finished
      for ((i = 0; i < 360; i++)); do
        if xwininfo -name panel 2>/dev/null | grep -q 'Map State: IsViewable'; then
          if [[ "$1" == catalog ]]; then
            for ((j = 0; j < 120; j++)); do
              grep -Fqx '+Neurodesk' "$HOME"/.cache/menus/* 2>/dev/null && exit 0
              sleep .25
            done
            echo "LXPanel is still indexing the application menu." >&2
          fi
          exit 0
        fi
        sleep 0.5
      done
      cat /tmp/neurodesktop-Xorg.log >&2
      exit 1
    `, "wait-panel", filesystem ? "catalog" : "offline", touch ? "touch" : "mouse"],
    { user: "user", env: { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" }, signal: AbortSignal.timeout(200_000) });
    if (panel.exitCode) throw new Error("LXDE failed to start. " + panel.stderr);
    if (panel.stderr) appendLog(panel.stderr);
    progress.finish("desktop");
    if (failed) return;
    enableTouchControls(vm, canvas, session.signal, appendLog, openTouchMenu);
    enableFolderSharing(vm, appendLog);
    if (filesystem) {
      try {
        const catalog = await createApplicationCatalog(vm, filesystem);
        await vm.mount("/run/neurodesk-availability", availabilityFiles(catalog.builds, id => {
          document.dispatchEvent(new CustomEvent("neurodesk-unavailable", { detail: id }));
        }, cacheManager.resolveImage), { readOnly: true, timeout: 180_000 });
        cacheManager.desktopReady(catalog);
      }
      catch (error) {
        cacheManager.disconnected();
        appendLog(`\nApplication library unavailable: ${errorText(error)}\n`);
      }
    } else cacheManager.disconnected();
    image.close();
    overlay.hidden = true;
    canvas.focus();
  } catch (error) {
    fail(bootDeadline.signal.reason ?? error);
  } finally {
    starting = false;
    clearTimeout(bootTimeout!);
  }
}

void boot();
