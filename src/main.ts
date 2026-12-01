import RFB from "@novnc/novnc";
import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import kernelWasm from "unkernel/unkernel.wasm?url";
import { createKernel, type KernelHandle } from "unkernel/web";
import { Cvmfs } from "./cvmfs/filesystem.ts";
import { masterKey, mirrors, mountPath, repository } from "./repository.ts";
import { connectDesktop, VncChannel } from "./vnc.ts";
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
    repoStatus.textContent = `CVMFS · revision ${fs.snapshot.revision}`;
  } catch (error) {
    fs?.close();
    repoStatus.textContent = "CVMFS unavailable";
    appendLog(`\n${errorText(error)}\n`);
    return;
  }
  try {
    const menu = await vm.exec("/usr/local/libexec/neurodesk-menu", [], {
      user: "user",
      signal: AbortSignal.timeout(60_000),
    });
    if (menu.stdout) appendLog(`\n${menu.stdout}`);
    if (menu.stderr) appendLog(`\n${menu.stderr}`);
    if (menu.exitCode !== 0) throw new Error(`Neurodesk menu setup exited with code ${menu.exitCode}`);
  } catch (error) {
    appendLog(`\n${errorText(error)}\n`);
  }
}

async function boot(): Promise<void> {
  let vm: KernelHandle | undefined;
  let channel: VncChannel | undefined;
  let rfb: RFB | undefined;
  let failed = false;
  const bootDeadline = new AbortController();
  const connectionDeadline = new AbortController();
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    connectionDeadline.abort();
    rfb?.disconnect();
    channel?.close();
    void vm?.stop();
    status.textContent = errorText(error);
    appendLog(`\n${errorText(error)}\n`);
    overlay.hidden = false;
    retry.hidden = false;
  };

  retry.addEventListener("click", () => location.reload(), { once: true });
  const bootTimeout = setTimeout(() => bootDeadline.abort(new Error("Unkernel did not boot in time.")), 120_000);
  try {
    vm = await createKernel({
      kernel: kernelWasm,
      distro: image,
      worker: true,
      memoryMiB: 1024,
      signal: bootDeadline.signal,
      log: (message) => appendLog(`${message}\n`),
    });
    void vm.exited.then((result) => fail(new Error(`Neurodesktop stopped (${result.reason ?? result.kind}).`)));
    const decoder = new TextDecoder();
    void vm.output.pipeTo(new WritableStream({
      write: (bytes) => appendLog(decoder.decode(bytes, { stream: true })),
      close: () => appendLog(decoder.decode()),
    })).catch((error) => appendLog(`\n${errorText(error)}\n`));

    status.textContent = "Starting the LXDE session…";
    void mountRepository(vm);
    const timeout = setTimeout(() => connectionDeadline.abort(new Error("The LXDE session did not start in time.")), 90_000);
    try {
      const socket = await connectDesktop(vm, connectionDeadline.signal);
      channel = new VncChannel(socket);
      rfb = new RFB(desktop, channel, { shared: true });
      rfb.scaleViewport = true;
      rfb.resizeSession = true;
      rfb.addEventListener("connect", () => {
        clearTimeout(timeout);
        overlay.hidden = true;
      }, { once: true });
      rfb.addEventListener("disconnect", () => fail(new Error("The desktop connection closed.")), { once: true });
      connectionDeadline.signal.addEventListener("abort", () => fail(connectionDeadline.signal.reason), { once: true });
      void channel.receive().finally(() => clearTimeout(timeout));
    } catch (error) {
      clearTimeout(timeout);
      throw connectionDeadline.signal.reason ?? error;
    }
  } catch (error) {
    fail(bootDeadline.signal.reason ?? error);
  } finally {
    clearTimeout(bootTimeout);
  }
}

void boot();
