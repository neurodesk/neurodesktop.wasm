import type { MenuBundle } from "./menu-bundle.ts";

/** Manifest written alongside the desktop EROFS image by `scripts/pack-desktop.mjs`. */
export interface DesktopLayout {
  version: 1 | 2;
  imageId: string;
  /** Full EROFS image length in bytes (present in builds produced by pack-desktop.mjs). */
  size?: number;
  blockSize?: number;
  pack?: string;
  /** Boot-pack length in bytes (not the full EROFS image size). */
  bytes?: number;
  menu?: MenuBundle;
}

export const DESKTOP_IMAGE_STAMP_OFFSET = 256;
export const DESKTOP_IMAGE_STAMP_LENGTH = 72;

const IMAGE_ID_RE = /^[0-9a-f]{64}$/;

/** Validates a parsed `desktop-boot.json` payload. Returns `undefined` when invalid or unsupported. */
export function parseDesktopLayout(raw: unknown): DesktopLayout | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 && obj.version !== 2) return undefined;
  if (typeof obj.imageId !== "string" || !IMAGE_ID_RE.test(obj.imageId)) return undefined;
  const layout: DesktopLayout = {
    version: obj.version,
    imageId: obj.imageId,
  };
  if (typeof obj.size === "number" && Number.isSafeInteger(obj.size) && obj.size > 0) {
    layout.size = obj.size;
  }
  if (typeof obj.blockSize === "number" && Number.isSafeInteger(obj.blockSize) && obj.blockSize > 0) {
    layout.blockSize = obj.blockSize;
  }
  if (typeof obj.pack === "string" && obj.pack.length > 0) {
    layout.pack = obj.pack;
  }
  if (typeof obj.bytes === "number" && Number.isSafeInteger(obj.bytes) && obj.bytes >= 0) {
    layout.bytes = obj.bytes;
  }
  if (obj.menu && typeof obj.menu === "object") {
    layout.menu = obj.menu as MenuBundle;
  }
  return layout;
}

/**
 * Resolves the EROFS image URL for a validated `desktop-boot.json` layout.
 * Published builds (version 2) rename `neurodesktop.erofs` to `neurodesktop-<imageId>.erofs`.
 */
export function desktopImageUrl(
  imagesBase: URL | string,
  layout: Pick<DesktopLayout, "version" | "imageId">,
): string {
  const baseHref = typeof imagesBase === "string"
    ? (imagesBase.endsWith("/") ? imagesBase : `${imagesBase}/`)
    : (imagesBase.href.endsWith("/") ? imagesBase.href : `${imagesBase.href}/`);
  const base = new URL(baseHref);
  if (layout.version === 2) {
    return new URL(`neurodesktop-${layout.imageId}.erofs`, base).href;
  }
  return `${new URL("neurodesktop.erofs", base).href}?image=${layout.imageId}`;
}

/** Checks the `NDIMG1:<sha256>\n` identity stamp written at offset 256 of the desktop EROFS image. */
export function hasDesktopImageStamp(chunk0: Uint8Array, expectedImageId: string): boolean {
  const end = DESKTOP_IMAGE_STAMP_OFFSET + DESKTOP_IMAGE_STAMP_LENGTH;
  if (chunk0.byteLength < end) return false;
  const decoded = new TextDecoder().decode(chunk0.subarray(DESKTOP_IMAGE_STAMP_OFFSET, end));
  return decoded === `NDIMG1:${expectedImageId}\n`;
}
