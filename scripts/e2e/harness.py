"""Shared HTTP dist server, Playwright session harness, and workspace helpers for E2E smoke tests."""

from __future__ import annotations

import functools
import http.server
import math
import re
import socket
import threading
import time
import urllib.parse
import zlib
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from playwright.sync_api import Browser, BrowserContext, Frame, Page, Playwright, sync_playwright

from .fixtures import (
    make_zero_slope_nifti,
    make_zero_slope_nifti_gz_with_large_fname,
    make_zero_slope_nifti_pair,
)

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
DIST_DIR = REPO_ROOT / "dist"

_HTTP_5XX_RE = re.compile(r"\bstatus of 5\d\d\b", re.IGNORECASE)
# Exact configured Neurodesk CVMFS Stratum-1 mirror hostnames (kept in 1:1 parity with `src/repository.ts`).
_CVMFS_MIRROR_HOSTS = frozenset({
    "s1brisbane-cvmfs.openhtc.io",
    "s1perth-cvmfs.openhtc.io",
    "s1fnal-cvmfs.openhtc.io",
    "s1bnl-cvmfs.openhtc.io",
    "s1nikhef-cvmfs.openhtc.io",
    "s1ral-cvmfs.openhtc.io",
})
_CVMFS_REPO_PATH_PREFIX = "/cvmfs/neurodesk.ardc.edu.au/"


def is_benign_cvmfs_mirror_5xx(text: str, url: str) -> bool:
    """Returns True only for transient HTTP 5xx responses (e.g. Cloudflare 521) from one of
    the configured HTTPS CVMFS Stratum-1 mirror origins under `/cvmfs/neurodesk.ardc.edu.au/`
    when live-VM multi-mirror failover succeeds.
    Never suppresses loopback, non-mirror, non-repository-path, JS exception, or HTTP 4xx errors.
    """
    if not _HTTP_5XX_RE.search(text) or not url:
        return False
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.port is not None:
        return False
    host = (parsed.hostname or "").lower()
    return host in _CVMFS_MIRROR_HOSTS and parsed.path.startswith(_CVMFS_REPO_PATH_PREFIX)


class QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
    }

    def _smoke_fixture_bytes(self) -> tuple[bytes, str] | None:
        path_only = self.path.split("?", 1)[0]
        if path_only == "/__smoke_zero_slope.nii":
            return make_zero_slope_nifti(), "application/octet-stream"
        if path_only == "/__smoke_zero_slope_fname.nii.gz":
            return make_zero_slope_nifti_gz_with_large_fname(1_100_000), "application/gzip"
        if path_only in ("/__smoke_zero_pair.hdr", "/__smoke_zero_pair.img"):
            hdr_bytes, img_bytes = make_zero_slope_nifti_pair()
            return (hdr_bytes if path_only.endswith(".hdr") else img_bytes), "application/octet-stream"
        if path_only in ("/__smoke_zero_pair_gz.hdr", "/__smoke_zero_pair_501.hdr"):
            hdr_bytes, _ = make_zero_slope_nifti_pair()
            return hdr_bytes, "application/octet-stream"
        if path_only in ("/__smoke_zero_pair_gz.img.gz", "/__smoke_zero_pair_501.img.gz"):
            _, img_bytes = make_zero_slope_nifti_pair()
            compressor = zlib.compressobj(level=6, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS)
            return compressor.compress(img_bytes) + compressor.flush(), "application/gzip"
        return None

    def do_HEAD(self) -> None:
        if self.path.split("?", 1)[0] == "/__smoke_zero_pair_501.img":
            self.send_response(501)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        hit = self._smoke_fixture_bytes()
        if hit is not None:
            payload, ctype = hit
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            return
        super().do_HEAD()

    def do_GET(self) -> None:
        hit = self._smoke_fixture_bytes()
        if hit is not None:
            payload, ctype = hit
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        super().do_GET()

    def end_headers(self) -> None:
        # Match cross-origin isolation headers so SharedArrayBuffer works immediately
        # without requiring a service-worker reload loop.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, format: str, *args: object) -> None:
        pass


