#!/usr/bin/env python3
"""Real-browser live-VM Jupyter neuroimaging kernel smoke test.

Opens `jupyter.html?gui=0&container=fsl` in headless Chromium against the built
`dist/` bundle, writes a real `neurodesk-python` notebook into `/data`, executes
Python inside the live Linux VM + signed CVMFS container to generate a valid 3D
NIfTI-1 volume and process it with a real Neurodesk neuroimaging CLI (`fslmaths`
or `niimath`), verifies cell output and output file size, then opens the output
`.nii.gz` in the embedded NiiVue viewer iframe and asserts `window.ndViewer.state().ready`
with `volumes >= 1` and 0 console/page errors.
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import json
import os
import re
import sys
import threading
import time
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import TypeVar
from urllib.parse import urlencode, urlsplit

from playwright.async_api import Frame, Page, TimeoutError as PlaywrightTimeoutError, async_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.e2e.harness import start_dist_server  # noqa: E402

OVERALL_BUDGET_S = 480.0
TEARDOWN_TIMEOUT_S = 15.0
T = TypeVar("T")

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


def is_benign_console_error(text: str, url: str) -> bool:
    """Returns True only for transient HTTP 5xx responses (e.g. Cloudflare 521) from one of
    the configured HTTPS CVMFS Stratum-1 mirror origins under `/cvmfs/neurodesk.ardc.edu.au/`
    when multi-mirror failover succeeds.
    Never suppresses loopback, non-mirror, non-repository-path, JS exception, or HTTP 4xx errors.
    """
    if not _HTTP_5XX_RE.search(text) or not url:
        return False
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.port is not None:
        return False
    host = (parsed.hostname or "").lower()
    return host in _CVMFS_MIRROR_HOSTS and parsed.path.startswith(_CVMFS_REPO_PATH_PREFIX)


def _log(t0: float, msg: str) -> None:
    print(f"[smoke-jupyter-kernel {time.monotonic() - t0:5.1f}s] {msg}", flush=True)


NOTEBOOK_CELL_CODE = """\
import os, shutil, struct, subprocess

