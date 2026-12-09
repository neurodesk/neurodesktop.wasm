import type { HostCommandContext } from "unkernel";
import type { Workspace } from "../app/files.ts";
import {
  defaultGuiAppForFile,
  guestPathFor,
  guiApps,
  type AppInfo,
} from "../app/gui-apps.ts";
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

export async function loadAppsInfo(run: ContainerRuntime): Promise<Record<string, AppInfo>> {
  const path = "/neurocommand/neurodesk/apps.json";
  const size = (await run.cvmfs.getattr(path)).size ?? 0;
  const file = await run.cvmfs.open(path, { read: true, write: false, truncate: false, append: false });
  const raw = JSON.parse(new TextDecoder().decode(await file.read(0, size))) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid apps.json metadata format.");
  }
  return raw as Record<string, AppInfo>;
}

export interface DiscoveredGuiApp {
  build: string;
  tool: string;
  label: string;
  exec: string;
}

/**
 * Joins Neurocommand `apps.json` metadata against available arm64 builds from CVMFS.
 * Retains distinct builds even when labels match, and distinguishes a specific build
 * query from a full-catalog query.
 */
export function discoverGuiApps(
  apps: Record<string, AppInfo>,
  tools: Map<string, Build[]>,
  requestedBuild?: string,
): DiscoveredGuiApp[] {
  const found: DiscoveredGuiApp[] = [];
  const target = requestedBuild?.trim();
  if (target) {
    let matchedBuild: Build | undefined;
    const byTool = tools.get(target);
    if (byTool && byTool.length > 0) {
      matchedBuild = byTool[0];
    } else {
      for (const builds of tools.values()) {
        const exact = builds.find((b) => b.id === target);
        if (exact) {
          matchedBuild = exact;
          break;
        }
      }
    }
    if (!matchedBuild) return [];
    for (const entry of guiApps(apps, matchedBuild.tool, matchedBuild.id)) {
      found.push({ build: matchedBuild.id, tool: matchedBuild.tool, label: entry.label, exec: entry.exec });
    }
    return found;
  }

  for (const [tool, builds] of tools) {
    const newest = builds[0];
    if (!newest) continue;
    for (const entry of guiApps(apps, tool, newest.id)) {
      found.push({ build: newest.id, tool, label: entry.label, exec: entry.exec });
    }
  }
  found.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) || a.build.localeCompare(b.build));
  return found;
}

export interface GuiFileBinding {
  wsPath: string;
  guestPath: string;
  mountRoot?: string;
  mountId?: number;
  memoryIno?: number | bigint;
  fileSize?: number;
  fileMtimeMs?: number;
}

/**
 * Normalizes and validates a JupyterLab/workspace relative file path into a safe single
 * guest `/data/...` argv argument, rejecting foreign drives, absolute paths, traversal,
 * NUL bytes, directories, symlinks, and missing files. Captures mount / in-memory identity
 * before awaiting `workspace.stat` and re-verifies after so races during validation are rejected.
 *
 * Note: For mounted FSAA/FileList folders, browser File System Access does not expose OS
 * inode numbers (`isSameEntry` compares paths only), so same-mount replacement detection is
 * based on `mountId` + regular-file type + `fileSize` + `fileMtimeMs` (best-effort against
 * an external OS writer that replaces a file in-place while preserving exact size and mtime).
 */
