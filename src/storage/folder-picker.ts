import type { FolderPicker, MountAccess, PickedFolder } from "./local-mount-types.ts";

/**
 * Browser folder picker supporting native File System Access API (`showDirectoryPicker`)
 * with automatic `<input type="file" webkitdirectory>` fallback for Firefox/Safari.
 *
 * Kept dependency-free so `jupyter.html` can invoke the picker synchronously inside
 * a trusted click gesture BEFORE dynamically importing `LocalMounts`.
 */
export function createBrowserFolderPicker(): FolderPicker {
  const getShowPicker = () =>
    (globalThis as unknown as {
      showDirectoryPicker?: (options?: { mode?: "read" | "readwrite" }) => Promise<FileSystemDirectoryHandle>;
    }).showDirectoryPicker;

  const hasDomInput = typeof document !== "undefined" && typeof document.createElement === "function";

  return {
    get capability(): "fsa" | "file-list" | "none" {
      if (typeof getShowPicker() === "function") return "fsa";
      if (hasDomInput) return "file-list";
      return "none";
    },
    async pick(access: MountAccess): Promise<PickedFolder | undefined> {
      const showPicker = getShowPicker();
      if (typeof showPicker === "function") {
        try {
          const handle = await showPicker.call(globalThis, { mode: access });
          return { kind: "fsa", name: handle.name || "folder", handle };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return undefined;
          throw error;
        }
      }
      if (!hasDomInput) return undefined;
      return await new Promise<PickedFolder | undefined>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.multiple = true;
        input.setAttribute("webkitdirectory", "");
        input.setAttribute("directory", "");
        input.style.display = "none";
        let settled = false;
        const finish = (result: PickedFolder | undefined) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(result);
        };
        input.addEventListener("change", () => {
          const files = input.files ? Array.from(input.files) : [];
          if (!files.length) {
            finish(undefined);
            return;
          }
          const firstRel = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || "").split("/")[0];
          finish({ kind: "file-list", name: firstRel || "local_folder", files });
        });
        input.addEventListener("cancel", () => finish(undefined));
        document.body.append(input);
        input.click();
      });
    },
  };
}
