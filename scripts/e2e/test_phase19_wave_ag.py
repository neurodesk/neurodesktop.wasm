"""Phase 19: Wave AG (Interactive NiiVue 3D Volume Math UI, Multi-Subject BIDS Cohort
Batch Atlas Volumetry + TSV/Notebook export, Multi-Model Local AI Active Switcher & Runtime
Cache UI, and Air-Gapped Host App Shell Precache + Offline Reload for containers.html)."""

from __future__ import annotations

import functools
import gzip
import http.server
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


def _make_nifti_gz(is_label: bool = False, intensity_offset: float = 0.0) -> bytes:
    nx, ny, nz = 12, 12, 12
    hdr = bytearray(348)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 4 if is_label else 16)
    struct.pack_into("<h", hdr, 72, 16 if is_label else 32)
    struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    struct.pack_into("<f", hdr, 116, 0.0)
    hdr[123] = 2
    struct.pack_into("<h", hdr, 252, 0)
    struct.pack_into("<h", hdr, 254, 4)
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -12.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -12.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -12.0)
    hdr[344:348] = b"n+1\x00"

    voxels = bytearray()
    for z in range(nz):
        for y in range(ny):
            for x in range(nx):
                if is_label:
                    if 3 <= x <= 5 and 3 <= y <= 5 and 3 <= z <= 5:
                        val = 1
                    elif 7 <= x <= 8 and 7 <= y <= 8 and 7 <= z <= 8:
                        val = 2
                    else:
                        val = 0
                    voxels.extend(struct.pack("<h", val))
                else:
                    if 3 <= x <= 5 and 3 <= y <= 5 and 3 <= z <= 5:
                        fval = 120.0 + intensity_offset + float(x)
                    elif 7 <= x <= 8 and 7 <= y <= 8 and 7 <= z <= 8:
                        fval = 240.0 + intensity_offset + float(z)
                    else:
                        fval = 0.0
                    voxels.extend(struct.pack("<f", fval))
    return gzip.compress(bytes(hdr) + b"\x00\x00\x00\x00" + bytes(voxels))


