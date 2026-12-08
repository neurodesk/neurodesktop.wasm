// Hosted alongside isolation.js. The image stays available to any client
// that has no controller, loses its service worker, or cannot read the bundle.
const disks = new Map();
self.addEventListener("message", event => {
  const m = event.data, port = event.ports[0];
  if (m?.type !== "desktop-stream" || !port) return;
  const base = new URL("images/", self.registration.scope);
  if ((m.version !== 1 && m.version !== 2) || !/^[0-9a-f]{64}$/.test(m.imageId) || !/^desktop-[0-9a-f]{64}\.boot$/.test(m.pack) ||
      !/^[a-f0-9-]{36}$/.test(m.session) || m.blockSize !== 16384 ||
      !Number.isSafeInteger(m.size) || m.size <= 0 || !Number.isSafeInteger(m.bytes) ||
      m.bytes <= 0 || m.bytes > Math.min(m.size, 256 * 1024 * 1024) || !Array.isArray(m.blocks)) return;
  const url = new URL(m.version === 2 ? `neurodesktop-${m.imageId}.erofs` : "neurodesktop.erofs?image=" + m.imageId, base);
  const stream = new URL(url);
  stream.searchParams.set("desktop", m.session);
  const key = stream.href;
  const offsets = new Map();
  let size = 0;
  for (const id of m.blocks) {
    if (!Number.isSafeInteger(id) || id < 0 || id * m.blockSize >= m.size || offsets.has(id)) return;
    offsets.set(id, size);
    size += Math.min(m.blockSize, m.size - id * m.blockSize);
  }
  if (size !== m.bytes) return;
  const data = new Uint8Array(size);
  let received = 0, failed = false, headers;
  const waiters = new Set();
  const wake = () => { for (const fn of waiters) fn(); waiters.clear(); };
  const abort = new AbortController();
  port.onmessage = () => { disks.delete(key); abort.abort(); port.close(); };
  disks.set(key, async request => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range") || "");
    const forward = () => fetch(new Request(url, request));
    if (!range || failed) return forward();
    const start = Number(range[1]), end = Math.min(m.size - 1, Number(range[2]));
    // Forward the SDK's opening probe to retain the origin's size and
    // validator on every synthesized response and any subsequent cold read.
    if (!headers || end < start) {
      const result = await forward();
      if (start === 0 && result.status === 206 && result.headers.get("Content-Range") === `bytes ${start}-${end}/${m.size}`) {
        const head = await result.clone().arrayBuffer();
        if (head.byteLength >= 328 && new TextDecoder().decode(new Uint8Array(head, 256, 72)) === "NDIMG1:" + m.imageId + "\n") {
          headers = new Headers(result.headers);
        } else {
          failed = true; abort.abort(); wake(); disks.delete(key);
          port.postMessage({ fallback: true });
        }
      }
      return result;
    }
    const parts = [], gaps = [];
    let needed = 0, missing = 0;
    for (let pos = start; pos <= end;) {
      const id = Math.floor(pos / m.blockSize), offset = offsets.get(id);
      const length = Math.min(end - pos + 1, m.blockSize - pos % m.blockSize);
      if (offset === undefined) {
        missing += length;
        const previous = gaps.at(-1);
        if (previous && previous.end === pos - 1) previous.end += length;
        else {
          const gap = { start: pos, end: pos + length - 1, index: parts.length };
          gaps.push(gap);
          parts.push(null);
        }
      } else {
        const from = offset + pos % m.blockSize;
        parts.push(data.subarray(from, from + length));
        needed = Math.max(needed, from + length);
      }
      pos += length;
    }
    // Keep a predominantly cold or heavily fragmented read in one request.
    if (missing > (end - start + 1) / 2 || gaps.length > 2) return forward();
    const coldReads = gaps.map(async gap => {
      const h = new Headers(request.headers);
      h.set("Range", `bytes=${gap.start}-${gap.end}`);
      const response = await fetch(url, { headers: h, signal: request.signal });
      if (response.status !== 206 ||
          response.headers.get("Content-Range") !== `bytes ${gap.start}-${gap.end}/${m.size}` ||
          response.headers.get("ETag") !== headers.get("ETag")) {
        await response.body?.cancel();
        throw Error("Desktop range changed");
      }
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== gap.end - gap.start + 1) throw Error("Incomplete desktop range");
      parts[gap.index] = bytes;
    });
    try { await Promise.all(coldReads); }
    catch { return forward(); }
    while (!failed && received < needed) await new Promise(resolve => waiters.add(resolve));
    if (failed) return forward();
    const h = new Headers(headers);
    h.delete("Content-Encoding");
    h.set("Content-Range", `bytes ${start}-${end}/${m.size}`);
    h.set("Content-Length", String(end - start + 1));
    return new Response(new Blob(parts), { status: 206, headers: h });
  });
  port.postMessage({ ready: true, version: m.version });
  event.waitUntil((async () => {
    try {
      const pack = new URL(m.pack, base);
      // Large HTTP responses are not retained by every mobile browser.
      const cache = await self.caches?.open("neurodesk-boot:" + self.registration.scope).catch(() => undefined);
      const cached = await cache?.match(pack).catch(() => undefined);
      const response = cached ?? await fetch(pack, { cache: "force-cache", signal: abort.signal });
      if (!response.ok || !response.body) throw Error("Desktop bundle unavailable");
      const reader = response.body.getReader();
      let last = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        data.set(value, received);
        received += value.length;
        wake();
        if (performance.now() - last >= 100) {
          port.postMessage({ loaded: received }); last = performance.now();
        }
      }
      if (received !== size) throw Error("Incomplete desktop bundle");
      port.postMessage({ loaded: received });
      if (cache && !cached) {
        // Give storage a bounded view each pull, avoiding a second bundle-sized copy.
        let pos = 0;
        const body = new ReadableStream({ pull(controller) {
          if (pos === size) { controller.close(); return; }
          const next = Math.min(pos + 262144, size);
          controller.enqueue(data.subarray(pos, next));
          pos = next;
        } });
        try {
          await cache.put(pack, new Response(body));
          for (const old of await cache.keys()) if (old.url !== pack.href) await cache.delete(old);
        } catch { /* Quota or private browsing can disable durable caching. */ }
      }
    } catch {
      failed = true;
      port.postMessage({ fallback: true });
      disks.delete(key);
    } finally { wake(); }
  })());
});
self.addEventListener("fetch", event => {
  const serve = disks.get(event.request.url);
  if (serve && event.request.method === "GET") event.respondWith(serve(event.request));
});