def start_dist_server() -> tuple[http.server.ThreadingHTTPServer, str]:
    if not (DIST_DIR / "jupyter.html").exists():
        raise RuntimeError(
            f"dist/jupyter.html not found at {DIST_DIR}. Run `npm run build:jupyter && npx vite build` first."
        )
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    handler = functools.partial(QuietStaticHandler, directory=str(DIST_DIR))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/jupyter.html"


def assert_close(actual: float, expected: float, tol: float, label: str) -> None:
    if not (math.isfinite(actual) and abs(actual - expected) <= tol):
        raise AssertionError(f"{label}: expected {expected} (±{tol}), got {actual}")


def wait_for_jupyter_frame(page: Page, timeout_s: float = 60.0) -> Frame:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        for frame in page.frames:
            if "/jupyter/lab/" in frame.url:
                try:
                    ready = frame.evaluate(
                        "() => Boolean(document.querySelector('#main') && document.querySelector('.jp-FileBrowser'))"
                    )
                    if ready:
                        return frame
                except Exception:
                    pass
        page.wait_for_timeout(250)
    raise TimeoutError("Timed out waiting for JupyterLab iframe to load.")


def wait_for_niivue_frames(page: Page, expected_count: int, timeout_s: float = 30.0) -> list[Frame]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        ready_frames: list[Frame] = []
        for frame in page.frames:
            if "niivue.html" in frame.url:
                try:
                    is_ready = frame.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)")
                    if is_ready:
                        ready_frames.append(frame)
                except Exception:
                    pass
        if len(ready_frames) >= expected_count:
            return ready_frames
        page.wait_for_timeout(250)
    raise TimeoutError(f"Timed out waiting for {expected_count} ready NiiVue frame(s).")


def wait_for_new_niivue_frame(
    page: Page,
    existing_frame_ids: set[int] | list[int],
    timeout_s: float = 30.0,
) -> Frame:
    existing = set(existing_frame_ids)
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        for frame in page.frames:
            if id(frame) in existing or "niivue.html" not in frame.url:
                continue
            try:
                if frame.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)"):
                    return frame
            except Exception:
                pass
        page.wait_for_timeout(250)
    raise TimeoutError("Timed out waiting for a newly opened ready NiiVue frame.")


def write_workspace_bytes(page: Page, rel_path: str, payload: bytes) -> None:
    page.evaluate(
        """async ([path, arr]) => {
          const parts = path.split('/').slice(0, -1);
          let cur = '';
          for (const part of parts) {
            cur = cur ? `${cur}/${part}` : part;
            try { await window.__neurodesk.stat(cur); } catch { await window.__neurodesk.mkdir(cur); }
          }
          await window.__neurodesk.write(path, new Uint8Array(arr));
        }""",
        [rel_path, list(payload)],
    )


def write_workspace_text(page: Page, rel_path: str, text: str) -> None:
    write_workspace_bytes(page, rel_path, text.encode("utf-8"))


def ensure_workspace_bytes(page: Page, rel_path: str, builder: Callable[[], bytes]) -> None:
    """Writes `rel_path` only if it does not already exist in `/data`, enabling standalone `-k` test runs."""
    exists = page.evaluate(
        "async (p) => { try { await window.__neurodesk.stat(p); return true; } catch { return false; } }",
        rel_path,
    )
    if not exists:
        write_workspace_bytes(page, rel_path, builder())


def is_allowed_hermetic_url(req_url: str, target_url: str) -> bool:
    """Returns True when `req_url` is permitted in `--skip-vm` hermetic mode."""
    if (
        req_url.startswith("http://127.0.0.1:")
        or req_url.startswith("http://localhost:")
        or req_url.startswith("data:")
        or req_url.startswith("blob:")
    ):
        return True
    parsed = urllib.parse.urlsplit(target_url)
    if parsed.scheme and parsed.netloc:
        target_origin = f"{parsed.scheme}://{parsed.netloc}/"
        if req_url.startswith(target_origin):
            return True
    return False


