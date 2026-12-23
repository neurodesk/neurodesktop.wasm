import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const eduDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(eduDir, "..");
const distDir = join(eduDir, "dist");
const swSource = readFileSync(join(eduDir, "public", "neurodesk-sw.js"), "utf8");

function loadSw({ source = swSource, scope = "https://neurodesk.org/edu/", clients = {}, clientsGetImpl, fetchImpl }) {
  const listeners = new Map();
  const selfObj = {
    registration: { scope },
    skipWaiting: () => Promise.resolve(),
    clients: {
      claim: () => Promise.resolve(),
      get: clientsGetImpl ?? (async (id) => clients[id]),
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
  };
  const context = vm.createContext({
    self: selfObj,
    URL,
    Headers,
    Response,
    fetch: fetchImpl,
    Set,
    Array,
    Promise,
    Object,
    Error,
    decodeURI,
  });
  vm.runInContext(source, context);
  return {
    dispatchFetch(request, clientId = "") {
      let responded;
      const event = {
        request,
        clientId,
        respondWith(promise) {
          responded = promise;
        },
      };
      listeners.get("fetch")(event);
      return responded;
    },
  };
}

test("neurodesk-sw uses inlined routes without fetching pages.json and scopes embedded isolation", async () => {
  const inlined = swSource.replace(
    "/*__NEURODESK_ROUTES__*/ null",
    JSON.stringify(["examples/workflows/pybids/"])
  );
  let pagesJsonFetches = 0;
  const sw = loadSw({
    source: inlined,
    clients: {
      interactiveClient: { url: "https://neurodesk.org/edu/examples/workflows/pybids/" },
      ordinaryClient: { url: "https://neurodesk.org/edu/examples/structural-imaging/brain-extraction/" },
    },
    fetchImpl: async (req) => {
      const href = typeof req === "string" ? req : req.url ?? String(req);
      if (href.endsWith("pages.json")) pagesJsonFetches++;
      return new Response("ok", { status: 200 });
    },
  });

  // Top-level navigation to interactive page gets COOP/COEP without fetching pages.json.
  const navInteractive = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/examples/workflows/pybids/",
    mode: "navigate",
    destination: "document",
    cache: "default",
  });
  assert.equal(navInteractive.headers.get("Cross-Origin-Opener-Policy"), "same-origin");
  assert.equal(navInteractive.headers.get("Cross-Origin-Embedder-Policy"), "credentialless");
  assert.equal(pagesJsonFetches, 0);

  // Top-level navigation to non-interactive page is untouched.
  const navOrdinary = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/",
    mode: "navigate",
    destination: "document",
    cache: "default",
  });
  assert.equal(navOrdinary.headers.get("Cross-Origin-Embedder-Policy"), null);

  // Malformed percent-encoding does not throw URIError.
  const navMalformed = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/%E0%A4%A/",
    mode: "navigate",
    destination: "document",
    cache: "default",
  });
  assert.equal(navMalformed.headers.get("Cross-Origin-Embedder-Policy"), null);

  // Sandboxed widget iframe navigation (browsers send empty clientId!) IS isolated so it works under COEP.
  const widgetFrame = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/_static/widgets/abc123.html",
    mode: "navigate",
    destination: "iframe",
    cache: "default",
  });
  assert.equal(widgetFrame.headers.get("Cross-Origin-Embedder-Policy"), "credentialless");

  // Unrelated same-origin iframe navigation with empty clientId is NOT isolated.
  const otherFrame = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/other-embed.html",
    mode: "navigate",
    destination: "iframe",
    cache: "default",
  });
  assert.equal(otherFrame.headers.get("Cross-Origin-Embedder-Policy"), null);

  // Worker spawned by an ordinary page outside _static/neurodesk/ is NOT isolated.
  const ordinaryWorker = await sw.dispatchFetch(
    {
      url: "https://neurodesk.org/edu/other-worker.js",
      mode: "same-origin",
      destination: "worker",
      cache: "default",
    },
    "ordinaryClient"
  );
  assert.equal(ordinaryWorker.headers.get("Cross-Origin-Embedder-Policy"), null);

  // Runtime worker asset under _static/neurodesk/ IS isolated even without clientId.
  const runtimeWorker = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/_static/neurodesk/assets/niimath.worker.js",
    mode: "same-origin",
    destination: "worker",
    cache: "default",
  });
  assert.equal(runtimeWorker.headers.get("Cross-Origin-Embedder-Policy"), "credentialless");
});

test("neurodesk-sw falls back safely when clients.get rejects", async () => {
  const inlined = swSource.replace(
    "/*__NEURODESK_ROUTES__*/ null",
    JSON.stringify(["examples/workflows/pybids/"])
  );
  const sw = loadSw({
    source: inlined,
    clientsGetImpl: async () => {
      throw new Error("clients.get failed");
    },
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });

  const workerResp = await sw.dispatchFetch(
    {
      url: "https://neurodesk.org/edu/other-worker.js",
      mode: "same-origin",
      destination: "worker",
      cache: "default",
    },
    "broken-client-id"
  );
  assert.equal(workerResp.status, 200);
  assert.equal(workerResp.headers.get("Cross-Origin-Embedder-Policy"), null);
});

