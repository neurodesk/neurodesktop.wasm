#!/usr/bin/env node
/**
 * Measures static JS preloaded/loaded on initial HTML entry points in `dist/`
 * and enforces per-entry byte budgets so heavy optional modules (NiiVue, CodeMirror,
 * sql.js / CVMFS / node-forge) do not regress back into initial page loads.
 *
 * Usage:
 *   node scripts/check-bundles.mjs           # report + enforce budgets
 *   node scripts/check-bundles.mjs --report  # report only
 *   node scripts/check-bundles.mjs --all     # list every static JS asset per entry
 *   node scripts/check-bundles.mjs --json    # emit machine-readable JSON report
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { extractStaticRelativeImports, resolveRelativeAsset } from "./bundle-static-imports.mjs";
import { auditStartupAssetGraph, resolveOfflineLaunchMode } from "../src/storage/offline-readiness.ts";

const reportOnly = process.argv.includes("--report");
const showAll = process.argv.includes("--all");
const jsonOutput = process.argv.includes("--json");
const distDir = resolve(process.cwd(), "dist");
const logLine = (...args) => { if (!jsonOutput) console.log(...args); };

// Upper bounds (KiB) for uncompressed static JS referenced from each HTML entry.
// Baseline at 5f24c4f:
//   index.html:      1586.9 KiB -> 1275.7 KiB (Wave U) -> ~11 KiB (Wave Z: VM/CVMFS/desktop-boot deferred)
//   jupyter.html:    1713.1 KiB -> ~122.2 KiB -> ~90 KiB (Wave V/Y) -> ~8.4 KiB (Wave AA: host-main deferred)
//   containers.html: 3378.9 KiB -> 1826.1 KiB -> ~133 KiB (Wave Y) -> ~10 KiB (Wave AC: containers-boot deferred)
//   vscode.html:    19522.0 KiB -> 16717.0 KiB (Wave T) -> ~52 KiB (Wave Z) -> ~8 KiB (Wave AD: vscode-boot deferred)
const BUDGETS_KB = {
  "index.html": 40,
  "jupyter.html": 40,
  "containers.html": 45,
  "vscode.html": 40,
};

// Entries whose static startup closure must stay free of deferred runtime chunks.
const FORBIDDEN_STATIC_PATTERNS = {
  "index.html": [
    /^sql-wasm-/,
    /^core-/,
    /^cpus-/,
    /^cache-/,
    /^storage-/,
    /^niimath-gzip-/,
    /^display-/,
    /^desktop-boot-/,
  ],
  "containers.html": [
    /^containers-boot-/,
    /^core-/,
    /^cpus-/,
    /^sql-wasm-/,
    /^cache-/,
    /^runtime-/,
    /^boot-/,
    /^kernel-/,
    /^modules-/,
    /^terminal-/,
    /^xterm-/,
    /^registry-/,
    /^form-/,
    /^library-/,
    /^storage-(?!panel-)/,
    /^local-mounts-(?!lazy-)/,
    /^mount-handles-(?!schema-)/,
    /^folder-/,
    /^file-list-fs-/,
    /^mount-transfer-/,
    /^display-(?!bridge-)/,
    /^xserver-/,
  ],
  "jupyter.html": [
    /^core-/,
    /^cpus-/,
    /^sql-wasm-browser-/,
    /^cache-/,
    /^host-main-/,
    /^files-/,
    /^local-mounts-(?!lazy-)/,
    /^mount-handles-(?!schema-)/,
    /^folder-/,
    /^file-list-fs-/,
    /^mount-transfer-/,
    /^display-(?!bridge-)/,
    /^xserver-/,
    /^sessions-bridge-/,
    /^bridge-gui-/,
  ],
  "vscode.html": [
    /^vscode-boot-/,
    /^opfs-/,
    /^core-/,
    /^cpus-/,
    /^sql-wasm-browser-/,
    /^local-mounts-(?!lazy-)/,
    /^mount-handles-(?!schema-)/,
    /^folder-/,
    /^file-list-fs-/,
    /^mount-transfer-/,
    /^display-(?!bridge-)/,
    /^xserver-/,
    /^extension\.api-/,
    /^capabilities-/,
    /^promptsServiceUtils-/,
    /^workbench-main-/,
    /^cache-/,
    /^diagnostics-/,
    /^storage-summary-/,
    /^storage-commands-/,
    /^ranges-/,
  ],
};

// Content markers that MUST exist in some built `dist/assets/*.js` chunk (so the check
// cannot go silently stale if renamed) yet MUST NOT appear in any static JS asset of the entry.
const FORBIDDEN_STATIC_MARKERS = {
  "index.html": [
    "__neurodeskDesktopE2E",
    "console=hvc0 rdinit=/init",
    "Neurodesk menu setup exited with code",
    "No startup progress for two minutes.",
  ],
  "containers.html": [
    "neurodesk-mount-rw:",
    "isSameEntry",
    "Refusing to copy into mounted folder",
    "Refusing to export a workspace symlink",
    "snapshot folder mount is read-only",
    "changed or was replaced during app selection",
    "xterm-helper-textarea",
    "sqlite3_prepare_v2",
    "This container has no Python.",
    "Could not set up the Modules shell",
    "Display was stopped or restarted during app launch.",
    "__neurodeskContainersE2E",
  ],
  "jupyter.html": [
    "neurodesk-mount-rw:",
    "isSameEntry",
    "Refusing to copy into mounted folder",
    "xserver",
    "changed or was replaced during app selection",
    "!niimath /data/mni152.nii.gz -s 2 /data/mni152_smooth.nii.gz",
    "Terminal closed during VM startup.",
    "Invalid GUI application selection.",
    "Neurodesk JupyterLite",
  ],
  "vscode.html": [
    "neurodesk-mount-rw:",
    "Refusing to copy into mounted folder",
    "Refusing to export a workspace symlink",
    "xserver",
    "changed or was replaced during app selection",
    "Neurodesk System Diagnostics",
    "Neurodesk Storage & Cache",
  ],
};

const allDistAssetJsTexts = readdirSync(resolve(distDir, "assets"))
  .filter((name) => name.endsWith(".js"))
  .map((name) => readFileSync(resolve(distDir, "assets", name), "utf8"));
for (const markers of Object.values(FORBIDDEN_STATIC_MARKERS)) {
  for (const marker of markers) {
    if (!allDistAssetJsTexts.some((t) => t.includes(marker))) {
      console.error(`Stale FORBIDDEN_STATIC_MARKERS entry "${marker}" (not found in any dist/assets/*.js chunk).`);
      process.exit(1);
    }
  }
}

// Recursively collects the full static ES import / re-export closure from HTML root scripts,
// excluding dynamic `import(...)` expressions so transitive static imports cannot bypass modulepreload.
function collectStaticJsClosure(initialRelPaths) {
  const seen = new Set();
  const queue = [...initialRelPaths];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const filePath = resolve(distDir, rel.slice(2));
    if (!existsSync(filePath)) continue;
    const text = readFileSync(filePath, "utf8");
    for (const spec of extractStaticRelativeImports(text)) {
      const nextRel = resolveRelativeAsset(rel, spec);
      if (!seen.has(nextRel) && nextRel.startsWith("./") && existsSync(resolve(distDir, nextRel.slice(2)))) {
        queue.push(nextRel);
      }
    }
  }
  return [...seen];
}

let failed = false;
const jsonReport = { entries: {}, checks: {} };

for (const [html, budgetKb] of Object.entries(BUDGETS_KB)) {
  const htmlPath = resolve(distDir, html);
  if (!existsSync(htmlPath)) {
    console.error(`Missing built entry: ${htmlPath}`);
    process.exit(1);
  }
  const src = readFileSync(htmlPath, "utf8");
  const rootScripts = [...new Set([...src.matchAll(/(?:src|href)="(\.\/assets\/[^"]+\.js)"/g)].map((m) => m[1]))];
  const scripts = collectStaticJsClosure(rootScripts);
  if (scripts.length === 0) {
    console.error(`Empty static JS entry graph for ${html}`);
    process.exit(1);
  }
  let totalBytes = 0;
  let totalGzipBytes = 0;
  const rows = [];
  const forbiddenHits = [];
  const forbiddenMarkerHits = [];
  const forbiddenPatterns = FORBIDDEN_STATIC_PATTERNS[html] ?? [];
  const forbiddenMarkers = FORBIDDEN_STATIC_MARKERS[html] ?? [];
  for (const rel of scripts) {
    const filePath = resolve(distDir, rel.slice(2));
    const buf = readFileSync(filePath);
    const size = buf.byteLength;
    const gzipSize = gzipSync(buf, { level: 6 }).byteLength;
    totalBytes += size;
    totalGzipBytes += gzipSize;
    rows.push({ rel, bytes: size, kib: +(size / 1024).toFixed(1), gzipBytes: gzipSize, gzipKib: +(gzipSize / 1024).toFixed(1) });
    const base = rel.split("/").pop() ?? rel;
    if (forbiddenPatterns.some((re) => re.test(base))) {
      forbiddenHits.push(rel);
    }
    if (forbiddenMarkers.length > 0) {
      const text = buf.toString("utf8");
      for (const marker of forbiddenMarkers) {
        if (text.includes(marker)) {
          forbiddenMarkerHits.push(`${rel} (${marker})`);
        }
      }
    }
  }
  const totalKb = totalBytes / 1024;
  const totalGzipKb = totalGzipBytes / 1024;
  const headroomKb = budgetKb - totalKb;
  const overBudget = totalKb > budgetKb;
  const hasForbidden = forbiddenHits.length > 0 || forbiddenMarkerHits.length > 0;
  const status = !overBudget && !hasForbidden ? "OK" : hasForbidden ? "FORBIDDEN" : "OVER";
  if (!reportOnly && (overBudget || hasForbidden)) failed = true;
  rows.sort((a, b) => b.bytes - a.bytes);
  jsonReport.entries[html] = {
    bytes: totalBytes,
    kib: +totalKb.toFixed(1),
    gzipBytes: totalGzipBytes,
    gzipKib: +totalGzipKb.toFixed(1),
    budgetKib: budgetKb,
    headroomKib: +headroomKb.toFixed(1),
    status,
    forbiddenHits,
    forbiddenMarkerHits,
    assets: rows,
  };
  logLine(
    `${html.padEnd(16)} ${totalKb.toFixed(1).padStart(8)} KiB / ${String(budgetKb).padStart(5)} KiB  ` +
      `(gzip ${totalGzipKb.toFixed(1).padStart(6)} KiB, headroom ${headroomKb >= 0 ? "+" : ""}${headroomKb.toFixed(1)} KiB)  [${status}]`,
  );
  if (forbiddenHits.length > 0) {
    console.error(`  Forbidden static runtime chunk(s) in ${html}: ${forbiddenHits.join(", ")}`);
  }
  if (forbiddenMarkerHits.length > 0) {
    console.error(`  Forbidden deferred code marker(s) in static ${html} assets: ${forbiddenMarkerHits.join(", ")}`);
  }
  const displayed = showAll ? rows : rows.slice(0, 6);
  for (const r of displayed) {
    logLine(`    ${r.kib.toFixed(1).padStart(8)} KiB  ${r.rel}`);
  }
}

if (failed) {
  if (jsonOutput) console.log(JSON.stringify(jsonReport, null, 2));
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
jsonReport.checks.pyodidePypi = { bytes: pypiBytes, mb: +pypiMb.toFixed(2), budgetMb: PYPI_BUDGET_MB, ok: pypiOk };
logLine(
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
jsonReport.checks.lmliteVendor = { bytes: vendorBytes, mb: +vendorMb.toFixed(2), budgetMb: VENDOR_BUDGET_MB, ok: vendorOk };
logLine(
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
const allAssets = readdirSync(assetsDir);
const unhashed = allAssets.filter((name) => !HASHED_ASSET_RE.test(name));
if (unhashed.length > 0) {
  console.error(`\nFound unhashed file(s) in dist/assets/ (unsafe for SW asset caching): ${unhashed.join(", ")}`);
  process.exit(1);
}
jsonReport.checks.hashedAssets = { count: allAssets.length, ok: true };
logLine(`${"dist/assets hash".padEnd(16)} ${String(allAssets.length).padStart(8)} files  [OK]`);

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
jsonReport.checks.extension = {
  eagerBytes,
  eagerKib: +eagerKb.toFixed(1),
  eagerBudgetKib: EXT_EAGER_BUDGET_KB,
  maxChunkBytes,
  maxChunkKib: +maxChunkKb.toFixed(1),
  maxChunkBudgetKib: EXT_CHUNK_MAX_KB,
  maxChunkName,
  asyncChunks: asyncChunks.length,
  ok: eagerOk && maxChunkOk && splitOk,
};
logLine(
  `${"ext eager".padEnd(16)} ${eagerKb.toFixed(1).padStart(8)} KiB / ${String(EXT_EAGER_BUDGET_KB).padStart(5)} KiB  [${eagerOk ? "OK" : "OVER"}] (${eagerFiles.join(" + ")})`,
);
logLine(
  `${"ext max chunk".padEnd(16)} ${maxChunkKb.toFixed(1).padStart(8)} KiB / ${String(EXT_CHUNK_MAX_KB).padStart(5)} KiB  [${maxChunkOk ? "OK" : "OVER"}] (${maxChunkName}, ${asyncChunks.length} async chunks)`,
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
jsonReport.checks.pyodideCoincident = { files: [...activeCoincidentFiles].sort(), ok: true };
logLine(`${"pyodide coincident".padEnd(16)} ${String(activeCoincidentFiles.size).padStart(8)} files  [OK] (waitAsync + dual Atomics.store + rehashed)`);

// Verify jupyterlab-chat-extension's active chunk carries the null-guarded renderer dispose fix.
const chatExtEntry = (builtLiteJson["jupyter-config-data"]?.federated_extensions ?? []).find(
  (e) => e?.name === "jupyterlab-chat-extension",
);
const chatStaticDir = resolve(distDir, "jupyter", "extensions", "jupyterlab-chat-extension", "static");
const chatRemoteRel = chatExtEntry?.load;
if (!chatRemoteRel || typeof chatRemoteRel !== "string") {
  console.error("Missing jupyterlab-chat-extension load entry in dist/jupyter/jupyter-lite.json");
  process.exit(1);
}
const chatRemotePath = resolve(distDir, "jupyter", "extensions", "jupyterlab-chat-extension", chatRemoteRel);
if (!existsSync(chatRemotePath)) {
  console.error(`Missing jupyterlab-chat-extension remoteEntry: ${chatRemotePath}`);
  process.exit(1);
}
const chatRemoteSrc = readFileSync(chatRemotePath, "utf8");
const chatPkgJson = JSON.parse(
  readFileSync(resolve(distDir, "jupyter", "extensions", "jupyterlab-chat-extension", "package.json"), "utf8"),
);
if (chatPkgJson?.jupyterlab?._build?.load !== chatRemoteRel) {
  console.error(
    `jupyterlab-chat-extension package.json load (${chatPkgJson?.jupyterlab?._build?.load}) disagrees with jupyter-lite.json (${chatRemoteRel})`,
  );
  process.exit(1);
}
const chatFileMapMatch = /\+\s*"\."\s*\+\s*\(\{([^}]+)\}\)\[[A-Za-z_$][\w$]*\]\s*\+\s*"\.js/.exec(chatRemoteSrc);
if (!chatFileMapMatch) {
  console.error(`Could not locate chunk filename hash map in ${chatRemoteRel}`);
  process.exit(1);
}
const chatReferencedChunks = [];
for (const rawEntry of chatFileMapMatch[1].split(",")) {
  if (!rawEntry.trim()) continue;
  const em = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$]+))\s*:\s*["']([^"']+)["']\s*$/.exec(rawEntry);
  if (!em) {
    console.error(`Unparseable chunk filename map entry in ${chatRemoteRel}: ${rawEntry.trim()}`);
    process.exit(1);
  }
  const id = em[1] ?? em[2] ?? em[3];
  chatReferencedChunks.push(`${id}.${em[4]}.js`);
}
const CHAT_DISPOSE_GUARD_RE =
  /function [A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*),[A-Za-z_$][\w$]*=!1\)\{if\(!\1\)return;\1\.isDisposed\|\|\(/;
const guardedChatChunks = chatReferencedChunks.filter((name) => {
  const chunkPath = resolve(chatStaticDir, name);
  if (!existsSync(chunkPath)) {
    console.error(`Missing chunk ${name} referenced by ${chatRemoteRel}`);
    process.exit(1);
  }
  return CHAT_DISPOSE_GUARD_RE.test(readFileSync(chunkPath, "utf8"));
});
if (guardedChatChunks.length !== 1) {
  console.error(
    `Expected 1 active rehashed jupyterlab-chat-extension chunk with null-guarded dispose helper, found ${guardedChatChunks.length}`,
  );
  process.exit(1);
}
jsonReport.checks.jupyterChatDisposeGuard = { files: guardedChatChunks, ok: true };
logLine(`${"chat dispose guard".padEnd(16)} ${String(guardedChatChunks.length).padStart(8)} file   [OK] (null-safe dispose + rehashed)`);

// Verify dist/jupyter/precache-manifest.json exists, includes every required offline boot
// entrypoint, and matches the exact byte size and SHA-256 digest of every file under dist/jupyter/.
const jupyterPrecachePath = resolve(distDir, "jupyter", "precache-manifest.json");
if (!existsSync(jupyterPrecachePath)) {
  console.error(`Missing JupyterLite offline precache manifest: ${jupyterPrecachePath}`);
  process.exit(1);
}
const jupyterPrecache = JSON.parse(readFileSync(jupyterPrecachePath, "utf8"));
if (
  jupyterPrecache?.schemaVersion !== 1 ||
  typeof jupyterPrecache?.version !== "string" ||
  !Array.isArray(jupyterPrecache?.files) ||
  jupyterPrecache.files.length === 0
) {
  console.error(`Invalid JupyterLite precache manifest structure: ${jupyterPrecachePath}`);
  process.exit(1);
}
const requiredJupyterBootFiles = [
  "index.html",
  "lab/index.html",
  "jupyter-lite.json",
  "overrides.json",
  "config-utils.js",
  "bootstrap.js",
];
const jupyterManifestPaths = new Set();
let computedPrecacheBytes = 0;
for (const entry of jupyterPrecache.files) {
  if (
    !entry ||
    typeof entry.path !== "string" ||
    entry.path.startsWith("/") ||
    entry.path.includes("..") ||
    typeof entry.bytes !== "number" ||
    !Number.isInteger(entry.bytes) ||
    entry.bytes < 0 ||
    typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(entry.sha256)
  ) {
    console.error(`Invalid precache manifest entry metadata: ${entry?.path}`);
    process.exit(1);
  }
  const absPath = resolve(distDir, "jupyter", entry.path);
  if (!existsSync(absPath)) {
    console.error(`Missing precache manifest file on disk: ${entry.path}`);
    process.exit(1);
  }
  const raw = readFileSync(absPath);
  if (raw.byteLength !== entry.bytes) {
    console.error(
      `Precache byte-length mismatch for ${entry.path}: manifest=${entry.bytes}, disk=${raw.byteLength}`,
    );
    process.exit(1);
  }
  const actualSha = createHash("sha256").update(raw).digest("hex");
  if (actualSha !== entry.sha256.toLowerCase()) {
    console.error(
      `Precache SHA-256 mismatch for ${entry.path}: manifest=${entry.sha256}, disk=${actualSha}`,
    );
    process.exit(1);
  }
  jupyterManifestPaths.add(entry.path);
  computedPrecacheBytes += raw.byteLength;
}
for (const reqPath of requiredJupyterBootFiles) {
  if (!jupyterManifestPaths.has(reqPath)) {
    console.error(`JupyterLite precache manifest is missing required boot file: ${reqPath}`);
    process.exit(1);
  }
}
if (computedPrecacheBytes !== jupyterPrecache.totalBytes) {
  console.error(
    `JupyterLite precache manifest totalBytes mismatch: manifest=${jupyterPrecache.totalBytes}, sum=${computedPrecacheBytes}`,
  );
  process.exit(1);
}
jsonReport.checks.jupyterPrecache = {
  version: jupyterPrecache.version,
  files: jupyterPrecache.files.length,
  totalBytes: jupyterPrecache.totalBytes,
  ok: true,
};
logLine(
  `${"jupyter precache".padEnd(16)} ${String(jupyterPrecache.files.length).padStart(8)} files  [OK] (v=${jupyterPrecache.version}, ${(jupyterPrecache.totalBytes / (1024 * 1024)).toFixed(1)} MiB)`,
);

// Verify dist/app-precache-manifest.json exists and matches disk bytes + SHA-256 digests.
const hostPrecachePath = resolve(distDir, "app-precache-manifest.json");
if (!existsSync(hostPrecachePath)) {
  console.error(`Missing Host App Shell offline precache manifest: ${hostPrecachePath}`);
  process.exit(1);
}
const hostPrecache = JSON.parse(readFileSync(hostPrecachePath, "utf8"));
if (
  hostPrecache?.schemaVersion !== 1 ||
  typeof hostPrecache?.version !== "string" ||
  !Array.isArray(hostPrecache?.files) ||
  hostPrecache.files.length === 0
) {
  console.error(`Invalid Host App Shell precache manifest structure: ${hostPrecachePath}`);
  process.exit(1);
}
const requiredHostBootFiles = ["index.html", "containers.html", "niivue.html", "jupyter.html"];
const hostManifestPaths = new Set();
let computedHostBytes = 0;
for (const entry of hostPrecache.files) {
  if (
    !entry ||
    typeof entry.path !== "string" ||
    entry.path.startsWith("/") ||
    entry.path.includes("..") ||
    typeof entry.bytes !== "number" ||
    !Number.isInteger(entry.bytes) ||
    entry.bytes < 0 ||
    typeof entry.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(entry.sha256)
  ) {
    console.error(`Invalid host precache manifest entry: ${entry?.path}`);
    process.exit(1);
  }
  const absPath = resolve(distDir, entry.path);
  if (!existsSync(absPath)) {
    console.error(`Missing host precache file on disk: ${entry.path}`);
    process.exit(1);
  }
  const raw = readFileSync(absPath);
  if (raw.byteLength !== entry.bytes) {
    console.error(`Host precache byte mismatch for ${entry.path}: manifest=${entry.bytes}, disk=${raw.byteLength}`);
    process.exit(1);
  }
  const actualSha = createHash("sha256").update(raw).digest("hex");
  if (actualSha !== entry.sha256.toLowerCase()) {
    console.error(`Host precache SHA-256 mismatch for ${entry.path}`);
    process.exit(1);
  }
  hostManifestPaths.add(entry.path);
  computedHostBytes += raw.byteLength;
}
for (const reqPath of requiredHostBootFiles) {
  if (!hostManifestPaths.has(reqPath)) {
    console.error(`Host precache manifest missing required boot file: ${reqPath}`);
    process.exit(1);
  }
}
const requiredHostStartupPatterns = [
  { label: "sql-wasm-*.wasm", re: /^assets\/sql-wasm-[^/]+\.wasm$/ },
  { label: "unkernel.wasm-*.gz", re: /^assets\/unkernel\.wasm-[^/]+\.gz$/ },
  { label: "unkernel-*.wasm", re: /^assets\/unkernel-[^/]+\.wasm$/ },
  { label: "runtime-boot-*.js", re: /^assets\/runtime-boot-[^/]+\.js$/ },
  { label: "form-*.js", re: /^assets\/form-[^/]+\.js$/ },
];
for (const pat of requiredHostStartupPatterns) {
  if (![...hostManifestPaths].some((p) => pat.re.test(p))) {
    console.error(`Host precache manifest missing required default-boot startup asset matching ${pat.label}`);
    process.exit(1);
  }
}
const requiredHostOfflineChunkPatterns = [
  { label: "workspace-usage-*.js", re: /^assets\/workspace-usage-[^/]+\.js$/ },
  { label: "offline-readiness-*.js", re: /^assets\/offline-readiness-[^/]+\.js$/ },
  { label: "workshop-link-dialog-*.js", re: /^assets\/workshop-link-dialog-[^/]+\.js$/ },
  { label: "session-bundle-*.js", re: /^assets\/session-bundle-[^/]+\.js$/ },
  { label: "session-dialog-*.js", re: /^assets\/session-dialog-[^/]+\.js$/ },
  { label: "tutorials-data-*.js", re: /^assets\/tutorials-data-[^/]+\.js$/ },
];
for (const pat of requiredHostOfflineChunkPatterns) {
  if (![...hostManifestPaths].some((p) => pat.re.test(p))) {
    console.error(`Host precache manifest missing required offline action chunk matching ${pat.label}`);
    process.exit(1);
  }
}
// Verify the built host precache covers 100% of default-boot startup graphs (zero missing URLs).
for (const bootPage of requiredHostBootFiles) {
  const html = readFileSync(resolve(distDir, bootPage), "utf8");
  const pageUrl = `https://neurodesk.example/deploy/${bootPage}`;
  const mode = resolveOfflineLaunchMode(pageUrl);
  const graph = await auditStartupAssetGraph(
    html,
    pageUrl,
    async (assetUrl) => {
      const rel = new URL(assetUrl).pathname.replace(/^\/deploy\//, "");
      if (!hostManifestPaths.has(rel)) return undefined;
      return /\.(?:mjs|js)$/i.test(rel) ? readFileSync(resolve(distDir, rel), "utf8") : "";
    },
    mode,
  );
  if (graph.required === 0 || graph.missingUrls.length > 0) {
    console.error(
      `Host precache manifest incomplete for default-boot ${bootPage}: missing ${graph.missingUrls.join(", ")}`,
    );
    process.exit(1);
  }
}
if (computedHostBytes !== hostPrecache.totalBytes) {
  console.error(`Host precache totalBytes mismatch: manifest=${hostPrecache.totalBytes}, sum=${computedHostBytes}`);
  process.exit(1);
}
jsonReport.checks.hostPrecache = {
  version: hostPrecache.version,
  files: hostPrecache.files.length,
  totalBytes: hostPrecache.totalBytes,
  ok: true,
};
logLine(
  `${"host precache".padEnd(16)} ${String(hostPrecache.files.length).padStart(8)} files  [OK] (v=${hostPrecache.version}, ${(hostPrecache.totalBytes / (1024 * 1024)).toFixed(1)} MiB)`,
);
if (jsonOutput) {
  console.log(JSON.stringify(jsonReport, null, 2));
}
