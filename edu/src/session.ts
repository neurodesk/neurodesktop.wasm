import initSqlJs from "sql.js";
import sqliteWasm from "sql.js/dist/sql-wasm.wasm?url";
import { MemoryFs, type HostCommandContext } from "unkernel/web";
import { bootContainerKernel } from "../../src/container/boot.ts";
import { PythonKernel } from "../../src/container/kernel.ts";
import { ContainerRuntime } from "../../src/container/runtime.ts";
import { countingFetch } from "../../src/container/traffic.ts";
import { pageConfig, route, siteBase, type PageConfig } from "./config.ts";
import { dataladCommand, fetchCommand, plan } from "./fetchers.ts";
import { Modules } from "./modules.ts";
import prelude from "./prelude.py?raw";
import { status } from "./ui.ts";

/**
 * One runtime per page: the Linux kernel with CVMFS, the shared /data
 * workspace, and the notebook kernel. Cells and the workspace dock use the
 * same one. Nothing loads until the reader starts it.
 */
export const workspace = new MemoryFs();

let config: { route: string; page: PageConfig } | undefined;
let runtime: Promise<ContainerRuntime> | undefined;
let kernel: Promise<PythonKernel> | undefined;
let modules: { build: string; instance: Modules } | undefined;
let hostBuild: { host: string; promise: Promise<string> } | undefined;
/** The page whose settings the running kernel was started with. */
let kernelRoute = "";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The page's settings, or the defaults for a page without any. */
export async function settings(targetRoute?: string): Promise<PageConfig> {
  // MyST navigates between pages without reloading, so look the page up for the requested route.
  const here = targetRoute ?? route();
  if (config?.route !== here) config = { route: here, page: (await pageConfig(here)) ?? { host: "neurodesktop-lite" } };
  return config.page;
}

/** `nd`: what the guest asks the page to do (see prelude.py). */
async function hostCommand(ctx: HostCommandContext): Promise<number | string> {
  const page = await settings();
  const [command, ...args] = ctx.args;
  switch (command) {
    case "plan":
      return plan(args[0], args.slice(1));
    case "fetch":
      return fetchCommand(ctx, page.data);
    case "datalad":
      return dataladCommand(ctx, page.data, workspace);
    case "module": {
      const [action, ...names] = args;
      const system = await moduleSystem();
      if (action === "load") {
        const text = await system.load(names[0], (message) => status.show(message));
        status.show("Ready", "ready");
        return text;
      }
      if (action === "unload") {
        await system.unload(names[0]);
        return 0;
      }
      if (action === "purge") {
        await system.purge();
        return 0;
      }
      if (action === "avail") return system.avail(names);
      throw new Error(`module ${action}: not available in the browser`);
    }
    default:
      throw new Error(`nd: unknown request ${command ?? ""}`);
  }
}

/** What first asked for the runtime, so a reload for isolation can resume it. */
let starter: "kernel" | "dock" = "kernel";

export function startedFrom(what: "kernel" | "dock"): void {
  if (!runtime) starter = what;
}

/** Isolation lets the kernel use several vCPUs; it needs the site's service worker. */
async function vcpus(): Promise<number | undefined> {
  if (crossOriginIsolated) return undefined;
  const key = `nd-isolation:${location.pathname}`;
  let tried = false;
  try {
    tried = sessionStorage.getItem(key) !== null;
  } catch {
    tried = true;
  }
  if (!tried && "serviceWorker" in navigator) {
    try {
      const scope = siteBase.pathname;
      await navigator.serviceWorker.register(new URL("neurodesk-sw.js", siteBase), { scope });
      await navigator.serviceWorker.ready;
      sessionStorage.setItem(key, "1");
      sessionStorage.setItem(starter === "dock" ? "nd-autostart-dock" : "nd-autostart", location.pathname);
      status.show("Reloading the page once to allow several CPU cores…");
      location.reload();
      return new Promise<never>(() => {});
    } catch {
      // Fall through to one vCPU.
    }
  }
  return 1;
}

async function resolveHost(run: ContainerRuntime, host: string): Promise<string> {
  const tools = await run.tools();
  if (/_\d{8}$/.test(host)) return host;
  const builds = tools.get(host);
  if (!builds?.length) throw new Error(`The container ${host} has no arm64 build on CVMFS`);
  return builds[0].id;
}

export function getRuntime(): Promise<ContainerRuntime> {
  runtime ??= (async () => {
    const cpus = await vcpus();
    status.show("Starting Linux in your browser and connecting to Neurodesk's CVMFS…");
    const started = performance.now();
    const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
    const run = await ContainerRuntime.start({
      sqlite,
      workspace,
      fetch: countingFetch((stats) => status.traffic(stats)),
      boot: (mounts) => bootContainerKernel({
        mounts, cpus, log: () => {}, serviceWorker: new URL("neurodesk-sw.js", siteBase).href,
        commands: { nd: hostCommand },
      }),
    });
    status.show(`Linux started in ${((performance.now() - started) / 1000).toFixed(0)} s`, "busy");
    return run;
  })();
  runtime.catch((error) => {
    status.show(`Could not start: ${errorText(error)}`, "error");
    runtime = undefined;
  });
  return runtime;
}

async function moduleSystem(): Promise<Modules> {
  const run = await getRuntime();
  const build = await getHostBuild(kernelRoute || undefined);
  if (modules?.build !== build) {
    const previous = modules?.instance;
    modules = { build, instance: new Modules(run, build) };
    void previous?.purge().catch(() => {});
  }
  return modules.instance;
}

export async function getHostBuild(targetRoute?: string): Promise<string> {
  const host = (await settings(targetRoute)).host;
  if (hostBuild?.host !== host) {
    const promise = (async () => resolveHost(await getRuntime(), host))();
    hostBuild = { host, promise };
    promise.catch(() => {
      if (hostBuild?.promise === promise) hostBuild = undefined;
    });
  }
  return hostBuild.promise;
}

/** The notebook kernel, started on first use in the page's host container. */
export function getKernel(): Promise<PythonKernel> {
  // Another interactive page may need another container: start its own kernel.
  const startRoute = route();
  if (kernel && kernelRoute !== startRoute) restartKernel();
  if (!kernel) {
    kernelRoute = startRoute;
    const pending: Promise<PythonKernel> = (async () => {
      const run = await getRuntime();
      const page = await settings(startRoute);
      const build = await getHostBuild(startRoute);
      status.show(`Starting Python in ${build.split("_")[0]}. The first start downloads its files from CVMFS…`);
      const started = performance.now();
      const python = await PythonKernel.start(run, build, { python: page.python, prelude });
      python.onState((state) => {
        if (state === "dead" && kernel === pending) kernel = undefined;
      });
      status.show(`Ready: Python ${python.python} in ${build.split("_")[0]} (${((performance.now() - started) / 1000).toFixed(0)} s)`, "ready");
      return python;
    })();
    kernel = pending;
    pending.catch((error) => {
      status.show(`Could not start Python: ${errorText(error)}`, "error");
      if (kernel === pending) kernel = undefined;
    });
  }
  return kernel;
}

/** Stops the notebook kernel; the next cell starts a fresh one in the same workspace. */
export function restartKernel(): void {
  const current = kernel;
  kernel = undefined;
  hostBuild = undefined;
  const activeModules = modules?.instance;
  modules = undefined;
  void activeModules?.purge().catch(() => {});
  void current?.then((python) => python.shutdown(), () => {});
}