test("neurodesk-sw fallback recovers after a transient pages.json fetch failure", async () => {
  let attempt = 0;
  const sw = loadSw({
    fetchImpl: async (req) => {
      const href = typeof req === "string" ? req : req.url ?? String(req);
      if (href.endsWith("pages.json")) {
        attempt++;
        if (attempt === 1) throw new Error("network down");
        return new Response(JSON.stringify({ pages: { "examples/workflows/pybids/": {} } }), { status: 200 });
      }
      return new Response("ok", { status: 200 });
    },
  });

  const first = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/examples/workflows/pybids/",
    mode: "navigate",
    destination: "document",
    cache: "default",
  });
  assert.equal(first.headers.get("Cross-Origin-Embedder-Policy"), null);

  const second = await sw.dispatchFetch({
    url: "https://neurodesk.org/edu/examples/workflows/pybids/",
    mode: "navigate",
    destination: "document",
    cache: "default",
  });
  assert.equal(second.headers.get("Cross-Origin-Embedder-Policy"), "credentialless");
  assert.equal(attempt, 2);
});

test("session.ts guards kernel/hostBuild races and kernel.ts fails explicitly on unmatched python globs", () => {
  const sessionSrc = readFileSync(join(eduDir, "src", "session.ts"), "utf8");
  assert.match(sessionSrc, /let hostBuild:\s*\{\s*host:\s*string;\s*promise:\s*Promise<string>\s*\}\s*\|\s*undefined/);
  assert.match(sessionSrc, /if\s*\(hostBuild\?\.host\s*!==\s*host\)/);
  assert.match(sessionSrc, /export function restartKernel[\s\S]*hostBuild\s*=\s*undefined/);
  assert.match(sessionSrc, /const startRoute = route\(\)/);
  assert.match(sessionSrc, /settings\(startRoute\)/);
  assert.match(sessionSrc, /getHostBuild\(startRoute\)/);
  assert.match(sessionSrc, /if\s*\(state === "dead" && kernel === pending\)\s*kernel = undefined/);

  const kernelSrc = readFileSync(join(repoRoot, "src", "container", "kernel.ts"), "utf8");
  assert.match(kernelSrc, /No Python interpreter matched:/);

  const kernelPy = readFileSync(join(repoRoot, "src", "container", "kernel.py"), "utf8");
  assert.match(kernelPy, /def _seed_matplotlib_cache\(\):/);
  assert.match(kernelPy, /\/opt\/matplotlib-cache/);
  assert.match(kernelPy, /def enable_gui\(self, gui=None\):/);
  assert.match(kernelPy, /def enable_matplotlib\(self, gui=None\):/);
  assert.match(kernelPy, /def ask_exit\(self\):/);

  const modulesSrc = readFileSync(join(eduDir, "src", "modules.ts"), "utf8");
  assert.match(modulesSrc, /mount --bind "\$host\/tmp" "\$dest\/tmp"/);

  const preludePy = readFileSync(join(eduDir, "src", "prelude.py"), "utf8");
  assert.match(preludePy, /FSLOUTPUTTYPE.*NIFTI_GZ/);
});

test("built edu/dist bundles local WASM, license notices, [hidden] CSS, and SW placeholder", () => {
  assert.ok(existsSync(join(distDir, "edu.js")), "run npm run build before npm test");
  assert.ok(existsSync(join(distDir, "thebe-lite.min.js")));
  assert.ok(existsSync(join(distDir, "page.js")));
  assert.ok(existsSync(join(distDir, "neurodesk-sw.js")));
  assert.ok(existsSync(join(distDir, "licenses", "THIRD_PARTY_LICENSES.md")));
  assert.ok(existsSync(join(distDir, "licenses", "LICENSE")));
  assert.ok(existsSync(join(distDir, "licenses", "unkernel", "LICENSE")));
  assert.ok(existsSync(join(distDir, "licenses", "unkernel", "THIRD-PARTY.md")));

  const pageJs = readFileSync(join(distDir, "page.js"), "utf8");
  assert.match(pageJs, /\.nd-workspace-button\[hidden\]/);
  assert.match(pageJs, /credentialless/);

  const builtSw = readFileSync(join(distDir, "neurodesk-sw.js"), "utf8");
  assert.ok(builtSw.includes("/*__NEURODESK_ROUTES__*/ null"));

  const eduJs = readFileSync(join(distDir, "edu.js"), "utf8");
  assert.doesNotMatch(eduJs, /jsdelivr\.net/);
});
