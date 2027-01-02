#!/usr/bin/env python3
"""Real-browser live-VM X11 canvas smoke test.

Opens `containers.html?container=sigviewer` in headless Chromium against the built
`dist/` bundle, boots the real Linux VM + signed CVMFS + virtio-gpu X11 server,
launches `/usr/bin/xev` inside the container shell, verifies real non-trivial pixel
changes on the browser's 2D X11 `<canvas>` (globally and within the xev window region)
and window title in `[data-testid="display-status"]`, then clicks Stop X11 and confirms
clean teardown (non-busy idle status) and a verified non-zero post-stop `xev` exit code.
"""

from __future__ import annotations

import argparse
import asyncio
import inspect
import re
import sys
import time
from collections.abc import Awaitable
from pathlib import Path
from typing import TypeVar

from playwright.async_api import Page, TimeoutError as PlaywrightTimeoutError, async_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.e2e.harness import start_dist_server  # noqa: E402

OVERALL_BUDGET_S = 480.0
XEV_GEOM = (40, 40, 560, 420)  # x, y, w, h

T = TypeVar("T")

SAMPLE_CANVAS_JS = """([rx, ry, rw, rh]) => {
  const canvas = document.querySelector('canvas.display-screen');
  if (!canvas || !canvas.width || !canvas.height) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const w = canvas.width;
  const h = canvas.height;
  const img = ctx.getImageData(0, 0, w, h).data;
  const sampleGrid = (x0, y0, gw, gh, cols, rows) => {
    const out = [];
    for (let r = 0; r < rows; r++) {
      const y = Math.min(h - 1, Math.max(0, Math.floor(y0 + ((r + 0.5) * gh) / rows)));
      for (let c = 0; c < cols; c++) {
        const x = Math.min(w - 1, Math.max(0, Math.floor(x0 + ((c + 0.5) * gw) / cols)));
        const idx = (y * w + x) * 4;
        out.push(img[idx], img[idx + 1], img[idx + 2]);
      }
    }
    return out;
  };
  const cw = Math.max(1, Math.min(rw, w - Math.min(rx, w - 1)));
  const ch = Math.max(1, Math.min(rh, h - Math.min(ry, h - 1)));
  return {
    width: w,
    height: h,
    sample: sampleGrid(0, 0, w, h, 64, 48),
    regionSample: sampleGrid(Math.min(rx, w - 1), Math.min(ry, h - 1), cw, ch, 32, 24),
  };
}"""


_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from cvmfs_mirrors import is_benign_cvmfs_mirror_5xx  # noqa: E402


def is_benign_console_error(text: str, url: str) -> bool:
    """Returns True only for known benign console.error noise during live-VM smoke tests:
    1. Optional local desktop boot image 404 probes when running `containers.html`.
    2. Transient HTTP 5xx responses (e.g. Cloudflare 521) from one of the configured
       HTTPS CVMFS Stratum-1 mirror origins under `/cvmfs/neurodesk.ardc.edu.au/` when
       multi-mirror failover succeeds.
    Never suppresses loopback, non-mirror, non-repository-path, JS exception, or HTTP 4xx errors.
    """
    if "404" in text and (
        "/images/desktop-boot.json" in url or "/images/neurodesktop.erofs" in url
    ):
        return True
    return is_benign_cvmfs_mirror_5xx(text, url)


def _compare_canvas_samples(before: list[int], after: list[int]) -> tuple[int, float]:
    """Returns (distinct quantized RGB buckets in after, fraction of changed sample pixels)."""
    total = min(len(before), len(after)) // 3
    if total <= 0:
        return 0, 0.0
    buckets: set[tuple[int, int, int]] = set()
    changed = 0
    for i in range(total):
        o = i * 3
        r1, g1, b1 = before[o], before[o + 1], before[o + 2]
        r2, g2, b2 = after[o], after[o + 1], after[o + 2]
        buckets.add((r2 >> 4, g2 >> 4, b2 >> 4))
        if abs(r2 - r1) + abs(g2 - g1) + abs(b2 - b1) >= 24:
            changed += 1
    return len(buckets), changed / total


def _remaining_ms(deadline: float, label: str) -> int:
    left_ms = int((deadline - time.monotonic()) * 1000)
    if left_ms <= 0:
        raise TimeoutError(f"Exceeded budget before {label}.")
    return left_ms


