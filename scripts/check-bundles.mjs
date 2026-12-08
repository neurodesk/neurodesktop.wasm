#!/usr/bin/env node
/**
 * Measures static JS preloaded/loaded on initial HTML entry points in `dist/`
 * and enforces per-entry byte budgets so heavy optional modules (NiiVue, CodeMirror,
 * sql.js / CVMFS / node-forge) do not regress back into initial page loads.
 *
 * Usage:
 *   node scripts/check-bundles.mjs           # report + enforce budgets
 *   node scripts/check-bundles.mjs --report  # report only
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const reportOnly = process.argv.includes("--report");
const distDir = resolve(process.cwd(), "dist");

// Upper bounds (kB) for uncompressed static JS referenced from each HTML entry.
// Baseline at 5f24c4f:
//   index.html:      1586.9 kB
//   jupyter.html:    1713.1 kB  -> 1277.8 kB -> ~142.5 kB -> ~114.3 kB (Wave P4a: Boutiques registry, descriptor engine, URL bootstrap & Python preludes deferred)
//   containers.html: 3378.9 kB  -> 2075.7 kB (-1303.2 kB: NiiVue + CodeMirror + Notebook deferred)
//   vscode.html:    19522.0 kB  -> 18259.4 kB (-1262.6 kB: NiiVue + CodeMirror deferred)
const BUDGETS_KB = {
  "index.html": 1700,
  "jupyter.html": 145,
  "containers.html": 2200,
  "vscode.html": 18500,
};

let failed = false;

for (const [html, budgetKb] of Object.entries(BUDGETS_KB)) {
  const htmlPath = resolve(distDir, html);
  if (!existsSync(htmlPath)) {
    console.error(`Missing built entry: ${htmlPath}`);
    process.exit(1);
  }
  const src = readFileSync(htmlPath, "utf8");
  const scripts = [...new Set([...src.matchAll(/(?:src|href)="(\.\/assets\/[^"]+\.js)"/g)].map((m) => m[1]))];
  let totalBytes = 0;
  const rows = [];
  for (const rel of scripts) {
    const filePath = resolve(distDir, rel.slice(2));
    const size = statSync(filePath).size;
    totalBytes += size;
    rows.push({ rel, size });
  }
  const totalKb = totalBytes / 1024;
  const status = totalKb <= budgetKb ? "OK" : "OVER";
  if (!reportOnly && totalKb > budgetKb) failed = true;
  console.log(`${html.padEnd(16)} ${totalKb.toFixed(1).padStart(8)} kB / ${String(budgetKb).padStart(5)} kB  [${status}]`);
  for (const r of rows.sort((a, b) => b.size - a.size).slice(0, 6)) {
    console.log(`    ${(r.size / 1024).toFixed(1).padStart(8)} kB  ${r.rel}`);
  }
}

if (failed) {
  console.error("\nBundle budget check failed. Inspect static imports above.");
  process.exit(1);
}

// Verify self-hosted Pyodide wheels (ipyniivue, lmLite, nibabel + piplite all.json) & Transformers.js / ORT assets
const lmliteAssets = JSON.parse(readFileSync(resolve(process.cwd(), "scripts", "lmlite-assets.json"), "utf8"));
const pypiDir = resolve(distDir, "jupyter", "pypi");
const PYPI_BUDGET_MB = 5;
const requiredPypi = [
  "ipyniivue-0.2.0-py3-none-any.whl",
  lmliteAssets.lmlite.filename,
  "all.json",
  ...(lmliteAssets.pyodideWheels ?? []).map((w) => w.filename),
];
let pypiBytes = 0;
for (const name of requiredPypi) {
  const p = resolve(pypiDir, name);
  if (!existsSync(p)) {
    console.error(`Missing staged Pyodide wheel/index: ${p}`);
    process.exit(1);
  }
  pypiBytes += statSync(p).size;
}
const pypiMb = pypiBytes / (1024 * 1024);
const pypiOk = pypiMb <= PYPI_BUDGET_MB;
console.log(
  `${"pyodide pypi".padEnd(16)} ${pypiMb.toFixed(1).padStart(8)} MB / ${String(PYPI_BUDGET_MB).padStart(5)} MB  [${pypiOk ? "OK" : "OVER"}]`,
);
if (!reportOnly && !pypiOk) {
  console.error(`\npyodide pypi directory exceeded ${PYPI_BUDGET_MB} MB budget.`);
  process.exit(1);
}

const vendorDir = resolve(distDir, "jupyter", "vendor", "transformers");
const VENDOR_BUDGET_MB = 45;
const requiredVendor = ["version.txt", "NOTICE.txt", ...lmliteAssets.vendorFiles.map((f) => f.name)];
let vendorBytes = 0;
for (const name of requiredVendor) {
  const p = resolve(vendorDir, name);
  if (!existsSync(p)) {
    console.error(`Missing staged lmLite vendor asset: ${p}`);
    process.exit(1);
  }
  vendorBytes += statSync(p).size;
}
const vendorMb = vendorBytes / (1024 * 1024);
const vendorOk = vendorMb <= VENDOR_BUDGET_MB;
console.log(
  `${"lmlite vendor".padEnd(16)} ${vendorMb.toFixed(1).padStart(8)} MB / ${String(VENDOR_BUDGET_MB).padStart(5)} MB  [${vendorOk ? "OK" : "OVER"}]`,
);
if (!reportOnly && !vendorOk) {
  console.error(`\nlmLite vendor directory exceeded ${VENDOR_BUDGET_MB} MB budget.`);
  process.exit(1);
}

// Enforce content-hashed filenames for every file in `dist/assets/` so `public/isolation.js`
// can safely cache-first `<scope>assets/*` without deploy-skew risk.
const assetsDir = resolve(distDir, "assets");
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{8}\.[a-z0-9]+(?:\.map)?$/i;
const unhashed = readdirSync(assetsDir).filter((name) => !HASHED_ASSET_RE.test(name));
if (unhashed.length > 0) {
  console.error(`\nFound unhashed file(s) in dist/assets/ (unsafe for SW asset caching): ${unhashed.join(", ")}`);
  process.exit(1);
}
console.log(`${"dist/assets hash".padEnd(16)} ${String(readdirSync(assetsDir).length).padStart(8)} files  [OK]`);

// Enforce federated JupyterLab extension chunk budgets so lazy-loaded feature plugins
// (EEG, Pipeline Builder, QC Gallery, Cohort, BIDS, DICOM, Git, Webapps, Tool Forms)
// do not regress back into the eager startup chunk.
const extStaticDir = resolve(distDir, "jupyter", "extensions", "@neurodesk", "jupyterlite-extension", "static");
const EXT_EAGER_BUDGET_KB = 220;
const EXT_CHUNK_MAX_KB = 300;
const EXT_MIN_ASYNC_CHUNKS = 5;
if (!existsSync(extStaticDir)) {
  console.error(`Missing built JupyterLab extension static directory: ${extStaticDir}`);
  process.exit(1);
}
const extJsFiles = readdirSync(extStaticDir).filter((name) => name.endsWith(".js"));
const remoteEntryName = extJsFiles.find((name) => /^remoteEntry\.[a-f0-9]+\.js$/i.test(name));
if (!remoteEntryName) {
  console.error(`Missing remoteEntry.*.js in ${extStaticDir}`);
  process.exit(1);
}
const remoteEntrySrc = readFileSync(resolve(extStaticDir, remoteEntryName), "utf8");
const extEntryMatch = /"\.\/extension":\(\)=>([\s\S]*?)(?=,"\.\/|\})/.exec(remoteEntrySrc);
const eagerChunkIds = extEntryMatch
  ? [...new Set([...extEntryMatch[1].matchAll(/\.e\((\d+|"[^"]+")\)/g)].map((m) => m[1].replace(/^"|"$/g, "")))]
  : [];
if (eagerChunkIds.length === 0) {
  console.error(`Could not determine eager chunk ID(s) from ${remoteEntryName}`);
  process.exit(1);
}
const chunkNameMapMatch = /\(\{([^}]+)\}\)\[e\]\|\|e/.exec(remoteEntrySrc);
const chunkNameMap = new Map();
if (chunkNameMapMatch) {
  for (const m of chunkNameMapMatch[1].matchAll(/(\d+):"([^"]+)"/g)) {
    chunkNameMap.set(m[1], m[2]);
  }
}
let eagerBytes = statSync(resolve(extStaticDir, remoteEntryName)).size;
const eagerFiles = [remoteEntryName];
for (const cid of eagerChunkIds) {
  const prefix = `${chunkNameMap.get(cid) ?? cid}.`;
  const matched = extJsFiles.find((name) => name.startsWith(prefix));
  if (!matched) {
    console.error(`Could not locate eager chunk file for id ${cid} (prefix "${prefix}") in ${extStaticDir}`);
    process.exit(1);
  }
  eagerBytes += statSync(resolve(extStaticDir, matched)).size;
  eagerFiles.push(matched);
}
const eagerKb = eagerBytes / 1024;
let maxChunkBytes = 0;
let maxChunkName = "";
const asyncChunks = [];
for (const name of extJsFiles) {
  const size = statSync(resolve(extStaticDir, name)).size;
  if (size > maxChunkBytes) {
    maxChunkBytes = size;
    maxChunkName = name;
  }
  if (!eagerFiles.includes(name) && name !== "style.js") {
    asyncChunks.push({ name, size });
  }
}
const maxChunkKb = maxChunkBytes / 1024;
const eagerOk = eagerKb <= EXT_EAGER_BUDGET_KB;
const maxChunkOk = maxChunkKb <= EXT_CHUNK_MAX_KB;
const splitOk = asyncChunks.length >= EXT_MIN_ASYNC_CHUNKS;
console.log(
  `${"ext eager".padEnd(16)} ${eagerKb.toFixed(1).padStart(8)} kB / ${String(EXT_EAGER_BUDGET_KB).padStart(5)} kB  [${eagerOk ? "OK" : "OVER"}] (${eagerFiles.join(" + ")})`,
);
console.log(
  `${"ext max chunk".padEnd(16)} ${maxChunkKb.toFixed(1).padStart(8)} kB / ${String(EXT_CHUNK_MAX_KB).padStart(5)} kB  [${maxChunkOk ? "OK" : "OVER"}] (${maxChunkName}, ${asyncChunks.length} async chunks)`,
);
if (!reportOnly && (!eagerOk || !maxChunkOk || !splitOk)) {
  console.error(
    `\nJupyterLab extension chunk budget failed (eager=${eagerKb.toFixed(1)} kB, max=${maxChunkKb.toFixed(1)} kB, asyncChunks=${asyncChunks.length}).`,
  );
  process.exit(1);
}

// Verify jupyter-lite.json -> remoteEntry -> referenced chunks -> coincident worker
// all resolve on disk and carry all three Atomics.waitAsync / Atomics.store fixes.
const pyodideStaticDir = resolve(distDir, "jupyter", "extensions", "@jupyterlite", "pyodide-kernel-extension", "static");
const COINCIDENT_UUID = "64e10b34-2bf7-4616-9668-f99de5aa046e";
const WAIT_PATCH_RE = /\{value:Promise\.resolve\([A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*,0\)\.value\)\}/;
const STATUS_STORE_RE = /Atomics\.store\([A-Za-z_$][\w$]*,0,1\)/;
const TAIL_COPY_STORE_RE =
  /for\(let ([A-Za-z_$][\w$]*)=new [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\.buffer\),([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.length;\3-->2;\)\1\[\3\]=\4\.charCodeAt\(\3\);if\(\4\.length\)Atomics\.store\(\2,0,\4\.charCodeAt\(0\)\|\(\(\4\.length>1\?\4\.charCodeAt\(1\):0\)<<16\)\)/;

const builtLiteJson = JSON.parse(readFileSync(resolve(distDir, "jupyter", "jupyter-lite.json"), "utf8"));
const pyExtEntry = (builtLiteJson["jupyter-config-data"]?.federated_extensions ?? []).find(
  (ext) => ext?.name === "@jupyterlite/pyodide-kernel-extension",
);
const pyRemoteRel = pyExtEntry?.load;
const pyRemotePath = pyRemoteRel
  ? resolve(distDir, "jupyter", "extensions", "@jupyterlite", "pyodide-kernel-extension", pyRemoteRel)
  : "";
if (!pyRemotePath || !existsSync(pyRemotePath)) {
  console.error(`Missing pyodide-kernel-extension remoteEntry referenced by jupyter-lite.json: ${pyRemoteRel}`);
  process.exit(1);
}
const pyRemoteSrc = readFileSync(pyRemotePath, "utf8");
// Extract the filename hash map directly from Rspack/Webpack's chunk URL resolver
// (e.g. `""+e+"."+({88:"...",95:"..."})[e]+".js"`), not the trailing `?v=` query map.
const pyFileMapMatch = /\+\s*"\."\s*\+\s*\(\{([^}]+)\}\)\[[A-Za-z_$][\w$]*\]\s*\+\s*"\.js/.exec(pyRemoteSrc);
if (!pyFileMapMatch) {
  console.error(`Could not locate chunk filename hash map in ${pyRemoteRel}`);
  process.exit(1);
}
const pyChunkMap = new Map();
for (const rawEntry of pyFileMapMatch[1].split(",")) {
  if (!rawEntry.trim()) continue;
  const em = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$]+))\s*:\s*["']([^"']+)["']\s*$/.exec(rawEntry);
  if (!em) {
    console.error(`Unparseable chunk filename map entry in ${pyRemoteRel}: ${rawEntry.trim()}`);
    process.exit(1);
  }
  const id = em[1] ?? em[2] ?? em[3];
  const hash = em[4];
  pyChunkMap.set(id, hash);
}
if (pyChunkMap.size < 2) {
  console.error(`Expected >= 2 distinct chunk IDs in filename map of ${pyRemoteRel} (found ${pyChunkMap.size})`);
  process.exit(1);
}
const referencedChunks = [...pyChunkMap.entries()].map(([id, hash]) => `${id}.${hash}.js`);
const referencedWorkers = new Set();
const activeCoincidentFiles = new Set();
for (const chunkFile of referencedChunks) {
  const chunkPath = resolve(pyodideStaticDir, chunkFile);
  if (!existsSync(chunkPath)) {
    console.error(`Missing chunk ${chunkFile} referenced by ${pyRemoteRel}`);
    process.exit(1);
  }
  const chunkSrc = readFileSync(chunkPath, "utf8");
  if (chunkSrc.includes(COINCIDENT_UUID)) {
    activeCoincidentFiles.add(chunkFile);
  }
  for (const wm of chunkSrc.matchAll(/coincident\.worker\.[a-f0-9]{16}\.js/g)) {
    referencedWorkers.add(wm[0]);
  }
}
if (referencedWorkers.size === 0) {
  console.error(`No coincident.worker.<hash>.js reference found in chunks selected by ${pyRemoteRel}`);
  process.exit(1);
}
for (const workerFile of referencedWorkers) {
  const workerPath = resolve(pyodideStaticDir, workerFile);
  if (!existsSync(workerPath)) {
    console.error(`Missing coincident worker ${workerFile} referenced by chunks of ${pyRemoteRel}`);
    process.exit(1);
  }
  const workerSrc = readFileSync(workerPath, "utf8");
  if (!workerSrc.includes(COINCIDENT_UUID)) {
    console.error(`Referenced coincident worker ${workerFile} is missing coincident runtime`);
    process.exit(1);
  }
  activeCoincidentFiles.add(workerFile);
}
if (activeCoincidentFiles.size < 2) {
  console.error(`Expected >= 2 active coincident bundles reachable from ${pyRemoteRel}, found ${activeCoincidentFiles.size}`);
  process.exit(1);
}
for (const name of activeCoincidentFiles) {
  const src = readFileSync(resolve(pyodideStaticDir, name), "utf8");
  if (!WAIT_PATCH_RE.test(src) || !STATUS_STORE_RE.test(src) || !TAIL_COPY_STORE_RE.test(src)) {
    console.error(`Incomplete coincident Atomics.waitAsync/store hardening in ${name}`);
    process.exit(1);
  }
}
console.log(`${"pyodide coincident".padEnd(16)} ${String(activeCoincidentFiles.size).padStart(8)} files  [OK] (waitAsync + dual Atomics.store + rehashed)`);
