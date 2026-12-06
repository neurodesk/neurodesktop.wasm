const PROMPT_COOLDOWN_MS = 10_000;
let lastPromptAt = 0;

/**
 * Handles Vite dynamic-import failures on stale tabs kept open across a deployment.
 * Always prompts before reloading so unsaved editor/notebook changes or a running VM
 * are never discarded silently. If the user declines, leaves the event uncanceled so
 * the caller's import error handler receives the original error instead of `undefined`.
 */
export function installPreloadRecovery(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("vite:preloadError", (event) => {
    const now = Date.now();
    if (now - lastPromptAt < PROMPT_COOLDOWN_MS) return;
    lastPromptAt = now;
    if (
      window.confirm(
        "A newer version of Neurodesk was deployed and a lazy-loaded module could not be fetched. Reload this tab now? (Unsaved changes or a running VM will be reset.)",
      )
    ) {
      event.preventDefault();
      location.reload();
    }
  });
}