def install_hermetic_route(
    context: BrowserContext,
    target_url: str,
    blocked_external: list[str] | None = None,
    *,
    ignored_prefixes: tuple[str, ...] = (),
    on_ignored_abort: Callable[[str], None] | None = None,
) -> None:
    """Installs consistent `--skip-vm` hermetic origin routing on any browser context."""
    def _route(route: object) -> None:
        req_url = route.request.url
        if is_allowed_hermetic_url(req_url, target_url):
            route.continue_()
        else:
            if any(req_url.startswith(p) for p in ignored_prefixes):
                if on_ignored_abort is not None:
                    on_ignored_abort(req_url)
            elif blocked_external is not None:
                blocked_external.append(req_url)
            route.abort()

    context.route("**/*", _route)


def close_page_safely(page: Page) -> None:
    """Closes `page` with run_before_unload=True and waits for the close event so unload errors fire."""
    if page.is_closed():
        return
    try:
        page.on("dialog", lambda d: d.accept())
        with page.expect_event("close", timeout=5000):
            page.close(run_before_unload=True)
    except Exception:
        try:
            if not page.is_closed():
                page.close()
        except Exception:
            pass


def close_context_pages(context: BrowserContext) -> None:
    """Closes all open pages in `context` with run_before_unload=True so unload errors fire."""
    for open_page in list(context.pages):
        close_page_safely(open_page)


def close_context_safely(context: BrowserContext) -> None:
    """Runs unload handlers on all pages in `context`, then closes `context`."""
    try:
        close_context_pages(context)
    finally:
        context.close()


def wire_aux_context(
    smoke: SmokeSession,
    *,
    viewport: dict[str, int] | None = None,
    device_scale_factor: float = 1.0,
    has_touch: bool = False,
    is_mobile: bool = False,
) -> BrowserContext:
    """Creates a secondary BrowserContext wired to the SmokeSession's error/hermetic guards."""
    ctx = smoke.browser.new_context(
        viewport=viewport or {"width": 1440, "height": 900},
        device_scale_factor=device_scale_factor,
        has_touch=has_touch,
        is_mobile=is_mobile,
    )
    ctx.on("console", smoke.on_console)
    ctx.on("weberror", lambda err: smoke.page_errors.append(f"weberror: {err.error}"))
    if smoke.skip_vm:
        install_hermetic_route(ctx, smoke.url, smoke.blocked_external)
    return ctx


def ensure_filebrowser_open(lab: Frame) -> None:
    """Idempotently opens the JupyterLab File Browser sidebar without toggling it closed."""
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
        lab.locator(".jp-FileBrowser:visible").first.wait_for(state="visible", timeout=10000)


def ensure_tools_panel_open(lab: Frame) -> None:
    """Idempotently opens the Neurodesk Tools & Modules sidebar without toggling it closed."""
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel'], [title='Neurodesk Tools & Modules']").first.click()
        lab.locator(".nd-tools-panel:visible").first.wait_for(state="visible", timeout=15000)


def ensure_bids_panel_open(lab: Frame) -> None:
    """Idempotently opens the Neurodesk BIDS sidebar without toggling it closed."""
    if lab.locator(".nd-bids-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-bids-panel'], [title='OpenNeuro & BIDS Explorer']").first.click()
        lab.locator(".nd-bids-panel:visible").first.wait_for(state="visible", timeout=15000)


def ensure_webapps_panel_open(lab: Frame) -> None:
    """Idempotently opens the Neurodesk Webapps sidebar without toggling it closed."""
    if lab.locator(".nd-webapps-panel:visible").count() == 0:
        lab.locator("[title='Neurodesk Webapps (webapps.neurodesk.org)']").first.click()
        lab.locator(".nd-webapps-panel:visible").first.wait_for(state="visible", timeout=15000)


def _shutdown_server(server: http.server.ThreadingHTTPServer | None) -> None:
    if server is None:
        return
    try:
        server.shutdown()
    finally:
        server.server_close()


