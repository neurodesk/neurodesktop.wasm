import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Capture build start timestamp BEFORE reading any input file (including lmlite-assets.json)
// so edits made at any point after inputs begin to be consumed remain strictly newer.
const buildStartedAtMs = Date.now();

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

const REQUIRED_FEDERATED = [
  "@neurodesk/jupyterlite-extension",
  "@jupyter-ai/agent-lite",
  "@jupyter-ai/jupyternaut-lite",
  "jupyterlab-chat-extension",
  "jupyter-mcp-manager",
];

const REQUIRED_APPROVAL_OVERRIDES = [
  "jupyterlab-ai-commands:execute-in-kernel",
  "jupyterlab-ai-commands:add-cell",
  "jupyterlab-ai-commands:set-cell-content",
  "jupyterlab-ai-commands:delete-cell",
  "jupyterlab-ai-commands:save-notebook",
  "jupyterlab-ai-commands:create-file",
  "jupyterlab-ai-commands:create-notebook",
  "jupyterlab-ai-commands:copy-file",
  "jupyterlab-ai-commands:rename-file",
  "jupyterlab-ai-commands:set-file-content",
  "jupyterlab-ai-commands:delete-file",
  "jupyterlab-ai-commands:start-kernel",
  "jupyterlab-ai-commands:shutdown-kernel",
  "jupyterlab-ai-commands:open-file",
  "docmanager:open",
  "docmanager:delete-file",
  "console:inject",
  "fileeditor:run-all",
  "neurodesk:git-clone",
  "neurodesk:load-sample-mni152",
  "neurodesk:export-workspace",
  "neurodesk:convert-dicom-local",
  "neurodesk:convert-dicom-workspace",
  "neurodesk:open-display",
  "neurodesk:open-in-gui-app",
  "neurodesk:pin-notebook-container",
  "neurodesk:export-session-bundle",
  "neurodesk:import-session-bundle",
];

const BUILD_INPUTS = [
  join(jupyterDir, "src"),
  join(jupyterDir, "package.json"),
  join(jupyterDir, "package-lock.json"),
  join(jupyterDir, "tsconfig.json"),
  join(jupyterDir, "jupyter-lite.json"),
  join(jupyterDir, "jupyter_lite_config.json"),
  join(jupyterDir, "overrides.json"),
  join(jupyterDir, "requirements.txt"),
  join(root, "src", "jupyter", "ipyniivue_shim.py"),
  join(root, "scripts", "build-jupyter.mjs"),
  lmliteAssetsPath,
];

function collectInputSnapshot(paths) {
  let maxMtimeMs = 0;
  const files = [];
  const visit = (p) => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    maxMtimeMs = Math.max(maxMtimeMs, st.mtimeMs);
    if (st.isDirectory()) {
      for (const entry of readdirSync(p)) {
        visit(join(p, entry));
      }
    } else {
      files.push(relative(root, p));
    }
  };
  for (const p of paths) visit(p);
  files.sort();
  return { maxMtimeMs, files };
}

function isUpToDate() {
  const entry = join(outDir, "lab", "index.html");
  const stampPath = join(outDir, ".build-stamp");
  if (!existsSync(entry) || !existsSync(stampPath)) return false;
  if (SERVICE_WORKERS.some((sw) => existsSync(sw))) return false;
  // Require local wheels, piplite index, and all self-hosted lmLite vendor assets to be present.
  const requiredStaged = [
    join(outDir, "pypi", "ipyniivue-0.2.0-py3-none-any.whl"),
    join(outDir, "pypi", lmliteManifest.lmlite.filename),
    join(outDir, "pypi", "all.json"),
    join(outDir, "jupyter-mcp-manager", "servers"),
    join(outDir, "precache-manifest.json"),
    ...(lmliteManifest.pyodideWheels ?? []).map((w) => join(outDir, "pypi", w.filename)),
    join(outDir, "vendor", "transformers", "version.txt"),
    ...lmliteManifest.vendorFiles.map((f) => join(outDir, "vendor", "transformers", f.name)),
  ];
  if (requiredStaged.some((p) => !existsSync(p))) return false;
  // Compare against `buildStartedAtMs` and `inputFiles` recorded in `.build-stamp` rather than
  // `lab/index.html` (which JupyterLite unpacks with a fixed 1985 mtime) or the post-build stamp
  // mtime (which would treat edits or deletions made mid-build as already included).
  let builtAt = NaN;
  let stampedFiles = null;
  try {
    const parsed = JSON.parse(readFileSync(stampPath, "utf8"));
    builtAt = Number(parsed?.buildStartedAtMs);
    if (Array.isArray(parsed?.inputFiles)) {
      stampedFiles = parsed.inputFiles;
    }
  } catch {
    return false;
  }
  if (!Number.isFinite(builtAt) || builtAt <= 0 || !stampedFiles) return false;
  const current = collectInputSnapshot(BUILD_INPUTS);
  if (
    current.files.length !== stampedFiles.length ||
    current.files.some((f, i) => f !== stampedFiles[i])
  ) {
    return false;
  }
  return current.maxMtimeMs <= builtAt;
}

