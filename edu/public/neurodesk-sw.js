// NeurodeskEDU: cross-origin isolation for interactive pages.
//
// The browser Linux kernel shares WebAssembly memory between its CPU
// workers, which needs a cross-origin isolated page. GitHub Pages cannot
// send the headers, so this worker adds them to the interactive pages (and
// only the frames and workers they open). COEP "credentialless" keeps
// cross-origin images, fonts and scripts working without CORP headers.
// The runtime registers it only when a reader starts a kernel.

const scope = new URL(self.registration.scope);
const runtimePrefix = new URL("_static/neurodesk/", scope).pathname;
// Replaced at build time by build_book.py with a JSON array of interactive routes.
const INLINED_ROUTES = /*__NEURODESK_ROUTES__*/ null;
let interactive;

function routes() {
  if (Array.isArray(INLINED_ROUTES)) {
    return Promise.resolve(new Set(INLINED_ROUTES));
  }
  if (!interactive) {
    const pending = fetch(new URL("_static/neurodesk/pages.json", scope))
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((site) => new Set(Object.keys(site.pages ?? {})));
    interactive = pending;
    pending.catch(() => {
      if (interactive === pending) interactive = undefined;
    });
  }
  return interactive.catch(() => new Set());
}

function route(url) {
  let path;
  try {
    path = decodeURI(url.pathname);
  } catch {
    return undefined;
  }
  if (!path.startsWith(scope.pathname)) return undefined;
  path = path.slice(scope.pathname.length).replace(/index\.html$/, "");
  return path && !path.endsWith("/") ? `${path}/` : path;
}

function isRuntimeAsset(url) {
  let path;
  try {
    path = decodeURI(url.pathname);
  } catch {
    return false;
  }
  return path.startsWith(runtimePrefix);
}

function isolated(response) {
  if (response.type === "opaqueredirect" || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function shouldIsolateEmbedded(event, url) {
  if (isRuntimeAsset(url)) return true;
  if (!event.clientId) return false;
  const client = await self.clients.get(event.clientId);
  if (!client) return false;
  let clientUrl;
  try {
    clientUrl = new URL(client.url);
  } catch {
    return false;
  }
  if (clientUrl.origin !== scope.origin) return false;
  if (isRuntimeAsset(clientUrl)) return true;
  const pages = await routes();
  const clientRoute = route(clientUrl);
  return clientRoute !== undefined && pages.has(clientRoute);
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== scope.origin) return;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
  const embedded = request.destination === "iframe" || request.destination === "worker" || request.destination === "sharedworker";
  if (request.mode === "navigate" && !embedded) {
    event.respondWith(
      Promise.all([routes(), fetch(request)]).then(([pages, response]) => {
        const page = route(url);
        return page !== undefined && pages.has(page) ? isolated(response) : response;
      })
    );
  } else if (embedded) {
    event.respondWith(
      Promise.all([shouldIsolateEmbedded(event, url), fetch(request)]).then(([isolate, response]) =>
        isolate ? isolated(response) : response
      )
    );
  }
});