export async function resolveGuiGuestFileArg(
  workspace: Workspace,
  rawPath: string,
  localMounts?: LocalMountsLike,
): Promise<GuiFileBinding> {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("File path is empty.");
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid workspace path "${rawPath}".`);
  }
  let stripped = rawPath;
  if (stripped.startsWith("Neurodesk:")) {
    stripped = stripped.slice("Neurodesk:".length);
  } else {
    // Reject foreign JupyterLab drive prefixes like `RTC:foo` or `Drive:foo` when not a real file.
    const driveMatch = /^([A-Za-z][A-Za-z0-9_-]*):/.exec(stripped);
    if (driveMatch && !(await workspace.exists(stripped))) {
      throw new Error(`Unsupported drive "${driveMatch[1]}:"; only files in the Neurodesk /data workspace can be opened in a GUI app.`);
    }
  }
  if (!stripped || stripped.startsWith("/")) {
    throw new Error(`Invalid workspace path "${rawPath}": expected a relative /data path.`);
  }
  const clean = stripped.replace(/\/+$/g, "");
  if (!clean) {
    throw new Error(`Invalid workspace path "${rawPath}".`);
  }
  const guestPath = guestPathFor(clean);
  if (guestPath === "/data") {
    throw new Error(`Invalid workspace path "${rawPath}".`);
  }

  const rootSeg = clean.split("/")[0] ?? "";
  // Capture mount / in-memory identity BEFORE awaiting `workspace.stat`.
  const initialMount = localMounts?.get(rootSeg);
  const initialMountId = initialMount?.mountId;
  const initialMem = initialMountId === undefined ? workspace.memory.stat(`/${clean}`) : undefined;
  const initialIno = initialMem?.ino;

  let attr: { type: string; size?: number; mtimeMs?: number } | undefined;
  try {
    attr = await workspace.stat(clean);
  } catch (err) {
    const code = err && typeof err === "object" ? (err as { code?: string; name?: string }).code : undefined;
    const name = err instanceof Error ? err.name : undefined;
    if (code === "ENOENT" || name === "NotFoundError") {
      throw new Error(`File "/data/${clean}" was not found in the workspace.`);
    }
    throw err;
  }
  if (attr.type === "dir") {
    throw new Error(`Cannot open directory "/data/${clean}" in a GUI app; select a regular file.`);
  }
  if (attr.type !== "file") {
    throw new Error(`Refusing to open non-regular entry "/data/${clean}" (${attr.type}) in a GUI app.`);
  }

  // Re-verify identity immediately after stat to reject races during the stat await.
  if (initialMountId !== undefined) {
    const postMount = localMounts?.get(rootSeg);
    if (!postMount || postMount.mountId !== initialMountId) {
      throw new Error(`Local folder "${rootSeg}" changed or was unmounted during GUI file validation.`);
    }
  } else {
    if (workspace.folders.has(rootSeg)) {
      throw new Error(`Workspace path "/data/${clean}" is now shadowed by a mounted local folder.`);
    }
    const postMem = workspace.memory.stat(`/${clean}`);
    if (!postMem || postMem.type !== "file") {
      throw new Error(`File "/data/${clean}" changed during GUI file validation; please retry.`);
    }
    if (postMem.ino !== undefined && postMem.ino !== initialIno) {
      throw new Error(`File "/data/${clean}" was replaced during GUI file validation; please retry.`);
    }
  }

  return {
    wsPath: clean,
    guestPath,
    ...(initialMountId !== undefined ? { mountRoot: rootSeg, mountId: initialMountId } : {}),
    ...(initialIno !== undefined ? { memoryIno: initialIno } : {}),
    ...(typeof attr.size === "number" ? { fileSize: attr.size } : {}),
    ...(typeof attr.mtimeMs === "number" ? { fileMtimeMs: attr.mtimeMs } : {}),
  };
}

/**
 * Verifies that a previously bound GUI file (`binding`) still matches `fresh` and builds
 * synchronous (`assertFileBinding`) + async (`revalidateFile`) launch guards that check
 * mount identity, in-memory inode, and regular-file size/mtime across app selection,
 * pre-spawn, and post-spawn boundaries.
 */
export async function buildGuiFileLaunchGuards(options: {
  workspace: Workspace;
  localMounts: LocalMountsLike;
  rawPath: string;
  fresh: GuiFileBinding;
  binding?: {
    wsPath: string;
    guestPath: string;
    mountId?: number;
    memoryIno?: number | bigint;
    fileSize?: number;
    fileMtimeMs?: number;
  };
}): Promise<{
  cleanPath: string;
  guestPath: string;
  assertFileBinding: () => void;
  revalidateFile: () => Promise<void>;
}> {
  const { workspace, localMounts, rawPath, fresh, binding } = options;
  if (binding) {
    if (binding.wsPath !== fresh.wsPath || binding.guestPath !== fresh.guestPath) {
      throw new Error(`GUI file binding mismatch for "${rawPath}"; please retry.`);
    }
    if (
      binding.mountId !== fresh.mountId ||
      binding.memoryIno !== fresh.memoryIno ||
      binding.fileSize !== fresh.fileSize ||
      ((binding.fileMtimeMs !== undefined || fresh.fileMtimeMs !== undefined) &&
        (binding.fileMtimeMs === undefined ||
          fresh.fileMtimeMs === undefined ||
          Math.trunc(binding.fileMtimeMs) !== Math.trunc(fresh.fileMtimeMs)))
    ) {
      throw new Error(`File "/data/${fresh.wsPath}" changed or was replaced during app selection; please retry.`);
    }
  }
  const resolved = binding ?? fresh;
  const cleanPath = resolved.wsPath;
  const guestPath = resolved.guestPath;
  const rootSeg = cleanPath.split("/")[0] ?? "";
  const initialMountId = resolved.mountId;
  const initialIno = resolved.memoryIno;
  const boundSize = resolved.fileSize;
  const boundMtimeMs = resolved.fileMtimeMs;

  const assertFileBinding = () => {
    if (initialMountId !== undefined) {
      const currentMount = localMounts.get(rootSeg);
      if (!currentMount || currentMount.mountId !== initialMountId) {
        throw new Error(`Local folder "${rootSeg}" changed or was unmounted before GUI launch.`);
      }
    } else {
      if (workspace.folders.has(rootSeg)) {
        throw new Error(`Workspace path "/data/${cleanPath}" is now shadowed by a mounted local folder.`);
      }
      const st = workspace.memory.stat(`/${cleanPath}`);
      if (!st) {
        throw new Error(`File "/data/${cleanPath}" is no longer present in the workspace.`);
      }
      if (st.type !== "file") {
        throw new Error(`Refusing to open non-regular entry "/data/${cleanPath}" (${st.type}) in a GUI app.`);
      }
      if (st.ino !== undefined && st.ino !== initialIno) {
        throw new Error(`File "/data/${cleanPath}" was replaced before GUI launch; please retry.`);
      }
    }
  };

  const revalidateFile = async () => {
    assertFileBinding();
    const st = await workspace.stat(cleanPath).catch(() => undefined);
    if (!st) {
      throw new Error(`File "/data/${cleanPath}" is no longer present in the workspace.`);
    }
    if (st.type !== "file") {
      throw new Error(`Refusing to open non-regular entry "/data/${cleanPath}" (${st.type}) in a GUI app.`);
    }
    if (
      (boundSize !== undefined && (st.size ?? 0) !== boundSize) ||
      (st.mtimeMs !== undefined &&
        boundMtimeMs !== undefined &&
        Math.trunc(st.mtimeMs) !== Math.trunc(boundMtimeMs))
    ) {
      throw new Error(`File "/data/${cleanPath}" changed or was replaced before GUI launch; please retry.`);
    }
    assertFileBinding();
  };

  return { cleanPath, guestPath, assertFileBinding, revalidateFile };
}

export { defaultGuiAppForFile };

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
