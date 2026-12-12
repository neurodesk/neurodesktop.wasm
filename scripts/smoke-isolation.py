#!/usr/bin/env python3
"""
Verifies GitHub Pages subpath service-worker COOP/COEP isolation on real `dist/`.

Serves `dist/` under `/neurodesktop.wasm/` WITHOUT injecting COOP or COEP HTTP
headers from the server, so isolation MUST come purely from `public/isolation.js`
registering under `/neurodesktop.wasm/` and reloading once.

Asserts:
- Exactly one isolation reload occurs (no reload loop)
- URL hash (`#pipeline=...`) survives the reload intact
- `crossOriginIsolated === true` and `typeof SharedArrayBuffer === "function"` in
  both the `/neurodesktop.wasm/jupyter.html` shell and the nested
  `/neurodesktop.wasm/jupyter/lab/index.html` iframe.
"""
from __future__ import annotations

import functools
import http.server
import os
import pathlib
import socketserver
import sys
import threading
import urllib.parse

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"
PREFIX = "/neurodesktop.wasm"


class SubpathNoIsolationHandler(http.server.SimpleHTTPRequestHandler):
    """Serves `dist/` strictly under `/neurodesktop.wasm/` with ZERO COOP/COEP headers."""

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == f"{PREFIX}/assets/missing-fallback1234.js":
            body = b"<!doctype html><html><body>SPA 200 fallback</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if parsed.path == f"{PREFIX}/assets/worker-cachetest1234.js":
            body = b"self.onmessage = () => self.postMessage({ isolated: self.crossOriginIsolated, sab: typeof SharedArrayBuffer === 'function' });\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def translate_path(self, path: str) -> str:
        parsed = urllib.parse.urlsplit(path)
        clean = urllib.parse.unquote(parsed.path)
        if clean == PREFIX:
            clean = PREFIX + "/"
        if not clean.startswith(PREFIX + "/"):
            return str(DIST / "__nonexistent_404__")
        rel = clean[len(PREFIX) + 1 :]
        return super().translate_path("/" + rel)

    def log_message(self, format: str, *args) -> None:
        pass


class ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> int:
    if not (DIST / "jupyter.html").is_file() or not (DIST / "isolation.js").is_file():
        print(f"ERROR: {DIST} is missing built jupyter.html or isolation.js", file=sys.stderr)
        return 1

    handler = functools.partial(SubpathNoIsolationHandler, directory=str(DIST))
    server = ThreadedServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    target_hash = "#pipeline=eyJ0ZXN0IjoxfQ"
    url = f"http://127.0.0.1:{port}{PREFIX}/jupyter.html{target_hash}"
    nav_urls: list[str] = []
    doc_loads = 0

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context()
            page = context.new_page()

            def on_frame_nav(frame):
                if frame == page.main_frame:
                    nav_urls.append(frame.url)

            def on_request(req):
                nonlocal doc_loads
                if req.is_navigation_request() and req.frame == page.main_frame:
                    doc_loads += 1

            page.on("framenavigated", on_frame_nav)
            page.on("request", on_request)

            page.goto(url, wait_until="domcontentloaded", timeout=30_000)

            # Wait for isolation.js to take control, reload once, and achieve crossOriginIsolated.
            page.wait_for_function("() => window.crossOriginIsolated === true", timeout=20_000)

            # Give 1.5s to ensure no second reload loop happens.
            page.wait_for_timeout(1500)

            shell_state = page.evaluate(
                """async () => {
                    const reg = await navigator.serviceWorker.getRegistration();
                    return {
                        isolated: window.crossOriginIsolated,
                        hasSab: typeof SharedArrayBuffer === "function",
                        hash: window.location.hash,
                        pathname: window.location.pathname,
                        controllerUrl: navigator.serviceWorker.controller?.scriptURL ?? null,
                        scope: reg?.scope ?? null,
                    };
                }"""
            )
            assert shell_state["isolated"] is True, f"shell not isolated: {shell_state}"
            assert shell_state["hasSab"] is True, f"SharedArrayBuffer missing in shell: {shell_state}"
            assert doc_loads == 2, f"expected initial document load + 1 isolation reload (doc_loads=2), got {doc_loads}"
            assert len(nav_urls) >= 2 and nav_urls[1].endswith(target_hash), (
                f"hash lost across isolation reload: {nav_urls}"
            )
            assert shell_state["controllerUrl"] and shell_state["controllerUrl"].endswith(
                f"{PREFIX}/isolation.js"
            ), f"unexpected SW controller URL: {shell_state}"

            # Wait for nested JupyterLite Lab iframe to load and verify it is also crossOriginIsolated.
            iframe_locator = page.locator("iframe")
            iframe_locator.first.wait_for(state="attached", timeout=30_000)

            page.wait_for_function(
                """() => {
                    const f = document.querySelector("iframe");
                    if (!f || !f.contentWindow) return false;
                    try {
                        return f.contentWindow.location.pathname.includes("/jupyter/lab/") &&
                               f.contentWindow.crossOriginIsolated === true;
                    } catch {
                        return false;
                    }
                }""",
                timeout=30_000,
            )

            iframe_state = page.evaluate(
                """() => {
                    const f = document.querySelector("iframe");
                    return {
                        pathname: f.contentWindow.location.pathname,
                        isolated: f.contentWindow.crossOriginIsolated,
                        hasSab: typeof f.contentWindow.SharedArrayBuffer === "function",
                    };
                }"""
            )
            assert iframe_state["isolated"] is True, f"iframe not isolated: {iframe_state}"
            assert iframe_state["hasSab"] is True, f"SharedArrayBuffer missing in iframe: {iframe_state}"

            # Wave J4: Verify scope-relative hashed asset caching, worker COOP/COEP preservation on
            # cache hit, non-caching of HTML 200 fallbacks & navigations/jupyter-lite.json, and
            # preservation of unrelated Cache Storage buckets.
            sw_cache_check = page.evaluate(
                """async (prefix) => {
                    const keep = await caches.open("unrelated-keep-cache");
                    await keep.put(new Request(`${location.origin}${prefix}/sentinel`), new Response("ok"));

                    // 1. Fetch an HTML 200 fallback under assets/ — MUST NOT be cached!
                    const htmlRes = await fetch(`${location.origin}${prefix}/assets/missing-fallback1234.js`);
                    const htmlStatus = htmlRes.status;

                    // 2. Fetch a hashed worker script twice (miss -> cache, then cache hit inside Worker!)
                    const workerUrl = `${location.origin}${prefix}/assets/worker-cachetest1234.js`;
                    await fetch(workerUrl);
                    await new Promise((r) => setTimeout(r, 250));
                    const workerResult = await new Promise((resolve, reject) => {
                        const w = new Worker(workerUrl);
                        const t = setTimeout(() => { w.terminate(); reject(new Error("worker timeout")); }, 5000);
                        w.onmessage = (ev) => { clearTimeout(t); w.terminate(); resolve(ev.data); };
                        w.onerror = (err) => { clearTimeout(t); w.terminate(); reject(err); };
                        w.postMessage("ping");
                    });

                    const assetCache = await caches.open("neurodesk-vite-assets-v1");
                    const keys = (await assetCache.keys()).map((r) => new URL(r.url).pathname);
                    const hasKeep = await caches.has("unrelated-keep-cache");
                    await caches.delete("unrelated-keep-cache");
                    return { htmlStatus, workerResult, keys, hasKeep };
                }""",
                PREFIX,
            )
            assert sw_cache_check["htmlStatus"] == 200
            assert sw_cache_check["workerResult"] == {"isolated": True, "sab": True}, (
                f"Cached hashed worker lost COOP/COEP isolation: {sw_cache_check}"
            )
            keys = sw_cache_check["keys"]
            assert any(k.endswith("/assets/worker-cachetest1234.js") for k in keys), (
                f"Expected hashed worker asset in neurodesk-vite-assets-v1: {keys}"
            )
            assert not any("missing-fallback1234.js" in k for k in keys), (
                f"HTML 200 fallback MUST NOT be cached: {keys}"
            )
            assert not any(k.endswith(".html") or "jupyter-lite.json" in k for k in keys), (
                f"HTML / jupyter-lite.json MUST NOT be cached: {keys}"
            )
            assert sw_cache_check["hasKeep"] is True, "Unrelated cache must be preserved"

            # Wave AF: Verify true air-gapped offline JupyterLite reload under GitHub Pages subpath!
            # 1. Precache all JupyterLite shell assets via the real bridge + precache-manifest.json
            #    (verifying exact byte lengths + SHA-256 digests into a versioned generation cache).
            page.wait_for_function(
                "() => Boolean(window.__neurodesk && typeof window.__neurodesk.cacheJupyterShell === 'function')",
                timeout=30_000,
            )
            precache_res = page.evaluate("async () => await window.__neurodesk.cacheJupyterShell()")
            cached_files = precache_res["cachedFiles"]
            assert cached_files >= 600, f"Expected >= 600 precached JupyterLite files, got {precache_res}"
            app_shell_check = next(
                (c for c in precache_res["report"]["checks"] if c["id"] == "app-shell"),
                None,
            )
            assert app_shell_check and app_shell_check["status"] == "ready", (
                f"Expected app-shell READY after precache, got {app_shell_check}"
            )

            # 2. Clear Chromium's HTTP cache so nothing can survive outside CacheStorage,
            #    disconnect the browser context offline, and reload `/neurodesktop.wasm/jupyter.html`.
            offline_page_errors: list[str] = []
            page.on("pageerror", lambda exc: offline_page_errors.append(str(exc)))
            cdp = context.new_cdp_session(page)
            cdp.send("Network.clearBrowserCache")
            context.set_offline(True)

            page.reload(wait_until="domcontentloaded", timeout=30_000)
            page.wait_for_function("() => window.crossOriginIsolated === true", timeout=20_000)
            page.wait_for_function(
                """() => {
                    const f = document.querySelector("iframe");
                    if (!f || !f.contentWindow) return false;
                    try {
                        return f.contentWindow.location.pathname.includes("/jupyter/lab/") &&
                               f.contentWindow.crossOriginIsolated === true;
                    } catch {
                        return false;
                    }
                }""",
                timeout=30_000,
            )
            offline_lab = page.frame_locator("iframe").first
            offline_lab.locator("#main.jp-LabShell, .jp-LabShell").first.wait_for(
                state="visible",
                timeout=45_000,
            )
            assert not offline_page_errors, f"Unexpected pageerror(s) during offline JupyterLite reload: {offline_page_errors}"

            print(
                f"PASS: subpath isolation + hashed-asset SW cache + air-gapped offline JupyterLite reload verified "
                f"({shell_state['pathname']} navs={len(nav_urls)}, cached_assets={len(keys)}, "
                f"jupyter_precached={cached_files}, offline_lab_boot=True, offline_COI=True)"
            )
            browser.close()
    finally:
        server.shutdown()
        server.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
