import { installPreloadRecovery } from "../preload-recovery.ts";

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

// Fetch the deferred OPFS/workspace bootstrap and the Monaco/VS Code workbench
// in parallel so `vscode.html`'s initial JS stays an instant first-paint shell.
const bootPromise = import("./vscode-boot.ts").then(({ bootVsCodeShellContext }) =>
  bootVsCodeShellContext({ removeSplash }),
);
const workbenchPromise = import("./workbench-main.ts");

void Promise.all([bootPromise, workbenchPromise])
  .then(([ctx, { startVsCode }]) => startVsCode(ctx))
  .catch((error) => {
    showSplashFailure(error);
  });