/**
 * Hardens `@jupyterlite/pyodide-kernel-extension`'s bundled `coincident` SharedArrayBuffer
 * RPC against three upstream concurrency races (coincident in jupyterlite-pyodide-kernel 0.8.7):
 *  1. `Atomics.waitAsync(buf, 0)` returns `{ async: false, value: "not-equal" }` (NOT a Promise)
 *     when the worker finishes before the caller enters `waitAsync`, causing
 *     `TypeError: A(...).value.then is not a function`. Wrapping with `Promise.resolve(...)`
 *     normalizes both `"not-equal"` and `Promise<"ok">`.
 *  2. Raw `buf[0] = 1` lacks release ordering relative to `buf[1] = len`; replace with
 *     `Atomics.store(buf, 0, 1)`.
 *  3. Copying UTF-16 payload forward (`n = 0..len-1`) makes `buf[0]` non-zero before the tail
 *     is written, so a `"not-equal"` fast path could read zeros; write tail `t[2..len-1]` first
 *     and publish `buf[0]` last via `Atomics.store`.
 */
function patchCoincidentWaitAsync() {
  const extDir = join(outDir, "extensions", "@jupyterlite", "pyodide-kernel-extension");
  const staticDir = join(extDir, "static");
  if (!existsSync(staticDir)) {
    throw new Error(`Missing pyodide-kernel-extension static directory: ${staticDir}`);
  }
  const COINCIDENT_UUID = "64e10b34-2bf7-4616-9668-f99de5aa046e";
  const jsFiles = readdirSync(staticDir).filter((name) => name.endsWith(".js"));
  const targets = jsFiles.filter((name) => readFileSync(join(staticDir, name), "utf8").includes(COINCIDENT_UUID));
  if (targets.length < 2) {
    throw new Error(`Expected >= 2 coincident bundles in ${staticDir}, found ${targets.length}`);
  }

  // Track oldHash -> newHash renames so browsers with warm HTTP caches can never mix
  // unpatched upstream coincident chunks with patched ones.
  const hashRenames = new Map();
  const rehashFile = (fileName, newSrc) => {
    const m = /^(.+\.)([a-f0-9]{16})(\.js)$/i.exec(fileName);
    if (!m) {
      throw new Error(`Expected 16-hex content-hashed filename for ${fileName}`);
    }
    const [, prefix, oldHash, ext] = m;
    const cleaned = newSrc.replace(/\n?\/\/# sourceMappingURL=[^\n]+$/m, "");
    const newHash = sha256Hex(Buffer.from(cleaned, "utf8")).slice(0, 16);
    const nextName = `${prefix}${newHash}${ext}`;
    rmSync(join(staticDir, fileName), { force: true });
    writeFileSync(join(staticDir, nextName), cleaned, "utf8");
    hashRenames.set(oldHash, newHash);
    return { oldHash, newHash, oldName: fileName, newName: nextName };
  };

  for (const fileName of targets) {
    const filePath = join(staticDir, fileName);
    let src = readFileSync(filePath, "utf8");
    const waDecl = /\{notify:[A-Za-z_$][\w$]*,wait:[A-Za-z_$][\w$]*,waitAsync:([A-Za-z_$][\w$]*)\}=Atomics/.exec(src);
    if (!waDecl) {
      throw new Error(`Could not locate Atomics.waitAsync destructuring in ${filePath}`);
    }
    const waVar = waDecl[1];
    const waitHelperRe = new RegExp(
      `([A-Za-z_$][\\w$]*)=\\(([A-Za-z_$][\\w$]*),([A-Za-z_$][\\w$]*)\\)=>\\2\\?${waVar}\\(\\3,0\\):`,
      "g",
    );
    const waitMatches = [...src.matchAll(waitHelperRe)];
    if (waitMatches.length !== 1) {
      throw new Error(`Expected 1 coincident waitAsync helper in ${filePath}, found ${waitMatches.length}`);
    }
    src = src.replace(waitHelperRe, `$1=($2,$3)=>$2?{value:Promise.resolve(${waVar}($3,0).value)}:`);

    const copyRe =
      /([A-Za-z_$][\w$]*)\[0\]=1\}else\{let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.get\(([A-Za-z_$][\w$]*)\);\3\.delete\(\4\);for\(let ([A-Za-z_$][\w$]*)=new ([A-Za-z_$][\w$]*)\(\1\.buffer\),([A-Za-z_$][\w$]*)=0;\7<\2\.length;\7\+\+\)\5\[\7\]=\2\.charCodeAt\(\7\)\}/g;
    const copyMatches = [...src.matchAll(copyRe)];
    if (copyMatches.length !== 1) {
      throw new Error(`Expected 1 coincident SAB payload copy block in ${filePath}, found ${copyMatches.length}`);
    }
    // Pack the first two UTF-16 code units into one little-endian 32-bit word (standard
    // across all WebAssembly/browser hosts, matching upstream TextDecoder("utf-16")) and
    // publish it last via Atomics.store so the tail is always visible before buf[0] != 0.
    src = src.replace(
      copyRe,
      "Atomics.store($1,0,1)}else{let $2=$3.get($4);$3.delete($4);for(let $5=new $6($1.buffer),$7=$2.length;$7-->2;)$5[$7]=$2.charCodeAt($7);if($2.length)Atomics.store($1,0,$2.charCodeAt(0)|(($2.length>1?$2.charCodeAt(1):0)<<16))}",
    );

    rehashFile(fileName, src);
  }

  // Cascade updated hashes through referencing sibling chunks (e.g. chunk 95 referencing
  // coincident.worker.<hash>.js) first, then remoteEntry.<hash>.js, then manifests.
  const remainingNonRemote = readdirSync(staticDir).filter(
    (name) => name.endsWith(".js") && !/^remoteEntry\.[a-f0-9]{16}\.js$/i.test(name),
  );
  for (const fileName of remainingNonRemote) {
    let src = readFileSync(join(staticDir, fileName), "utf8");
    let changed = false;
    for (const [oldHash, newHash] of hashRenames) {
      if (src.includes(oldHash)) {
        src = src.replaceAll(oldHash, newHash);
        changed = true;
      }
    }
    if (changed) {
      rehashFile(fileName, src);
    }
  }

  const remoteName = readdirSync(staticDir).find((name) => /^remoteEntry\.[a-f0-9]{16}\.js$/i.test(name));
  if (!remoteName) {
    throw new Error(`Missing remoteEntry.*.js in ${staticDir}`);
  }
  let remoteSrc = readFileSync(join(staticDir, remoteName), "utf8");
  let remoteChanged = false;
  for (const [oldHash, newHash] of hashRenames) {
    if (remoteSrc.includes(oldHash)) {
      remoteSrc = remoteSrc.replaceAll(oldHash, newHash);
      remoteChanged = true;
    }
  }
  if (!remoteChanged) {
    throw new Error(`Expected ${remoteName} to reference patched coincident chunk hashes`);
  }
  const remoteRenamed = rehashFile(remoteName, remoteSrc);

  for (const manifestPath of [join(extDir, "package.json"), join(outDir, "jupyter-lite.json")]) {
    const raw = readFileSync(manifestPath, "utf8");
    if (!raw.includes(remoteRenamed.oldName)) {
      throw new Error(`Expected ${manifestPath} to reference ${remoteRenamed.oldName}`);
    }
    writeFileSync(manifestPath, raw.replaceAll(remoteRenamed.oldName, remoteRenamed.newName), "utf8");
  }

  console.log(
    `[build-jupyter] Hardened coincident Atomics.waitAsync/store in ${targets.length} Pyodide bundle(s) and rehashed ${hashRenames.size} asset(s) (entry=${remoteRenamed.newName}).`,
  );
}