# Build a minimal valid 3D float32 NIfTI-1 volume (8x8x8) in /data/smoke_in.nii
nx, ny, nz = 8, 8, 8
hdr = bytearray(348)
struct.pack_into('<i', hdr, 0, 348)
struct.pack_into('<8h', hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
struct.pack_into('<h', hdr, 70, 16)  # DT_FLOAT32
struct.pack_into('<h', hdr, 72, 32)  # bitpix
struct.pack_into('<8f', hdr, 76, 1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0)
struct.pack_into('<f', hdr, 108, 352.0)  # vox_offset
struct.pack_into('<f', hdr, 112, 1.0)  # scl_slope
struct.pack_into('<h', hdr, 252, 1)  # qform_code
struct.pack_into('<h', hdr, 254, 1)  # sform_code
struct.pack_into('<4f', hdr, 280, 2.0, 0.0, 0.0, -8.0)
struct.pack_into('<4f', hdr, 296, 0.0, 2.0, 0.0, -8.0)
struct.pack_into('<4f', hdr, 312, 0.0, 0.0, 2.0, -8.0)
hdr[344:348] = b'n+1\\x00'
voxels = bytearray(nx * ny * nz * 4)
idx = 0
for z in range(nz):
    for y in range(ny):
        for x in range(nx):
            val = float(10 + x + y * 2 + z * 3)
            struct.pack_into('<f', voxels, idx, val)
            idx += 4
with open('/data/smoke_in.nii', 'wb') as f:
    f.write(hdr)
    f.write(b'\\x00\\x00\\x00\\x00')
    f.write(voxels)

tool = None
if shutil.which('fslmaths'):
    tool = 'fslmaths'
    cmd = ['fslmaths', '/data/smoke_in.nii', '-s', '1', '/data/smoke_out.nii.gz']
elif shutil.which('niimath'):
    tool = 'niimath'
    cmd = ['niimath', '/data/smoke_in.nii', '-s', '1', '/data/smoke_out.nii.gz']
else:
    raise RuntimeError('Neither fslmaths nor niimath found in container PATH: ' + os.environ.get('PATH', ''))

res = subprocess.run(cmd, check=True, capture_output=True, text=True)
out_size = os.path.getsize('/data/smoke_out.nii.gz')
assert out_size > 100, f'Expected non-empty NIfTI output, got {out_size} bytes'
print(f'SMOKE_KERNEL_OK tool={tool} bytes={out_size}')
"""


def _remaining_ms(deadline: float, label: str) -> int:
    left_ms = int((deadline - time.monotonic()) * 1000)
    if left_ms <= 0:
        raise TimeoutError(f"Exceeded budget before {label}.")
    return left_ms


def _consume_task_exception(task: asyncio.Task[object]) -> None:
    try:
        task.exception()
    except BaseException:
        pass


async def _await_non_cooperative(coro: Awaitable[T], timeout_s: float, label: str, cancel_grace_s: float = 0.05) -> T:
    """Bounds an awaitable with a hard wall-clock deadline that cannot stall on slow cancellation."""
    if timeout_s <= 0:
        if inspect.iscoroutine(coro):
            coro.close()
        raise TimeoutError(f"Exceeded budget before {label}.")
    task = asyncio.ensure_future(coro)
    done, _pending = await asyncio.wait({task}, timeout=timeout_s)
    if not done:
        task.cancel()
        if cancel_grace_s > 0:
            await asyncio.wait({task}, timeout=cancel_grace_s)
        task.add_done_callback(_consume_task_exception)
        raise TimeoutError(f"Exceeded budget during {label}.")
    try:
        return task.result()
    except (asyncio.TimeoutError, PlaywrightTimeoutError) as exc:
        raise TimeoutError(f"Exceeded budget during {label}.") from exc


async def _run_bounded(coro: Awaitable[T], deadline: float, label: str) -> T:
    """Enforces a hard wall-clock deadline outside any pending Playwright/JS browser call."""
    left_s = deadline - time.monotonic()
    res = await _await_non_cooperative(coro, left_s, label)
    if time.monotonic() > deadline:
        raise TimeoutError(f"Exceeded budget while completing {label}.")
    return res


def _run_sync_bounded(fn: Callable[[], None], timeout_s: float, label: str) -> None:
    """Runs a blocking cleanup call on a daemon thread so teardown cannot hang indefinitely."""
    err_box: list[BaseException] = []

    def _target() -> None:
        try:
            fn()
        except BaseException as exc:
            err_box.append(exc)

    thread = threading.Thread(target=_target, daemon=True)
    thread.start()
    thread.join(timeout=timeout_s)
    if thread.is_alive():
        raise TimeoutError(f"{label} timed out after {timeout_s:.2f}s")
    if err_box:
        raise err_box[0]


async def _sleep_bounded(max_s: float, deadline: float) -> None:
    left_s = deadline - time.monotonic()
    if left_s > 0:
        await asyncio.sleep(min(max_s, left_s))


async def _find_lab_frame(page: Page, deadline: float) -> Frame:
    while time.monotonic() < deadline:
        for fr in page.frames:
            if "/jupyter/lab/" in fr.url:
                return fr
        await _sleep_bounded(0.25, deadline)
    raise TimeoutError("Timed out waiting for JupyterLab iframe to attach.")


async def _find_niivue_ready_frame(page: Page, deadline: float) -> dict[str, object]:
    while time.monotonic() < deadline:
        for fr in page.frames:
            try:
                st = await _run_bounded(
                    fr.evaluate("() => (window.ndViewer ? window.ndViewer.state() : null)"),
                    min(deadline, time.monotonic() + 5.0),
                    "polling NiiVue viewer state",
                )
            except Exception:
                st = None
            if isinstance(st, dict) and st.get("ready") is True and (st.get("volumes") or 0) >= 1:
                return st
        await _sleep_bounded(0.4, deadline)
    raise TimeoutError("Timed out waiting for NiiVue viewer iframe to render smoke_out.nii.gz.")


async def run_smoke_async(
    *,
    url: str | None,
    trace_dir: Path | None,
    container: str,
    budget_s: float = OVERALL_BUDGET_S,
    teardown_timeout: float = TEARDOWN_TIMEOUT_S,
    t0: float | None = None,
) -> None:
    start_ts = time.monotonic() if t0 is None else t0
    overall_deadline = start_ts + budget_s

    def log(msg: str) -> None:
        _log(start_ts, msg)

    def step_deadline(cap_s: float) -> float:
        return min(overall_deadline, time.monotonic() + cap_s)

    if trace_dir:
        trace_dir.mkdir(parents=True, exist_ok=True)

    server = None
    target_base = url
    teardown_errors: list[str] = []
    smoke_failed = False

    try:
        if not target_base:
            server, served_url = start_dist_server()
            target_base = served_url.rsplit("/", 1)[0]

        query = urlencode({"gui": "0", "container": container})
        page_url = f"{target_base.rstrip('/')}/jupyter.html?{query}"

        console_errors: list[str] = []
        page_errors: list[str] = []

        pw_mgr = async_playwright()
        pw_started = False
        pw = None
        browser = None
        context = None
        page: Page | None = None

        try:
            setup_dl = step_deadline(45.0)
            pw_started = True
            pw = await _run_bounded(pw_mgr.start(), setup_dl, "starting Playwright")
            browser = await _run_bounded(pw.chromium.launch(headless=True), setup_dl, "launching Chromium")
            context = await _run_bounded(
                browser.new_context(viewport={"width": 1440, "height": 900}),
                setup_dl,
                "creating browser context",
            )
            def _on_console(msg) -> None:
                if msg.type != "error":
                    return
                text = msg.text
                loc_url = ""
                try:
                    loc_url = (msg.location or {}).get("url") or ""
                except Exception:
                    loc_url = ""
                if is_benign_console_error(text, loc_url):
                    log(f"Ignoring transient CVMFS mirror failover console error: {text} ({loc_url})")
                    return
                console_errors.append(f"{text} ({loc_url})" if loc_url else text)

            context.on("console", _on_console)
            context.on("weberror", lambda err: page_errors.append(str(err.error)))
            page = await _run_bounded(context.new_page(), setup_dl, "opening page")

            log(f"Opening {page_url}…")
            nav_dl = step_deadline(60.0)
            await _run_bounded(
                page.goto(page_url, wait_until="domcontentloaded", timeout=_remaining_ms(nav_dl, "navigating to jupyter.html")),
                nav_dl,
                "navigating to jupyter.html",
            )

            boot_dl = step_deadline(90.0)
            await _run_bounded(
                page.wait_for_function("() => Boolean(window.__neurodesk)", timeout=_remaining_ms(boot_dl, "waiting for __neurodesk bridge")),
                boot_dl,
                "waiting for __neurodesk bridge",
            )
            lab = await _find_lab_frame(page, boot_dl)
            await _run_bounded(
                lab.locator(".jp-Launcher-sectionTitle").first.wait_for(
                    state="visible", timeout=_remaining_ms(boot_dl, "waiting for JupyterLab Launcher")
                ),
                boot_dl,
                "waiting for JupyterLab Launcher",
            )
            log("JupyterLab loaded; writing smoke notebook into /data/smoke_kernel.ipynb…")

            nb = {
                "cells": [
                    {
                        "cell_type": "code",
                        "execution_count": None,
                        "metadata": {},
                        "outputs": [],
                        "source": NOTEBOOK_CELL_CODE,
                    }
                ],
                "metadata": {
                    "kernelspec": {
                        "display_name": "Neurodesk Container (Python)",
                        "language": "python",
                        "name": "neurodesk-python",
                    },
                    "language_info": {"name": "python"},
                    "neurodesk": {"container": container},
                },
                "nbformat": 4,
                "nbformat_minor": 5,
            }
            nb_json = json.dumps(nb, indent=1)
            write_dl = step_deadline(30.0)
            await _run_bounded(
                page.evaluate(
                    """async ([path, content]) => {
                        const bytes = new TextEncoder().encode(content);
                        await window.__neurodesk.write(path, bytes);
                    }""",
                    ["smoke_kernel.ipynb", nb_json],
                ),
                write_dl,
                "writing smoke_kernel.ipynb",
            )

            # Open the file browser (ensure visible), refresh, and double-click smoke_kernel.ipynb
            open_dl = step_deadline(45.0)
            refresh_btn = lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first
            await _run_bounded(
                refresh_btn.click(timeout=_remaining_ms(open_dl, "clicking Refresh File List")),
                open_dl,
                "clicking Refresh File List",
            )
            nb_item = lab.locator(".jp-DirListing-item", has_text="smoke_kernel.ipynb").first
            await _run_bounded(
                nb_item.wait_for(state="visible", timeout=_remaining_ms(open_dl, "waiting for smoke_kernel.ipynb in FileBrowser")),
                open_dl,
                "waiting for smoke_kernel.ipynb in FileBrowser",
            )
            await _run_bounded(
                nb_item.dblclick(timeout=_remaining_ms(open_dl, "opening smoke_kernel.ipynb")),
                open_dl,
                "opening smoke_kernel.ipynb",
            )

            nb_panel = lab.locator(".jp-NotebookPanel:visible").first
            await _run_bounded(
                nb_panel.wait_for(state="visible", timeout=_remaining_ms(open_dl, "waiting for notebook panel")),
                open_dl,
                "waiting for notebook panel",
            )

            # Execute cell in real Neurodesk container kernel (boots Linux VM + signed CVMFS + container)
            log(f"Running notebook cell in live Neurodesk Container (Python) kernel ({container})…")
            await _sleep_bounded(1.5, open_dl)
            run_dl = step_deadline(300.0)
            run_btn = nb_panel.locator("[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']").first
            await _run_bounded(
                run_btn.click(timeout=_remaining_ms(run_dl, "clicking Run Cell")),
                run_dl,
                "clicking Run Cell",
            )

            ok_out = nb_panel.locator(".jp-OutputArea-output", has_text="SMOKE_KERNEL_OK").first
            await _run_bounded(
                ok_out.wait_for(state="visible", timeout=_remaining_ms(run_dl, "waiting for SMOKE_KERNEL_OK output")),
                run_dl,
                "waiting for SMOKE_KERNEL_OK output",
            )
            out_text = (
                await _run_bounded(
                    ok_out.inner_text(timeout=_remaining_ms(run_dl, "reading kernel cell output")),
                    run_dl,
                    "reading kernel cell output",
                )
            ).strip()
            log(f"Container kernel output verified: {out_text}")

            # Refresh FileBrowser and open generated /data/smoke_out.nii.gz in NiiVue!
            nv_dl = step_deadline(60.0)
            await _run_bounded(
                refresh_btn.click(timeout=_remaining_ms(nv_dl, "refreshing FileBrowser for smoke_out.nii.gz")),
                nv_dl,
                "refreshing FileBrowser for smoke_out.nii.gz",
            )
            nii_item = lab.locator(".jp-DirListing-item", has_text="smoke_out.nii.gz").first
            await _run_bounded(
                nii_item.wait_for(state="visible", timeout=_remaining_ms(nv_dl, "waiting for smoke_out.nii.gz in FileBrowser")),
                nv_dl,
                "waiting for smoke_out.nii.gz in FileBrowser",
            )
            await _run_bounded(
                nii_item.dblclick(timeout=_remaining_ms(nv_dl, "opening smoke_out.nii.gz in NiiVue")),
                nv_dl,
                "opening smoke_out.nii.gz in NiiVue",
            )

            nv_state = await _find_niivue_ready_frame(page, nv_dl)
            log(f"NiiVue rendered smoke_out.nii.gz cleanly: volumes={nv_state.get('volumes')}, ready={nv_state.get('ready')}")

            if console_errors or page_errors:
                raise AssertionError(
                    f"Browser reported errors: console={console_errors!r}, page={page_errors!r}"
                )
        except BaseException:
            smoke_failed = True
            if trace_dir:
                if page is not None:
                    try:
                        await _await_non_cooperative(
                            page.screenshot(path=str(trace_dir / "jupyter-kernel-failure.png")),
                            teardown_timeout,
                            "failure screenshot",
                        )
                    except Exception:
                        pass
                try:
                    (trace_dir / "jupyter-kernel-errors.txt").write_text(
                        "\n".join([
                            *(f"console.error: {e}" for e in console_errors),
                            *(f"pageerror: {e}" for e in page_errors),
                        ])
                        + "\n",
                        encoding="utf-8",
                    )
                except Exception:
                    pass
            raise
        finally:
            if context is not None:
                try:
                    await _await_non_cooperative(context.close(), teardown_timeout, "context.close")
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"context.close timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"context.close failed: {type(exc).__name__}: {exc}")
            if browser is not None:
                try:
                    await _await_non_cooperative(browser.close(), teardown_timeout, "browser.close")
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"browser.close timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"browser.close failed: {type(exc).__name__}: {exc}")
            if pw is not None:
                try:
                    await _await_non_cooperative(pw.stop(), teardown_timeout, "playwright.stop")
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"playwright.stop timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"playwright.stop failed: {type(exc).__name__}: {exc}")
            elif pw_started:
                try:
                    await _await_non_cooperative(
                        pw_mgr.__aexit__(None, None, None), teardown_timeout, "playwright.__aexit__"
                    )
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"playwright.__aexit__ timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"playwright.__aexit__ failed: {type(exc).__name__}: {exc}")
    finally:
        if server is not None:
            try:
                _run_sync_bounded(server.shutdown, teardown_timeout, "server.shutdown")
            except Exception as exc:
                teardown_errors.append(f"server.shutdown failed: {type(exc).__name__}: {exc}")
            try:
                _run_sync_bounded(server.server_close, teardown_timeout, "server.server_close")
            except Exception as exc:
                teardown_errors.append(f"server.server_close failed: {type(exc).__name__}: {exc}")
        if smoke_failed and teardown_errors:
            try:
                log(f"Teardown warnings after smoke failure: {'; '.join(teardown_errors)}")
            except Exception:
                pass

    if teardown_errors:
        raise RuntimeError(f"Smoke teardown failed: {'; '.join(teardown_errors)}")


def run_smoke(
    *,
    url: str | None,
    trace_dir: Path | None,
    container: str,
    budget_s: float = OVERALL_BUDGET_S,
    teardown_timeout: float = TEARDOWN_TIMEOUT_S,
) -> None:
    """Runs `run_smoke_async` on a dedicated event loop with bounded task shutdown so
    cancellation-resistant tasks cannot hang `asyncio.run()` after a deadline expires."""
    t0 = time.monotonic()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    stubborn_tasks = False
    try:
        loop.run_until_complete(
            run_smoke_async(
                url=url,
                trace_dir=trace_dir,
                container=container,
                budget_s=budget_s,
                teardown_timeout=teardown_timeout,
                t0=t0,
            )
        )
    finally:
        pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
        if pending:
            for t in pending:
                t.cancel()
            try:
                _done, still_pending = loop.run_until_complete(asyncio.wait(pending, timeout=0.25))
                stubborn_tasks = bool(still_pending)
            except BaseException:
                stubborn_tasks = True
        try:
            ag_task = loop.create_task(loop.shutdown_asyncgens())
            _ag_done, ag_pending = loop.run_until_complete(asyncio.wait({ag_task}, timeout=0.25))
            if ag_pending:
                ag_task.cancel()
                stubborn_tasks = True
            else:
                try:
                    ag_task.result()
                except BaseException:
                    pass
        except BaseException:
            stubborn_tasks = True
        asyncio.set_event_loop(None)
        if not stubborn_tasks:
            loop.close()
    if stubborn_tasks:
        raise RuntimeError("Smoke shutdown timed out waiting for pending tasks or async generators.")
    _log(t0, "PASS: real browser Jupyter neuroimaging kernel + NiiVue smoke succeeded with 0 errors.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Real-browser live-VM Jupyter neuroimaging kernel smoke test")
    parser.add_argument("--url", default=None, help="Base URL serving dist/ (optional; starts local server if omitted)")
    parser.add_argument("--trace-dir", type=Path, default=None, help="Directory for failure screenshots/logs")
    parser.add_argument("--container", default="fsl", help="Container tool to run in Neurodesk Container (Python) kernel (default: fsl)")
    args = parser.parse_args()
    try:
        run_smoke(url=args.url, trace_dir=args.trace_dir, container=args.container)
        return 0
    except SystemExit:
        raise
    except BaseException:
        try:
            import traceback

            traceback.print_exc()
            sys.stdout.flush()
            sys.stderr.flush()
        except Exception:
            pass
        # If non-cooperative tasks or daemon teardown threads survived after the deadline,
        # exit immediately so CI never stalls waiting for Python interpreter shutdown.
        os._exit(1)


if __name__ == "__main__":
    raise SystemExit(main())