def test_44_wave_ag_math_ui_cohort_volumetry_local_ai_host_offline(smoke: SmokeSession) -> None:
    """Wave AG end-to-end across Tracks 1, 2, 3 & 4 (isolated contexts so shared smoke.page stays untouched)."""
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # 1. Seed single volume + 3-subject BIDS cohort + atlas in /data
        write_workspace_bytes(page, "ag_t1.nii.gz", _make_nifti_gz(is_label=False, intensity_offset=0.0))
        write_workspace_bytes(page, "ag_bids/atlas_dseg.nii.gz", _make_nifti_gz(is_label=True))
        write_workspace_bytes(
            page,
            "ag_bids/atlas_dseg.tsv",
            b"index\tname\n1\tLeft_ROI\n2\tRight_ROI\n",
        )
        for idx, sub in enumerate(("sub-01", "sub-02", "sub-03")):
            write_workspace_bytes(
                page,
                f"ag_bids/{sub}/anat/{sub}_T1w.nii.gz",
                _make_nifti_gz(is_label=False, intensity_offset=float(idx * 10)),
            )

        # Track 1A: Open ag_t1.nii.gz in NiiVue -> toggle Volume Math -> run binarize (min=100) -> verify overlay + output file
        lab.locator(".jp-DirListing-item", has_text="ag_t1.nii.gz").first.wait_for(state="visible", timeout=15000)
        lab.locator(".jp-DirListing-item", has_text="ag_t1.nii.gz").first.dblclick()
        nv = None
        nv_deadline = time.monotonic() + 30.0
        while time.monotonic() < nv_deadline:
            for frame in page.frames:
                if "niivue.html" not in (frame.url or ""):
                    continue
                try:
                    st = frame.evaluate("() => window.ndViewer ? window.ndViewer.state() : null")
                    if st and st.get("ready") and st.get("backgroundPath") == "ag_t1.nii.gz":
                        nv = frame
                        break
                except Exception:
                    pass
            if nv is not None:
                break
            page.wait_for_timeout(250)
        assert nv is not None, "Timed out waiting for NiiVue viewer frame for ag_t1.nii.gz"

        nv.locator('[data-testid="nv-math"]').wait_for(state="visible", timeout=15000)
        nv.locator('[data-testid="nv-math"]').click()
        nv.locator('[data-testid="nv-math-panel"]').wait_for(state="visible", timeout=10000)
        nv.locator('[data-testid="nv-math-op"]').select_option("binarize")
        nv.locator('[data-testid="nv-math-min"]').fill("100")
        nv.locator('[data-testid="nv-math-run"]').click()
        # Wait for the COMPLETED saved summary ("→ /data/..."), not the in-progress "Running binarize…" text.
        nv.locator('[data-testid="nv-math-result"]', has_text="→ /data/").wait_for(state="visible", timeout=20000)
        math_summary = nv.locator('[data-testid="nv-math-result"]').text_content() or ""
        assert "35 vox" in math_summary and "int16" in math_summary, f"Unexpected Volume Math summary: {math_summary!r}"
        # Verify the saved output artifact exists in /data and was attached as a NiiVue preview overlay.
        saved_rel = math_summary.split("→ /data/", 1)[1].split(" ", 1)[0].strip()
        saved_len = page.evaluate(
            "(p) => window.__neurodesk.read(p).then((b) => b ? b.byteLength : 0)",
            saved_rel,
        )
        assert saved_len > 100, f"Expected saved volume math NIfTI at /data/{saved_rel}, got {saved_len} bytes"
        nv_state = nv.evaluate("() => window.ndViewer.state()")
        assert (nv_state.get("volumes") or 0) >= 2, (
            f"Expected saved volume math output {saved_rel} to attach as preview overlay (volumes>=2): {nv_state!r}"
        )

        # Track 1B: Open Cohort Workbench -> select ag_bids -> run Batch Atlas Volumetry -> export TSV + Stats Notebook
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("BIDS Cohort & ROI Summary")
        lab.locator(".lm-CommandPalette-item", has_text="BIDS Cohort & ROI Summary").first.click()
        lab.locator('[data-testid="nd-cohort-root"]').wait_for(state="visible", timeout=15000)
        # Wait until ag_bids appears in root dropdown
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            opts = lab.locator('[data-testid="nd-cohort-root"] option').all_text_contents()
            if any("ag_bids" in o for o in opts):
                break
            page.wait_for_timeout(250)
        lab.locator('[data-testid="nd-cohort-root"]').select_option("ag_bids")
        lab.locator('[data-testid="nd-cohort-atlas-path"]').fill("ag_bids/atlas_dseg.nii.gz")
        lab.locator('[data-testid="cohort-run-volumetry"]').click()
        lab.locator('[data-testid="cohort-volumetry-table"]').wait_for(state="visible", timeout=25000)
        tbl_txt = lab.locator('[data-testid="cohort-volumetry-table"]').text_content() or ""
        assert "Left_ROI" in tbl_txt and "Right_ROI" in tbl_txt, f"Unexpected batch volumetry table: {tbl_txt!r}"

        lab.locator('[data-testid="cohort-export-volumetry"]').click()
        lab.locator('[data-testid="nd-cohort-status"]', has_text="cohort_volumetry.tsv").wait_for(
            state="visible",
            timeout=15000,
        )
        long_tsv = page.evaluate(
            "async () => new TextDecoder().decode(await window.__neurodesk.read('derivatives/cohort_volumetry.tsv'))"
        )
        wide_tsv = page.evaluate(
            "async () => new TextDecoder().decode(await window.__neurodesk.read('derivatives/cohort_volumetry_wide.tsv'))"
        )
        assert "sub-01" in long_tsv and "sub-02" in long_tsv and "sub-03" in long_tsv, (
            f"Expected all 3 subjects in long TSV: {long_tsv!r}"
        )
        assert "roi1_Left_ROI_mm3" in wide_tsv and "roi2_Right_ROI_mm3" in wide_tsv, (
            f"Expected wide ROI columns in wide TSV: {wide_tsv!r}"
        )
        assert lab.locator('[data-testid="cohort-volumetry-notebook"]').is_enabled(), (
            "Expected Volumetry Stats Notebook button to be enabled after batch volumetry"
        )
        if not smoke.skip_vm:
            lab.locator('[data-testid="cohort-volumetry-notebook"]').click()
            lab.locator(".jp-NotebookPanel:visible").first.wait_for(state="visible", timeout=20000)
            nb_raw = page.evaluate(
                "async () => new TextDecoder().decode(await window.__neurodesk.read('derivatives/cohort_volumetry_stats.ipynb'))"
            )
            assert "cohort_volumetry.tsv" in nb_raw, "Expected exported volumetry stats notebook to reference TSV"

        # Verify lazy-loaded Neurodesk Tools & Modules sidebar (Track 4) hydrates cleanly on click!
        lab.locator("[data-id='neurodesk-tools-panel'], [title='Neurodesk Tools & Modules']").first.click()
        lab.locator(".nd-tools-panel:visible").first.wait_for(state="visible", timeout=15000)

        # Track 2: Offline Readiness dialog -> verify Cache AI Runtime button & One-Click Model Switcher
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("Offline / Air-Gapped Workshop Readiness")
        lab.locator(".lm-CommandPalette-item", has_text="Offline / Air-Gapped Workshop Readiness").first.click()
        lab.locator('[data-testid="jupyter-offline-cache-ai-runtime"]').wait_for(state="visible", timeout=15000)
        use_smol = lab.locator('[data-testid="jupyter-offline-use-SmolLM2-135M-Instruct"]')
        use_smol.wait_for(state="visible", timeout=10000)
        use_smol.click()
        assert (
            lab.locator('[data-testid="jupyter-offline-model-SmolLM2-135M-Instruct"]').get_attribute("data-active")
            == "true"
        ), "Expected SmolLM2-135M-Instruct to become active local model"
        lab.locator(".jp-Dialog-button", has_text="Close").first.click()
    finally:
        close_context_safely(ctx_jup)

    # Track 3: Real air-gapped offline reload of `containers.html` after clicking "Cache App Shells"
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
    # Use a standalone context (not `wire_aux_context`) because the default non-`noboot`
    # offline boot of `containers.html` intentionally initializes `ContainerRuntime` from the
    # verified host precache and attempts CVMFS probes (which are expected to fail offline);
    # instead we explicitly assert ZERO `pageerror`s and ZERO failed same-origin requests!
    ctx_off = smoke.browser.new_context(viewport={"width": 1280, "height": 800})
    server_stopped = False
    try:
        page_c = ctx_off.new_page()
        off_errors: list[str] = []
        off_origin_failures: list[str] = []
        off_origin_ok_urls: list[str] = []
        off_origin = f"http://127.0.0.1:{off_port}/"
        page_c.on("pageerror", lambda exc: off_errors.append(str(exc)))
        page_c.on(
            "requestfailed",
            lambda req: off_origin_failures.append(f"{req.url} ({req.failure})")
            if req.url.startswith(off_origin)
            else None,
        )
        page_c.on(
            "response",
            lambda resp: off_origin_ok_urls.append(resp.url)
            if resp.url.startswith(off_origin) and resp.status == 200
            else None,
        )
        page_c.goto(f"http://127.0.0.1:{off_port}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=30000)
        page_c.wait_for_function(
            "() => Boolean(navigator.serviceWorker && navigator.serviceWorker.controller)",
            timeout=30000,
        )
        page_c.locator("#storage-menu > summary").wait_for(state="visible", timeout=15000)
        page_c.locator("#storage-menu > summary").click()
        cache_btn = page_c.locator('[data-testid="storage-offline-cache-shells"]')
        cache_btn.wait_for(state="visible", timeout=10000)
        cache_btn.click()
        page_c.locator("#storage-note", has_text="host app shell file(s)").wait_for(state="visible", timeout=30000)

        # Clear opportunistic shell/asset caches + Chromium HTTP cache so reload MUST be served
        # strictly from the verified `neurodesk-host-shell-gen-*` precache generation.
        page_c.evaluate(
            """async () => {
                await caches.delete('neurodesk-shell-v1');
                await caches.delete('neurodesk-vite-assets-v1');
            }"""
        )
        cdp = ctx_off.new_cdp_session(page_c)
        cdp.send("Network.clearBrowserCache")
        off_server.shutdown()
        off_server.server_close()
        server_stopped = True
        ctx_off.set_offline(True)
        off_errors.clear()
        off_origin_failures.clear()

        page_c.reload(wait_until="domcontentloaded", timeout=30000)
        page_c.wait_for_function("() => window.crossOriginIsolated === true", timeout=20000)
        page_c.locator("#storage-menu > summary").wait_for(state="visible", timeout=20000)
        assert not off_errors, f"Unexpected pageerror(s) during air-gapped containers.html?noboot=1 reload: {off_errors}"
        assert not off_origin_failures, (
            f"Same-origin request(s) failed during air-gapped containers.html?noboot=1 reload: {off_origin_failures}"
        )

        # Also verify DEFAULT (non-noboot) containers.html loads its dynamic startup modules
        # (`runtime-boot-*`, `form-*`, `sql-wasm-*`) strictly from the verified
        # `neurodesk-host-shell-gen-*` cache while completely offline with positive HTTP 200 proof!
        off_origin_ok_urls.clear()
        page_c.goto(f"http://127.0.0.1:{off_port}/containers.html", wait_until="domcontentloaded", timeout=30000)
        page_c.wait_for_function("() => window.crossOriginIsolated === true", timeout=20000)
        page_c.locator("#storage-menu > summary").wait_for(state="visible", timeout=20000)
        boot_deadline = time.monotonic() + 15.0
        while time.monotonic() < boot_deadline:
            has_rb = any("/assets/runtime-boot-" in u for u in off_origin_ok_urls)
            has_form = any("/assets/form-" in u for u in off_origin_ok_urls)
            has_sql_wasm = any("/assets/sql-wasm-" in u and u.endswith(".wasm") for u in off_origin_ok_urls)
            if has_rb and has_form and has_sql_wasm:
                break
            page_c.wait_for_timeout(150)
        assert any("/assets/runtime-boot-" in u for u in off_origin_ok_urls), (
            f"Expected default offline containers.html to serve runtime-boot-* with HTTP 200; got: {off_origin_ok_urls!r}"
        )
        assert any("/assets/form-" in u for u in off_origin_ok_urls), (
            f"Expected default offline containers.html to serve form-* with HTTP 200; got: {off_origin_ok_urls!r}"
        )
        assert any("/assets/sql-wasm-" in u and u.endswith(".wasm") for u in off_origin_ok_urls), (
            f"Expected default offline containers.html to serve sql-wasm-*.wasm with HTTP 200; got: {off_origin_ok_urls!r}"
        )
        runtime_txt = page_c.locator("#runtime").text_content() or ""
        assert "Failed to load" not in runtime_txt and "dynamically imported module" not in runtime_txt, (
            f"Unexpected module load failure in #runtime during offline containers.html boot: {runtime_txt!r}"
        )
        assert not off_errors, f"Unexpected pageerror(s) during air-gapped default containers.html boot: {off_errors}"
        assert not off_origin_failures, (
            f"Same-origin startup asset(s) failed during air-gapped default containers.html boot: {off_origin_failures}"
        )
    finally:
        close_context_safely(ctx_off)
        if not server_stopped:
            off_server.shutdown()
            off_server.server_close()
