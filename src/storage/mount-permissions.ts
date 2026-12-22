import type { MountableFs } from "../app/files.ts";

export type PermissionCapableHandle = FileSystemDirectoryHandle & {
  queryPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (desc?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  keys?: () => AsyncIterableIterator<string>;
};

export async function probeDirectoryExists(handle: PermissionCapableHandle): Promise<{ ok: boolean; reason?: string }> {
  try {
    if (typeof handle.keys === "function") {
      const iter = handle.keys();
      await iter.next();
    } else if (typeof handle.entries === "function") {
      const iter = handle.entries();
      await iter.next();
    }
    return { ok: true };
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotFoundError" || name === "TypeMismatchError") {
      return { ok: false, reason: "Folder was moved or deleted on disk. Click Forget or mount a new folder." };
    }
    if (name === "NotAllowedError" || name === "SecurityError") {
      return { ok: false, reason: "Permission was revoked by the browser. Click Reconnect to re-authorize." };
    }
    return {
      ok: false,
      reason: `Folder is currently unavailable (${error instanceof Error ? error.message : String(error)}).`,
    };
  }
}

export async function acquireMountWriteLock(savedId: string): Promise<(() => void) | undefined> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    return () => {};
  }
  const lockName = `neurodesk-mount-rw:${savedId}`;
  return await new Promise<(() => void) | undefined>((resolve) => {
    let resolved = false;
    void navigator.locks
      .request(lockName, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) {
          if (!resolved) {
            resolved = true;
            resolve(undefined);
          }
          return;
        }
        return new Promise<void>((release) => {
          if (!resolved) {
            resolved = true;
            resolve(release);
          } else {
            release();
          }
        });
      })
      .catch(() => {
        if (!resolved) {
          resolved = true;
          // If Web Locks is unavailable/restricted in this context, do not block writes.
          resolve(() => {});
        }
      });
  });
}

/**
 * Runs `fn` while holding `neurodesk-mount-rw:<savedId>` exclusively (non-blocking).
 * Returns `{ acquired: false }` if another tab currently holds read-write access so
 * `forget()` cannot delete the lock identity record while an active writer exists.
 */
export async function withMountWriteLockExclusiveIfAvailable<T>(
  savedId: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function") {
    return { acquired: true, value: await fn() };
  }
  const lockName = `neurodesk-mount-rw:${savedId}`;
  let entered = false;
  try {
    return await navigator.locks.request(
      lockName,
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) return { acquired: false as const };
        entered = true;
        return { acquired: true as const, value: await fn() };
      },
    );
  } catch (err) {
    if (entered) throw err;
    // Web Locks restricted in this context; fall through directly.
    return { acquired: true, value: await fn() };
  }
}

export async function detectGitAnnex(fs: MountableFs): Promise<boolean> {
  try {
    const st = await fs.getattr("/.git/annex");
    return st.type === "dir";
  } catch {
    return false;
  }
}

export function isUserActivationSecurityError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "SecurityError") ||
    (error instanceof Error && error.name === "SecurityError")
  );
}

export async function ensureWritePermission(handle: PermissionCapableHandle, label: string): Promise<void> {
  if (typeof handle.queryPermission === "function") {
    const cur = await handle.queryPermission({ mode: "readwrite" }).catch(() => "prompt" as PermissionState);
    if (cur !== "granted") {
      if (typeof handle.requestPermission !== "function") {
        throw new Error(`Browser does not support upgrading write permission for "${label}".`);
      }
      const granted = await handle.requestPermission({ mode: "readwrite" });
      if (granted !== "granted") {
        throw new Error(`Write permission was not granted for "${label}".`);
      }
    }
  }
}
