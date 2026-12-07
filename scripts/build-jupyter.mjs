import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jupyterDir = join(root, "jupyter");
const outDir = join(root, "public", "jupyter");
const lmliteAssetsPath = join(root, "scripts", "lmlite-assets.json");
const lmliteCacheDir = join(jupyterDir, ".cache", "lmlite");
const optional = process.argv.includes("--optional");
const lmliteManifest = JSON.parse(readFileSync(lmliteAssetsPath, "utf8"));

const SERVICE_WORKERS = [
  join(outDir, "service-worker.js"),
  join(outDir, "build", "service-worker.js"),
];

const UNUSED_OUTPUTS = [
  join(outDir, "rspack.config.js"),
];

const REQUIRED_DISABLED = [
  "@jupyterlite/application-extension:service-worker-manager",
  "@jupyterlite/services-extension:default-drive",
  "@jupyterlite/services-extension:kernel-client",
  "@jupyterlab/services-extension:terminal-manager",
];

function newestMtime(paths) {
  let newest = 0;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) {
        newest = Math.max(newest, newestMtime([join(p, entry)]));
      }
    } else {
      newest = Math.max(newest, st.mtimeMs);
    }
  }
  return newest;
}

function isUpToDate() {
  const entry = join(outDir, "lab", "index.html");
  if (!existsSync(entry)) return false;
  if (SERVICE_WORKERS.some((sw) => existsSync(sw))) return false;
  // Require local wheels, piplite index, and all self-hosted lmLite vendor assets to be present.
  const requiredStaged = [
    join(outDir, "pypi", "ipyniivue-0.2.0-py3-none-any.whl"),
    join(outDir, "pypi", lmliteManifest.lmlite.filename),
    join(outDir, "pypi", "all.json"),
    ...(lmliteManifest.pyodideWheels ?? []).map((w) => join(outDir, "pypi", w.filename)),
    join(outDir, "vendor", "transformers", "version.txt"),
    ...lmliteManifest.vendorFiles.map((f) => join(outDir, "vendor", "transformers", f.name)),
  ];
  if (requiredStaged.some((p) => !existsSync(p))) return false;
  const builtAt = statSync(entry).mtimeMs;
  const inputs = [
    join(jupyterDir, "src"),
    join(jupyterDir, "package.json"),
    join(jupyterDir, "package-lock.json"),
    join(jupyterDir, "tsconfig.json"),
    join(jupyterDir, "jupyter-lite.json"),
    join(jupyterDir, "jupyter_lite_config.json"),
    join(jupyterDir, "requirements.txt"),
    join(root, "src", "jupyter", "ipyniivue_shim.py"),
    lmliteAssetsPath,
  ];
  return newestMtime(inputs) <= builtAt;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchVerifiedAsset(url, cacheFile, expectedSha256, label) {
  mkdirSync(dirname(cacheFile), { recursive: true });
  if (existsSync(cacheFile)) {
    const cached = readFileSync(cacheFile);
    if (sha256Hex(cached) === expectedSha256) {
      return cached;
    }
    console.warn(`[build-jupyter] Cached ${label} failed SHA-256 check; re-downloading.`);
  }
  const resp = await fetch(url, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`Failed to download ${label} from ${url}: HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  const actual = sha256Hex(buf);
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedSha256}, got ${actual}`);
  }
  writeFileSync(cacheFile, buf);
  return buf;
}

