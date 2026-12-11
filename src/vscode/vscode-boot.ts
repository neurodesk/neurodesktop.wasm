import { Workspace } from "../app/files.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { OpfsPersistence } from "../storage/opfs.ts";
import type { VsCodeShellContext } from "./shell-context.ts";

export interface VsCodeBootCallbacks {
  removeSplash: () => void;
}

/**
 * Deferred runtime bootstrap for `vscode.html`: creates `/data` (`Workspace` +
 * `LazyLocalMounts` + `OpfsPersistence`), restores OPFS -> localMounts in strict
 * order, and returns the ready `VsCodeShellContext` for `startVsCode`.
 */
export async function bootVsCodeShellContext(
  callbacks: VsCodeBootCallbacks,
): Promise<VsCodeShellContext> {
  const workspace = new Workspace(new LocalMemoryFs());
  const localMounts = new LazyLocalMounts({ workspace });
  const notices: VsCodeShellContext["notices"] = {};
  const onPersistStateChange: VsCodeShellContext["onPersistStateChange"] = {
    current: () => {},
  };

  const opfs = new OpfsPersistence(workspace, {
    onError: (msg) => {
      if (notices.sink) notices.sink(msg);
      else notices.pending = msg;
    },
    onStateChange: () => onPersistStateChange.current(),
  });

  localMounts.prewarm();
  await opfs.initOnStartup();
  await localMounts.restore().catch(() => {});

  return {
    workspace,
    localMounts,
    opfs,
    notices,
    onPersistStateChange,
    removeSplash: callbacks.removeSplash,
  };
}
