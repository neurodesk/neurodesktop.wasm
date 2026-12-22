"""Phase 20: Wave AH (Zero-VM BIDS EEG Cohort Spectral/Bandpower Workbench + TSV export,
One-Click Zero-Egress Local AI Activation in Jupyternaut, and Desktop `index.html` Full
Air-Gapped Offline Precache + Workshop Share Parity)."""

from __future__ import annotations

import functools
import http.server
import math
import pathlib
import socketserver
import struct
import threading
import time

from .harness import (
    SmokeSession,
    close_context_safely,
    wait_for_jupyter_frame,
    wire_aux_context,
    write_workspace_bytes,
)


def _pad_ascii(text: str, length: int) -> bytes:
    raw = text.encode("ascii", errors="replace")[:length]
    return raw + b" " * (length - len(raw))


def _make_edf(freq_hz: float, duration_sec: int = 4, fs_hz: int = 128) -> bytes:
    channels = ["O1", "O2"]
    ns = len(channels)
    header_bytes = 256 + ns * 256
    hdr = bytearray()
    hdr.extend(_pad_ascii("0", 8))
    hdr.extend(_pad_ascii("X X X X", 80))
    hdr.extend(_pad_ascii("Startdate 01-JAN-2026 X X X", 80))
    hdr.extend(_pad_ascii("01.01.26", 8))
    hdr.extend(_pad_ascii("00.00.00", 8))
    hdr.extend(_pad_ascii(str(header_bytes), 8))
    hdr.extend(_pad_ascii("", 44))
    hdr.extend(_pad_ascii(str(duration_sec), 8))
    hdr.extend(_pad_ascii("1", 8))
    hdr.extend(_pad_ascii(str(ns), 4))

    for ch in channels:
        hdr.extend(_pad_ascii(ch, 16))
    for _ in channels:
        hdr.extend(_pad_ascii("AgAgCl", 80))
    for _ in channels:
        hdr.extend(_pad_ascii("uV", 8))
    for _ in channels:
        hdr.extend(_pad_ascii("-1000", 8))
    for _ in channels:
        hdr.extend(_pad_ascii("1000", 8))
    for _ in channels:
        hdr.extend(_pad_ascii("-32768", 8))
    for _ in channels:
        hdr.extend(_pad_ascii("32767", 8))
    for _ in channels:
        hdr.extend(_pad_ascii("", 80))
    for _ in channels:
        hdr.extend(_pad_ascii(str(fs_hz), 8))
    for _ in channels:
        hdr.extend(_pad_ascii("", 32))

    data = bytearray()
    for rec in range(duration_sec):
        for _ in channels:
            for s in range(fs_hz):
                t = rec + s / fs_hz
                val_uv = 25.0 * math.sin(2.0 * math.pi * freq_hz * t)
                norm = (val_uv - (-1000.0)) / 2000.0
                dig = max(-32768, min(32767, round(-32768 + norm * 65535)))
                data.extend(struct.pack("<h", dig))
    return bytes(hdr) + bytes(data)