def _clear_stale_trace_artifacts(trace_dir: Path) -> None:
    """Removes prior-run failure artifacts when reusing a `--trace-dir`."""
    for name in ("failure.png", "trace.zip", "errors.txt"):
        p = trace_dir / name
        if p.exists():
            try:
                p.unlink()
            except OSError:
                pass
    for p in trace_dir.glob("failure-*.png"):
        try:
            p.unlink()
        except OSError:
            pass


@dataclass
class SmokeSession:
    """Shared Chromium + JupyterLite session state passed to every E2E test phase."""

    playwright: Playwright = field(repr=False)
    browser: Browser = field(repr=False)
    context: BrowserContext = field(repr=False)
    page: Page = field(repr=False)
    _lab: Frame = field(repr=False)
    url: str
    skip_vm: bool
    on_console: Callable[[object], None] = field(repr=False)
    console_errors: list[str] = field(repr=False)
    page_errors: list[str] = field(repr=False)
    blocked_external: list[str] = field(repr=False)
    trace_dir: Path | None = None
    server: http.server.ThreadingHTTPServer | None = field(default=None, repr=False)
    had_failure: bool = False
    failure_count: int = 0
    failure_reasons: list[str] = field(default_factory=list, repr=False)
    pyodide_attempted: bool = False
    pyodide_ran: bool = False
    checked_console: int = 0
    checked_page: int = 0
    checked_ext: int = 0
    _tracing_stopped: bool = field(default=False, repr=False)
    _wrote_primary_screenshot: bool = field(default=False, repr=False)

    @property
    def lab(self) -> Frame:
        if self._lab.is_detached():
            self._lab = wait_for_jupyter_frame(self.page, timeout_s=60.0)
        return self._lab

    def refresh_lab(self, timeout_s: float = 60.0) -> Frame:
        self._lab = wait_for_jupyter_frame(self.page, timeout_s=timeout_s)
        return self._lab

    def has_any_errors(self) -> bool:
        return bool(self.had_failure or self.console_errors or self.page_errors or self.blocked_external)

    def record_failure(self, reason: str, label: str | None = None) -> None:
        self.had_failure = True
        self.failure_count += 1
        self.failure_reasons.append(reason)
        if self.trace_dir:
            self.trace_dir.mkdir(parents=True, exist_ok=True)
            slug = re.sub(r"[^a-zA-Z0-9_.-]+", "_", (label or "failure")).strip("_")[:60] or "failure"
            numbered_path = self.trace_dir / f"failure-{self.failure_count:02d}-{slug}.png"
            first_path = self.trace_dir / "failure.png"
            try:
                if not self.page.is_closed():
                    self.page.screenshot(path=str(numbered_path))
                    if not self._wrote_primary_screenshot:
                        first_path.write_bytes(numbered_path.read_bytes())
                        self._wrote_primary_screenshot = True
            except Exception:
                pass

    def write_error_log(self) -> None:
        if not self.trace_dir or not self.has_any_errors():
            return
        self.trace_dir.mkdir(parents=True, exist_ok=True)
        (self.trace_dir / "errors.txt").write_text(
            "\n".join([
                *(f"failure: {r}" for r in self.failure_reasons),
                *(f"console.error: {e}" for e in self.console_errors),
                *(f"pageerror: {e}" for e in self.page_errors),
                *(f"blocked_external: {u}" for u in self.blocked_external),
            ]) + "\n",
            encoding="utf-8",
        )

    def close(self) -> None:
        try:
            # Close all open pages across all browser contexts with run_before_unload=True so
            # beforeunload/unload console errors and pageerrors are delivered before trace stop.
            for ctx in list(self.browser.contexts):
                close_context_pages(ctx)
            if self.trace_dir and not self._tracing_stopped:
                self._tracing_stopped = True
                if self.has_any_errors():
                    try:
                        self.context.tracing.stop(path=str(self.trace_dir / "trace.zip"))
                    except Exception:
                        pass
                else:
                    try:
                        self.context.tracing.stop()
                    except Exception:
                        pass
            try:
                self.browser.close()
            finally:
                # Write errors.txt after browser.close() so teardown/beforeunload errors are included.
                self.write_error_log()
        finally:
            try:
                self.playwright.stop()
            finally:
                _shutdown_server(self.server)


