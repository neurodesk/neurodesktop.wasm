/**
 * Lightweight IndexedDB schema constants, shared upgrade hook, and zero-dependency
 * startup probe for remembered local folder handles (`neurodesk-local-mounts/handles`).
 *
 * Kept tiny (~1 KiB) so `jupyter.html` can skip loading `local-mounts.ts`, `mount-handles.ts`,
 * `folder.ts`, and `file-list-fs.ts` on cold profiles with zero remembered folders.
 */

export const MOUNT_HANDLES_DB_NAME = "neurodesk-local-mounts";
export const MOUNT_HANDLES_DB_VERSION = 1;
export const MOUNT_HANDLES_STORE_NAME = "handles";
export const MOUNT_HANDLES_CHANNEL_NAME = "neurodesk-local-mounts-v1";

/** Shared schema upgrade used by both the startup probe and `IdbMountHandleStore`. */
export function upgradeMountHandleDb(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(MOUNT_HANDLES_STORE_NAME)) {
    db.createObjectStore(MOUNT_HANDLES_STORE_NAME, { keyPath: "id" });
  }
}

/**
 * Checks whether any remembered local folder handle exists in IndexedDB.
 * - Uses `indexedDB.databases()` first when available so a cold profile creates no DB.
 * - Always opens with `MOUNT_HANDLES_DB_VERSION` and `upgradeMountHandleDb` so a probe
 *   never creates an unversioned/empty-schema v1 database.
 * - Fails open (`true`) on blocked, timeout (2 s), or indeterminate errors so remembered
 *   folders are never stranded.
 */
export async function hasSavedMountHandles(dbName = MOUNT_HANDLES_DB_NAME, timeoutMs = 2000): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let db: IDBDatabase | undefined;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        db?.close();
      } catch {}
      db = undefined;
      resolve(result);
    };
    const timer = setTimeout(() => finish(true), timeoutMs);

    void (async () => {
      if (typeof indexedDB.databases === "function") {
        try {
          const dbs = await indexedDB.databases();
          if (settled) return;
          if (!dbs.some((d) => d.name === dbName)) {
            finish(false);
            return;
          }
        } catch {
          if (settled) return;
          // Fall through to versioned open/count probe.
        }
      }
      if (settled) return;
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(dbName, MOUNT_HANDLES_DB_VERSION);
      } catch {
        finish(true);
        return;
      }
      req.onupgradeneeded = () => {
        upgradeMountHandleDb(req.result);
      };
      req.onblocked = () => finish(true);
      req.onerror = () => finish(true);
      req.onsuccess = () => {
        db = req.result;
        if (settled) {
          try {
            db.close();
          } catch {}
          db = undefined;
          return;
        }
        try {
          if (!db.objectStoreNames.contains(MOUNT_HANDLES_STORE_NAME)) {
            finish(false);
            return;
          }
          const tx = db.transaction(MOUNT_HANDLES_STORE_NAME, "readonly");
          const countReq = tx.objectStore(MOUNT_HANDLES_STORE_NAME).count();
          countReq.onsuccess = () => finish((countReq.result ?? 0) > 0);
          countReq.onerror = () => finish(true);
          tx.onabort = () => finish(true);
          tx.onerror = () => finish(true);
        } catch {
          finish(true);
        }
      };
    })();
  });
}