/**
 * Hardens `jupyterlab-chat-extension` (jupyterlab-chat 0.26.2) against an upstream React
 * effect-cleanup race in `message-renderer.tsx` and `welcome-message`: if React unmounts
 * or re-runs the effect while `renderer.renderModel(model)` is pending, cleanup disposes
 * `renderer` and sets the local variable to `null`, after which the cancelled async
 * continuation calls `disposeRenderer(null)` and throws an uncaught `TypeError` on
 * `renderer.isDisposed`. Guarding `if (!renderer) return;` inside the dispose helper
 * eliminates the race cleanly across both call sites.
 */
function patchJupyterChatRendererDispose() {
  const extDir = join(outDir, "extensions", "jupyterlab-chat-extension");
  const staticDir = join(extDir, "static");
  if (!existsSync(staticDir)) {
    throw new Error(`Missing jupyterlab-chat-extension static directory: ${staticDir}`);
  }
  const disposeHelperRe =
    /function ([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*),([A-Za-z_$][\w$]*)=!1\)\{\2\.isDisposed\|\|\(\2\.isAttached\?\(([A-Za-z_$][\w$]*)\.MessageLoop\.sendMessage\(\2,([A-Za-z_$][\w$]*)\.Widget\.Msg\.BeforeDetach\),\3&&\2\.node\.remove\(\),\4\.MessageLoop\.sendMessage\(\2,\5\.Widget\.Msg\.AfterDetach\)\):\3&&\2\.node\.remove\(\),\2\.dispose\(\)\)\}/g;

  const jsFiles = readdirSync(staticDir).filter(
    (name) => name.endsWith(".js") && !/^remoteEntry\.[a-f0-9]{16}\.js$/i.test(name),
  );
  const hashRenames = new Map();
  const rehashFile = (fileName, newSrc) => {
    const m = /^(.+\.)([a-f0-9]{16})(\.js)$/i.exec(fileName);
    if (!m) {
      throw new Error(`Expected 16-hex content-hashed filename for ${fileName}`);
    }
    const [, prefix, oldHash, ext] = m;
    const cleaned = newSrc.replace(/\n?\/\/# sourceMappingURL=[^\n]+$/m, "");
    const newHash = sha256Hex(Buffer.from(cleaned, "utf8")).slice(0, 16);
    const nextName = `${prefix}${newHash}${ext}`;
    rmSync(join(staticDir, fileName), { force: true });
    writeFileSync(join(staticDir, nextName), cleaned, "utf8");
    hashRenames.set(oldHash, newHash);
    return { oldHash, newHash, oldName: fileName, newName: nextName };
  };

  let patchedCount = 0;
  for (const fileName of jsFiles) {
    const src = readFileSync(join(staticDir, fileName), "utf8");
    const matches = [...src.matchAll(disposeHelperRe)];
    if (matches.length === 0) continue;
    if (matches.length !== 1) {
      throw new Error(`Expected 1 renderer-dispose helper in ${fileName}, found ${matches.length}`);
    }
    const nextSrc = src.replace(
      disposeHelperRe,
      "function $1($2,$3=!1){if(!$2)return;$2.isDisposed||($2.isAttached?($4.MessageLoop.sendMessage($2,$5.Widget.Msg.BeforeDetach),$3&&$2.node.remove(),$4.MessageLoop.sendMessage($2,$5.Widget.Msg.AfterDetach)):$3&&$2.node.remove(),$2.dispose())}",
    );
    rehashFile(fileName, nextSrc);
    patchedCount++;
  }
  if (patchedCount !== 1) {
    throw new Error(`Expected 1 jupyterlab-chat-extension chunk with renderer-dispose helper, patched ${patchedCount}`);
  }

  const remoteName = readdirSync(staticDir).find((name) => /^remoteEntry\.[a-f0-9]{16}\.js$/i.test(name));
  if (!remoteName) {
    throw new Error(`Missing remoteEntry.*.js in ${staticDir}`);
  }
  let remoteSrc = readFileSync(join(staticDir, remoteName), "utf8");
  let remoteChanged = false;
  for (const [oldHash, newHash] of hashRenames) {
    if (remoteSrc.includes(oldHash)) {
      remoteSrc = remoteSrc.replaceAll(oldHash, newHash);
      remoteChanged = true;
    }
  }
  if (!remoteChanged) {
    throw new Error(`Expected ${remoteName} to reference patched jupyterlab-chat chunk hash`);
  }
  const remoteRenamed = rehashFile(remoteName, remoteSrc);

  for (const manifestPath of [join(extDir, "package.json"), join(outDir, "jupyter-lite.json")]) {
    const raw = readFileSync(manifestPath, "utf8");
    if (!raw.includes(remoteRenamed.oldName)) {
      throw new Error(`Expected ${manifestPath} to reference ${remoteRenamed.oldName}`);
    }
    writeFileSync(manifestPath, raw.replaceAll(remoteRenamed.oldName, remoteRenamed.newName), "utf8");
  }

  console.log(
    `[build-jupyter] Hardened jupyterlab-chat renderer dispose guard in ${patchedCount} chunk(s) and rehashed ${hashRenames.size} asset(s) (entry=${remoteRenamed.newName}).`,
  );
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

const preBuildInputs = collectInputSnapshot(BUILD_INPUTS);
rmSync(join(outDir, ".build-stamp"), { force: true });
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
patchCoincidentWaitAsync();
patchJupyterChatRendererDispose();

// Static empty backend-server list for `jupyter-mcp-manager` so static hosting
// (GitHub Pages / Vite) serves 200 OK instead of a 404 console error on startup,
// while browser-configured MCP servers remain editable in Jupyternaut Settings.
const mcpDir = join(outDir, "jupyter-mcp-manager");
mkdirSync(mcpDir, { recursive: true });
writeFileSync(join(mcpDir, "servers"), '{"mcp_servers":[]}\n', "utf8");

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
for (const extName of REQUIRED_FEDERATED) {
  if (!federated.some((ext) => ext?.name === extName)) {
    throw new Error(`Missing ${extName} in built jupyter-lite.json`);
  }
}

// Verify the PACKAGED runtime settingsOverrides (in both `jupyter-lite.json` and `overrides.json`)
// preserve every upstream default from the PACKAGED `@jupyter-ai/agent-lite` runtime schema PLUS
// all required Neurodesk/execution/deletion gates.
const packagedAgentSchemaPath = join(
  outDir,
  "extensions",
  "@jupyter-ai",
  "agent-lite",
  "schemas",
  "@jupyter-ai",
  "agent-lite",
  "settings.json",
);
if (!existsSync(packagedAgentSchemaPath)) {
  throw new Error(`Missing packaged @jupyter-ai/agent-lite schema at ${packagedAgentSchemaPath}`);
}
const packagedAgentSchema = JSON.parse(readFileSync(packagedAgentSchemaPath, "utf8"));
const upstreamApprovalDefaults = packagedAgentSchema?.properties?.commandsRequiringApproval?.default;
if (!Array.isArray(upstreamApprovalDefaults) || upstreamApprovalDefaults.length === 0) {
  throw new Error("Packaged @jupyter-ai/agent-lite schema is missing non-empty commandsRequiringApproval.default");
}
const requiredPackagedApprovals = [...new Set([...upstreamApprovalDefaults, ...REQUIRED_APPROVAL_OVERRIDES])];

const packagedConfigApprovals =
  data.settingsOverrides?.["@jupyter-ai/agent-lite:settings"]?.commandsRequiringApproval;
if (!Array.isArray(packagedConfigApprovals)) {
  throw new Error("Missing packaged settingsOverrides[@jupyter-ai/agent-lite:settings].commandsRequiringApproval in jupyter-lite.json");
}
const packagedOverridesPath = join(outDir, "overrides.json");
if (!existsSync(packagedOverridesPath)) {
  throw new Error(`Missing packaged overrides.json at ${packagedOverridesPath}`);
}
const packagedOverridesApprovals =
  JSON.parse(readFileSync(packagedOverridesPath, "utf8"))?.["@jupyter-ai/agent-lite:settings"]
    ?.commandsRequiringApproval;
if (!Array.isArray(packagedOverridesApprovals)) {
  throw new Error("Missing @jupyter-ai/agent-lite:settings.commandsRequiringApproval in packaged overrides.json");
}
for (const cmd of requiredPackagedApprovals) {
  if (!packagedConfigApprovals.includes(cmd)) {
    throw new Error(`Packaged jupyter-lite.json settingsOverrides is missing approval gate: ${cmd}`);
  }
  if (!packagedOverridesApprovals.includes(cmd)) {
    throw new Error(`Packaged overrides.json is missing approval gate: ${cmd}`);
  }
}

/**
 * Emits `/jupyter/precache-manifest.json` enumerating every runtime file under `public/jupyter/`
 * required for true air-gapped offline JupyterLite Lab startup (HTML, configs, build chunks,
 * federated extensions, local Pyodide wheels, translations, and static icons), excluding
 * build metadata, source maps, and the optional 40 MB Transformers.js vendor directory.
 */
function writeJupyterPrecacheManifest() {
  const includedRoots = [
    "lab",
    "build",
    "extensions",
    "pypi",
    "api",
    "static",
    "jupyter-mcp-manager",
  ];
  const includedTopFiles = [
    "index.html",
    "jupyter-lite.json",
    "jupyter-lite.ipynb",
    "overrides.json",
    "config-utils.js",
    "bootstrap.js",
    "manifest.webmanifest",
    "icon-120x120.png",
    "icon-512x512.png",
  ];
  const allowedIpynbPaths = new Set(["jupyter-lite.ipynb", "lab/jupyter-lite.ipynb"]);
  const files = [];
  const addFile = (absPath) => {
    const rel = relative(outDir, absPath).split("\\").join("/");
    if (!rel || rel.startsWith(".") || rel.endsWith(".map") || rel === "precache-manifest.json") return;
    if (rel.endsWith(".ipynb") && !allowedIpynbPaths.has(rel)) return;
    if (rel.endsWith("/package.json") && !rel.startsWith("extensions/")) return;
    const raw = readFileSync(absPath);
    files.push({
      path: rel,
      bytes: raw.byteLength,
      sha256: sha256Hex(raw),
    });
  };
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        addFile(full);
      }
    }
  };
  for (const name of includedTopFiles) {
    const p = join(outDir, name);
    if (existsSync(p) && statSync(p).isFile()) addFile(p);
  }
  for (const dirName of includedRoots) {
    walk(join(outDir, dirName));
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const requiredBootFiles = [
    "index.html",
    "lab/index.html",
    "jupyter-lite.json",
    "overrides.json",
    "config-utils.js",
    "bootstrap.js",
  ];
  const filePathSet = new Set(files.map((f) => f.path));
  const missingBootFiles = requiredBootFiles.filter((p) => !filePathSet.has(p));
  if (missingBootFiles.length > 0) {
    throw new Error(`Precache manifest is missing required JupyterLite boot files: ${missingBootFiles.join(", ")}`);
  }
  const versionHash = createHash("sha256");
  let totalBytes = 0;
  for (const f of files) {
    totalBytes += f.bytes;
    versionHash.update(`${f.path}\0${f.bytes}\0${f.sha256}\n`);
  }
  const manifest = {
    schemaVersion: 1,
    version: versionHash.digest("hex").slice(0, 16),
    totalBytes,
    files,
  };
  writeFileSync(join(outDir, "precache-manifest.json"), `${JSON.stringify(manifest)}\n`, "utf8");
  console.log(
    `[build-jupyter] Emitted precache-manifest.json (v=${manifest.version}, ${files.length} files, ${(totalBytes / (1024 * 1024)).toFixed(1)} MiB).`,
  );
}

writeJupyterPrecacheManifest();

writeFileSync(
  join(outDir, ".build-stamp"),
  `${JSON.stringify({
    buildStartedAtMs,
    buildStartedAtIso: new Date(buildStartedAtMs).toISOString(),
    inputFiles: preBuildInputs.files,
  })}\n`,
  "utf8",
);
console.log(`[build-jupyter] Built JupyterLite Lab into ${outDir}`);