async function stageLmliteAssets() {
  const pypiDir = join(outDir, "pypi");
  const vendorDir = join(outDir, "vendor", "transformers");
  mkdirSync(pypiDir, { recursive: true });
  mkdirSync(vendorDir, { recursive: true });

  // 1. Stage hash-verified lmlite pure-Python wheel + optional piplite wheels (e.g. nibabel) into public/jupyter/pypi/
  const whl = lmliteManifest.lmlite;
  const whlBytes = await fetchVerifiedAsset(
    whl.url,
    join(lmliteCacheDir, whl.filename),
    whl.sha256,
    whl.filename,
  );
  const whlDest = join(pypiDir, whl.filename);
  writeFileSync(whlDest, whlBytes);

  const pipliteIndex = {};
  const extraWheels = lmliteManifest.pyodideWheels ?? [];
  for (const ew of extraWheels) {
    const ewBytes = await fetchVerifiedAsset(
      ew.url,
      join(lmliteCacheDir, ew.filename),
      ew.sha256,
      ew.filename,
    );
    const ewDest = join(pypiDir, ew.filename);
    writeFileSync(ewDest, ewBytes);
    if (sha256Hex(readFileSync(ewDest)) !== ew.sha256) {
      throw new Error(`Post-stage SHA-256 verification failed for ${ewDest}`);
    }
    const md5Hex = createHash("md5").update(ewBytes).digest("hex");
    pipliteIndex[ew.name] = {
      releases: {
        [ew.version]: [
          {
            comment_text: "",
            digests: { md5: md5Hex, sha256: ew.sha256 },
            downloads: -1,
            filename: ew.filename,
            has_sig: false,
            md5_digest: md5Hex,
            packagetype: "bdist_wheel",
            python_version: "py3",
            requires_python: ew.requiresPython ?? ">=3.10",
            size: ewBytes.byteLength,
            url: `./${ew.filename}`,
            yanked: false,
            yanked_reason: null,
          },
        ],
      },
    };
  }
  writeFileSync(join(pypiDir, "all.json"), `${JSON.stringify(pipliteIndex, null, 2)}\n`, "utf8");

  // 2. Stage hash-verified self-hosted Transformers.js + ONNX Runtime Web assets
  const { target: patchTarget, replacement: patchReplacement } = lmliteManifest.safariSharedMemoryPatch;
  const versionDigest = createHash("sha256");
  const stagedNames = [];

  for (const spec of lmliteManifest.vendorFiles) {
    const raw = await fetchVerifiedAsset(
      spec.url,
      join(lmliteCacheDir, "vendor", spec.name),
      spec.sha256,
      spec.name,
    );
    let finalBytes = raw;
    if (spec.patchSafariMemory) {
      const text = raw.toString("utf8");
      const matches = text.split(patchTarget).length - 1;
      if (matches !== 1) {
        throw new Error(
          `${spec.name}: expected exactly 1 occurrence of Safari shared WebAssembly.Memory pattern, found ${matches}`,
        );
      }
      finalBytes = Buffer.from(text.replace(patchTarget, patchReplacement), "utf8");
      const patchedHash = sha256Hex(finalBytes);
      if (patchedHash !== spec.patchedSha256) {
        throw new Error(
          `${spec.name}: post-patch SHA-256 mismatch (expected ${spec.patchedSha256}, got ${patchedHash})`,
        );
      }
    }
    const dest = join(vendorDir, spec.name);
    writeFileSync(dest, finalBytes);
    stagedNames.push(spec.name);
  }

  // Write upstream notices & deterministic content-hash version.txt (matches lmlite.js vendorVersion)
  const noticeText = [
    `lmLite ${whl.version} — Apache-2.0 (https://github.com/decitre/lmlite)`,
    ...extraWheels.map((ew) => `${ew.name} ${ew.version} — ${ew.license}`),
    `@huggingface/transformers ${lmliteManifest.transformersVersion} — Apache-2.0`,
    `onnxruntime-web ${lmliteManifest.onnxruntimeWebVersion} — MIT`,
    "",
  ].join("\n");
  writeFileSync(join(vendorDir, "NOTICE.txt"), noticeText, "utf8");
  stagedNames.push("NOTICE.txt");

  for (const name of [...stagedNames].sort()) {
    versionDigest.update(name);
    versionDigest.update(readFileSync(join(vendorDir, name)));
  }
  writeFileSync(join(vendorDir, "version.txt"), `${versionDigest.digest("hex").slice(0, 12)}\n`, "utf8");

  // Final post-stage verification
  if (sha256Hex(readFileSync(whlDest)) !== whl.sha256) {
    throw new Error(`Post-stage SHA-256 verification failed for ${whlDest}`);
  }
  for (const spec of lmliteManifest.vendorFiles) {
    const dest = join(vendorDir, spec.name);
    const expected = spec.patchSafariMemory ? spec.patchedSha256 : spec.sha256;
    if (sha256Hex(readFileSync(dest)) !== expected) {
      throw new Error(`Post-stage SHA-256 verification failed for ${dest}`);
    }
  }
  console.log(
    `[build-jupyter] Staged lmLite ${whl.version} wheel and ${lmliteManifest.vendorFiles.length} self-hosted Transformers.js/ORT assets.`,
  );
}