def create_smoke_session(
    *,
    url: str | None = None,
    skip_vm: bool = False,
    trace_dir: Path | None = None,
) -> SmokeSession:
    if trace_dir:
        trace_dir.mkdir(parents=True, exist_ok=True)
        _clear_stale_trace_artifacts(trace_dir)

    server: http.server.ThreadingHTTPServer | None = None
    target_url = url
    console_errors: list[str] = []
    page_errors: list[str] = []
    blocked_external: list[str] = []

    def on_console(msg: object) -> None:
        if getattr(msg, "type", "") != "error":
            return
        text = getattr(msg, "text", "")
        loc = getattr(msg, "location", {}) or {}
        url_str = loc.get("url", "") if isinstance(loc, dict) else ""
        # Paired-companion `.img` -> `.img.gz` probes intentionally trigger expected 404/501
        # statuses on the missing uncompressed `.img` before falling back to `.img.gz`.
        if ("404" in text and "/__smoke_zero_pair_gz.img" in url_str) or (
            ("501" in text or "404" in text) and "/__smoke_zero_pair_501.img" in url_str
        ):
            return
        # Live-VM X11 startup probes local `./images/` before falling back to the published Pages image.
        if (not skip_vm) and "404" in text and (
            "/images/desktop-boot.json" in url_str or "/images/neurodesktop.erofs" in url_str
        ):
            return
        # Live-VM CVMFS Stratum-1 multi-mirror failover can log transient HTTPS 5xx (e.g. Cloudflare 521)
        # from one mirror before automatically succeeding on a healthy mirror.
        if (not skip_vm) and is_benign_cvmfs_mirror_5xx(text, url_str):
            return
        console_errors.append(text)

    pw: Playwright | None = None
    browser: Browser | None = None
    context: BrowserContext | None = None
    page: Page | None = None
    tracing_started = False
    try:
        if not target_url:
            server, target_url = start_dist_server()
        pw = sync_playwright().start()
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.on("console", on_console)
        context.on("weberror", lambda err: page_errors.append(str(err.error)))
        if trace_dir:
            context.tracing.start(screenshots=True, snapshots=True, sources=False)
            tracing_started = True
        if skip_vm:
            install_hermetic_route(context, target_url, blocked_external)

        page = context.new_page()

        print(f"Opening {target_url}…")
        page.goto(target_url, wait_until="domcontentloaded", timeout=60000)
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        return SmokeSession(
            playwright=pw,
            browser=browser,
            context=context,
            page=page,
            _lab=lab,
            url=target_url,
            skip_vm=skip_vm,
            on_console=on_console,
            console_errors=console_errors,
            page_errors=page_errors,
            blocked_external=blocked_external,
            trace_dir=trace_dir,
            server=server,
        )
    except BaseException as exc:
        try:
            if trace_dir:
                trace_dir.mkdir(parents=True, exist_ok=True)
                if page is not None:
                    try:
                        page.screenshot(path=str(trace_dir / "failure.png"))
                    except Exception:
                        pass
                if context is not None and tracing_started:
                    try:
                        context.tracing.stop(path=str(trace_dir / "trace.zip"))
                    except Exception:
                        pass
                try:
                    (trace_dir / "errors.txt").write_text(
                        "\n".join([
                            f"startup_failure: {exc!r}",
                            *(f"console.error: {e}" for e in console_errors),
                            *(f"pageerror: {e}" for e in page_errors),
                            *(f"blocked_external: {u}" for u in blocked_external),
                        ]) + "\n",
                        encoding="utf-8",
                    )
                except Exception:
                    pass
            if browser is not None:
                try:
                    browser.close()
                except Exception:
                    pass
        finally:
            try:
                if pw is not None:
                    pw.stop()
            finally:
                _shutdown_server(server)
        raise
