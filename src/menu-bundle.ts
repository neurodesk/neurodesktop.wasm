import type { KernelHandle } from "unkernel/web";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ApplicationBuild } from "./applications.ts";
import { arm64Build } from "./cvmfs/filesystem.ts";

export interface MenuBundle {
  catalog: string;
  guest: string;
  sha256: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_MENU_TAR_BYTES = 24 * 1024 * 1024; // 24 MiB safety cap for decompressed menu tarball
const APPLICATIONS_SUFFIX = "neurodesk-arm64/applications.json";

function readNullTerminatedAscii(bytes: Uint8Array, start: number, length: number): string {
  let end = start;
  const limit = Math.min(bytes.length, start + length);
  while (end < limit && bytes[end] !== 0) end++;
  return new TextDecoder("ascii").decode(bytes.subarray(start, end));
}

function parseTarOctal(bytes: Uint8Array, start: number, length: number): number {
  // Support GNU base-256 big-endian sizes (leading 0x80 bit) and standard ASCII octal.
  if (length > 0 && (bytes[start]! & 0x80) !== 0) {
    let val = bytes[start]! & 0x7f;
    for (let i = 1; i < length; i++) {
      val = val * 256 + bytes[start + i]!;
    }
    return val;
  }
  const raw = readNullTerminatedAscii(bytes, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal size: ${raw}`);
  }
  return Number.parseInt(raw, 8);
}

/**
 * Extracts a named regular file from an uncompressed POSIX/ustar tar buffer.
 * Supports ustar `prefix` and GNU long-name (`L`) headers.
 */
export function extractFileFromTar(tarBytes: Uint8Array, targetSuffix: string): Uint8Array | undefined {
  let offset = 0;
  let pendingLongName: string | undefined;
  const normalizedTarget = targetSuffix.replace(/^\.\/+|^\/+/, "");

  while (offset + 512 <= tarBytes.length) {
    // Two consecutive 512-byte zero blocks mark end-of-archive.
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (tarBytes[offset + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readNullTerminatedAscii(tarBytes, offset, 100);
    const size = parseTarOctal(tarBytes, offset + 124, 12);
    const typeFlag = tarBytes[offset + 156]!;
    const prefix = readNullTerminatedAscii(tarBytes, offset + 345, 155);
    const fullName = (pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName)).replace(/^\.\/+|^\/+/, "");
    pendingLongName = undefined;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (size < 0 || !Number.isSafeInteger(size) || dataEnd > tarBytes.length) {
      throw new Error("Truncated tar entry in menu bundle.");
    }

    // GNU longname entry ('L' = 76) supplies the filename for the immediately following header.
    // Note: pack-menu.ts produces standard GNU tar archives (not pax x/g extended headers).
    if (typeFlag === 76) {
      pendingLongName = new TextDecoder().decode(tarBytes.subarray(dataStart, dataEnd)).replace(/\0+$/, "");
    } else if ((typeFlag === 0 || typeFlag === 48) && fullName === normalizedTarget) {
      return tarBytes.slice(dataStart, dataEnd);
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;
  }
  return undefined;
}

async function gunzipBounded(gzBytes: Uint8Array, maxBytes = MAX_MENU_TAR_BYTES): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream is unavailable in this browser.");
  }
  const stream = new Blob([new Uint8Array(gzBytes)]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Decompressed menu bundle exceeds ${maxBytes} byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/**
 * Extracts and validates `neurodesk-arm64/applications.json` directly from a verified
 * `menu-<sha256>.tar.gz` archive on the browser main thread so Applications can render
 * immediately while the Linux guest and CVMFS are still booting.
 */
export async function extractApplicationsFromMenuTarGz(gzBytes: Uint8Array): Promise<ApplicationBuild[]> {
  const tarBytes = await gunzipBounded(gzBytes);
  const entry = extractFileFromTar(tarBytes, APPLICATIONS_SUFFIX);
  if (!entry || entry.byteLength === 0) {
    throw new Error("Menu bundle is missing neurodesk-arm64/applications.json.");
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(entry));
  if (!Array.isArray(parsed)) {
    throw new Error("Menu bundle applications.json must be an array.");
  }
  const builds: ApplicationBuild[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    if (
      typeof rec.id !== "string" ||
      typeof rec.name !== "string" ||
      typeof rec.version !== "string" ||
      typeof rec.date !== "string"
    ) {
      continue;
    }
    const launchers = Array.isArray(rec.launchers)
      ? rec.launchers.filter(
          (l): l is { label: string; id: string } =>
            Boolean(l && typeof l === "object" && typeof (l as { label?: unknown }).label === "string" && typeof (l as { id?: unknown }).id === "string"),
        )
      : [];
    const categories = Array.isArray(rec.categories)
      ? rec.categories.filter((c): c is string => typeof c === "string")
      : undefined;
    const arch = rec.architecture === "arm64" || rec.architecture === "x86_64"
      ? rec.architecture
      : arm64Build.test(rec.id)
        ? "arm64"
        : "x86_64";
    builds.push({
      id: rec.id,
      name: rec.name,
      version: rec.version,
      date: rec.date,
      architecture: arch,
      categories,
      launchers,
    });
  }
  return builds;
}

/**
 * Fetches and SHA-256 verifies the prebuilt `images/menu-<sha256>.tar.gz` bundle.
 * Returns `undefined` when `bundle` is absent or malformed.
 */
export async function fetchMenuBundleBytes(
  bundle?: MenuBundle,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  if (!bundle || !SHA256_RE.test(bundle.sha256)) return undefined;
  const response = await fetch(new URL(`images/menu-${bundle.sha256}.tar.gz`, document.baseURI), {
    cache: "force-cache",
    signal: AbortSignal.any([AbortSignal.timeout(90000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (bytesToHex(digest) !== bundle.sha256) throw Error("Menu checksum mismatch");
  return bytes;
}

export type PrefetchedMenuBundle =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "failed" };

/**
 * Extracts a prebuilt menu bundle into the guest when its CVMFS root catalog matches.
 * Accepts optional `prefetched` bytes (already SHA-256 verified by `fetchMenuBundleBytes`)
 * or `{ status: "failed" }` so an already-failed prefetch skips straight to live CVMFS
 * indexing without issuing a duplicate 90-second fetch.
 * Returns `true` when the bundle matched and was restored, `false` otherwise.
 */
export async function restoreApplicationMenu(
  vm: KernelHandle,
  catalog: string,
  bundle?: MenuBundle,
  signal?: AbortSignal,
  prefetched?: Uint8Array | PrefetchedMenuBundle,
): Promise<boolean> {
  if (!bundle || bundle.catalog !== catalog || !SHA256_RE.test(bundle.sha256)) return false;
  let bytes: Uint8Array | undefined;
  if (prefetched instanceof Uint8Array) {
    bytes = prefetched;
  } else if (prefetched?.status === "ok") {
    bytes = prefetched.bytes;
  } else if (prefetched?.status === "failed") {
    return false;
  } else {
    bytes = await fetchMenuBundleBytes(bundle, signal);
  }
  if (!bytes) return false;
  // Publish only after the whole archive extracts. The regular installer
  // can generate the catalog from CVMFS if the bundle doesn't match.
  const restored = await vm.exec(
    "/bin/sh",
    [
      "-ec",
      `
    test "$(cat /usr/lib/kw-image)" = "$1" || exit 0
    base="$HOME/.local/share"; mkdir -p "$base"
    tmp=$(mktemp -d "$base/.menu-XXXXXX"); trap 'rm -rf "$tmp"' EXIT
    tar -xzf - -C "$tmp"
    test -s "$tmp/neurodesk-arm64/applications.json"
    test -d "$base/neurodesk-arm64" || mv "$tmp/neurodesk-arm64" "$base/"
  `,
      "restore-menu",
      bundle.guest,
    ],
    { user: "user", input: bytes, timeout: 600_000, signal },
  );
  if (restored.exitCode) throw Error(restored.stderr);
  return true;
}
