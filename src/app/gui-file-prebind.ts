import type { Workspace } from "./files.ts";
import { guestPathFor } from "./gui-apps.ts";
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

/**
 * Lightweight static click-time prebind helper shared by Containers and `gui-file-binding.ts`.
 * Normalizes and validates a workspace-relative file path into a safe single guest `/data/...`
 * argument, rejecting empty paths, NUL bytes, leading slashes, traversal, shadowing,
 * directories, symlinks, and missing files.
 *
 * Captures mount / in-memory identity synchronously BEFORE awaiting `workspace.stat` and
 * re-verifies immediately after so races during validation (replacement, unmount, or late
 * appearance) are rejected.
 */
export async function captureGuiFileBinding(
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
  // Capture mount / in-memory identity synchronously BEFORE awaiting `workspace.stat`.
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
