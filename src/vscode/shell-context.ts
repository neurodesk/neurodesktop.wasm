import type { Workspace } from "../app/files.ts";
import type { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import type { OpfsPersistence } from "../storage/opfs.ts";

/**
 * Shared contract handed from `src/vscode/main.ts` (lightweight boot shell) to
 * `src/vscode/workbench-main.ts` (deferred Monaco/VS Code workbench chunk).
 * Kept type-only so neither side creates an import cycle.
 */
export interface VsCodeShellContext {
  workspace: Workspace;
  localMounts: LazyLocalMounts;
  opfs: OpfsPersistence;
  notices: {
    pending?: string;
    sink?: (message: string) => void;
  };
  onPersistStateChange: {
    current: () => void;
  };
  removeSplash: () => void;
}
