import { Workspace } from "../app/files.ts";
import { installPreloadRecovery } from "../preload-recovery.ts";
import { LazyLocalMounts } from "../storage/local-mounts-lazy.ts";
import { LocalMemoryFs } from "../storage/memory-fs.ts";
import { OpfsPersistence } from "../storage/opfs.ts";
import type { VsCodeShellContext } from "./shell-context.ts";

installPreloadRecovery();

const splashEl = document.querySelector<HTMLElement>("#boot-splash");
const splashStatusEl = document.querySelector<HTMLElement>("#boot-splash-status");
const splashReloadBtn = document.querySelector<HTMLButtonElement>("#boot-splash-reload");

function removeSplash(): void {
  splashEl?.remove();
}

function showSplashFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (splashEl) {
    splashEl.hidden = false;
    if (!splashEl.isConnected) document.body.append(splashEl);
  }
  if (splashStatusEl) {
    splashStatusEl.textContent = `Could not load VS Code: ${message}`;
  }
  if (splashReloadBtn) {
    splashReloadBtn.hidden = false;
    splashReloadBtn.addEventListener("click", () => location.reload(), { once: true });
  }
}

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

// Probe IndexedDB and restore OPFS /data in parallel with downloading the deferred
// Monaco/VS Code workbench chunk, keeping strict OPFS -> localMounts.restore ordering.
localMounts.prewarm();
const restored = opfs.initOnStartup().then(() => localMounts.restore().catch(() => {}));
const workbenchModule = import("./workbench-main.ts");

const ctx: VsCodeShellContext = {
  workspace,
  localMounts,
  opfs,
  notices,
  onPersistStateChange,
  removeSplash,
};

void Promise.all([restored, workbenchModule])
  .then(([, { startVsCode }]) => startVsCode(ctx))
  .catch((error) => {
    showSplashFailure(error);
  });
