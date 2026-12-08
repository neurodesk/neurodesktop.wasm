#!/usr/bin/env bash
# Ensures Playwright Chromium + required Linux shared libraries are installed and launchable
# without hanging on flaky regional Ubuntu apt mirrors.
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
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

PYTHON_BIN_RAW="${PYTHON_BIN:-python}"
PYTHON_BIN="$(command -v "$PYTHON_BIN_RAW" || true)"
if [[ -z "$PYTHON_BIN" || ! -x "$PYTHON_BIN" ]]; then
  echo "[e2e-setup] Python interpreter not found: $PYTHON_BIN_RAW" >&2
  exit 1
fi
# Canonicalize to an absolute path so `sudo` never resolves a relative path against secure_path.
PYTHON_BIN="$("$PYTHON_BIN" -c 'import os, sys; print(os.path.abspath(sys.executable))' 2>/dev/null || readlink -f "$PYTHON_BIN" 2>/dev/null || printf '%s' "$PYTHON_BIN")"
if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then
  echo "[e2e-setup] Could not resolve absolute Python executable path: $PYTHON_BIN" >&2
  exit 1
fi

SUDO=()
if [[ "$(id -u)" -ne 0 ]]; then
  SUDO=(sudo)
fi

APT_TMP_DIR=""
cleanup() {
  if [[ -n "$APT_TMP_DIR" && -d "$APT_TMP_DIR" ]]; then
    rm -rf "$APT_TMP_DIR"
  fi
}
trap cleanup EXIT

chromium_executable_exists() {
  "$PYTHON_BIN" - <<'PY'
import os, sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    exe = p.chromium.executable_path
    sys.exit(0 if exe and os.path.isfile(exe) else 1)
PY
}

ensure_chromium_binary() {
  if [[ "$CACHE_HIT" == "true" ]] && chromium_executable_exists; then
    echo "[e2e-setup] Playwright Chromium cache hit verified."
    return 0
  fi

  local attempt
  for attempt in 1 2 3; do
    echo "[e2e-setup] Installing Playwright Chromium binary (attempt ${attempt}/3)…"
    if timeout -k 10 300 "$PYTHON_BIN" -m playwright install chromium; then
      if chromium_executable_exists; then
        echo "[e2e-setup] Playwright Chromium binary installed."
        return 0
      fi
    fi
    echo "[e2e-setup] Playwright Chromium install attempt ${attempt} failed; retrying…" >&2
    sleep $((attempt * 5))
  done

  echo "[e2e-setup] Failed to install Playwright Chromium binary after 3 attempts." >&2
  return 1
}

