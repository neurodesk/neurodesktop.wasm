import type { HostCommandContext } from "unkernel";
import type { Workspace } from "../app/files.ts";
import type { ModuleInfo } from "../container/modules.ts";
import type { Build, ContainerRuntime } from "../container/runtime.ts";
import { countingFetch, type TrafficStats } from "../container/traffic.ts";
import type { DiskCache } from "../cvmfs/cache.ts";
import { repository } from "../repository.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";
import { getContainerSourceMode } from "../storage/opfs.ts";

/**
 * Installs the `nd` host command and `/run/nd/bin/{git,curl,wget,datalad}` wrappers
 * into the guest VM for JupyterLite's Modules shell and container kernels.
 */
export async function installJupyterHostCommands(run: ContainerRuntime, workspace: Workspace): Promise<void> {
  const { dataladWorkspaceCommand, fetchCommand, planDownload } = await import("../container/fetchers.ts");
  await run.addCommand("nd", async (ctx: HostCommandContext) => {
    const sub = ctx.args[0];
    if (sub === "plan") {
      const program = ctx.args[1] ?? "";
      return planDownload(program, ctx.args.slice(2));
    }
    if (sub === "fetch") {
      return fetchCommand(ctx);
    }
    if (sub === "datalad") {
      return dataladWorkspaceCommand(ctx, workspace);
    }
    if (sub === "git") {
      const { runGit } = await import("../git/cli.ts");
      const outWriter = ctx.stdout.getWriter();
      const errWriter = ctx.stderr.getWriter();
      try {
        return await runGit(ctx.args.slice(1), {
          workspace,
          cwd: ctx.cwd,
          env: ctx.env,
          stdout: (text) => outWriter.write(text),
          stderr: (text) => errWriter.write(text),
          signal: ctx.signal,
        });
      } finally {
        outWriter.releaseLock();
        errWriter.releaseLock();
      }
    }
    const errWriter = ctx.stderr.getWriter();
    try {
      await errWriter.write(`nd: unknown subcommand '${sub ?? ""}'\n`);
    } finally {
      errWriter.releaseLock();
    }
    return 1;
  });

  const setup = await run.system(`
    mkdir -p /run/nd/bin
    cat <<'EOF' > /run/nd/bin/git
#!/bin/sh
exec /run/kw/bin/nd git "$@"
EOF
    cat <<'EOF' > /run/nd/bin/curl
#!/bin/sh
plan=$(/run/kw/bin/nd plan curl "$@") || exit $?
out=$(printf '%s\n' "$plan" | sed -n 1p)
url=$(printf '%s\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec /run/kw/bin/nd fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec /run/kw/bin/nd fetch "$url" > "$out"
fi
/run/kw/bin/nd fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
EOF
    cat <<'EOF' > /run/nd/bin/wget
#!/bin/sh
plan=$(/run/kw/bin/nd plan wget "$@") || exit $?
out=$(printf '%s\n' "$plan" | sed -n 1p)
url=$(printf '%s\n' "$plan" | sed -n 2p)
if [ "$out" = "-" ]; then exec /run/kw/bin/nd fetch "$url"; fi
if [ "$out" = "/dev/null" ] || { [ -e "$out" ] && [ ! -f "$out" ]; }; then
  exec /run/kw/bin/nd fetch "$url" > "$out"
fi
/run/kw/bin/nd fetch "$url" > "$out.part" && mv -f "$out.part" "$out"
EOF
    cat <<'EOF' > /run/nd/bin/datalad
#!/bin/sh
exec /run/kw/bin/nd datalad "$@"
EOF
    chmod 755 /run/nd/bin/git /run/nd/bin/curl /run/nd/bin/wget /run/nd/bin/datalad
  `);
  if (setup.exitCode !== 0) {
    throw new Error(setup.stderr.trim() || "Could not install host tool wrappers");
  }
}

export async function buildKernelPrelude(build: string): Promise<string> {
  const [{ default: preludeTemplate }, { default: ipyniivueSource }] = await Promise.all([
    import("./prelude.py?raw"),
    import("./ipyniivue_shim.py?raw"),
  ]);
  return preludeTemplate
    .replaceAll("__NEURODESK_IPYNIIVUE_SOURCE__", () => JSON.stringify(ipyniivueSource))
    .replaceAll("__NEURODESK_CALLER_BUILD__", () => JSON.stringify(build));
}

export async function loadAppsInfo(run: ContainerRuntime): Promise<Record<string, ModuleInfo>> {
  const path = "/neurocommand/neurodesk/apps.json";
  const size = (await run.cvmfs.getattr(path)).size ?? 0;
  const file = await run.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
  return JSON.parse(new TextDecoder().decode(await file.read(0, size))) as Record<string, ModuleInfo>;
}

export async function bootJupyterRuntime(options: {
  workspace: Workspace;
  localMounts: LocalMountsLike;
  onTraffic: (stats: TrafficStats) => void;
  isCancelled: () => boolean;
  display?: boolean;
  displaySize?: { width: number; height: number };
}): Promise<{ runtime: ContainerRuntime; disk: DiskCache | undefined; tools: Map<string, Build[]> }> {
  const [
    { default: initSqlJs },
    { default: sqliteWasm },
    { DiskCache },
    { ContainerRuntime },
    { bootContainerKernel },
    { xImageBases },
  ] = await Promise.all([
    import("sql.js"),
    import("sql.js/dist/sql-wasm.wasm?url"),
    import("../cvmfs/cache.ts"),
    import("../container/runtime.ts"),
    import("../container/boot.ts"),
    import("../container/x-images.ts"),
  ]);
  if (options.isCancelled()) {
    throw new Error("Container runtime was stopped during startup.");
  }
  const sqlite = await initSqlJs({ locateFile: () => sqliteWasm });
  const disk = await DiskCache.open(repository).catch(() => undefined);
  const trackedFetch = countingFetch(options.onTraffic);
  const wantDisplay = options.display !== false;
  let run: ContainerRuntime;
  try {
    run = await ContainerRuntime.start({
      sqlite,
      workspace: options.workspace.memory,
      fetch: trackedFetch,
      disk,
      containerSource: getContainerSourceMode(),
      boot: (mounts) =>
        bootContainerKernel({
          mounts,
          display: wantDisplay ? (options.displaySize ?? { width: 1280, height: 720 }) : undefined,
          log: () => {},
        }),
      display: wantDisplay
        ? { images: xImageBases(), fetch: trackedFetch, exportDisplayEnv: false }
        : undefined,
    });
  } catch (error) {
    disk?.close();
    throw error;
  }
  try {
    await installJupyterHostCommands(run, options.workspace);
    const tools = await run.tools();
    await options.localMounts.attachRuntime(run);
    if (options.isCancelled()) {
      throw new Error("Container runtime was stopped during startup.");
    }
    return { runtime: run, disk, tools };
  } catch (error) {
    await options.localMounts.attachRuntime(undefined).catch(() => {});
    await run.stop().catch(() => {});
    disk?.close();
    throw error;
  }
}
