import type { Workspace } from "../app/files.ts";

/**
 * Sweeps leftover `.neurodesk-stage-*` temp directories (only when verified by our
 * ownership sentinel JSON matching the directory nonce) and stale `/.neurodesk-niivue`
 * inline sidecar snapshots left behind by crashed sessions.
 */
export function sweepStaleWorkspaceDirs(workspace: Workspace): void {
  try {
    for (const name of workspace.memory.list("/")) {
      if (!name.startsWith(".neurodesk-stage-") || workspace.folders.has(name)) continue;
      const dirSt = workspace.memory.stat(`/${name}`);
      if (!dirSt || dirSt.type !== "dir") continue;
      const markerPath = `/${name}/.neurodesk-stage-owner.json`;
      const markerSt = workspace.memory.stat(markerPath);
      if (!markerSt || markerSt.type !== "file") continue;
      let owned = false;
      try {
        const parsed = JSON.parse(workspace.memory.readText(markerPath)) as {
          neurodeskBatchStage?: unknown;
          nonce?: unknown;
        };
        const expectedNonce = name.slice(".neurodesk-stage-".length);
        owned =
          parsed?.neurodeskBatchStage === 1 &&
          typeof parsed.nonce === "string" &&
          parsed.nonce.length > 0 &&
          parsed.nonce === expectedNonce;
      } catch (err) {
        console.warn(`[neurodesk staging cleanup] ignoring unreadable marker ${markerPath}:`, err);
        owned = false;
      }
      if (owned) {
        workspace.memory.rm(`/${name}`, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[neurodesk staging cleanup]", err);
  }

  try {
    if (!workspace.folders.has(".neurodesk-niivue")) {
      const nvDirSt = workspace.memory.stat("/.neurodesk-niivue");
      if (nvDirSt?.type === "dir") {
        workspace.memory.rm("/.neurodesk-niivue", { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn("[neurodesk niivue sidecar cleanup]", err);
  }
}
