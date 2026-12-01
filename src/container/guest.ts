import type { ContainerRuntime } from "./runtime.ts";

// Each page runs its own guest, so its guest URLs carry a session id:
// guest/<session>/<port>/<path>. The service worker (isolation.js, with
// guest-proxy.js) asks every open page and only
// the page with that session answers, so two pages never serve each other's
// ports.
const session = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const appBase = location.href.replace(/[^/]*$/, "");

/** The URL of `path` on the guest's server at `port`, through the service worker. */
export function guestUrl(port: number, path = "/"): string {
  return new URL(`guest/${session}/${port}/${path.replace(/^\/+/, "")}`, appBase).href;
}

/** The path in `url` after this page's guest prefix for `port`, if it is one of ours. */
export function guestPath(port: number, url: string): string | undefined {
  const prefix = new URL(guestUrl(port)).pathname;
  const { pathname, search } = new URL(url);
  return pathname.startsWith(prefix) ? `/${pathname.slice(prefix.length)}${search}` : undefined;
}

/**
 * Answers the service worker's requests for this page's guest servers and registers
 * the worker. Resolves to false when the browser has no usable service worker.
 */
export async function serveGuest(runtime: () => ContainerRuntime | Promise<ContainerRuntime> | undefined): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  navigator.serviceWorker.addEventListener("message", async (event) => {
    const request = event.data;
    if (request?.type !== "guest-fetch") return;
    const reply = event.ports[0];
    if (request.session !== session) {
      reply.postMessage({ notMine: true });
      return;
    }
    reply.postMessage({ mine: true });
    try {
      const guest = await runtime();
      if (!guest) throw new Error("The container runtime has not started yet.");
      const response = await guest.fetchGuest(request.port, request.path, {
        method: request.method,
        headers: [...request.headers, ["accept-encoding", "identity"]],
        body: request.body,
      });
      const body = await response.arrayBuffer();
      reply.postMessage({ status: response.status, statusText: response.statusText, headers: [...response.headers], body }, [body]);
    } catch (error) {
      reply.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
  });
  navigator.serviceWorker.startMessages();
  try {
    await navigator.serviceWorker.register(new URL("isolation.js", appBase), { scope: "./" });
    return true;
  } catch {
    return false;
  }
}
