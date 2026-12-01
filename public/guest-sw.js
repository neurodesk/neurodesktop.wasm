// Serves web servers running inside the in-browser Linux guest.
//
// A request for <scope>guest/<port>/<path> is handed to the Neurodesk page,
// which forwards it to 127.0.0.1:<port> in the guest (vm.fetch) and sends
// the response back. Pages loaded that way often use root-relative URLs
// such as /assets/app.js, so their other same-origin requests go to the
// same port.

const PREFIX = new URL("guest/", self.registration.scope).pathname;
const GUEST = /^(\d{1,5})(\/.*)?$/;
const DROP = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function guestTarget(url) {
  if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return undefined;
  const match = GUEST.exec(url.pathname.slice(PREFIX.length));
  return match ? { port: Number(match[1]), path: (match[2] || "/") + url.search } : undefined;
}

async function app() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.find((client) => !guestTarget(new URL(client.url)) && new URL(client.url).pathname.startsWith(new URL(self.registration.scope).pathname));
}

async function forward(request, port, path) {
  const page = await app();
  if (!page) return new Response("Open the Neurodesk page to reach servers in its containers.", { status: 503 });
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  const headers = [...request.headers].filter(([name]) => name !== "accept-encoding");
  const channel = new MessageChannel();
  const reply = new Promise((resolve) => { channel.port1.onmessage = (event) => resolve(event.data); });
  page.postMessage({ type: "guest-fetch", port, path, method: request.method, headers, body }, [channel.port2, ...(body ? [body] : [])]);
  const result = await reply;
  if (result.error) {
    return new Response(`Nothing answered on port ${port} in the container.\n\n${result.error}`, {
      status: 502, headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return new Response(result.status === 204 || result.status === 304 ? null : result.body, {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers.filter(([name]) => !DROP.has(name.toLowerCase())),
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const direct = guestTarget(url);
  if (direct) {
    event.respondWith(forward(event.request, direct.port, direct.path));
    return;
  }
  if (url.origin !== self.location.origin || !event.clientId) return;
  // A root-relative request from a guest page goes to that page's server.
  event.respondWith((async () => {
    const client = await self.clients.get(event.clientId);
    const from = client && guestTarget(new URL(client.url));
    return from ? forward(event.request, from.port, url.pathname + url.search) : fetch(event.request);
  })());
});
