import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { posix as pathPosix, resolve } from "node:path";
import { extractStaticRelativeImports } from "./bundle-static-imports.mjs";

const REQUIRED_HOST_BOOT_FILES = [
  "index.html",
  "containers.html",
  "niivue.html",
  "jupyter.html",
];

const HTML_ASSET_RE =
  /<(?:script\b[^>]*\bsrc|link\b[^>]*\bhref)\s*=\s*["']([^"']+)["']/gi;
// Direct boot-chunk dynamic import() inside shell entrypoints and startup boot chunks
const DYNAMIC_IMPORT_RE =
  /\bimport\s*\(\s*["'`](\.\.?\/[^"'`]+\.(?:js|mjs|css|wasm))["'`]\s*\)/g;
// Match both `./foo.wasm` and bare relative `foo.wasm` / `unkernel.wasm-<hash>.gz`
const NEW_URL_ASSET_RE =
  /\bnew\s+URL\s*\(\s*["'`]([^"'`]+(?:\.(?:js|mjs|css|wasm|svg|png)|\.wasm-[A-Za-z0-9_-]+\.gz)(?:[?#][^"'`]*)?)["'`]\s*,\s*import\.meta\.url\s*\)/g;
const MAP_DEPS_RE = /__vite__mapDeps[\s\S]{0,120}?\[([^\]]+)\]/g;
const MAX_SINGLE_ASSET_BYTES = 20 * 1024 * 1024; // Include unkernel.wasm (~13 MiB) & sql-wasm (~673 KiB) while excluding workbench-main

function isBootWasmOwner(basename) {
  return (
    basename.startsWith("sql-wasm-") ||
    basename === "sql-wasm.js" ||
    basename.startsWith("boot-") ||
    basename === "boot.js" ||
    basename.startsWith("desktop-boot-") ||
    basename === "desktop-boot.js" ||
    basename.startsWith("runtime-boot-") ||
    basename === "runtime-boot.js"
  );
}

function requiredDynamicPrefixesForChunk(basename, isHtmlEntry) {
  if (isHtmlEntry) return ["*"];
  if (basename.startsWith("desktop-boot-") || basename === "desktop-boot.js") {
    return [
      "sql-wasm-browser-",
      "sql-wasm-",
      "workspace-usage-",
      "offline-readiness-",
      "workshop-link-dialog-",
      "session-bundle-",
      "session-dialog-",
      "hosted-bundle-ui-",
      "hosted-bundle-",
      "diagnostics-",
      "storage-summary-",
      "repository-",
    ];
  }
  if (basename.startsWith("containers-boot-") || basename === "containers-boot.js") {
    return [
      "runtime-boot-",
      "form-",
      "workspace-usage-",
      "offline-readiness-",
      "workshop-link-dialog-",
      "session-bundle-",
      "session-dialog-",
      "hosted-bundle-ui-",
      "hosted-bundle-",
      "diagnostics-",
      "storage-summary-",
      "repository-",
      "library-",
    ];
  }
  if (basename.startsWith("offline-readiness-") || basename === "offline-readiness.js") {
    return ["tutorials-data-", "library-"];
  }
  if (basename.startsWith("host-main-") || basename === "host-main.js") {
    return ["storage-bridge-", "hosted-bundle-ui-"];
  }
  if (basename.startsWith("storage-bridge-") || basename === "storage-bridge.js") {
    return [
      "diagnostics-",
      "workspace-usage-",
      "offline-readiness-",
      "brain-mask-",
      "volumetry-",
      "volume-math-",
    ];
  }
  return [];
}

function matchesPrefixList(relPath, prefixes) {
  if (prefixes.length === 0) return false;
  const base = pathPosix.basename(relPath);
  if (prefixes.includes("*")) {
    // Never pull loopback-only E2E hooks or VS Code workbench chunks into the host shell precache.
    return (
      !base.startsWith("e2e-hooks-") &&
      !base.startsWith("desktop-e2e-hooks-") &&
      !base.includes("workbench-main")
    );
  }
  return prefixes.some(
    (prefix) =>
      base.startsWith(prefix) ||
      (prefix.endsWith("-") && base === `${prefix.slice(0, -1)}.js`),
  );
}

function normalizeRelAsset(fromRel, ref) {
  if (!ref || ref.startsWith("http:") || ref.startsWith("https:") || ref.startsWith("data:") || ref.startsWith("/")) {
    return null;
  }
  const clean = ref.split(/[?#]/, 1)[0];
  if (!clean) return null;
  const dir = pathPosix.dirname(fromRel);
  const joined = pathPosix.normalize(dir === "." ? clean : pathPosix.join(dir, clean));
  if (!joined || joined.startsWith("..") || joined.startsWith("/")) return null;
  return joined;
}

/**
 * Generates `dist/app-precache-manifest.json` covering the core host app shells
 * (`index.html`, `containers.html`, `niivue.html`, `jupyter.html`), brand icons,
 * and every transitive startup JS/CSS/WASM asset required by `auditStartupAssetGraph`
 * so default Desktop, Containers, NiiVue, and JupyterLite launches boot offline.
 */
export function buildHostPrecacheManifest(distDir) {
  const included = new Set();
  const seenHtmlEntry = new Set();
  const queue = [];

  const enqueue = (rel, { isHtmlEntry = false } = {}) => {
    if (!rel) return;
    // Never pull `jupyter/` (covered by `/jupyter/precache-manifest.json`) or `images/` (multi-hundred-MB rootfs)
    if (rel.startsWith("jupyter/") || rel.startsWith("images/")) return;
    if (rel.includes("workbench-main")) return;
    const abs = resolve(distDir, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_SINGLE_ASSET_BYTES) return;
    if (included.has(rel)) {
      if (isHtmlEntry && !seenHtmlEntry.has(rel)) {
        seenHtmlEntry.add(rel);
        queue.push({ rel, isHtmlEntry: true });
      }
      return;
    }
    included.add(rel);
    if (isHtmlEntry) seenHtmlEntry.add(rel);
    queue.push({ rel, isHtmlEntry });
  };

  for (const html of REQUIRED_HOST_BOOT_FILES) {
    enqueue(html, { isHtmlEntry: true });
  }
  const brandDir = resolve(distDir, "brand");
  if (existsSync(brandDir)) {
    for (const name of readdirSync(brandDir)) {
      if (/\.(?:svg|png)$/i.test(name)) enqueue(`brand/${name}`);
    }
  }

  while (queue.length > 0) {
    const { rel, isHtmlEntry } = queue.shift();
    const abs = resolve(distDir, rel);
    if (rel.endsWith(".html")) {
      const html = readFileSync(abs, "utf8");
      for (const m of html.matchAll(HTML_ASSET_RE)) {
        const next = normalizeRelAsset(rel, m[1]);
        if (next && (next.startsWith("assets/") || next.startsWith("brand/"))) {
          enqueue(next, { isHtmlEntry: true });
        }
      }
    } else if (rel.endsWith(".js") || rel.endsWith(".mjs")) {
      const code = readFileSync(abs, "utf8");
      const base = pathPosix.basename(rel);
      for (const spec of extractStaticRelativeImports(code)) {
        const next = normalizeRelAsset(rel, spec);
        if (next && next.startsWith("assets/")) enqueue(next, { isHtmlEntry: false });
      }
      const dynPrefixes = requiredDynamicPrefixesForChunk(base, isHtmlEntry);
      if (dynPrefixes.length > 0) {
        for (const m of code.matchAll(DYNAMIC_IMPORT_RE)) {
          const next = normalizeRelAsset(rel, m[1]);
          if (next && next.startsWith("assets/") && matchesPrefixList(next, dynPrefixes)) {
            enqueue(next, { isHtmlEntry: false });
          }
        }
        for (const m of code.matchAll(MAP_DEPS_RE)) {
          for (const sm of m[1].matchAll(/["'`]([^"'`]+)["'`]/g)) {
            const rawRef = sm[1];
            const next = rawRef.startsWith("assets/")
              ? normalizeRelAsset("index.html", rawRef)
              : normalizeRelAsset(rel, rawRef);
            if (next && next.startsWith("assets/") && (next.endsWith(".css") || matchesPrefixList(next, dynPrefixes))) {
              enqueue(next, { isHtmlEntry: false });
            }
          }
        }
      }
      if (isBootWasmOwner(base)) {
        for (const m of code.matchAll(NEW_URL_ASSET_RE)) {
          const next = normalizeRelAsset(rel, m[1]);
          if (next && (next.startsWith("assets/") || next.startsWith("brand/"))) {
            enqueue(next, { isHtmlEntry: false });
          }
        }
      }
    }
  }

  const sortedPaths = [...included].sort();
  const files = [];
  const versionHash = createHash("sha256");
  let totalBytes = 0;
  for (const rel of sortedPaths) {
    const raw = readFileSync(resolve(distDir, rel));
    const sha256 = createHash("sha256").update(raw).digest("hex");
    files.push({ path: rel, bytes: raw.byteLength, sha256 });
    totalBytes += raw.byteLength;
    versionHash.update(`${rel}:${raw.byteLength}:${sha256}\n`);
  }

  const manifest = {
    schemaVersion: 1,
    version: versionHash.digest("hex").slice(0, 16),
    totalBytes,
    files,
  };
  writeFileSync(resolve(distDir, "app-precache-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const distDir = resolve(process.cwd(), process.argv[2] ?? "dist");
  const m = buildHostPrecacheManifest(distDir);
  console.log(`Built app-precache-manifest.json: ${m.files.length} files, ${(m.totalBytes / (1024 * 1024)).toFixed(2)} MiB (v=${m.version})`);
}
