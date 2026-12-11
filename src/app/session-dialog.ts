/**
 * Shared modal conflict-choice dialog and ZIP download helpers for reproducible
 * `.neurodesk-session.zip` export/import across Containers, Desktop, and VS Code.
 */

export type SessionConflictChoice = "cancel" | "skip" | "overwrite";

/**
 * 3-button modal conflict choice so Cancel / Escape / backdrop NEVER silently
 * falls through to overwriting or importing.
 */
export function askSessionConflictAction(message: string): Promise<SessionConflictChoice> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "ask";
    const text = document.createElement("p");
    text.textContent = message;
    const buttons = document.createElement("div");
    buttons.className = "ask-buttons";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.textContent = "Skip Conflicts";
    const overwriteBtn = document.createElement("button");
    overwriteBtn.type = "button";
    overwriteBtn.className = "danger";
    overwriteBtn.textContent = "Overwrite & Import";
    buttons.append(cancelBtn, skipBtn, overwriteBtn);
    dialog.append(text, buttons);
    document.body.append(dialog);
    let settled = false;
    const finish = (choice: SessionConflictChoice) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(choice);
    };
    cancelBtn.addEventListener("click", () => finish("cancel"));
    skipBtn.addEventListener("click", () => finish("skip"));
    overwriteBtn.addEventListener("click", () => finish("overwrite"));
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish("cancel");
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish("cancel");
    });
    dialog.showModal();
    cancelBtn.focus();
  });
}

/** Triggers a browser download of a ZIP archive and revokes the temporary Blob URL. */
export function triggerZipDownload(zipBytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(zipBytes.byteLength);
  copy.set(zipBytes);
  const url = URL.createObjectURL(new Blob([copy], { type: "application/zip" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}
