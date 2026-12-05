// Serves web servers running inside the in-browser Linux guest. Imported by
// isolation.js, the site's single service worker.
//
// A request for <scope>guest/<session>/<port>/<path> is offered to every open
// Neurodesk page. The page whose guest has that session id forwards it to
// 127.0.0.1:<port> in its guest (vm.fetch) and sends the response back. Pages
// loaded that way often use root-relative URLs such as /assets/app.js, so a
// same-origin request whose referrer is a guest page goes to that page's port.
// Every decision is made synchronously from the URL and referrer, so requests
// this file does not claim reach the worker's other listeners untouched.

const GUEST_PREFIX = new URL("guest/", self.registration.scope).pathname;
const GUEST_PATH = /^([0-9a-f]{12})\/(\d{1,5})(\/.*)?$/;
const HOP_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "service-worker-allowed",
]);

function guestTarget(url) {
  if (url.origin !== self.location.origin || !url.pathname.startsWith(GUEST_PREFIX)) return undefined;
  const match = GUEST_PATH.exec(url.pathname.slice(GUEST_PREFIX.length));
  return match ? { session: match[1], port: Number(match[2]), path: (match[3] || "/") + url.search } : undefined;
}

function isolatedGuest(response, request) {
  if (request.mode !== "navigate" && request.destination !== "worker" && request.destination !== "sharedworker") return response;
  // A guest page inside an isolated parent must be isolated too.
  // Note: browsers do not route subresource requests from opaque ("null") sandbox
  // origins through a Service Worker, so on single-origin static hosting guest pages
  // must stay on the app origin to load scripts, modules, and API calls via guest-proxy.js.
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function guestPages() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const scope = new URL(self.registration.scope).pathname;
  return windows.filter((client) => client.frameType === "top-level" && !guestTarget(new URL(client.url)) && new URL(client.url).pathname.startsWith(scope));
}

// Asks each page in turn. A page with guests answers at once, "mine" or
// "notMine", and the owner then sends the response. Other pages never answer.
async function askGuestPages(message, body) {
  for (const page of await guestPages()) {
    const channel = new MessageChannel();
    const replies = [];
    let wake;
    channel.port1.onmessage = (event) => { replies.push(event.data); wake?.(); };
    const next = (ms) => new Promise((resolve) => {
      if (replies.length) return resolve(replies.shift());
      const timer = ms && setTimeout(() => resolve(undefined), ms);
      wake = () => { clearTimeout(timer); wake = undefined; resolve(replies.shift()); };
    });
    const payload = body ? body.slice(0) : undefined;
    page.postMessage({ ...message, body: payload }, [channel.port2, ...(payload ? [payload] : [])]);
    const first = await next(1000);
    if (first?.mine) return next(0);
  }
  return { error: "The page that started this container is closed. Open it again from that page." };
}

async function forwardToGuest(request, target, path) {
  const { session, port } = target;
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  const headers = [...request.headers].filter(([name]) => name !== "accept-encoding");
  const result = await askGuestPages({ type: "guest-fetch", session, port, path, method: request.method, headers }, body);
  if (result.error) {
    return new Response(`Nothing answered on port ${port} in the container.\n\n${result.error}`, {
      status: 502, headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const response = new Response(result.status === 204 || result.status === 304 ? null : result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers.filter(([name]) => !HOP_HEADERS.has(name.toLowerCase())),
  });
  return isolatedGuest(response, request);
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  let target = guestTarget(url);
  let path = target?.path;
  if (!target && url.origin === self.location.origin && event.request.referrer) {
    // A root-relative request from a guest page goes to that page's server.
    target = guestTarget(new URL(event.request.referrer));
    path = url.pathname + url.search;
  }
  if (!target) return;
  event.respondWith(forwardToGuest(event.request, target, path));
  // The worker's isolation listener must not answer this request as well.
  event.stopImmediatePropagation();
});
