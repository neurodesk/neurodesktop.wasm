import type { KernelHandle } from "unkernel/web";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface MenuBundle { catalog: string; guest: string; sha256: string }

export async function restoreApplicationMenu(vm: KernelHandle, catalog: string, bundle?: MenuBundle, signal?: AbortSignal) {
  if (!bundle || bundle.catalog !== catalog || !/^[a-f0-9]{64}$/.test(bundle.sha256)) return;
  const response = await fetch(new URL(`images/menu-${bundle.sha256}.tar.gz`, document.baseURI),
    { cache: "force-cache", signal: AbortSignal.any([AbortSignal.timeout(90000), ...(signal ? [signal] : [])]) });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (bytesToHex(digest) !== bundle.sha256) throw Error("Menu checksum mismatch");
  // Publish only after the whole archive extracts. The regular installer
  // can generate the catalog from CVMFS if the bundle doesn't match.
  const restored = await vm.exec("/bin/sh", ["-ec", `
    test "$(cat /usr/lib/kw-image)" = "$1" || exit 0
    base="$HOME/.local/share"; mkdir -p "$base"
    tmp=$(mktemp -d "$base/.menu-XXXXXX"); trap 'rm -rf "$tmp"' EXIT
    tar -xzf - -C "$tmp"
    test -s "$tmp/neurodesk-arm64/applications.json"
    test -d "$base/neurodesk-arm64" || mv "$tmp/neurodesk-arm64" "$base/"
  `, "restore-menu", bundle.guest], { user: "user", input: bytes, timeout: 600_000, signal });
  if (restored.exitCode) throw Error(restored.stderr);
}
