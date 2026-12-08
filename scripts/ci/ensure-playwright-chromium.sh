#!/usr/bin/env bash
# Ensures Playwright Chromium and its Linux system libraries are ready within
# bounded timeouts, avoiding unbounded Ubuntu apt mirror hangs in GitHub Actions.
#
# Usage:
#   bash scripts/ci/ensure-playwright-chromium.sh [--cache-hit true|false]

set -euo pipefail

CACHE_HIT="false"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cache-hit)
      CACHE_HIT="${2:-false}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

PYTHON_BIN="${PYTHON_BIN:-python}"
APT_CONF="$(mktemp /tmp/playwright-apt.XXXXXX.conf)"
trap 'rm -f "$APT_CONF"' EXIT

cat >"$APT_CONF" <<'EOF'
Acquire::Retries "3";
Acquire::http::Timeout "20";
Acquire::https::Timeout "20";
Acquire::ForceIPv4 "true";
DPkg::Lock::Timeout "60";
EOF

chromium_installed() {
  "$PYTHON_BIN" - <<'PY' >/dev/null 2>&1
import os
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    exe = p.chromium.executable_path
    assert exe and os.path.isfile(exe) and os.access(exe, os.X_OK), exe
PY
}

# 1. Install Chromium binary on cache miss (or broken cache) with bounded retries.
if [[ "$CACHE_HIT" != "true" ]] || ! chromium_installed; then
  installed=false
  for attempt in 1 2 3; do
    echo "[e2e-setup] Installing Playwright Chromium binary (attempt $attempt/3)..."
    if timeout -k 10 300 "$PYTHON_BIN" -m playwright install chromium; then
      installed=true
      break
    fi
    echo "[e2e-setup] playwright install chromium failed on attempt $attempt; retrying..." >&2
    sleep 3
  done
  if [[ "$installed" != "true" ]]; then
    echo "[e2e-setup] Failed to install Playwright Chromium binary after 3 attempts." >&2
    exit 1
  fi
fi

# 2. Check missing apt packages via --dry-run + dpkg-query to skip apt completely when possible.
collect_missing_packages() {
  local dry_out
  dry_out="$("$PYTHON_BIN" -m playwright install-deps --dry-run chromium 2>/dev/null || true)"
  if [[ -z "$dry_out" ]]; then
    echo "__FALLBACK__"
    return 0
  fi
  if grep -qi "All system dependencies are installed" <<<"$dry_out"; then
    echo ""
    return 0
  fi
  local pkgs
  pkgs="$("$PYTHON_BIN" - "$dry_out" <<'PY'
import re, sys
text = sys.argv[1]
pkgs = []
for line in text.splitlines():
    m = re.search(r'\bapt-get\s+install\b(.*)', line)
    if not m:
        continue
    rest = m.group(1)
    for tok in rest.split():
        if tok.startswith("-") or tok in ("&&", "\\", "||", ";"):
            continue
        if re.fullmatch(r'[a-z0-9][a-z0-9+.:-]+', tok):
            pkgs.append(tok)
seen = []
for p in pkgs:
    if p not in seen:
        seen.append(p)
print(" ".join(seen))
PY
)"
  if [[ -z "$pkgs" ]]; then
    echo "__FALLBACK__"
    return 0
  fi
  local missing=()
  for pkg in $pkgs; do
    if ! dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -qx "install ok installed"; then
      missing+=("$pkg")
    fi
  done
  echo "${missing[*]:-}"
}

switch_to_primary_ubuntu_mirror() {
  echo "[e2e-setup] Switching regional Ubuntu mirror to archive.ubuntu.com..."
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    [[ -f "$f" ]] || continue
    sudo sed -i -E 's|https?://[a-z0-9.-]+\.archive\.ubuntu\.com/ubuntu|http://archive.ubuntu.com/ubuntu|g' "$f" || true
  done
}

install_deps_bounded() {
  local missing="$1"
  for attempt in 1 2; do
    if [[ "$attempt" -eq 2 ]]; then
      switch_to_primary_ubuntu_mirror
    fi
    echo "[e2e-setup] Installing system dependencies (attempt $attempt/2)..."
    if ! sudo DEBIAN_FRONTEND=noninteractive timeout -k 10 60 apt-get -c "$APT_CONF" update; then
      echo "[e2e-setup] apt-get update failed on attempt $attempt." >&2
      continue
    fi
    if [[ "$missing" == "__FALLBACK__" ]]; then
      if sudo DEBIAN_FRONTEND=noninteractive APT_CONFIG="$APT_CONF" timeout -k 10 150 "$PYTHON_BIN" -m playwright install-deps chromium; then
        return 0
      fi
    else
      # shellcheck disable=SC2086
      if sudo DEBIAN_FRONTEND=noninteractive timeout -k 10 120 apt-get -c "$APT_CONF" install -y --no-install-recommends $missing; then
        return 0
      fi
    fi
    echo "[e2e-setup] System dependency install failed on attempt $attempt." >&2
  done
  return 1
}

if command -v dpkg-query >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then
  MISSING_PKGS="$(collect_missing_packages)"
  if [[ -z "$MISSING_PKGS" ]]; then
    echo "[e2e-setup] All Playwright Chromium system packages already installed; skipping apt."
  else
    echo "[e2e-setup] Missing Chromium system packages: $MISSING_PKGS"
    install_deps_bounded "$MISSING_PKGS"
  fi
fi

# 3. Verify Chromium launches cleanly and evaluates JS before starting pytest.
echo "[e2e-setup] Probing headless Chromium launch..."
timeout -k 10 60 "$PYTHON_BIN" - <<'PY'
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page()
    assert page.evaluate("1 + 1") == 2
    browser.close()
print("[e2e-setup] Headless Chromium launch probe OK.")
PY
