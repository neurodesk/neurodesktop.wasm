/**
 * Shared candidate base URLs for the on-demand X11 desktop EROFS image
 * (`desktop-boot.json` / `neurodesktop.erofs`), used by both `containers.html`
 * and `jupyter.html`.
 */
export function xImageBases(): string[] {
  const baseUrl =
    typeof import.meta !== "undefined" && typeof import.meta.env?.BASE_URL === "string"
      ? import.meta.env.BASE_URL
      : "./";
  const local =
    typeof document !== "undefined"
      ? new URL(`${baseUrl}images/`, document.baseURI).href
      : "./images/";
  return [local, "https://neurodesk.github.io/neurodesktop.wasm/images/"];
}