# Parses `playwright install-deps --dry-run chromium` output (handling both Playwright >=1.5x
# `Missing system dependencies (N):` format and legacy `apt-get install ...` format) and
# prints missing dpkg package names (one per line), empty when all deps are installed, or
# `__FALLBACK__` when dry-run output cannot be parsed.
parse_missing_apt_packages() {
  local dry_out="$1"
  local dry_rc="${2:-0}"

  # If GNU timeout killed the dry-run (124/137), output may be truncated — never install a partial list.
  if [[ "$dry_rc" -eq 124 || "$dry_rc" -eq 137 ]]; then
    echo "__FALLBACK__"
    return 0
  fi

  if printf '%s\n' "$dry_out" | grep -qi "All system dependencies are installed"; then
    return 0
  fi

  local pkgs=()
  local tok stripped

  if printf '%s\n' "$dry_out" | grep -qi "Missing system dependencies"; then
    # Playwright >=1.5x prints:
    #   Missing system dependencies (N):
    #     pkg-a
    #     pkg-b
    local in_section=0 expected_count="" line
    while IFS= read -r line; do
      if [[ "$line" =~ [Mm]issing[[:space:]]+system[[:space:]]+dependencies[[:space:]]*\(([0-9]+)\) ]]; then
        in_section=1
        expected_count="${BASH_REMATCH[1]}"
        continue
      elif [[ "$line" =~ [Mm]issing[[:space:]]+system[[:space:]]+dependencies ]]; then
        in_section=1
        continue
      fi
      if [[ "$in_section" -eq 1 ]]; then
        if [[ "$line" =~ ^[[:space:]]+([a-z0-9][a-z0-9.+:-]*)[[:space:]]*$ ]]; then
          pkgs+=("${BASH_REMATCH[1]}")
        elif [[ -n "${line// /}" ]]; then
          in_section=0
        fi
      fi
    done <<< "$dry_out"
    if [[ -n "$expected_count" && "${#pkgs[@]}" -ne "$expected_count" ]]; then
      echo "__FALLBACK__"
      return 0
    fi
  else
    # Legacy Playwright prints an `apt-get install -y --no-install-recommends ...` command line
    # (often wrapped in quotes so the last package ends with `"`). Require a word boundary after
    # `install` and split via `read -ra` so glob characters never expand and tokens like
    # `apt-get installation failed` are rejected cleanly.
    local install_lines line after_install
    local -a toks=()
    install_lines="$(printf '%s\n' "$dry_out" | grep -E 'apt-get[[:space:]]+install([[:space:]]|$)' || true)"
    if [[ -n "$install_lines" ]]; then
      while IFS= read -r line; do
        after_install="$(printf '%s' "$line" | sed -E 's/^.*apt-get[[:space:]]+install([[:space:]]+|$)//')"
        toks=()
        read -r -a toks <<< "$after_install" || true
        if [[ ${#toks[@]} -eq 0 ]]; then
          continue
        fi
        for tok in "${toks[@]}"; do
          stripped="${tok#\"}"
          stripped="${stripped#\'}"
          stripped="${stripped%\"}"
          stripped="${stripped%\'}"
          stripped="${stripped%;}"
          case "$stripped" in
            ""|sudo|apt-get|install|-y|--no-install-recommends|"&&"|DEBIAN_FRONTEND=*|sh|-c)
              continue
              ;;
            -*)
              continue
              ;;
          esac
          if [[ "$stripped" =~ ^[a-z0-9][a-z0-9.+:-]*$ ]]; then
            pkgs+=("$stripped")
          fi
        done
      done <<< "$install_lines"
    fi
  fi

  if [[ ${#pkgs[@]} -eq 0 ]]; then
    # Never silently skip apt on unrecognized output unless Playwright explicitly
    # reported "All system dependencies are installed" above.
    echo "__FALLBACK__"
    return 0
  fi

  local missing=()
  local pkg
  for pkg in "${pkgs[@]}"; do
    if ! dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
      missing+=("$pkg")
    fi
  done

  if [[ ${#missing[@]} -gt 0 ]]; then
    printf '%s\n' "${missing[@]}" | sort -u
  fi
}

# Collects missing apt packages via bounded dry-run.
detect_missing_apt_packages() {
  local dry_out dry_rc=0
  dry_out="$(timeout -k 10 60 "$PYTHON_BIN" -m playwright install-deps --dry-run chromium 2>&1)" || dry_rc=$?
  parse_missing_apt_packages "$dry_out" "$dry_rc"
}

prepare_fallback_apt_sources() {
  local src_root="$APT_TMP_DIR/etc-apt"
  mkdir -p "$src_root/sources.list.d"
  # Copy existing system apt source lists into a temporary directory and rewrite regional
  # Ubuntu archive mirrors (`*.archive.ubuntu.com`) to canonical `archive.ubuntu.com`,
  # strictly preserving the original URL scheme (`http://` vs `https://`) without mutating `/etc/apt`.
  if [[ -f /etc/apt/sources.list ]]; then
    sed -E 's#(https?://)[a-z0-9.-]+\.archive\.ubuntu\.com#\1archive.ubuntu.com#g' \
      /etc/apt/sources.list > "$src_root/sources.list"
  else
    : > "$src_root/sources.list"
  fi
  if [[ -d /etc/apt/sources.list.d ]]; then
    local f base
    shopt -s nullglob
    for f in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
      base="$(basename "$f")"
      sed -E 's#(https?://)[a-z0-9.-]+\.archive\.ubuntu\.com#\1archive.ubuntu.com#g' \
        "$f" > "$src_root/sources.list.d/$base"
    done
    shopt -u nullglob
  fi
  echo "$src_root"
}

ensure_chromium_deps() {
  if ! command -v dpkg-query >/dev/null 2>&1 || ! command -v apt-get >/dev/null 2>&1; then
    echo "[e2e-setup] Non-Debian/Ubuntu environment; skipping apt dependency check."
    return 0
  fi

  local missing_raw
  missing_raw="$(detect_missing_apt_packages)"
  if [[ -z "$missing_raw" ]]; then
    echo "[e2e-setup] All Playwright Chromium system dependencies are already installed; skipping apt."
    return 0
  fi

  APT_TMP_DIR="$(mktemp -d /tmp/playwright-apt.XXXXXX)"
  local base_apt_conf="$APT_TMP_DIR/apt-base.conf"
  cat >"$base_apt_conf" <<'EOF'
Acquire::Retries "3";
Acquire::http::Timeout "20";
Acquire::https::Timeout "20";
Acquire::ForceIPv4 "true";
DPkg::Lock::Timeout "60";
EOF

  local missing_pkgs=()
  if [[ "$missing_raw" != "__FALLBACK__" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && missing_pkgs+=("$line")
    done <<< "$missing_raw"
    echo "[e2e-setup] Installing ${#missing_pkgs[@]} missing system package(s): ${missing_pkgs[*]}"
  else
    echo "[e2e-setup] Dry-run package list unavailable; running bounded playwright install-deps chromium…"
  fi

  local attempt attempt_apt_conf
  for attempt in 1 2; do
    attempt_apt_conf="$base_apt_conf"
    if [[ "$attempt" -eq 2 ]]; then
      echo "[e2e-setup] Retrying apt using temporary canonical archive.ubuntu.com sources…" >&2
      local fallback_src_root
      fallback_src_root="$(prepare_fallback_apt_sources)"
      attempt_apt_conf="$APT_TMP_DIR/apt-attempt2.conf"
      cp "$base_apt_conf" "$attempt_apt_conf"
      cat >>"$attempt_apt_conf" <<EOF
Dir::Etc::sourcelist "${fallback_src_root}/sources.list";
Dir::Etc::sourceparts "${fallback_src_root}/sources.list.d";
EOF
    fi

    if [[ "$missing_raw" == "__FALLBACK__" ]]; then
      if timeout -k 10 180 "${SUDO[@]}" env "APT_CONFIG=$attempt_apt_conf" DEBIAN_FRONTEND=noninteractive \
        "$PYTHON_BIN" -m playwright install-deps chromium; then
        return 0
      fi
    else
      if timeout -k 10 60 "${SUDO[@]}" apt-get -c "$attempt_apt_conf" update -qq \
        && timeout -k 10 120 "${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive \
          apt-get -c "$attempt_apt_conf" install -y --no-install-recommends "${missing_pkgs[@]}"; then
        return 0
      fi
    fi
    echo "[e2e-setup] System dependency install attempt ${attempt} failed." >&2
    sleep 5
  done

  echo "[e2e-setup] Failed to install Playwright Chromium system dependencies after 2 attempts." >&2
  return 1
}

verify_chromium_launch() {
  echo "[e2e-setup] Verifying headless Chromium launch probe…"
  timeout -k 10 60 "$PYTHON_BIN" - <<'PY'
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    try:
        page = browser.new_page()
        assert page.evaluate("1 + 1") == 2
    finally:
        browser.close()
print("[e2e-setup] Headless Chromium launch probe OK.")
PY
}

if [[ "${ENSURE_PLAYWRIGHT_SOURCE_ONLY:-0}" == "1" ]]; then
  return 0 2>/dev/null || exit 0
fi

ensure_chromium_binary
ensure_chromium_deps
verify_chromium_launch