function buildIpniivueWheel(pythonBin) {
  const src = join(root, "src", "jupyter", "ipyniivue_shim.py");
  const pypiDir = join(outDir, "pypi");
  const wheelPath = join(pypiDir, "ipyniivue-0.2.0-py3-none-any.whl");
  mkdirSync(pypiDir, { recursive: true });
  const script = `
import base64, hashlib, sys, zipfile
src, dest = sys.argv[1], sys.argv[2]
with open(src, "rb") as f:
    code = f.read()
metadata = b"Metadata-Version: 2.1\\nName: ipyniivue\\nVersion: 0.2.0\\nSummary: Neurodesk browser NiiVue shim\\n"
wheel = b"Wheel-Version: 1.0\\nGenerator: neurodesk\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n"
files = [
    ("ipyniivue.py", code),
    ("ipyniivue-0.2.0.dist-info/METADATA", metadata),
    ("ipyniivue-0.2.0.dist-info/WHEEL", wheel),
]
records = []
with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, data in files:
        zf.writestr(name, data)
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
        records.append(f"{name},sha256={digest},{len(data)}")
    records.append("ipyniivue-0.2.0.dist-info/RECORD,,")
    zf.writestr("ipyniivue-0.2.0.dist-info/RECORD", ("\\n".join(records) + "\\n").encode("utf-8"))
`;
  execFileSync(pythonBin, ["-c", script, src, wheelPath], { stdio: "inherit" });
  if (!existsSync(wheelPath)) {
    throw new Error(`Failed to build ipyniivue wheel at ${wheelPath}`);
  }
}

function findJupyter() {
  const candidates = [
    process.env.JUPYTER_BIN,
    join(jupyterDir, ".venv", "bin", "jupyter"),
    "jupyter",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {}
  }
  return undefined;
}

if (optional && isUpToDate()) {
  console.log("[build-jupyter] public/jupyter is up to date; skipping rebuild for dev.");
  process.exit(0);
}

const jupyterBin = findJupyter();
const hasNodeModules = existsSync(join(jupyterDir, "node_modules"));

if (!jupyterBin || !hasNodeModules) {
  const missing = [!jupyterBin && "Python jupyter (jupyter/requirements.txt)", !hasNodeModules && "jupyter/node_modules"]
    .filter(Boolean)
    .join(" and ");
  if (optional) {
    console.warn(`[build-jupyter] Skipping JupyterLite build (missing ${missing}). Other views still work in dev.`);
    process.exit(0);
  }
  console.error(`[build-jupyter] Missing ${missing}.`);
  console.error("Run `npm --prefix jupyter ci` and install jupyter/requirements.txt first.");
  process.exit(1);
}

const run = (cmd, args, cwd) => {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
};

run("npm", ["run", "build:lib"], jupyterDir);
// Remove stale labextension artifacts so old hashed chunks never accumulate across rebuilds.
rmSync(join(jupyterDir, "labextension"), { recursive: true, force: true });
run(jupyterBin, ["builder", "build", "."], jupyterDir);

// Clear both output and doit state so incremental rebuilds never skip patching jupyter-lite.json.
rmSync(outDir, { recursive: true, force: true });
rmSync(join(jupyterDir, ".jupyterlite.doit.db"), { force: true });
run(
  jupyterBin,
  [
    "lite",
    "build",
    "--force",
    "--lite-dir",
    ".",
    "--output-dir",
    outDir,
    "--no-sourcemaps",
    "--no-unused-shared-packages",
    "--LiteBuildConfig.federated_extensions=./labextension",
  ],
  jupyterDir,
);

// Remove JupyterLite's service worker copies so isolation.js stays the sole
// origin service worker (JupyterLite's SW manager would otherwise unregister it).
for (const sw of SERVICE_WORKERS) {
  rmSync(sw, { force: true });
  if (existsSync(sw)) {
    throw new Error(`Failed to remove JupyterLite service worker: ${sw}`);
  }
}

for (const extra of UNUSED_OUTPUTS) {
  rmSync(extra, { force: true });
}

const entry = join(outDir, "lab", "index.html");
if (!existsSync(entry)) {
  throw new Error(`Expected JupyterLite entry point at ${entry}`);
}

const pythonBin = join(dirname(jupyterBin), "python3");
buildIpniivueWheel(existsSync(pythonBin) ? pythonBin : "python3");
await stageLmliteAssets();

const liteConfig = JSON.parse(readFileSync(join(outDir, "jupyter-lite.json"), "utf8"));
const data = liteConfig["jupyter-config-data"] ?? {};
if (data.terminalsAvailable !== true) {
  throw new Error("Missing terminalsAvailable: true in built jupyter-lite.json");
}
const disabled = Array.isArray(data.disabledExtensions) ? data.disabledExtensions : [];
for (const pluginId of REQUIRED_DISABLED) {
  if (!disabled.includes(pluginId)) {
    throw new Error(`Missing required disabledExtensions entry in built jupyter-lite.json: ${pluginId}`);
  }
}
const federated = Array.isArray(data.federated_extensions) ? data.federated_extensions : [];
if (!federated.some((ext) => ext?.name === "@neurodesk/jupyterlite-extension")) {
  throw new Error("Missing @neurodesk/jupyterlite-extension in built jupyter-lite.json");
}

console.log(`[build-jupyter] Built JupyterLite Lab into ${outDir}`);
