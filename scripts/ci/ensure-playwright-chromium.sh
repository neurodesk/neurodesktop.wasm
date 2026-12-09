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
    install_lines="$(
      printf '%s\n' "$dry_out" \
        | grep -E '^[[:space:]]*((sudo([[:space:]]+--)?|su[[:space:]]+root|sh|env|DEBIAN_FRONTEND=[^[:space:]]+|-c|"|'"'"'|apt-get[[:space:]]+update[[:space:]]*&&)[[:space:]]*)*apt-get[[:space:]]+install([[:space:]]|$)' \
        | grep -viE 'exited with|exit code|^[[:space:]]*Error:' \
        || true
    )"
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
          if [[ "$stripped" =~ ^[a-z0-9][a-z0-9.+-]+(:[a-z0-9-]+)?$ ]]; then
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

canonical_ubuntu_archive_url() {
  local arch="${APT_ARCH:-$(dpkg --print-architecture 2>/dev/null || uname -m)}"
  case "$arch" in
    amd64|x86_64|i386|i686)
      echo "https://archive.ubuntu.com/ubuntu/"
      ;;
    *)
      echo "https://ports.ubuntu.com/ubuntu-ports/"
      ;;
  esac
}

rewrite_ubuntu_mirror_urls() {
  local canonical_url
  canonical_url="$(canonical_ubuntu_archive_url)"
  # Rewrites BOTH Ubuntu 24.04 runner `mirror+file:/etc/apt/apt-mirrors.txt` entries AND
  # regional `*.archive.ubuntu.com` mirrors to canonical Ubuntu archive/ports without
  # mutating `/etc/apt`.
  sed -E \
    -e "s#mirror\\+file:[^[:space:]]+#${canonical_url}#g" \
    -e "s#(https?://)[a-z0-9.-]+\\.archive\\.ubuntu\\.com(/ubuntu/?)?#${canonical_url}#g"
}

