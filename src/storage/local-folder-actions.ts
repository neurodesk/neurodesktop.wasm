export type MountAccess = "read" | "readwrite";
export type MountKind = "fsa" | "file-list";

export type LocalFolderEntryState = "mounted" | "needs-permission" | "unavailable";

export interface LocalFolderEntry {
  state: LocalFolderEntryState;
  /** Persistent IndexedDB handle record ID when remembered across reloads. */
  savedId?: string;
  /** Active or preferred top-level alias under `/data/<name>`. */
  name: string;
  /** Original host folder display name. */
  label: string;
  kind: MountKind;
  access: MountAccess;
  /** True when an active FSAA read-only mount can be upgraded to read-write. */
  canUpgrade: boolean;
  hasGitAnnex?: boolean;
  skippedEntries?: number;
  mountId?: number;
  reason?: string;
}

export interface LocalFolderActionAvailability {
  canReconnect: boolean;
  canAllowWrites: boolean;
  canUnmount: boolean;
  canForget: boolean;
  canCopyToWorkspace: boolean;
  canExportToFolder: boolean;
  badgeText: string;
}

/**
 * Shared action availability and status badge mapping across `jupyter.html`,
 * `containers.html`, and `vscode.html` so local-folder controls stay consistent.
 */
export function localFolderActions(entry: LocalFolderEntry): LocalFolderActionAvailability {
  if (entry.state === "mounted") {
    return {
      canReconnect: false,
      canAllowWrites: entry.canUpgrade,
      canUnmount: true,
      canForget: Boolean(entry.savedId),
      canCopyToWorkspace: true,
      canExportToFolder: entry.kind === "fsa",
      badgeText:
        entry.kind === "file-list"
          ? "Snapshot (RO)"
          : entry.access === "readwrite"
            ? "Read-Write"
            : "Read-Only",
    };
  }
  if (entry.state === "needs-permission") {
    return {
      canReconnect: Boolean(entry.savedId),
      canAllowWrites: false,
      canUnmount: false,
      canForget: Boolean(entry.savedId),
      canCopyToWorkspace: false,
      canExportToFolder: false,
      badgeText: "Needs Permission",
    };
  }
  return {
    canReconnect: Boolean(entry.savedId),
    canAllowWrites: false,
    canUnmount: false,
    canForget: Boolean(entry.savedId),
    canCopyToWorkspace: false,
    canExportToFolder: false,
    badgeText: "Unavailable",
  };
}
