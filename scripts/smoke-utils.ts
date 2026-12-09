/**
 * Shared async timeout / polling helpers for live headless-VM Node smoke scripts.
 */

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException("Operation timed out", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollUntil<T>(
  label: string,
  fn: () => Promise<T | undefined>,
  timeoutMs: number,
  signal: AbortSignal,
  intervalMs = 250,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let lastError: unknown;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    try {
      const value = await fn();
      if (value !== undefined) return value;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs, signal);
  }
  throw new Error(
    lastError
      ? `Timed out waiting for ${label} (${timeoutMs}ms): ${String(lastError)}`
      : `Timed out waiting for ${label} (${timeoutMs}ms)`,
  );
}

export function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Operation timed out", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * POSIX `/bin/sh -c` script that takes exact process names via `"$@"` and checks
 * `pgrep -x "$proc"` independently for each name. Exits 0 only when every `pgrep`
 * call returns 1 (no match), 99 if `pgrep` is missing, 10 if any process is still
 * running, or `pgrep`'s non-1 error code if `pgrep` itself fails.
 */
export const CHECK_NO_SURVIVING_PROCS_SH = [
  "command -v pgrep >/dev/null 2>&1 || exit 99",
  'for proc in "$@"; do',
  '  pgrep -x "$proc" >/dev/null 2>&1',
  "  rc=$?",
  '  if [ "$rc" -eq 0 ]; then',
  '    echo "still running: $proc" >&2',
  "    exit 10",
  '  elif [ "$rc" -ne 1 ]; then',
  '    echo "pgrep failed for $proc (exit $rc)" >&2',
  '    exit "$rc"',
  "  fi",
  "done",
  "exit 0",
].join("\n");