filter_official_ubuntu_list() {
  # Strips inline `#` comments first, parses the actual apt URI token (skipping optional
  # `[options]`), and keeps only active deb/deb-src lines pointing to official Ubuntu
  # archive/security/ports or Ubuntu runner mirror+file lists.
  awk '
    /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
    {
      line = $0
      sub(/#.*$/, "", line)
      if (line !~ /^[[:space:]]*deb(-src)?[[:space:]]+/) next
      rest = line
      sub(/^[[:space:]]*deb(-src)?[[:space:]]+/, "", rest)
      if (rest ~ /^\[/) {
        sub(/^\[[^]]*\][[:space:]]+/, "", rest)
      }
      split(rest, parts, /[[:space:]]+/)
      uri = parts[1]
      if (uri ~ /^(https?:\/\/([a-z0-9-]+\.)*(archive|security|ports)\.ubuntu\.com\/[^[:space:]]*|mirror\+file:\/etc\/apt\/apt-mirrors\.txt)$/) {
        print line
      }
    }
  ' "$1" | rewrite_ubuntu_mirror_urls
}

filter_official_ubuntu_deb822() {
  # Unfolds ONLY `URIs:` continuation lines (case-insensitively) so multi-line third-party
  # URIs are stripped while multi-line fields such as inline armored `Signed-By:` PGP keys
  # keep their exact original line breaks intact.
  awk '
    BEGIN { RS=""; ORS="\n\n" }
    {
      n = split($0, raw, "\n")
      out = ""
      has_official_uri = 0
      uri_buf = ""
      in_uris = 0

      for (i = 1; i <= n; i++) {
        line = raw[i]
        if (line ~ /^[[:space:]]*#/) continue
        if (in_uris) {
          if (line ~ /^[ \t]/) {
            uri_buf = uri_buf " " line
            continue
          }
          # Flush accumulated URIs field before handling the next field.
          m = split(uri_buf, uris, /[[:space:]]+/)
          kept = ""
          for (j = 1; j <= m; j++) {
            u = uris[j]
            if (u ~ /^(https?:\/\/([a-z0-9-]+\.)*(archive|security|ports)\.ubuntu\.com\/[^[:space:]]*|mirror\+file:\/etc\/apt\/apt-mirrors\.txt)$/) {
              kept = (kept == "" ? u : kept " " u)
            }
          }
          if (kept != "") {
            has_official_uri = 1
            out = (out == "" ? "URIs: " kept : out "\nURIs: " kept)
          }
          uri_buf = ""
          in_uris = 0
        }
        if (tolower(line) ~ /^[[:space:]]*uris:[[:space:]]*/) {
          rest = line
          sub(/^[[:space:]]*[Uu][Rr][Ii][Ss]:[[:space:]]*/, "", rest)
          uri_buf = rest
          in_uris = 1
        } else if (line != "") {
          out = (out == "" ? line : out "\n" line)
        }
      }

      if (in_uris) {
        m = split(uri_buf, uris, /[[:space:]]+/)
        kept = ""
        for (j = 1; j <= m; j++) {
          u = uris[j]
          if (u ~ /^(https?:\/\/([a-z0-9-]+\.)*(archive|security|ports)\.ubuntu\.com\/[^[:space:]]*|mirror\+file:\/etc\/apt\/apt-mirrors\.txt)$/) {
            kept = (kept == "" ? u : kept " " u)
          }
        }
        if (kept != "") {
          has_official_uri = 1
          out = (out == "" ? "URIs: " kept : out "\nURIs: " kept)
        }
      }

      if (has_official_uri) print out
    }
  ' "$1" | rewrite_ubuntu_mirror_urls
}

prepare_fallback_apt_sources() {
  local src_root="$APT_TMP_DIR/etc-apt"
  mkdir -p "$src_root/sources.list.d"
  # Copy only official Ubuntu archive/security/ports entries (filtering out any third-party
  # URLs even inside `sources.list` or `ubuntu*.sources`), rewriting mirror+file and regional
  # mirrors to canonical archive/ports.
  if [[ -f "$APT_ETC_DIR/sources.list" ]]; then
    filter_official_ubuntu_list "$APT_ETC_DIR/sources.list" > "$src_root/sources.list"
  else
    : > "$src_root/sources.list"
  fi
  if [[ -d "$APT_ETC_DIR/sources.list.d" ]]; then
    local f base
    shopt -s nullglob
    for f in "$APT_ETC_DIR"/sources.list.d/*.sources; do
      base="$(basename "$f")"
      filter_official_ubuntu_deb822 "$f" > "$src_root/sources.list.d/$base"
      if [[ ! -s "$src_root/sources.list.d/$base" ]]; then
        rm -f "$src_root/sources.list.d/$base"
      fi
    done
    for f in "$APT_ETC_DIR"/sources.list.d/*.list; do
      base="$(basename "$f")"
      filter_official_ubuntu_list "$f" > "$src_root/sources.list.d/$base"
      if [[ ! -s "$src_root/sources.list.d/$base" ]]; then
        rm -f "$src_root/sources.list.d/$base"
      fi
    done
    shopt -u nullglob
  fi
  echo "$src_root"
}

# Core Chromium runtime shared-library groups (zero optional font packages) used ONLY if
# `playwright install-deps --dry-run chromium` times out or returns unparseable output.
# Each `|`-separated group prefers Ubuntu 24.04 (`t64`) concrete package names first and
# falls back to pre-24.04 concrete names, skipping purely virtual packages.
FALLBACK_CHROMIUM_SHARED_LIB_GROUPS=(
  "libasound2t64|libasound2"
  "libatk-bridge2.0-0t64|libatk-bridge2.0-0"
  "libatk1.0-0t64|libatk1.0-0"
  "libatspi2.0-0t64|libatspi2.0-0"
  "libcairo2"
  "libcups2t64|libcups2"
  "libdbus-1-3"
  "libdrm2"
  "libexpat1"
  "libgbm1"
  "libglib2.0-0t64|libglib2.0-0"
  "libnspr4"
  "libnss3"
  "libpango-1.0-0"
  "libx11-6"
  "libxcb1"
  "libxcomposite1"
  "libxdamage1"
  "libxext6"
  "libxfixes3"
  "libxkbcommon0"
  "libxrandr2"
)

resolve_fallback_shared_libs() {
  local apt_conf="$1"
  local group pkg installed_any show_out
  local -a candidates=()
  local resolved=()
  for group in "${FALLBACK_CHROMIUM_SHARED_LIB_GROUPS[@]}"; do
    IFS='|' read -r -a candidates <<< "$group"
    installed_any=0
    for pkg in "${candidates[@]}"; do
      if dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null | grep -q "install ok installed"; then
        installed_any=1
        break
      fi
    done
    if [[ "$installed_any" -eq 1 ]]; then
      continue
    fi
    for pkg in "${candidates[@]}"; do
      if is_optional_font_package "$pkg"; then
        continue
      fi
      # Require a concrete `Package: <pkg>` stanza; `apt-cache show` can exit 0 for
      # purely virtual packages (such as `libasound2` on Ubuntu 24.04) with no stanza.
      show_out="$(apt-cache -c "$apt_conf" show "$pkg" 2>/dev/null || true)"
      if printf '%s\n' "$show_out" | grep -qFx "Package: ${pkg}"; then
        resolved+=("$pkg")
        break
      fi
    done
  done
  if [[ ${#resolved[@]} -gt 0 ]]; then
    printf '%s\n' "${resolved[@]}" | sort -u
  fi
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
    echo "[e2e-setup] No missing required shared-library apt packages detected (only optional fonts or none missing); skipping apt repair."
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
    echo "[e2e-setup] Dry-run package list unavailable; falling back to bounded core Chromium shared-library apt repair (excluding optional fonts)…"
  fi

  local attempt attempt_apt_conf step_log
  for attempt in 1 2; do
    attempt_apt_conf="$base_apt_conf"
    if [[ "$attempt" -eq 2 ]]; then
      echo "[e2e-setup] Retrying apt using temporary canonical Ubuntu-only sources…" >&2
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
    if run_logged_step "apt-get update (attempt ${attempt})" "$APT_UPDATE_TIMEOUT" "$step_log" \
      "${SUDO[@]}" apt-get -c "$attempt_apt_conf" update; then
      local install_pkgs=()
      if [[ "$missing_raw" == "__FALLBACK__" ]]; then
        while IFS= read -r line; do
          [[ -n "$line" ]] && install_pkgs+=("$line")
        done <<< "$(resolve_fallback_shared_libs "$attempt_apt_conf")"
        if [[ ${#install_pkgs[@]} -eq 0 ]]; then
          echo "[e2e-setup] All fallback Chromium shared-library packages are already installed."
          return 0
        fi
        echo "[e2e-setup] Installing ${#install_pkgs[@]} fallback Chromium shared-library package(s): ${install_pkgs[*]}"
      else
        install_pkgs=("${missing_pkgs[@]}")
      fi
      if run_logged_step "apt-get install (attempt ${attempt})" "$APT_INSTALL_TIMEOUT" "$step_log" \
        "${SUDO[@]}" env DEBIAN_FRONTEND=noninteractive \
        apt-get -c "$attempt_apt_conf" install -y --no-install-recommends "${install_pkgs[@]}"; then
        return 0
      fi
    fi
    if [[ "$attempt" -lt 2 ]]; then
      sleep "$RETRY_SLEEP_SECONDS"
    fi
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

# Case 1: Incomplete cache (missing browser/headless_shell executable). Only match explicit
# missing-executable diagnostics, and never abort before shared-library repair if download fails.
if printf '%s\n' "$LAST_PROBE_OUTPUT" | grep -qiE "Executable doesn't exist|Please run the following command to download new browsers"; then
  echo "[e2e-setup] Incomplete Chromium installation detected; re-installing pinned Chromium binary…" >&2
  if install_chromium_binary; then
    if verify_chromium_launch; then
      exit 0
    fi
    echo "[e2e-setup] Launch probe still failed after Chromium reinstall:" >&2
    printf '%s\n' "$LAST_PROBE_OUTPUT" >&2
  else
    echo "[e2e-setup] Chromium reinstall failed; continuing to shared-library repair." >&2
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
