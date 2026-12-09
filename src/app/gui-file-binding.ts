import type { Workspace } from "./files.ts";
import { guestPathFor } from "./gui-apps.ts";
import type { LaunchOptions } from "../container/runtime.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";

export interface GuiFileBinding {
  wsPath: string;
  guestPath: string;
  mountRoot?: string;
  mountId?: number;
  memoryIno?: number | bigint;
  fileSize?: number;
  fileMtimeMs?: number;
}

export interface GuiFileLaunchGuards {
  cleanPath: string;
  guestPath: string;
  assertFileBinding: () => void;
  revalidateFile: () => Promise<void>;
  launchOptions: Required<Pick<LaunchOptions, "beforeSpawn" | "assertReady" | "afterSpawn">>;
}

/**
 * Normalizes and validates a workspace-relative file path into a safe single guest
 * `/data/...` argv argument, rejecting absolute paths, traversal, NUL bytes, directories,
 * symlinks, and missing files. Captures mount / in-memory identity before awaiting
 * `workspace.stat` and re-verifies immediately after so races during validation are rejected.
 *
 * Note: For mounted FSAA/FileList folders, browser File System Access does not expose OS
 * inode numbers (`isSameEntry` compares paths only), so same-mount replacement detection is
 * based on `mountId` + regular-file type + `fileSize` + `fileMtimeMs` (best-effort against
 * an external OS writer that replaces a file in-place while preserving exact size and mtime).
 */
export async function resolveGuiFileBinding(
  workspace: Workspace,
  rawRelPath: string,
  localMounts?: LocalMountsLike,
): Promise<GuiFileBinding> {
  if (typeof rawRelPath !== "string" || !rawRelPath.trim()) {
    throw new Error("File path is empty.");
  }
  if (rawRelPath.includes("\0")) {
    throw new Error(`Invalid workspace path "${rawRelPath}".`);
  }
  if (rawRelPath.startsWith("/")) {
    throw new Error(`Invalid workspace path "${rawRelPath}": expected a relative /data path.`);
  }
  const clean = rawRelPath.replace(/\/+$/g, "");
  if (!clean) {
    throw new Error(`Invalid workspace path "${rawRelPath}".`);
  }
  const guestPath = guestPathFor(clean);
  if (guestPath === "/data") {
    throw new Error(`Invalid workspace path "${rawRelPath}".`);
  }

  const rootSeg = clean.split("/")[0] ?? "";
  // Capture mount / in-memory identity BEFORE awaiting `workspace.stat`.
  const initialMount = localMounts?.get(rootSeg);
  const initialMountId = initialMount?.mountId;
  const initialMem = initialMountId === undefined ? workspace.memory.stat(`/${clean}`) : undefined;
  const initialIno = initialMem?.ino;

  let attr: { type: string; size?: number; mtimeMs?: number } | undefined;
  try {
    attr = await workspace.stat(clean);
  } catch (err) {
    const code = err && typeof err === "object" ? (err as { code?: string; name?: string }).code : undefined;
    const name = err instanceof Error ? err.name : undefined;
    if (code === "ENOENT" || name === "NotFoundError") {
      throw new Error(`File "/data/${clean}" was not found in the workspace.`);
    }
    throw err;
  }
  if (attr.type === "dir") {
    throw new Error(`Cannot open directory "/data/${clean}" in a GUI app; select a regular file.`);
  }
  if (attr.type !== "file") {
    throw new Error(`Refusing to open non-regular entry "/data/${clean}" (${attr.type}) in a GUI app.`);
  }

  // Re-verify identity immediately after stat to reject races during the stat await.
  if (initialMountId !== undefined) {
    const postMount = localMounts?.get(rootSeg);
    if (!postMount || postMount.mountId !== initialMountId) {
      throw new Error(`Local folder "${rootSeg}" changed or was unmounted during GUI file validation.`);
    }
  } else {
    if (workspace.folders.has(rootSeg)) {
      throw new Error(`Workspace path "/data/${clean}" is now shadowed by a mounted local folder.`);
    }
    const postMem = workspace.memory.stat(`/${clean}`);
    if (!postMem || postMem.type !== "file") {
      throw new Error(`File "/data/${clean}" changed during GUI file validation; please retry.`);
    }
    if (postMem.ino !== undefined && postMem.ino !== initialIno) {
      throw new Error(`File "/data/${clean}" was replaced during GUI file validation; please retry.`);
    }
  }

  return {
    wsPath: clean,
    guestPath,
    ...(initialMountId !== undefined ? { mountRoot: rootSeg, mountId: initialMountId } : {}),
    ...(initialIno !== undefined ? { memoryIno: initialIno } : {}),
    ...(typeof attr.size === "number" ? { fileSize: attr.size } : {}),
    ...(typeof attr.mtimeMs === "number" ? { fileMtimeMs: attr.mtimeMs } : {}),
  };
}