def test_45_wave_ah_eeg_cohort_local_ai_activation_desktop_offline(smoke: SmokeSession) -> None:
    """Wave AH end-to-end across Tracks 1, 2 & 3 in isolated browser contexts."""
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # Track 1: Seed 4-subject BIDS EEG cohort (sub-01..sub-03 alpha 10 Hz, sub-04 beta 20 Hz outlier)
        alpha_edf = _make_edf(10.0, duration_sec=4)
        beta_edf = _make_edf(20.0, duration_sec=4)
        write_workspace_bytes(page, "ah_bids_eeg/sub-01/ses-01/eeg/sub-01_ses-01_eeg.edf", alpha_edf)
        write_workspace_bytes(page, "ah_bids_eeg/sub-01/ses-02/eeg/sub-01_ses-02_eeg.edf", alpha_edf)
        write_workspace_bytes(page, "ah_bids_eeg/sub-02/eeg/sub-02_eeg.edf", alpha_edf)
        write_workspace_bytes(page, "ah_bids_eeg/sub-03/eeg/sub-03_eeg.edf", alpha_edf)
        write_workspace_bytes(page, "ah_bids_eeg/sub-04/eeg/sub-04_eeg.edf", beta_edf)

        # Open BIDS Cohort & ROI Summary workbench -> run Batch EEG Bandpower
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("BIDS Cohort & ROI Summary")
        lab.locator(".lm-CommandPalette-item", has_text="BIDS Cohort & ROI Summary").first.click()
        lab.locator('[data-testid="nd-cohort-root"]').wait_for(state="visible", timeout=15000)

        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            opts = lab.locator('[data-testid="nd-cohort-root"] option').all_text_contents()
            if any("ah_bids_eeg" in o for o in opts):
                break
            page.wait_for_timeout(250)
        lab.locator('[data-testid="nd-cohort-root"]').select_option("ah_bids_eeg")
        lab.locator('[data-testid="cohort-run-eeg"]').click()
        lab.locator('[data-testid="cohort-eeg-table"]').wait_for(state="visible", timeout=25000)
        eeg_tbl = lab.locator('[data-testid="cohort-eeg-table"]').text_content() or ""
        assert "Alpha" in eeg_tbl and "Beta" in eeg_tbl and "Peak Alpha Freq" in eeg_tbl, (
            f"Unexpected cohort EEG table: {eeg_tbl!r}"
        )
        assert "sub-04" in eeg_tbl, f"Expected sub-04 flagged as outlier in cohort EEG table: {eeg_tbl!r}"

        # Export EEG Bandpower TSVs and verify both long & wide files in /data
        lab.locator('[data-testid="cohort-export-eeg"]').click()
        lab.locator('[data-testid="nd-cohort-status"]', has_text="cohort_eeg_bandpower.tsv").wait_for(
            state="visible",
            timeout=15000,
        )
        long_tsv = page.evaluate(
            "async () => new TextDecoder().decode(await window.__neurodesk.read('derivatives/cohort_eeg_bandpower.tsv'))"
        )
        wide_tsv = page.evaluate(
            "async () => new TextDecoder().decode(await window.__neurodesk.read('derivatives/cohort_eeg_bandpower_wide.tsv'))"
        )
        assert "sub-01" in long_tsv and "sub-04" in long_tsv and "alpha_rel_pct" in long_tsv, (
            f"Unexpected long EEG TSV: {long_tsv[:300]!r}"
        )
        assert "peak_alpha_hz" in wide_tsv and "sub-03" in wide_tsv, (
            f"Unexpected wide EEG TSV: {wide_tsv[:300]!r}"
        )
        assert lab.locator('[data-testid="cohort-eeg-notebook"]').is_enabled(), (
            "Expected EEG Stats Notebook button to be enabled after batch EEG bandpower"
        )

        # Track 3: Open Offline Readiness dialog -> verify 1-click Local AI activation & Preload button
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("Offline / Air-Gapped Workshop Readiness")
        lab.locator(".lm-CommandPalette-item", has_text="Offline / Air-Gapped Workshop Readiness").first.click()

        activate_btn = lab.locator('[data-testid="jupyter-offline-activate-local-ai"]')
        preload_btn = lab.locator('[data-testid="jupyter-offline-preload-model"]')
        activate_btn.wait_for(state="visible", timeout=15000)
        preload_btn.wait_for(state="visible", timeout=10000)
        assert activate_btn.is_enabled(), "Expected Activate in AI Chat button to be enabled with Jupyternaut loaded"
        activate_btn.click()
        # Wait for the COMPLETED activation message ("zero egress"), not the transient "Activating…" text.
        lab.locator(
            '[data-testid="jupyter-offline-local-ai-active-status"]',
            has_text="zero egress",
        ).wait_for(state="visible", timeout=15000)
        active_txt = lab.locator('[data-testid="jupyter-offline-local-ai-active-status"]').text_content() or ""
        assert "neurodesk local" in active_txt.lower() and (
            "activated" in active_txt.lower() or "active" in active_txt.lower()
        ), f"Unexpected 1-click Local AI activation status: {active_txt!r}"
        lab.locator(".jp-Dialog-button", has_text="Close").first.click()
    finally:
        close_context_safely(ctx_jup)

    # Track 2: Desktop `index.html` full Workshop Share + real air-gapped offline reload
    dist_dir = pathlib.Path(__file__).resolve().parents[2] / "dist"

    class _QuietHandler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            pass

    class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    off_server = _ThreadedServer(("127.0.0.1", 0), functools.partial(_QuietHandler, directory=str(dist_dir)))
    off_port = off_server.server_address[1]
    threading.Thread(target=off_server.serve_forever, daemon=True).start()

    ctx_off = smoke.browser.new_context(viewport={"width": 1280, "height": 800})
    server_stopped = False
    try:
        page_d = ctx_off.new_page()
        off_errors: list[str] = []
        off_origin_failures: list[str] = []
        off_origin_ok_urls: list[str] = []
        off_origin = f"http://127.0.0.1:{off_port}/"
        page_d.on("pageerror", lambda exc: off_errors.append(str(exc)))
        page_d.on(
            "requestfailed",
            lambda req: off_origin_failures.append(f"{req.url} ({req.failure})")
            if req.url.startswith(off_origin) and "/images/" not in req.url
            else None,
        )
        page_d.on(
            "response",
            lambda resp: off_origin_ok_urls.append(resp.url)
            if resp.url.startswith(off_origin) and resp.status == 200
            else None,
        )

        desktop_url = f"http://127.0.0.1:{off_port}/index.html"
        page_d.goto(desktop_url, wait_until="domcontentloaded", timeout=30000)
        page_d.wait_for_function(
            "() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller) && window.crossOriginIsolated === true",
            timeout=30000,
        )

        # Open Desktop Session drawer (#diagnostics) and Workspace /data storage details
        page_d.locator("#diagnostics > summary").wait_for(state="visible", timeout=15000)
        page_d.locator("#diagnostics > summary").click()
        page_d.locator("#desktop-data-storage > summary").wait_for(state="visible", timeout=10000)
        page_d.locator("#desktop-data-storage > summary").click()

        # Verify Share Workshop Link modal opens from Desktop with view defaulting to "desktop"
        page_d.locator("#desktop-share-workshop").wait_for(state="visible", timeout=10000)
        page_d.locator("#desktop-share-workshop").click()
        dlg = page_d.locator('[data-testid="workshop-link-dialog"]')
        dlg.wait_for(state="visible", timeout=10000)
        view_sel = dlg.locator("select").first
        assert view_sel.input_value() == "desktop", f"Expected desktop view default, got {view_sel.input_value()!r}"
        dlg.get_by_role("button", name="Close").first.click()
        dlg.wait_for(state="hidden", timeout=5000)

        # Open Offline readiness panel and click Cache App Shells (Offline)
        page_d.locator("#desktop-offline-readiness").click()
        page_d.locator("#desktop-offline-cache-shells").wait_for(state="visible", timeout=15000)
        page_d.locator("#desktop-offline-cache-jupyter").wait_for(state="visible", timeout=5000)
        page_d.locator("#desktop-offline-cache-shells").click()
        page_d.locator("#desktop-usage-note", has_text="host app shell file(s)").wait_for(
            state="visible",
            timeout=60000,
        )

        # Delete opportunistic SW caches + clear Chromium HTTP cache so ONLY the verified host precache can serve reload
        page_d.evaluate(
            """async () => {
                await caches.delete('neurodesk-shell-v1');
                await caches.delete('neurodesk-vite-assets-v1');
            }"""
        )
        cdp = ctx_off.new_cdp_session(page_d)
        cdp.send("Network.clearBrowserCache")

        # Shut down the static server completely and switch browser context offline
        off_server.shutdown()
        off_server.server_close()
        server_stopped = True
        ctx_off.set_offline(True)

        off_errors.clear()
        off_origin_failures.clear()
        off_origin_ok_urls.clear()

        page_d.goto(desktop_url, wait_until="domcontentloaded", timeout=30000)
        page_d.wait_for_function("() => window.crossOriginIsolated === true", timeout=15000)
        boot_deadline = time.monotonic() + 15.0
        while time.monotonic() < boot_deadline:
            has_idx = any("/assets/index-" in u and u.endswith(".js") for u in off_origin_ok_urls)
            has_boot = any("/assets/desktop-boot-" in u and u.endswith(".js") for u in off_origin_ok_urls)
            if has_idx and has_boot:
                break
            page_d.wait_for_timeout(150)
        assert any("/assets/index-" in u and u.endswith(".js") for u in off_origin_ok_urls), (
            f"Expected offline index.html to serve assets/index-*.js with HTTP 200; got: {off_origin_ok_urls!r}"
        )
        assert any("/assets/desktop-boot-" in u and u.endswith(".js") for u in off_origin_ok_urls), (
            f"Expected offline index.html to serve assets/desktop-boot-*.js with HTTP 200; got: {off_origin_ok_urls!r}"
        )
        page_d.locator("#diagnostics > summary").wait_for(state="visible", timeout=15000)
        page_d.locator("#diagnostics > summary").click()
        page_d.locator("#desktop-data-storage > summary").click()
        page_d.locator("#desktop-share-workshop").wait_for(state="visible", timeout=10000)
        # Exercise offline Desktop actions end-to-end: Share Workshop Export + Offline Readiness + Prepare Offline Workshop!
        page_d.locator("#desktop-share-workshop").click()
        off_dlg = page_d.locator('[data-testid="workshop-link-dialog"]')
        off_dlg.wait_for(state="visible", timeout=10000)
        off_dlg.locator('[data-testid="workshop-link-export-btn"]').click()
        off_dlg.get_by_text("Exported ", exact=False).first.wait_for(state="visible", timeout=15000)
        off_dlg.get_by_role("button", name="Close").first.click()
        off_dlg.wait_for(state="hidden", timeout=5000)

        page_d.locator("#desktop-offline-readiness").click()
        page_d.locator("#desktop-prepare-offline").wait_for(state="visible", timeout=10000)
        page_d.locator("#desktop-prepare-offline").click()
        page_d.locator("#desktop-usage-note", has_text="Offline workshop prepared:").wait_for(
            state="visible",
            timeout=15000,
        )
        assert not off_errors, f"Unexpected pageerror(s) during air-gapped Desktop reload: {off_errors!r}"
        assert not off_origin_failures, (
            f"Unexpected same-origin app-shell failure(s) during air-gapped Desktop reload: {off_origin_failures!r}"
        )
    finally:
        close_context_safely(ctx_off)
        if not server_stopped:
            off_server.shutdown()
            off_server.server_close()
