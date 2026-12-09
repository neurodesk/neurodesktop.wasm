#!/usr/bin/env bash
# Ensures Playwright Chromium + required Linux shared libraries are installed and launchable
# without hanging on flaky regional Ubuntu apt mirrors or unnecessary optional font installs.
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
# When PYTHON_PRESERVE_WRAPPER=1 (used in unit tests with stub scripts), resolve only the script path.
if [[ "${PYTHON_PRESERVE_WRAPPER:-0}" == "1" ]]; then
  PYTHON_BIN="$(readlink -f "$PYTHON_BIN" 2>/dev/null || printf '%s' "$PYTHON_BIN")"
else
  PYTHON_BIN="$("$PYTHON_BIN" -c 'import os, sys; print(os.path.abspath(sys.executable))' 2>/dev/null || readlink -f "$PYTHON_BIN" 2>/dev/null || printf '%s' "$PYTHON_BIN")"
fi
if [[ "$PYTHON_BIN" != /* || ! -x "$PYTHON_BIN" ]]; then
  echo "[e2e-setup] Could not resolve absolute Python executable path: $PYTHON_BIN" >&2
  exit 1
fi

SUDO=()
if [[ "$(id -u)" -ne 0 && "${ENSURE_PLAYWRIGHT_NO_SUDO:-0}" != "1" ]]; then
  SUDO=(sudo)
fi

APT_ETC_DIR="${APT_ETC_DIR:-/etc/apt}"
APT_UPDATE_TIMEOUT="${APT_UPDATE_TIMEOUT:-120}"
APT_INSTALL_TIMEOUT="${APT_INSTALL_TIMEOUT:-180}"
APT_FALLBACK_TIMEOUT="${APT_FALLBACK_TIMEOUT:-240}"
LAUNCH_PROBE_TIMEOUT="${LAUNCH_PROBE_TIMEOUT:-60}"
RETRY_SLEEP_SECONDS="${RETRY_SLEEP_SECONDS:-5}"

APT_TMP_DIR=""
cleanup() {
  if [[ -n "$APT_TMP_DIR" && -d "$APT_TMP_DIR" ]]; then
    rm -rf "$APT_TMP_DIR"
  fi
}

chromium_executable_exists() {
  "$PYTHON_BIN" - <<'PY'
import os, sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    exe = p.chromium.executable_path
    sys.exit(0 if exe and os.path.isfile(exe) else 1)
PY
}

install_chromium_binary() {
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
    sleep $((attempt * RETRY_SLEEP_SECONDS))
  done

  echo "[e2e-setup] Failed to install Playwright Chromium binary after 3 attempts." >&2
  return 1
}

ensure_chromium_binary() {
  if [[ "$CACHE_HIT" == "true" ]] && chromium_executable_exists; then
    echo "[e2e-setup] Playwright Chromium cache hit verified."
    return 0
  fi
  install_chromium_binary
}

is_optional_font_package() {
  case "$1" in
    fonts-freefont-ttf|fonts-ipafont-gothic|fonts-tlwg-loma-otf|fonts-unifont|fonts-wqy-zenhei|xfonts-cyrillic|xfonts-encodings|xfonts-scalable|xfonts-utils)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

# Parses `playwright install-deps --dry-run chromium` output (handling both Playwright >=1.5x
# `Missing system dependencies (N):` format and legacy `apt-get install ...` format) and
# prints missing required dpkg package names (one per line), empty when all required deps are
# installed (ignoring optional CJK/X11 font packages), or `__FALLBACK__` when unrecognized.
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
    echo "__FALLBACK__"
    return 0
  fi

  local missing=()
  local pkg
  for pkg in "${pkgs[@]}"; do
    if is_optional_font_package "$pkg"; then
      continue
    fi
    if ! dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
      missing+=("$pkg")
    fi
  done

  if [[ ${#missing[@]} -gt 0 ]]; then
    printf '%s\n' "${missing[@]}" | sort -u
  fi
}

# Collects missing required apt packages via bounded dry-run.
detect_missing_apt_packages() {
  local dry_out dry_rc=0
  dry_out="$(timeout -k 10 60 "$PYTHON_BIN" -m playwright install-deps --dry-run chromium 2>&1)" || dry_rc=$?
  parse_missing_apt_packages "$dry_out" "$dry_rc"
}

rewrite_ubuntu_mirror_urls() {
  # Rewrites BOTH Ubuntu 24.04 runner `mirror+file:/etc/apt/apt-mirrors.txt` entries AND
  # regional `*.archive.ubuntu.com` mirrors to canonical `archive.ubuntu.com`, without
  # mutating `/etc/apt`.
  sed -E \
    -e 's#mirror\+file:[^[:space:]]+#https://archive.ubuntu.com/ubuntu/#g' \
    -e 's#(https?://)[a-z0-9.-]+\.archive\.ubuntu\.com#\1archive.ubuntu.com#g' \
    "$1"
}

prepare_fallback_apt_sources() {
  local src_root="$APT_TMP_DIR/etc-apt"
  mkdir -p "$src_root/sources.list.d"
  # Copy only official Ubuntu archive sources (never third-party PPAs/Microsoft/Docker lists
  # that can stall `apt-get update`), rewriting mirror+file and regional mirrors to canonical archive.
  if [[ -f "$APT_ETC_DIR/sources.list" ]]; then
    rewrite_ubuntu_mirror_urls "$APT_ETC_DIR/sources.list" > "$src_root/sources.list"
  else
    : > "$src_root/sources.list"
  fi
  if [[ -d "$APT_ETC_DIR/sources.list.d" ]]; then
    local f base
    shopt -s nullglob
    for f in "$APT_ETC_DIR"/sources.list.d/ubuntu*.sources "$APT_ETC_DIR"/sources.list.d/ubuntu*.list; do
      base="$(basename "$f")"
      rewrite_ubuntu_mirror_urls "$f" > "$src_root/sources.list.d/$base"
    done
    shopt -u nullglob
  fi
  echo "$src_root"
}

run_logged_step() {
  local label="$1"
  local timeout_s="$2"
  local log_file="$3"
  shift 3

  local start_s end_s elapsed rc=0
  start_s="$(date +%s)"
  timeout -k 10 "$timeout_s" "$@" >"$log_file" 2>&1 || rc=$?
  end_s="$(date +%s)"
  elapsed=$((end_s - start_s))
  if [[ "$rc" -eq 0 ]]; then
    echo "[e2e-setup] ${label} succeeded in ${elapsed}s."
    return 0
  fi
  local kind="exit ${rc}"
  if [[ "$rc" -eq 124 || "$rc" -eq 137 ]]; then
    kind="TIMEOUT after ${timeout_s}s (exit ${rc})"
  fi
  echo "[e2e-setup] ${label} failed (${kind}, elapsed ${elapsed}s). Last 40 log lines:" >&2
  tail -n 40 "$log_file" >&2 || true
  return "$rc"
}

ensure_chromium_deps() {
  if ! command -v dpkg-query >/dev/null 2>&1 || ! command -v apt-get >/dev/null 2>&1; then
    echo "[e2e-setup] Non-Debian/Ubuntu environment; skipping apt dependency check."
    return 0
  fi

  local missing_raw
  missing_raw="$(detect_missing_apt_packages)"
  if [[ -z "$missing_raw" ]]; then
    echo "[e2e-setup] No missing required shared-library apt packages detected; running playwright install-deps fallback only if launch still fails."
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
APT::Get::List-Cleanup "0";
EOF

  local missing_pkgs=()
  if [[ "$missing_raw" != "__FALLBACK__" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && missing_pkgs+=("$line")
    done <<< "$missing_raw"
    echo "[e2e-setup] Installing ${#missing_pkgs[@]} missing required system package(s): ${missing_pkgs[*]}"
  else
    echo "[e2e-setup] Dry-run package list unavailable; running bounded playwright install-deps chromium…"
  fi

  local attempt attempt_apt_conf step_log
  for attempt in 1 2; do
    attempt_apt_conf="$base_apt_conf"
    if [[ "$attempt" -eq 2 ]]; then
      echo "[e2e-setup] Retrying apt using temporary canonical archive.ubuntu.com Ubuntu-only sources…" >&2
      local fallback_src_root
      fallback_src_root="$(prepare_fallback_apt_sources)"
      attempt_apt_conf="$APT_TMP_DIR/apt-attempt2.conf"
      cp "$base_apt_conf" "$attempt_apt_conf"
      cat >>"$attempt_apt_conf" <<EOF
Dir::Etc::sourcelist "${fallback_src_root}/sources.list";
Dir::Etc::sourceparts "${fallback_src_root}/sources.list.d";
EOF
    fi

    step_log="$APT_TMP_DIR/attempt-${attempt}.log"
    if [[ "$missing_raw" == "__FALLBACK__" ]]; then
      if run_logged_step "playwright install-deps (attempt ${attempt})" "$APT_FALLBACK_TIMEOUT" "$step_log" \
        "${SUDO[@]}" env "APT_CONFIG=$attempt_apt_conf" DEBIAN_FRONTEND=noninteractive \
        "$PYTHON_BIN" -m playwright install-deps chromium; then
        return 0
      fi
    else
      if run_logged_step "apt-get update (attempt ${attempt})" "$APT_UPDATE_TIMEOUT" "$step_log" \
        "${SUDO[@]}" apt-get -c "$attempt_apt_conf" update \
        && run_logged_step "apt-get install (attempt ${attempt})" "$APT_INSTALL_TIMEOUT" "$step_log" \
          "${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive \
          apt-get -c "$attempt_apt_conf" install -y --no-install-recommends "${missing_pkgs[@]}"; then
        return 0
      fi
    fi
    sleep "$RETRY_SLEEP_SECONDS"
  done

  echo "[e2e-setup] Failed to install Playwright Chromium system dependencies after 2 attempts." >&2
  return 1
}

LAST_PROBE_OUTPUT=""
verify_chromium_launch() {
  local rc=0
  LAST_PROBE_OUTPUT="$(timeout -k 10 "$LAUNCH_PROBE_TIMEOUT" "$PYTHON_BIN" - <<'PY' 2>&1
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
)" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    printf '%s\n' "$LAST_PROBE_OUTPUT"
    return 0
  fi
  return "$rc"
}

if [[ "${ENSURE_PLAYWRIGHT_SOURCE_ONLY:-0}" == "1" ]]; then
  return 0 2>/dev/null || exit 0
fi

trap cleanup EXIT

ensure_chromium_binary

# Launch probe FIRST: if headless Chromium already starts and evaluates JS, skip apt entirely.
echo "[e2e-setup] Verifying headless Chromium launch probe…"
if verify_chromium_launch; then
  exit 0
fi

echo "[e2e-setup] Initial headless Chromium launch probe failed:" >&2
printf '%s\n' "$LAST_PROBE_OUTPUT" >&2

# Case 1: Incomplete cache (e.g. chromium binary exists, but chromium_headless_shell is missing).
if printf '%s\n' "$LAST_PROBE_OUTPUT" | grep -qiE "Executable doesn't exist|headless_shell|Failed to launch"; then
  if printf '%s\n' "$LAST_PROBE_OUTPUT" | grep -qiE "Executable doesn't exist|headless_shell"; then
    echo "[e2e-setup] Incomplete Chromium installation detected; re-installing pinned Chromium binary…" >&2
    install_chromium_binary
    if verify_chromium_launch; then
      exit 0
    fi
    echo "[e2e-setup] Launch probe still failed after Chromium reinstall:" >&2
    printf '%s\n' "$LAST_PROBE_OUTPUT" >&2
  fi
fi

# Case 2: Repair missing Linux shared libraries via bounded apt, then verify launch again.
ensure_chromium_deps || true

echo "[e2e-setup] Re-verifying headless Chromium launch probe after dependency repair…"
if verify_chromium_launch; then
  exit 0
fi

echo "[e2e-setup] Headless Chromium launch probe failed after dependency repair:" >&2
printf '%s\n' "$LAST_PROBE_OUTPUT" >&2
exit 1
