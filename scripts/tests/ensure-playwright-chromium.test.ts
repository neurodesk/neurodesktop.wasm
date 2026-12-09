import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const SCRIPT = resolve("scripts/ci/ensure-playwright-chromium.sh");

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("Wave X Track 1 (#11): fast-path launch probe exits 0 without touching apt-get or sudo", () => {
  const dir = makeTmpDir("pw-fastpath-");
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const aptMarker = join(dir, "apt-called");

    const fakePy = join(binDir, "python");
    writeFileSync(
      fakePy,
      `#!/usr/bin/env bash
if [[ "$1" == "-" ]]; then
  cat >/dev/null
  echo "[e2e-setup] Headless Chromium launch probe OK."
  exit 0
fi
exit 0
`,
    );
    chmodSync(fakePy, 0o755);

    const fakeApt = join(binDir, "apt-get");
    writeFileSync(
      fakeApt,
      `#!/usr/bin/env bash
touch "${aptMarker}"
sleep 30
exit 99
`,
    );
    chmodSync(fakeApt, 0o755);

    const res = spawnSync("bash", [SCRIPT, "--cache-hit", "true"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        PYTHON_BIN: fakePy,
        PYTHON_PRESERVE_WRAPPER: "1",
        ENSURE_PLAYWRIGHT_NO_SUDO: "1",
        RETRY_SLEEP_SECONDS: "0",
      },
      encoding: "utf8",
      timeout: 15_000,
    });

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /Headless Chromium launch probe OK/);
    assert.throws(() => readFileSync(aptMarker), "apt-get must never be invoked when headless Chromium launches cleanly");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave X Track 1 (#11): prepare_fallback_apt_sources rewrites mirror+file and regional Ubuntu mirrors and excludes third-party lists", () => {
  const dir = makeTmpDir("pw-apt-rewrite-");
  try {
    const etcApt = join(dir, "etc-apt");
    const listD = join(etcApt, "sources.list.d");
    mkdirSync(listD, { recursive: true });
    writeFileSync(
      join(etcApt, "sources.list"),
      [
        "deb http://us-west-2.ec2.archive.ubuntu.com/ubuntu noble main universe",
        "deb https://thirdparty.example.invalid/repo noble main",
        "deb https://comment-smuggle.example.invalid/repo noble main # https://archive.ubuntu.com/ubuntu/",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(listD, "ubuntu.sources"),
      [
        "Types: deb",
        "uris: mirror+file:/etc/apt/apt-mirrors.txt",
        "  https://continuation-smuggle.example.invalid/apt",
        "Suites: noble noble-updates",
        "Components: main universe",
        "X-Notes: mirror info",
        " URIs: https://ports.ubuntu.com/ubuntu-ports/",
        "Signed-By:",
        " -----BEGIN PGP PUBLIC KEY BLOCK-----",
        " Comment: http://us-west-2.ec2.archive.ubuntu.com/ubuntu",
        " .",
        " mQINBFtestkey==",
        " -----END PGP PUBLIC KEY BLOCK-----",
        "",
        "Types: deb",
        "URIs: https://evil.thirdparty.example/ubuntu",
        "Suites: noble",
        "Components: main",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(listD, "ubuntu-thirdparty.sources"),
      "Types: deb\nURIs: https://thirdparty-prefixed.example/apt\nSuites: stable\nComponents: main\n",
    );
    writeFileSync(
      join(listD, "thirdparty-hang.list"),
      "deb https://slow.thirdparty.example/apt stable main\n",
    );

    const tmpOut = join(dir, "tmp");
    mkdirSync(tmpOut);

    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
trap - EXIT
APT_ARCH="amd64"
APT_ETC_DIR="${etcApt}"
APT_TMP_DIR="${tmpOut}"
prepare_fallback_apt_sources`,
      ],
      { encoding: "utf8" },
    ).trim();

    const mainList = readFileSync(join(out, "sources.list"), "utf8");
    assert.match(mainList, /https:\/\/archive\.ubuntu\.com\/ubuntu\//);
    assert.doesNotMatch(mainList, /us-west-2\.ec2/);
    assert.doesNotMatch(mainList, /thirdparty\.example\.invalid/);
    assert.doesNotMatch(mainList, /comment-smuggle\.example\.invalid/);

    const ubuntuSources = readFileSync(join(out, "sources.list.d", "ubuntu.sources"), "utf8");
    assert.match(ubuntuSources, /^URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/$/m);
    assert.doesNotMatch(ubuntuSources, /^URIs:.*ports\.ubuntu\.com/m, "indented URIs continuation in X-Notes must not become a top-level URIs field");
    assert.doesNotMatch(ubuntuSources, /mirror\+file/);
    assert.doesNotMatch(ubuntuSources, /evil\.thirdparty\.example/);
    assert.doesNotMatch(ubuntuSources, /continuation-smuggle\.example\.invalid/);
    assert.match(
      ubuntuSources,
      /X-Notes: mirror info\n URIs: https:\/\/ports\.ubuntu\.com\/ubuntu-ports\//,
      "indented continuation under X-Notes must be preserved verbatim",
    );
    assert.match(
      ubuntuSources,
      /Signed-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n Comment: http:\/\/us-west-2\.ec2\.archive\.ubuntu\.com\/ubuntu\n \.\n mQINBFtestkey==\n -----END PGP PUBLIC KEY BLOCK-----/,
      "multi-line inline Signed-By PGP key and its Comment header must keep exact text and line breaks",
    );

    assert.throws(
      () => readFileSync(join(out, "sources.list.d", "ubuntu-thirdparty.sources")),
      "ubuntu*-prefixed third-party apt sources must be removed",
    );
    assert.throws(
      () => readFileSync(join(out, "sources.list.d", "thirdparty-hang.list")),
      "third-party apt sources must not be copied into fallback Ubuntu-only sources",
    );

    // Verify arm64 rewrites to ports.ubuntu.com/ubuntu-ports/ rather than amd64 archive.
    const tmpArm = join(dir, "tmp-arm");
    mkdirSync(tmpArm);
    const outArm = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
trap - EXIT
APT_ARCH="arm64"
APT_ETC_DIR="${etcApt}"
APT_TMP_DIR="${tmpArm}"
prepare_fallback_apt_sources`,
      ],
      { encoding: "utf8" },
    ).trim();
    const armSources = readFileSync(join(outArm, "sources.list.d", "ubuntu.sources"), "utf8");
    assert.match(armSources, /^URIs: https:\/\/ports\.ubuntu\.com\/ubuntu-ports\/$/m);
    assert.doesNotMatch(armSources, /^URIs:.*archive\.ubuntu\.com/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave X Track 1 (#11): parse_missing_apt_packages ignores optional fonts, keeps shared libs, and repair logs timeout tails", () => {
  const dir = makeTmpDir("pw-repair-");
  try {
    // 1. Optional font-only output returns empty; real lib package is kept.
    const fontOnly = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
parse_missing_apt_packages $'Missing system dependencies (2):\n  fonts-ipafont-gothic\n  xfonts-utils\n' 1`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(fontOnly, "", "optional font packages must be ignored");

    const realLib = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
dpkg-query() { return 1; }
parse_missing_apt_packages $'Missing system dependencies (2):\n  fonts-wqy-zenhei\n  libnss3\n' 1`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(realLib, "libnss3");

    // 2. Launch failure triggers apt repair; timeout surfaces TIMEOUT diagnostic + log tail;
    //    subsequent launch failure exits non-zero cleanly.
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const fakePy = join(binDir, "python");
    writeFileSync(
      fakePy,
      `#!/usr/bin/env bash
if [[ "$1" == "-m" && "$2" == "playwright" && "$3" == "install-deps" ]]; then
  printf 'Missing system dependencies (1):\n  libnss3\n'
  exit 1
fi
if [[ "$1" == "-" ]]; then
  body="$(cat)"
  if [[ "$body" == *"os.path.isfile"* ]]; then
    exit 0
  fi
  echo "error while loading shared libraries: libnss3.so: cannot open shared object file" >&2
  exit 1
fi
exit 0
`,
    );
    chmodSync(fakePy, 0o755);

    const fakeDpkg = join(binDir, "dpkg-query");
    writeFileSync(fakeDpkg, "#!/usr/bin/env bash\nexit 1\n");
    chmodSync(fakeDpkg, 0o755);

    const fakeApt = join(binDir, "apt-get");
    writeFileSync(
      fakeApt,
      `#!/usr/bin/env bash
echo "Reading package lists from slow mirror..."
sleep 5
`,
    );
    chmodSync(fakeApt, 0o755);

    const res = spawnSync("bash", [SCRIPT, "--cache-hit", "true"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        PYTHON_BIN: fakePy,
        PYTHON_PRESERVE_WRAPPER: "1",
        ENSURE_PLAYWRIGHT_NO_SUDO: "1",
        APT_UPDATE_TIMEOUT: "1",
        APT_INSTALL_TIMEOUT: "1",
        RETRY_SLEEP_SECONDS: "0",
      },
      encoding: "utf8",
      timeout: 20_000,
    });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /apt-get update \(attempt 1\) failed \(TIMEOUT/);
    assert.match(res.stderr, /Reading package lists from slow mirror/);
    assert.match(res.stderr, /libnss3\.so/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave X Round 3 (#11): legacy wrapper parsing, concrete noble t64 fallback, headless_shell skip, and failed-reinstall fallthrough", () => {
  const dir = makeTmpDir("pw-round3-");
  try {
    // 1. Legacy parser must NOT parse error lines (`apt-get install ... exited with code: 100`) as packages,
    //    AND MUST parse all three real Playwright wrapper formats (`sudo -- sh -c`, `sh -c`, `su root -c`).
    const parsedErr = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
parse_missing_apt_packages "Error: Installation process 'apt-get install -y libnss3' exited with code: 100" 1`,
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(parsedErr, "__FALLBACK__");

    for (const wrapperLine of [
      'sudo -- sh -c "apt-get update&& apt-get install -y --no-install-recommends libnss3 fonts-wqy-zenhei libgbm1"',
      'sh -c "apt-get update&& apt-get install -y --no-install-recommends libnss3 libgbm1"',
      'su root -c "apt-get update&& apt-get install -y --no-install-recommends libnss3 libgbm1"',
    ]) {
      const parsedWrapper = execFileSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
ENSURE_PLAYWRIGHT_SOURCE_ONLY=1 source "${SCRIPT}"
dpkg-query() { return 1; }
parse_missing_apt_packages "$WRAPPER_LINE" 0`,
        ],
        { encoding: "utf8", env: { ...process.env, WRAPPER_LINE: wrapperLine } },
      ).trim();
      assert.equal(parsedWrapper, "libgbm1\nlibnss3", `failed to parse wrapper: ${wrapperLine}`);
    }

    // 2. Shared-library failure mentioning `headless_shell` must NOT trigger Chromium download,
    //    and __FALLBACK__ resolves concrete noble t64 packages while skipping virtual names and fonts.
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const installCallsLog = join(dir, "install-calls.log");
    const aptArgsLog = join(dir, "apt-args.log");
    const probeState = join(dir, "probe-state");
    writeFileSync(probeState, "0");

    const fakePy = join(binDir, "python");
    writeFileSync(
      fakePy,
      `#!/usr/bin/env bash
if [[ "$1" == "-m" && "$2" == "playwright" && "$3" == "install" ]]; then
  echo "download-called" >> "${installCallsLog}"
  exit 1
fi
if [[ "$1" == "-m" && "$2" == "playwright" && "$3" == "install-deps" ]]; then
  echo "Unexpected dry-run error"
  exit 1
fi
if [[ "$1" == "-" ]]; then
  body="$(cat)"
  if [[ "$body" == *"os.path.isfile"* ]]; then
    exit 0
  fi
  n="$(cat "${probeState}")"
  if [[ "$n" == "0" ]]; then
    echo "1" > "${probeState}"
    echo "BrowserType.launch: Target page, context or browser has been closed" >&2
    echo "  /root/.cache/ms-playwright/chromium_headless_shell-1234/chrome-linux/headless_shell: error while loading shared libraries: libnss3.so" >&2
    exit 1
  fi
  echo "[e2e-setup] Headless Chromium launch probe OK."
  exit 0
fi
exit 0
`,
    );
    chmodSync(fakePy, 0o755);

    const fakeDpkg = join(binDir, "dpkg-query");
    writeFileSync(
      fakeDpkg,
      `#!/usr/bin/env bash
pkg="\${@: -1}"
if [[ "$pkg" == "libnss3" || "$pkg" == "libasound2t64" || "$pkg" == "libasound2" || "$pkg" == "libglib2.0-0t64" || "$pkg" == "libglib2.0-0" ]]; then
  exit 1
fi
echo "install ok installed"
exit 0
`,
    );
    chmodSync(fakeDpkg, 0o755);

    // Simulate Ubuntu 24.04 noble:
    //  - `libasound2t64` is unavailable (exit 100) AND `libasound2` is purely virtual (exits 0 with NO `Package:` record)
    //    -> MUST query `libasound2t64` then `libasound2` and reject `libasound2` because no `Package: libasound2` record exists!
    //  - `libglib2.0-0t64` and `libnss3` are concrete (`Package: <name>`) -> MUST be installed.
    const aptCacheQueriesLog = join(dir, "apt-cache-queries.log");
    const fakeAptCache = join(binDir, "apt-cache");
    writeFileSync(
      fakeAptCache,
      `#!/usr/bin/env bash
pkg="\${@: -1}"
printf '%s\n' "$pkg" >> "${aptCacheQueriesLog}"
case "$pkg" in
  libasound2|libglib2.0-0)
    echo "N: Can't select versions from package '$pkg' as it is purely virtual" >&2
    exit 0
    ;;
  libglib2.0-0t64|libnss3)
    echo "Package: $pkg"
    exit 0
    ;;
  *)
    exit 100
    ;;
esac
`,
    );
    chmodSync(fakeAptCache, 0o755);

    const fakeApt = join(binDir, "apt-get");
    writeFileSync(
      fakeApt,
      `#!/usr/bin/env bash
printf '%s\n' "$*" >> "${aptArgsLog}"
exit 0
`,
    );
    chmodSync(fakeApt, 0o755);

    const res = spawnSync("bash", [SCRIPT, "--cache-hit", "true"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        PYTHON_BIN: fakePy,
        PYTHON_PRESERVE_WRAPPER: "1",
        ENSURE_PLAYWRIGHT_NO_SUDO: "1",
        RETRY_SLEEP_SECONDS: "0",
      },
      encoding: "utf8",
      timeout: 15_000,
    });

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.throws(
      () => readFileSync(installCallsLog),
      "headless_shell shared-library failure must NOT trigger playwright install chromium download",
    );
    const aptCacheQueries = readFileSync(aptCacheQueriesLog, "utf8").trim().split("\n");
    const idxT64 = aptCacheQueries.indexOf("libasound2t64");
    const idxVirt = aptCacheQueries.indexOf("libasound2");
    assert.ok(idxT64 >= 0 && idxVirt === idxT64 + 1, `expected libasound2 to be queried immediately after libasound2t64, got ${JSON.stringify(aptCacheQueries)}`);
    const aptLog = readFileSync(aptArgsLog, "utf8");
    assert.match(aptLog, /install -y --no-install-recommends libglib2\.0-0t64 libnss3/);
    assert.doesNotMatch(aptLog, /\blibasound2\b|\blibasound2t64\b|\blibglib2\.0-0\b|fonts-ipafont-gothic|fonts-wqy-zenhei|xfonts-/);

    // 3. Explicit missing-executable probe triggers reinstall; even if reinstall fails 3x,
    //    script MUST NOT abort before attempting apt shared-library repair!
    const reinstallDir = makeTmpDir("pw-reinstall-fallthrough-");
    try {
      const rBin = join(reinstallDir, "bin");
      mkdirSync(rBin);
      const rInstallLog = join(reinstallDir, "install.log");
      const rAptLog = join(reinstallDir, "apt.log");
      const rProbe = join(reinstallDir, "probe");
      writeFileSync(rProbe, "0");

      const rPy = join(rBin, "python");
      writeFileSync(
        rPy,
        `#!/usr/bin/env bash
if [[ "$1" == "-m" && "$2" == "playwright" && "$3" == "install" ]]; then
  echo "reinstall-attempt" >> "${rInstallLog}"
  exit 1
fi
if [[ "$1" == "-m" && "$2" == "playwright" && "$3" == "install-deps" ]]; then
  printf 'Missing system dependencies (1):\\n  libnss3\\n'
  exit 1
fi
if [[ "$1" == "-" ]]; then
  body="$(cat)"
  if [[ "$body" == *"os.path.isfile"* ]]; then
    exit 0
  fi
  n="$(cat "${rProbe}")"
  if [[ "$n" == "0" ]]; then
    echo "1" > "${rProbe}"
    echo "BrowserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium/chrome" >&2
    exit 1
  fi
  echo "[e2e-setup] Headless Chromium launch probe OK."
  exit 0
fi
exit 0
`,
      );
      chmodSync(rPy, 0o755);
      writeFileSync(join(rBin, "dpkg-query"), "#!/usr/bin/env bash\nexit 1\n");
      chmodSync(join(rBin, "dpkg-query"), 0o755);
      writeFileSync(join(rBin, "apt-get"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${rAptLog}"\nexit 0\n`);
      chmodSync(join(rBin, "apt-get"), 0o755);

      const rRes = spawnSync("bash", [SCRIPT, "--cache-hit", "true"], {
        env: {
          ...process.env,
          PATH: `${rBin}:${process.env.PATH ?? ""}`,
          PYTHON_BIN: rPy,
          PYTHON_PRESERVE_WRAPPER: "1",
          ENSURE_PLAYWRIGHT_NO_SUDO: "1",
          RETRY_SLEEP_SECONDS: "0",
        },
        encoding: "utf8",
        timeout: 15_000,
      });

      assert.equal(rRes.status, 0, `expected exit 0 after apt fallthrough, got ${rRes.status}\nstderr:\n${rRes.stderr}`);
      const rInstalls = readFileSync(rInstallLog, "utf8").trim().split("\n");
      assert.equal(rInstalls.length, 3, "expected 3 reinstall attempts before falling through");
      assert.match(readFileSync(rAptLog, "utf8"), /install -y --no-install-recommends libnss3/);
    } finally {
      rmSync(reinstallDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
