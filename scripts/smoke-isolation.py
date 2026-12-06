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

            print(
                f"PASS: subpath isolation verified ({shell_state['pathname']} navs={len(nav_urls)}, "
                f"hash preserved through reload, shell+iframe crossOriginIsolated=True)"
            )
            browser.close()
    finally:
        server.shutdown()
        server.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
