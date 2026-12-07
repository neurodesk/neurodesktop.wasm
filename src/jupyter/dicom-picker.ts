/**
 * Synchronous browser file/folder picker for local DICOM conversion.
 * Kept separate from `dicom.ts` so `input.click()` runs synchronously within the user
 * activation gesture before lazily importing the WebAssembly `dcm2niix` converter.
 */
export function pickLocalDicomFiles(folderMode = true): Promise<File[]> {
  return new Promise<File[]>((resolve) => {
    let settled = false;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    if (folderMode) {
      input.setAttribute("webkitdirectory", "");
    }
    input.style.display = "none";
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (list: File[]) => {
      if (settled) return;
      settled = true;
      if (focusTimer) clearTimeout(focusTimer);
      window.removeEventListener("focus", onFocus);
      input.remove();
      resolve(list);
    };
    const onFocus = () => {
      // Fallback for browsers that do not emit the HTMLInputElement `cancel` event.
      focusTimer = setTimeout(() => finish(Array.from(input.files ?? [])), 500);
    };
    input.addEventListener("change", () => finish(Array.from(input.files ?? [])));
    input.addEventListener("cancel", () => finish([]));
    window.addEventListener("focus", onFocus);
    document.body.append(input);
    input.click();
  });
}
