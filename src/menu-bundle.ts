import type { KernelHandle } from "unkernel/web";
import { bytesToHex } from "@noble/hashes/utils.js";

export interface MenuBundle { catalog: string; guest: string; sha256: string }

export async function restoreApplicationMenu(vm: KernelHandle, catalog: string, bundle?: MenuBundle) {
  if (!bundle || bundle.catalog !== catalog || !/^[a-f0-9]{64}$/.test(bundle.sha256)) return;
  const guest = await vm.exec("/bin/cat", ["/usr/lib/kw-image"], { user: "user" });
  if (guest.exitCode || guest.stdout.trim() !== bundle.guest) return;
  const response = await fetch(new URL(`images/menu-${bundle.sha256}.tar.gz`, document.baseURI),
    { cache: "force-cache", signal: AbortSignal.timeout(90000) });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (bytesToHex(digest) !== bundle.sha256) throw Error("Menu checksum mismatch");
  // Publish only after the whole archive extracts. The regular installer
  // then links the XDG menu and refreshes any already-running panel.
  const restored = await vm.exec("/bin/sh", ["-ec", `
    base="$HOME/.local/share"; mkdir -p "$base"
    tmp=$(mktemp -d "$base/.menu-XXXXXX"); trap 'rm -rf "$tmp"' EXIT
    tar -xzf - -C "$tmp"
    test -s "$tmp/neurodesk-arm64/applications.json"
    test -d "$base/neurodesk-arm64" || mv "$tmp/neurodesk-arm64" "$base/"
  `], { user: "user", input: bytes, timeout: 120000 });
  if (restored.exitCode) throw Error(restored.stderr);
}
