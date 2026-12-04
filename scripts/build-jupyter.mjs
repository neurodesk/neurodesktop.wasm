import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jupyterDir = join(root, "jupyter");
const outDir = join(root, "public", "jupyter");
const optional = process.argv.includes("--optional");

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
  ];
  return newestMtime(inputs) <= builtAt;
}

function buildIpniivueWheel(pythonBin) {
  const src = join(root, "src", "jupyter", "ipyniivue_shim.py");
  const pypiDir = join(outDir, "pypi");
  const wheelPath = join(pypiDir, "ipyniivue-0.1.0-py3-none-any.whl");
  mkdirSync(pypiDir, { recursive: true });
  const script = `
import base64, hashlib, sys, zipfile
src, dest = sys.argv[1], sys.argv[2]
with open(src, "rb") as f:
    code = f.read()
metadata = b"Metadata-Version: 2.1\\nName: ipyniivue\\nVersion: 0.1.0\\nSummary: Neurodesk browser NiiVue shim\\n"
wheel = b"Wheel-Version: 1.0\\nGenerator: neurodesk\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n"
files = [
    ("ipyniivue.py", code),
    ("ipyniivue-0.1.0.dist-info/METADATA", metadata),
    ("ipyniivue-0.1.0.dist-info/WHEEL", wheel),
]
records = []
with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for name, data in files:
        zf.writestr(name, data)
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
        records.append(f"{name},sha256={digest},{len(data)}")
    records.append("ipyniivue-0.1.0.dist-info/RECORD,,")
    zf.writestr("ipyniivue-0.1.0.dist-info/RECORD", ("\\n".join(records) + "\\n").encode("utf-8"))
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
