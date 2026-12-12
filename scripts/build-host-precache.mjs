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
// Direct boot-chunk dynamic import() inside shell entrypoints
const DYNAMIC_IMPORT_RE =
  /import\(\s*["'`](\.\.?\/[^"'`]+\.(?:js|mjs|css|wasm))["'`]\s*\)/g;
const NEW_URL_ASSET_RE =
  /new\s+URL\(\s*["'`](\.\.?\/[^"'`]+\.(?:js|mjs|css|wasm|wasm\.gz|svg|png))["'`]\s*,\s*import\.meta\.url\s*\)/g;
const MAX_SINGLE_ASSET_BYTES = 2 * 1024 * 1024; // Exclude multi-MB lazy runtime/monaco chunks from lightweight host shell precache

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
 * and every transitive Vite JS/CSS/WASM asset reachable from those 4 shells.
 */
export function buildHostPrecacheManifest(distDir) {
  const included = new Set();
  const queue = [];

  const enqueue = (rel, { allowDynamic = false } = {}) => {
    if (!rel) return;
    // Never pull `jupyter/` (covered by `/jupyter/precache-manifest.json`) or `images/` (multi-hundred-MB rootfs)
    if (rel.startsWith("jupyter/") || rel.startsWith("images/")) return;
    if (rel.includes("workbench-main")) return;
    const abs = resolve(distDir, rel);
    if (!existsSync(abs)) return;
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_SINGLE_ASSET_BYTES) return;
    if (included.has(rel)) return;
    included.add(rel);
    queue.push({ rel, allowDynamic });
  };

  for (const html of REQUIRED_HOST_BOOT_FILES) {
    enqueue(html, { allowDynamic: true });
  }
  const brandDir = resolve(distDir, "brand");
  if (existsSync(brandDir)) {
    for (const name of readdirSync(brandDir)) {
      if (/\.(?:svg|png)$/i.test(name)) enqueue(`brand/${name}`);
    }
  }

  while (queue.length > 0) {
    const { rel, allowDynamic } = queue.shift();
    const abs = resolve(distDir, rel);
    if (rel.endsWith(".html")) {
      const html = readFileSync(abs, "utf8");
      for (const m of html.matchAll(HTML_ASSET_RE)) {
        const next = normalizeRelAsset(rel, m[1]);
        if (next && (next.startsWith("assets/") || next.startsWith("brand/"))) {
          enqueue(next, { allowDynamic: true });
        }
      }
    } else if (rel.endsWith(".js") || rel.endsWith(".mjs")) {
      const code = readFileSync(abs, "utf8");
      for (const spec of extractStaticRelativeImports(code)) {
        const next = normalizeRelAsset(rel, spec);
        if (next && next.startsWith("assets/")) enqueue(next, { allowDynamic: false });
      }
      if (allowDynamic) {
        // Follow direct boot-chunk dynamic imports from the 4 shell entry JS files
        // (`containers-boot`, `desktop-boot`, `host-main`, etc.) without pulling all lazy tools.
        for (const m of code.matchAll(DYNAMIC_IMPORT_RE)) {
          const next = normalizeRelAsset(rel, m[1]);
          if (next && next.startsWith("assets/")) enqueue(next, { allowDynamic: false });
        }
      }
      for (const m of code.matchAll(NEW_URL_ASSET_RE)) {
        const next = normalizeRelAsset(rel, m[1]);
        if (next && (next.startsWith("assets/") || next.startsWith("brand/"))) enqueue(next, { allowDynamic: false });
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
