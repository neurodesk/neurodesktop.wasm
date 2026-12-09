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
      "deb http://us-west-2.ec2.archive.ubuntu.com/ubuntu noble main universe\n",
    );
    writeFileSync(
      join(listD, "ubuntu.sources"),
      "Types: deb\nURIs: mirror+file:/etc/apt/apt-mirrors.txt\nSuites: noble noble-updates\nComponents: main universe\n",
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
APT_ETC_DIR="${etcApt}"
APT_TMP_DIR="${tmpOut}"
prepare_fallback_apt_sources`,
      ],
      { encoding: "utf8" },
    ).trim();

    const mainList = readFileSync(join(out, "sources.list"), "utf8");
    assert.match(mainList, /http:\/\/archive\.ubuntu\.com\/ubuntu/);
    assert.doesNotMatch(mainList, /us-west-2\.ec2/);

    const ubuntuSources = readFileSync(join(out, "sources.list.d", "ubuntu.sources"), "utf8");
    assert.match(ubuntuSources, /URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\//);
    assert.doesNotMatch(ubuntuSources, /mirror\+file/);

    assert.throws(
      () => readFileSync(join(out, "sources.list.d", "thirdparty-hang.list")),
      "third-party apt sources must not be copied into fallback Ubuntu-only sources",
    );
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