/**
 * Verifies that a previously bound GUI file (`binding`) still matches `fresh` and builds
 * synchronous (`assertFileBinding`) + async (`revalidateFile`) launch guards that check
 * mount identity, in-memory inode, and regular-file size/mtime across app selection,
 * pre-spawn, and post-spawn boundaries.
 */
export function buildGuiFileLaunchGuards(options: {
  workspace: Workspace;
  localMounts?: LocalMountsLike;
  rawPath: string;
  fresh: GuiFileBinding;
  binding?: {
    wsPath: string;
    guestPath: string;
    mountId?: number;
    memoryIno?: number | bigint;
    fileSize?: number;
    fileMtimeMs?: number;
  };
}): GuiFileLaunchGuards {
  const { workspace, localMounts, rawPath, fresh, binding } = options;
  if (binding) {
    if (binding.wsPath !== fresh.wsPath || binding.guestPath !== fresh.guestPath) {
      throw new Error(`GUI file binding mismatch for "${rawPath}"; please retry.`);
    }
    if (
      binding.mountId !== fresh.mountId ||
      binding.memoryIno !== fresh.memoryIno ||
      binding.fileSize !== fresh.fileSize ||
      ((binding.fileMtimeMs !== undefined || fresh.fileMtimeMs !== undefined) &&
        (binding.fileMtimeMs === undefined ||
          fresh.fileMtimeMs === undefined ||
          Math.trunc(binding.fileMtimeMs) !== Math.trunc(fresh.fileMtimeMs)))
    ) {
      throw new Error(`File "/data/${fresh.wsPath}" changed or was replaced during app selection; please retry.`);
    }
  }
  const resolved = binding ?? fresh;
  const cleanPath = resolved.wsPath;
  const guestPath = resolved.guestPath;
  const rootSeg = cleanPath.split("/")[0] ?? "";
  const initialMountId = resolved.mountId;
  const initialIno = resolved.memoryIno;
  const boundSize = resolved.fileSize;
  const boundMtimeMs = resolved.fileMtimeMs;

  const assertFileBinding = () => {
    if (initialMountId !== undefined) {
      const currentMount = localMounts?.get(rootSeg);
      if (!currentMount || currentMount.mountId !== initialMountId) {
        throw new Error(`Local folder "${rootSeg}" changed or was unmounted before GUI launch.`);
      }
    } else {
      if (workspace.folders.has(rootSeg)) {
        throw new Error(`Workspace path "/data/${cleanPath}" is now shadowed by a mounted local folder.`);
      }
      const st = workspace.memory.stat(`/${cleanPath}`);
      if (!st) {
        throw new Error(`File "/data/${cleanPath}" is no longer present in the workspace.`);
      }
      if (st.type !== "file") {
        throw new Error(`Refusing to open non-regular entry "/data/${cleanPath}" (${st.type}) in a GUI app.`);
      }
      if (st.ino !== undefined && st.ino !== initialIno) {
        throw new Error(`File "/data/${cleanPath}" was replaced before GUI launch; please retry.`);
      }
    }
  };

  const revalidateFile = async () => {
    assertFileBinding();
    const st = await workspace.stat(cleanPath).catch(() => undefined);
    if (!st) {
      throw new Error(`File "/data/${cleanPath}" is no longer present in the workspace.`);
    }
    if (st.type !== "file") {
      throw new Error(`Refusing to open non-regular entry "/data/${cleanPath}" (${st.type}) in a GUI app.`);
    }
    if (
      boundSize !== st.size ||
      ((boundMtimeMs !== undefined || st.mtimeMs !== undefined) &&
        (boundMtimeMs === undefined ||
          st.mtimeMs === undefined ||
          Math.trunc(st.mtimeMs) !== Math.trunc(boundMtimeMs)))
    ) {
      throw new Error(`File "/data/${cleanPath}" changed or was replaced before GUI launch; please retry.`);
    }
    assertFileBinding();
  };

  return {
    cleanPath,
    guestPath,
    assertFileBinding,
    revalidateFile,
    launchOptions: {
      beforeSpawn: revalidateFile,
      assertReady: assertFileBinding,
      afterSpawn: revalidateFile,
    },
  };
}
