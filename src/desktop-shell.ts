/**
 * Pure, dependency-free shell helpers for `index.html` so the Desktop page renders its
 * view switcher, responsive toolbar, session log, and diagnostics actions immediately
 * before `desktop-boot.ts` (VM, CVMFS, cache/apps UI) finishes loading.
 */

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface SessionLogController {
  append(message: string): void;
  getTranscript(): string;
  dispose(): void;
}

export function createSessionLog(
  diagnostics: HTMLDetailsElement,
  logEl: HTMLElement,
): SessionLogController {
  let transcript = "";
  let logFrame = 0;
  const raf = typeof requestAnimationFrame === "function"
    ? requestAnimationFrame
    : (cb: () => void) => setTimeout(cb, 0) as unknown as number;
  const caf = typeof cancelAnimationFrame === "function"
    ? cancelAnimationFrame
    : (id: number) => clearTimeout(id);

  const onToggle = () => {
    if (diagnostics.open) logEl.textContent = transcript;
  };
  diagnostics.addEventListener("toggle", onToggle);

  return {
    append(message: string) {
      transcript = (transcript + message).slice(-20_000);
      if (diagnostics.open && !logFrame) {
        logFrame = raf(() => {
          logEl.textContent = transcript;
          logFrame = 0;
        });
      }
    },
    getTranscript() {
      return transcript;
    },
    dispose() {
      diagnostics.removeEventListener("toggle", onToggle);
      if (logFrame) {
        caf(logFrame);
        logFrame = 0;
      }
    },
  };
}

export interface EarlyClickLatch {
  /** Removes capture listeners and replays the most recently latched click (if any) once. */
  replay(): void;
  /** Removes capture listeners and clears aria-busy without replaying. */
  dispose(): void;
}

/**
 * Captures clicks on deferred modal triggers (e.g. `#apps-open`, `#cache-open`) while the
 * desktop runtime chunk is still downloading, then replays the last clicked trigger once
 * the runtime has bound its real handlers.
 */
export function latchEarlyClicks(selectors: readonly string[]): EarlyClickLatch {
  let pendingSelector: string | undefined;
  const bindings: Array<{ el: HTMLElement; handler: (ev: Event) => void }> = [];

  for (const selector of selectors) {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) continue;
    const handler = (ev: Event) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      pendingSelector = selector;
      el.setAttribute("aria-busy", "true");
    };
    el.addEventListener("click", handler, true);
    bindings.push({ el, handler });
  }

  let settled = false;
  const cleanup = () => {
    for (const { el, handler } of bindings) {
      el.removeEventListener("click", handler, true);
      el.removeAttribute("aria-busy");
    }
    bindings.length = 0;
  };

  return {
    replay() {
      if (settled) return;
      settled = true;
      const targetSelector = pendingSelector;
      pendingSelector = undefined;
      cleanup();
      if (targetSelector) {
        document.querySelector<HTMLElement>(targetSelector)?.click();
      }
    },
    dispose() {
      if (settled) return;
      settled = true;
      pendingSelector = undefined;
      cleanup();
    },
  };
}

export interface RuntimeLoadFailureElements {
  status: HTMLElement;
  retry: HTMLButtonElement;
  overlay: HTMLElement;
  progressBar: HTMLProgressElement;
  streamLabel?: HTMLElement;
  streamBar?: HTMLProgressElement;
  appendLog?: (message: string) => void;
  onRetry?: () => void;
}

export function showRuntimeLoadFailure(error: unknown, els: RuntimeLoadFailureElements): void {
  const message = errorText(error);
  els.status.textContent = `Could not load desktop runtime: ${message}`;
  els.appendLog?.(`\n${message}\n`);
  els.progressBar.hidden = true;
  if (els.streamLabel) els.streamLabel.hidden = true;
  if (els.streamBar) els.streamBar.hidden = true;
  els.overlay.hidden = false;
  els.retry.hidden = false;
  els.retry.addEventListener(
    "click",
    () => {
      if (els.onRetry) els.onRetry();
      else location.reload();
    },
    { once: true },
  );
}

/**
 * Binds `#copy-diagnostics` synchronously in the shell so Safari/WebKit preserves
 * user activation via a promise-backed `ClipboardItem`, even if clicked while the
 * desktop runtime chunk is still loading.
 */
export function wireCopyDiagnostics(
  button: HTMLButtonElement,
  statusEl: HTMLElement,
  collect: () => Promise<string>,
): void {
  button.addEventListener("click", () => {
    button.disabled = true;
    statusEl.textContent = "Collecting…";
    let collectionError: unknown;
    const payloadPromise = collect().catch((error) => {
      collectionError = error;
      throw error;
    });
    const writePromise =
      typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function"
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": payloadPromise.then((text) => new Blob([text], { type: "text/plain" })),
            }),
          ])
        : payloadPromise.then((text) => navigator.clipboard.writeText(text));
    void writePromise
      .then(() => {
        statusEl.textContent = "Copied sanitized diagnostics JSON.";
      })
      .catch((error) => {
        statusEl.textContent = `Could not copy diagnostics: ${errorText(collectionError ?? error)}`;
      })
      .finally(() => {
        button.disabled = false;
      });
  });
}
