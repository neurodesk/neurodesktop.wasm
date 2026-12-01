import { attachDesktop, desktopSize } from "./display.ts";
import { prepareCpus } from "./cpus.ts";
import { enableFolderSharing } from "./sharing.ts";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import kernelWasm from "unkernel/unkernel.wasm?url";
import { createKernel, type KernelHandle } from "unkernel/web";
import { Cvmfs } from "./cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";

import "./style.css";

const desktop = document.querySelector<HTMLElement>("#desktop")!;
const overlay = document.querySelector<HTMLElement>("#boot")!;
const status = document.querySelector<HTMLElement>("#status")!;
const repoStatus = document.querySelector<HTMLElement>("#repository")!;
const retry = document.querySelector<HTMLButtonElement>("#retry")!;
const log = document.querySelector<HTMLElement>("#log")!;
const image = new URL(`${import.meta.env.BASE_URL}images/neurodesktop.erofs`, document.baseURI).href;

function appendLog(message: string): void {
  log.textContent = ((log.textContent ?? "") + message).slice(-20_000);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function mountRepository(vm: KernelHandle): Promise<void> {
  let fs: Cvmfs | undefined;
  try {
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    fs = await Cvmfs.open({ repository, mirrors, masterKey, sqlite });
    await vm.mount(mountPath, fs, { readOnly: true, timeout: 60_000 });
    repoStatus.textContent = "Loading Neurodesk applications…";
  } catch (error) {
    fs?.close();
    repoStatus.textContent = "CVMFS unavailable";
    appendLog(`\n${errorText(error)}\n`);
    return;
  }
  try {
    const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], {
      user: "user",
      signal: AbortSignal.timeout(180_000),
    });
    if (menu.stdout) appendLog(`\n${menu.stdout}`);
    if (menu.stderr) appendLog(`\n${menu.stderr}`);
    if (menu.exitCode !== 0) throw new Error(`Neurodesk menu setup exited with code ${menu.exitCode}`);
    repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision}`;
  } catch (error) {
    repoStatus.textContent = "Application catalog unavailable";
    appendLog(`\n${errorText(error)}\n`);
  }
}

const memoryFallbackMiB = Object.freeze([
  3072, 2560, 2048, 1792, 1536, 1280, 1024, 768, 512, 384, 256, 192, 128, 96, 64,
]);

async function boot(): Promise<void> {
  let vm: KernelHandle | undefined;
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
    overlay.hidden = false;
    retry.hidden = false;
  };

  retry.addEventListener("click", () => location.reload(), { once: true });
  const bootTimeout = setTimeout(() => bootDeadline.abort(new Error("Unkernel did not boot in time.")), 120_000);
  try {
    const cpus = await prepareCpus(appendLog);
    if (!cpus) return;
    vm = await createKernel({
      cpus,
      kernel: kernelWasm,
      distro: image,
      worker: true,
      memoryMiB: 4096,
      memoryFallbackMiB: [...memoryFallbackMiB],
      display: desktopSize(desktop),
      gpu: true,
      gl: typeof WebGL2RenderingContext !== "undefined",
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

    clearTimeout(bootTimeout);
    const online = (await vm.stats()).cpus;
    document.querySelector("#memory")!.textContent = `${vm.memoryMiB} MiB RAM · ${online} vCPU${online === 1 ? "" : "s"}`;
    const canvas = document.querySelector<HTMLCanvasElement>("#screen")!;
    attachDesktop(vm, canvas, session.signal);
    status.textContent = "Starting LXDE and loading the Neurodesk catalog…";
    const [panel] = await Promise.all([
      vm.exec("/bin/bash", ["-c", "for ((i=0;i<240;i++)); do pgrep -x lxpanel >/dev/null && exit 0; sleep 0.5; done; cat /tmp/neurodesktop-Xorg.log >&2; exit 1"], {
        user: "root", signal: AbortSignal.timeout(150_000),
      }),
      mountRepository(vm),
    ]);
    if (panel.exitCode) throw new Error("LXDE failed to start. " + panel.stderr);
    if (failed) return;
    enableFolderSharing(vm, appendLog);
    overlay.hidden = true;
    canvas.focus();
  } catch (error) {
    fail(bootDeadline.signal.reason ?? error);
  } finally {
    clearTimeout(bootTimeout);
  }
}

void boot();