async def _run_bounded(coro: Awaitable[T], deadline: float, label: str) -> T:
    """Enforces a hard wall-clock deadline outside any pending Playwright/JS browser call."""
    left_s = deadline - time.monotonic()
    if left_s <= 0:
        if inspect.iscoroutine(coro):
            coro.close()
        raise TimeoutError(f"Exceeded budget before {label}.")
    try:
        res = await asyncio.wait_for(coro, timeout=left_s)
    except (asyncio.TimeoutError, PlaywrightTimeoutError) as exc:
        raise TimeoutError(f"Exceeded budget during {label}.") from exc
    if time.monotonic() > deadline:
        raise TimeoutError(f"Exceeded budget while completing {label}.")
    return res


async def _sleep_bounded(max_s: float, deadline: float) -> None:
    left_s = deadline - time.monotonic()
    if left_s > 0:
        await asyncio.sleep(min(max_s, left_s))


async def _type_in_xterm(page: Page, command: str, deadline: float) -> None:
    ta = page.locator("#terminal .xterm-helper-textarea").first
    await _run_bounded(
        ta.wait_for(state="attached", timeout=_remaining_ms(deadline, "waiting for xterm textarea")),
        deadline,
        "waiting for xterm textarea",
    )
    await _run_bounded(
        page.locator("#terminal .xterm").first.click(timeout=_remaining_ms(deadline, "clicking xterm")),
        deadline,
        "clicking xterm",
    )
    left_ms = _remaining_ms(deadline, "typing xterm command")
    if command:
        # Cap per-character typing delay so typing cannot exceed the remaining deadline.
        max_delay = max(0, (left_ms - 25) // len(command))
        await _run_bounded(
            page.keyboard.type(command, delay=min(8, max_delay)),
            deadline,
            "typing xterm command",
        )
    await _run_bounded(page.keyboard.press("Enter"), deadline, "pressing Enter in xterm")


async def _terminal_text(page: Page, deadline: float) -> str:
    return await _run_bounded(
        page.locator("#terminal").first.evaluate(
            "(el) => el.querySelector('.xterm-rows')?.textContent || el.textContent || ''",
            timeout=_remaining_ms(deadline, "reading terminal text"),
        ),
        deadline,
        "reading terminal text",
    )


async def _wait_terminal_pattern(page: Page, pattern: re.Pattern[str], deadline: float) -> re.Match[str]:
    start = time.monotonic()
    last = ""
    while time.monotonic() < deadline:
        try:
            last = await _terminal_text(page, deadline)
        except TimeoutError:
            break
        m = pattern.search(last)
        if m is not None:
            return m
        await _sleep_bounded(0.4, deadline)
    elapsed = max(0.0, time.monotonic() - start)
    raise TimeoutError(
        f"Timed out after {elapsed:.1f}s waiting for terminal pattern {pattern.pattern!r}. Tail: {last[-400:]!r}"
    )


async def _read_vm_serial_log(page: Page, timeout_s: float) -> str:
    """Captures the VM serial/kernel log (#log), runtime status, and terminal text."""
    try:
        return str(
            await asyncio.wait_for(
                page.evaluate(
                    r"""() => {
                      const serial = document.querySelector('#log')?.textContent || '';
                      const runtime = document.querySelector('#runtime')?.textContent || '';
                      const term =
                        document.querySelector('#terminal .xterm-rows')?.textContent
                        || document.querySelector('#terminal')?.textContent
                        || '';
                      const parts = [];
                      if (runtime.trim()) parts.push(`=== #runtime ===\n${runtime.trim()}`);
                      parts.push(`=== #log (VM serial/kernel log) ===\n${serial}`);
                      if (term.trim()) parts.push(`=== #terminal ===\n${term}`);
                      return parts.join('\n\n') + '\n';
                    }"""
                ),
                timeout=timeout_s,
            )
        )
    except Exception as exc:
        return f"<failed to capture VM serial log: {type(exc).__name__}: {exc}>\n"


async def _save_vm_serial_log(
    page: Page | None, trace_dir: Path | None, filename: str, timeout_s: float
) -> str:
    if page is None:
        return ""
    serial_dump = await _read_vm_serial_log(page, timeout_s)
    if trace_dir is not None:
        try:
            (trace_dir / filename).write_text(serial_dump, encoding="utf-8")
        except Exception:
            pass
    return serial_dump


async def run_smoke_async(*, url: str | None, trace_dir: Path | None, container: str) -> None:
    t0 = time.monotonic()
    overall_deadline = t0 + OVERALL_BUDGET_S

    def step_deadline(cap_s: float) -> float:
        now = time.monotonic()
        if now >= overall_deadline:
            raise TimeoutError(f"Exceeded overall {OVERALL_BUDGET_S:.0f}s smoke budget.")
        return min(overall_deadline, now + cap_s)

    def log(msg: str) -> None:
        print(f"[smoke-x11-browser {time.monotonic() - t0:5.1f}s] {msg}", flush=True)

    server = None
    base_url = url
    if not base_url:
        server, jupyter_url = start_dist_server()
        base_url = jupyter_url.rsplit("/", 1)[0]

    target_url = f"{base_url.rstrip('/')}/containers.html?container={container}"
    console_errors: list[str] = []
    page_errors: list[str] = []

    if trace_dir:
        trace_dir.mkdir(parents=True, exist_ok=True)

    # Bounded grace for failure capture and driver/browser teardown so a wedged
    # renderer or Playwright driver can never hang shutdown past a few seconds.
    teardown_timeout = min(5.0, max(0.01, OVERALL_BUDGET_S))
    pw_mgr = async_playwright()
    pw = None
    browser = None
    context = None
    page = None
    smoke_failed = False
    teardown_errors: list[str] = []

    try:
        try:
            start_dl = step_deadline(60.0)
            pw = await _run_bounded(
                pw_mgr.start(),
                start_dl,
                "starting Playwright driver",
            )
            launch_dl = step_deadline(60.0)
            browser = await _run_bounded(
                pw.chromium.launch(
                    headless=True,
                    timeout=_remaining_ms(launch_dl, "launching Chromium"),
                ),
                launch_dl,
                "launching Chromium",
            )
            ctx_dl = step_deadline(60.0)
            context = await _run_bounded(
                browser.new_context(viewport={"width": 1440, "height": 900}),
                ctx_dl,
                "creating browser context",
            )
            init_dl = step_deadline(30.0)
            await _run_bounded(
                context.add_init_script(
                    "try { if (location.protocol === 'http:' || location.protocol === 'https:') "
                    "localStorage.setItem('neurodesk.container.source', 'cvmfs'); } catch {}"
                ),
                init_dl,
                "installing init script",
            )

            def on_console(msg: object) -> None:
                if getattr(msg, "type", "") != "error":
                    return
                text = getattr(msg, "text", "")
                loc = getattr(msg, "location", {}) or {}
                url_str = loc.get("url", "") if isinstance(loc, dict) else ""
                if is_benign_console_error(text, url_str):
                    if is_benign_cvmfs_mirror_5xx(text, url_str):
                        log(f"Ignoring transient external CVMFS mirror 5xx (failover active): {text} ({url_str})")
                    return
                console_errors.append(f"{text} ({url_str})")

            context.on("console", on_console)
            context.on("weberror", lambda err: page_errors.append(str(err.error)))
            max_boot_attempts = 2
            ready_re = re.compile(r"ND_X11_SHELL_READY")
            for boot_attempt in range(1, max_boot_attempts + 1):
                if boot_attempt > 1:
                    log(
                        f"Retrying VM boot (attempt {boot_attempt}/{max_boot_attempts}) "
                        "after transient container shell readiness timeout…"
                    )
                    if page is not None:
                        try:
                            await _run_bounded(
                                page.close(),
                                step_deadline(15.0),
                                "closing page before boot retry",
                            )
                        except Exception:
                            pass
                        page = None

                page_dl = step_deadline(60.0)
                page = await _run_bounded(
                    context.new_page(),
                    page_dl,
                    "opening browser page",
                )
                log(f"Opening {target_url} (boot attempt {boot_attempt}/{max_boot_attempts})…")
                goto_dl = step_deadline(60.0)
                await _run_bounded(
                    page.goto(
                        target_url,
                        wait_until="domcontentloaded",
                        timeout=_remaining_ms(goto_dl, "page.goto"),
                    ),
                    goto_dl,
                    "page.goto",
                )

                log("Waiting for container runtime + Display button + xterm shell…")
                try:
                    btn_dl = step_deadline(180.0)
                    await _run_bounded(
                        page.locator("#show-display").wait_for(
                            state="visible",
                            timeout=_remaining_ms(btn_dl, "waiting for #show-display"),
                        ),
                        btn_dl,
                        "waiting for #show-display",
                    )
                    ta_dl = step_deadline(120.0)
                    await _run_bounded(
                        page.locator("#terminal .xterm-helper-textarea").first.wait_for(
                            state="attached",
                            timeout=_remaining_ms(ta_dl, "waiting for xterm textarea"),
                        ),
                        ta_dl,
                        "waiting for xterm textarea",
                    )

                    # Echo-proof readiness probe: typed text contains split args, output concatenates them.
                    ready_deadline = step_deadline(120.0)
                    shell_ok = False
                    while time.monotonic() < ready_deadline:
                        await _type_in_xterm(
                            page,
                            "printf '%s%s\\n' ND_X11_SHELL _READY",
                            min(ready_deadline, step_deadline(30.0)),
                        )
                        try:
                            await _wait_terminal_pattern(
                                page,
                                ready_re,
                                min(ready_deadline, step_deadline(15.0)),
                            )
                            shell_ok = True
                            break
                        except TimeoutError:
                            pass
                    if not shell_ok:
                        raise TimeoutError("Container shell did not execute the readiness probe.")
                    break
                except TimeoutError as exc:
                    serial_dump = await _save_vm_serial_log(
                        page,
                        trace_dir,
                        f"x11-browser-vm-serial-attempt{boot_attempt}.log",
                        teardown_timeout,
                    )
                    if trace_dir is not None:
                        try:
                            (trace_dir / "x11-browser-vm-serial.log").write_text(
                                serial_dump, encoding="utf-8"
                            )
                        except Exception:
                            pass
                    tail = serial_dump.strip()[-800:]
                    log(
                        f"Container shell readiness attempt {boot_attempt}/{max_boot_attempts} timed out: {exc}"
                        + (f"\nVM serial log tail:\n{tail}" if tail else "")
                    )
                    if boot_attempt < max_boot_attempts and (overall_deadline - time.monotonic()) > 30.0:
                        continue
                    raise
            log("Container shell ready.")

            log("Clicking #show-display to boot real Xorg + Openbox on virtio-gpu…")
            click_dl = step_deadline(30.0)
            await _run_bounded(
                page.locator("#show-display").click(
                    timeout=_remaining_ms(click_dl, "clicking #show-display")
                ),
                click_dl,
                "clicking #show-display",
            )
            status_el = page.locator('[data-testid="display-status"]').first
            st_vis_dl = step_deadline(30.0)
            await _run_bounded(
                status_el.wait_for(
                    state="visible",
                    timeout=_remaining_ms(st_vis_dl, "waiting for display-status"),
                ),
                st_vis_dl,
                "waiting for display-status",
            )

            x11_deadline = step_deadline(180.0)
            last_status = ""
            x11_ready = False
            while time.monotonic() < x11_deadline:
                try:
                    last_status = (
                        (
                            await _run_bounded(
                                status_el.text_content(
                                    timeout=_remaining_ms(x11_deadline, "reading display-status")
                                ),
                                x11_deadline,
                                "reading display-status",
                            )
                        )
                        or ""
                    ).strip()
                except TimeoutError:
                    break
                if "DISPLAY=:0" in last_status:
                    x11_ready = True
                    break
                if "failed" in last_status.lower() or "error" in last_status.lower():
                    raise RuntimeError(f"X11 startup failed: {last_status}")
                await _sleep_bounded(0.5, x11_deadline)
            if not x11_ready:
                raise TimeoutError(f"Timed out waiting for X11 ready; status={last_status!r}")
            log(f"X11 ready: {last_status!r}")

            # Wait until Openbox paints a genuinely non-zero scanout frame; reject an all-black baseline.
            base_deadline = step_deadline(20.0)
            baseline = None
            non_zero_baseline = False
            while time.monotonic() < base_deadline:
                try:
                    cand = await _run_bounded(
                        page.evaluate(SAMPLE_CANVAS_JS, list(XEV_GEOM)),
                        base_deadline,
                        "sampling baseline canvas",
                    )
                except TimeoutError:
                    break
                if cand and cand.get("sample"):
                    baseline = cand
                    if any(v > 0 for v in cand["sample"]):
                        non_zero_baseline = True
                        break
                await _sleep_bounded(0.3, base_deadline)
            if not baseline or not baseline.get("sample") or not non_zero_baseline:
                raise RuntimeError("Display 2D canvas remained all-black/uninitialized before launching xev.")
            log(f"Captured non-black Openbox baseline canvas ({baseline['width']}x{baseline['height']}).")

            window_title = "nd-x11-browser-smoke"
            gx, gy, gw, gh = XEV_GEOM
            log(f"Launching /usr/bin/xev ({window_title}) inside container…")
            await _type_in_xterm(
                page,
                f"DISPLAY=:0 /usr/bin/xev -name {window_title} -geometry {gw}x{gh}+{gx}+{gy} >/tmp/xev.log 2>&1 &",
                step_deadline(30.0),
            )

            paint_deadline = step_deadline(75.0)
            best_colors = 0
            best_changed = 0.0
            best_region_changed = 0.0
            saw_title = False
            painted = False
            last_status = ""
            while time.monotonic() < paint_deadline:
                try:
                    last_status = (
                        (
                            await _run_bounded(
                                status_el.text_content(
                                    timeout=_remaining_ms(paint_deadline, "reading display-status")
                                ),
                                paint_deadline,
                                "reading display-status",
                            )
                        )
                        or ""
                    ).strip()
                    if window_title in last_status:
                        saw_title = True
                    snap = await _run_bounded(
                        page.evaluate(SAMPLE_CANVAS_JS, list(XEV_GEOM)),
                        paint_deadline,
                        "sampling painted canvas",
                    )
                except TimeoutError:
                    break
                if snap and snap.get("sample") and snap.get("regionSample"):
                    colors, changed = _compare_canvas_samples(baseline["sample"], snap["sample"])
                    _, region_changed = _compare_canvas_samples(baseline["regionSample"], snap["regionSample"])
                    best_colors = max(best_colors, colors)
                    best_changed = max(best_changed, changed)
                    best_region_changed = max(best_region_changed, region_changed)
                    if saw_title and colors >= 3 and changed >= 0.02 and region_changed >= 0.05:
                        log(
                            f"Mapped X11 window painted! status={last_status!r}, "
                            f"colors={colors}, changed_pixels={changed * 100:.1f}%, "
                            f"window_region_changed={region_changed * 100:.1f}%"
                        )
                        painted = True
                        break
                await _sleep_bounded(0.5, paint_deadline)
            if not painted:
                raise AssertionError(
                    f"X11 window did not paint within timeout: saw_title={saw_title}, "
                    f"best_colors={best_colors}, best_changed={best_changed * 100:.1f}%, "
                    f"best_region_changed={best_region_changed * 100:.1f}%, "
                    f"status={last_status!r}"
                )

            log("Clicking Stop X11…")
            stop_click_dl = step_deadline(30.0)
            await _run_bounded(
                page.locator('[data-testid="display-stop"]').first.click(
                    timeout=_remaining_ms(stop_click_dl, "clicking Stop X11")
                ),
                stop_click_dl,
                "clicking Stop X11",
            )
            stop_deadline = step_deadline(60.0)
            last_status = ""
            stopped_cleanly = False
            while time.monotonic() < stop_deadline:
                try:
                    last_status = (
                        (
                            await _run_bounded(
                                status_el.text_content(
                                    timeout=_remaining_ms(stop_deadline, "reading display-status")
                                ),
                                stop_deadline,
                                "reading display-status",
                            )
                        )
                        or ""
                    ).strip()
                except TimeoutError:
                    break
                low = last_status.lower()
                if "busy" in low:
                    raise AssertionError(f"Stop X11 left desktop image mount busy: {last_status!r}")
                if "x11 idle" in low and window_title not in last_status:
                    log(f"X11 stopped cleanly: {last_status!r}")
                    stopped_cleanly = True
                    break
                await _sleep_bounded(0.4, stop_deadline)
            if not stopped_cleanly:
                raise TimeoutError(f"Timed out waiting for clean Stop X11 idle status; status={last_status!r}")

            log("Verifying post-stop xev fails cleanly without a running X server…")
            # Echo-proof command: typed line contains printf format tokens, never matching `XEV_POST_STOP_RC=\d+`.
            await _type_in_xterm(
                page,
                "DISPLAY=:0 /usr/bin/xev -geometry 10x10 </dev/null >/dev/null 2>&1; printf '%s=%d\\n' XEV_POST_STOP_RC $?",
                step_deadline(30.0),
            )
            rc_match = await _wait_terminal_pattern(
                page, re.compile(r"XEV_POST_STOP_RC=(\d+)"), step_deadline(30.0)
            )
            rc = int(rc_match.group(1))
            if rc == 0:
                raise AssertionError("Post-stop xev unexpectedly exited 0 after Stop X11!")
            log(f"Confirmed post-stop xev exited non-zero (rc={rc}).")

            if console_errors or page_errors:
                raise AssertionError(
                    f"Browser reported errors: console={console_errors!r}, page={page_errors!r}"
                )
        except BaseException:
            smoke_failed = True
            if trace_dir:
                if page is not None:
                    try:
                        await asyncio.wait_for(
                            page.screenshot(path=str(trace_dir / "x11-browser-failure.png")),
                            timeout=teardown_timeout,
                        )
                    except Exception:
                        pass
                    await _save_vm_serial_log(
                        page,
                        trace_dir,
                        "x11-browser-vm-serial.log",
                        teardown_timeout,
                    )
                try:
                    (trace_dir / "x11-browser-errors.txt").write_text(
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
                    await asyncio.wait_for(context.close(), timeout=teardown_timeout)
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"context.close timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"context.close failed: {type(exc).__name__}: {exc}")
            if browser is not None:
                try:
                    await asyncio.wait_for(browser.close(), timeout=teardown_timeout)
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"browser.close timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"browser.close failed: {type(exc).__name__}: {exc}")
            if pw is not None:
                try:
                    await asyncio.wait_for(pw.stop(), timeout=teardown_timeout)
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"playwright.stop timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"playwright.stop failed: {type(exc).__name__}: {exc}")
            else:
                try:
                    await asyncio.wait_for(pw_mgr.__aexit__(None, None, None), timeout=teardown_timeout)
                except (asyncio.TimeoutError, TimeoutError):
                    teardown_errors.append(f"playwright.__aexit__ timed out after {teardown_timeout:.2f}s")
                except Exception as exc:
                    teardown_errors.append(f"playwright.__aexit__ failed: {type(exc).__name__}: {exc}")
            if smoke_failed and teardown_errors:
                try:
                    log(f"Teardown warnings after smoke failure: {'; '.join(teardown_errors)}")
                except Exception:
                    pass
    finally:
        if server is not None:
            try:
                server.shutdown()
            except Exception as exc:
                teardown_errors.append(f"server.shutdown failed: {type(exc).__name__}: {exc}")
            try:
                server.server_close()
            except Exception as exc:
                teardown_errors.append(f"server.server_close failed: {type(exc).__name__}: {exc}")

    if teardown_errors:
        raise RuntimeError(f"Smoke teardown failed: {'; '.join(teardown_errors)}")
    log("PASS: real browser X11 canvas smoke succeeded with 0 errors.")


def run_smoke(*, url: str | None, trace_dir: Path | None, container: str) -> None:
    asyncio.run(run_smoke_async(url=url, trace_dir=trace_dir, container=container))


def main() -> int:
    parser = argparse.ArgumentParser(description="Real-browser live-VM X11 canvas smoke test")
    parser.add_argument("--url", default=None, help="Base URL serving dist/ (optional; starts local server if omitted)")
    parser.add_argument("--trace-dir", type=Path, default=None, help="Directory for failure screenshots/logs")
    parser.add_argument("--container", default="sigviewer", help="Container tool name shipping /usr/bin/xev")
    args = parser.parse_args()
    run_smoke(url=args.url, trace_dir=args.trace_dir, container=args.container)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
