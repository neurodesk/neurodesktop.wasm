import type {
  BridgeGuiApp,
  BridgeGuiFileBinding,
  BridgeOpenGuiAppResult,
} from "../../jupyter/src/bridge.ts";
import type { createDisplayBridge } from "../app/display-bridge.ts";
import type { Workspace } from "../app/files.ts";
import { defaultGuiAppForFile, discoverGuiApps } from "../app/gui-apps.ts";
import { buildGuiFileLaunchGuards } from "../app/gui-file-binding.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";
import type { JupyterMockGuiState } from "./e2e-hooks.ts";
import { resolveGuiGuestFileArg } from "./runtime-host.ts";
import type { JupyterRuntimeSession } from "./runtime-session.ts";

export interface JupyterGuiBridgeContext {
  workspace: Workspace;
  localMounts: LocalMountsLike;
  displayWanted: boolean;
  displayBridge: ReturnType<typeof createDisplayBridge>;
  session: JupyterRuntimeSession;
  getMockGuiState: () => JupyterMockGuiState | undefined;
}

/**
 * Lazy-loaded GUI app discovery, file prebinding, and guarded X11 launch handlers for `jupyter.html`.
 */
export async function listGuiApps(ctx: JupyterGuiBridgeContext, build?: string): Promise<BridgeGuiApp[]> {
  const mock = ctx.getMockGuiState();
  if (mock) {
    const target = build?.trim();
    if (!target) return mock.apps.map((a) => ({ ...a }));
    return mock.apps
      .filter((a) => a.build === target || a.tool === target)
      .map((a) => ({ ...a }));
  }
  const run = await ctx.session.ensureRuntime();
  const [apps, tools] = await Promise.all([
    ctx.session.ensureAppsInfo(run),
    ctx.session.catalog ? Promise.resolve(ctx.session.catalog) : run.tools(),
  ]);
  if (!ctx.session.catalog && ctx.session.currentRuntime === run) {
    ctx.session.populateCatalog(tools);
  }
  return discoverGuiApps(apps, tools, build);
}

export async function prepareGuiFile(ctx: JupyterGuiBridgeContext, wsPath: string): Promise<BridgeGuiFileBinding> {
  if (!ctx.displayWanted) {
    throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
  }
  return await resolveGuiGuestFileArg(ctx.workspace, wsPath, ctx.localMounts);
}

export async function openInGuiApp(
  ctx: JupyterGuiBridgeContext,
  wsPath: string,
  app?: Pick<BridgeGuiApp, "build" | "exec" | "label" | "tool">,
  binding?: BridgeGuiFileBinding,
): Promise<BridgeOpenGuiAppResult> {
  if (!ctx.displayWanted) {
    throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
  }
  const fresh = await resolveGuiGuestFileArg(ctx.workspace, wsPath, ctx.localMounts);
  const { cleanPath, guestPath, launchOptions, revalidateFile } = buildGuiFileLaunchGuards({
    workspace: ctx.workspace,
    localMounts: ctx.localMounts,
    rawPath: wsPath,
    fresh,
    binding,
  });

  let chosen: BridgeGuiApp | undefined;
  if (app) {
    if (!app.build?.trim() || !app.exec?.trim()) {
      throw new Error("Invalid GUI application selection.");
    }
    chosen = {
      build: app.build.trim(),
      tool: app.tool?.trim() || app.build.split("_")[0] || app.build.trim(),
      label: app.label?.trim() || app.exec.trim(),
      exec: app.exec.trim(),
    };
  } else {
    const available = await listGuiApps(ctx);
    chosen = defaultGuiAppForFile(available, cleanPath);
    if (!chosen) {
      throw new Error("No graphical applications are available in the CVMFS catalog.");
    }
  }

  await revalidateFile();

  const mock = ctx.getMockGuiState();
  if (mock) {
    mock.launches.push({ build: chosen.build, exec: chosen.exec, args: [guestPath] });
    return { started: true, app: chosen, guestPath };
  }
  const res = await ctx.displayBridge.launchGuiApp(chosen.build, chosen.exec, [guestPath], launchOptions);
  return { started: res.started, app: chosen, guestPath };
}

export async function launchGuiApp(
  ctx: JupyterGuiBridgeContext,
  build: string,
  exec: string,
  args: string[] = [],
): Promise<{ started: boolean }> {
  if (!ctx.displayWanted) {
    throw new Error("Display is disabled for this session (remove ?gui=0 to enable X11).");
  }
  const mock = ctx.getMockGuiState();
  if (mock) {
    mock.launches.push({ build, exec, args: [...args] });
    return { started: true };
  }
  return await ctx.displayBridge.launchGuiApp(build, exec, args);
}
