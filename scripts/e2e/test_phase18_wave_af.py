"""Phase 18: Wave AF (True Air-Gapped JupyterLite Shell Precache & 100% READY,
Zero-VM Multi-Label Atlas Volumetry + TSV Export & 3D Volume/Mask Math,
Share Workshop Link Builder in Containers & JupyterLite, and Multi-Model Local AI Manager)."""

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


def _make_nifti_gz(is_label: bool = False) -> bytes:
    nx, ny, nz = 12, 12, 12
    hdr = bytearray(348)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 4 if is_label else 16)  # INT16 or FLOAT32
    struct.pack_into("<h", hdr, 72, 16 if is_label else 32)
    struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    struct.pack_into("<f", hdr, 116, 0.0)
    hdr[123] = 2
    struct.pack_into("<h", hdr, 252, 0)
    struct.pack_into("<h", hdr, 254, 4)  # MNI-152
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
                        fval = 120.0 + float(x)
                    elif 7 <= x <= 8 and 7 <= y <= 8 and 7 <= z <= 8:
                        fval = 240.0 + float(z)
                    else:
                        fval = 0.0
                    voxels.extend(struct.pack("<f", fval))
    return gzip.compress(bytes(hdr) + b"\x00\x00\x00\x00" + bytes(voxels))


def test_43_wave_af_offline_volumetry_math_workshop_links(smoke: SmokeSession) -> None:
    """Wave AF end-to-end: JupyterLite air-gapped shell precache + Multi-Model Local AI Manager,
    NiiVue Multi-Label Atlas Volumetry + TSV export + Zero-VM 3D Volume Math, and Workshop Link Builder."""
    # Isolate parts 1-4 in a dedicated BrowserContext (matching phases 10-17) so opening
    # NiiVue tabs or populating CacheStorage never disturbs the shared `smoke.page` Launcher
    # or frame count when pytest collects `test_phase18` before `test_phase1`.
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # 1. Seed synthetic T1w + 2-label atlas + LUT TSV in /data
        write_workspace_bytes(page, "af_t1.nii.gz", _make_nifti_gz(is_label=False))
        write_workspace_bytes(page, "af_atlas_dseg.nii.gz", _make_nifti_gz(is_label=True))
        write_workspace_bytes(
            page,
            "af_atlas_dseg.tsv",
            b"index\tname\n1\tLeft_ROI\n2\tRight_ROI\n",
        )

        # 2. Verify host bridge runAtlasVolumetry & runVolumeMath (Zero-VM, atomic /data)
        bridge_res = page.evaluate(
            """async () => {
                const b = window.__neurodesk;
                const volu = await b.runAtlasVolumetry({
                    volumePath: "af_t1.nii.gz",
                    labelPath: "af_atlas_dseg.nii.gz",
                });
                const dilated = await b.runVolumeMath({
                    op: "dilate",
                    inputPath: "af_atlas_dseg.nii.gz",
                    radius: 1,
                });
                const zscored = await b.runVolumeMath({
                    op: "zscore",
                    inputPath: "af_t1.nii.gz",
                });
                return { volu, dilated, zscored };
            }"""
        )
        assert bridge_res["volu"]["lutPath"] == "af_atlas_dseg.tsv"
        assert bridge_res["volu"]["result"]["labelCount"] == 2
        rows = bridge_res["volu"]["result"]["rows"]
        assert rows[0]["name"] == "Left_ROI" and rows[0]["voxelCount"] == 27
        assert rows[1]["name"] == "Right_ROI" and rows[1]["voxelCount"] == 8
        assert bridge_res["dilated"]["nonzeroVoxels"] > 35
        assert bridge_res["dilated"]["datatype"] == "int16"
        assert bridge_res["zscored"]["datatype"] == "float32"

        # 3. Open NiiVue on af_t1.nii.gz, add af_atlas_dseg.nii.gz overlay, run Atlas Volumetry UI + Save Volumetry TSV
        lab.locator(".jp-DirListing-item", has_text="af_t1.nii.gz").first.wait_for(state="visible", timeout=15000)
        lab.locator(".jp-DirListing-item", has_text="af_t1.nii.gz").first.dblclick()
        nv = None
        nv_deadline = time.monotonic() + 30.0
        while time.monotonic() < nv_deadline:
            for frame in page.frames:
                if "niivue.html" not in (frame.url or ""):
                    continue
                try:
                    st = frame.evaluate("() => window.ndViewer ? window.ndViewer.state() : null")
                    if st and st.get("ready") and st.get("backgroundPath") == "af_t1.nii.gz":
                        nv = frame
                        break
                except Exception:
                    pass
            if nv is not None:
                break
            page.wait_for_timeout(250)
        assert nv is not None, "Timed out waiting for NiiVue viewer frame for af_t1.nii.gz"
        nv.evaluate('() => window.ndViewer.addOverlay({ path: "af_atlas_dseg.nii.gz", colormap: "hot", opacity: 0.5 })')
        nv.locator('[data-testid="nv-volumetry"]').wait_for(state="visible", timeout=15000)
        nv.locator('[data-testid="nv-volumetry"]').click()
        nv.locator('[data-testid="nv-volumetry-panel"]').wait_for(state="visible", timeout=10000)
        panel_text = nv.locator('[data-testid="nv-volumetry-panel"]').text_content() or ""
        assert "2 label(s)" in panel_text, f"Expected 2 labels in volumetry panel, got: {panel_text!r}"

        nv.locator('[data-testid="nv-volumetry-export"]').click()
        # Poll synchronously via Python + page.evaluate (wait_for_function does not await async predicates).
        tsv_path = "derivatives/af_t1_volumetry.tsv"
        deadline = time.monotonic() + 15.0
        tsv_text = ""
        while time.monotonic() < deadline:
            probe = page.evaluate(
                """async (p) => {
                    try {
                        const st = await window.__neurodesk.stat(p);
                        if (!st || st.dir || !(st.size > 40)) return null;
                        const raw = await window.__neurodesk.read(p);
                        return new TextDecoder().decode(raw);
                    } catch {
                        return null;
                    }
                }""",
                tsv_path,
            )
            if probe:
                tsv_text = probe
                break
            time.sleep(0.25)
        assert tsv_text, f"Expected exported volumetry TSV at /data/{tsv_path}"
        assert (
            "label_id\tlabel_name\tvoxel_count\tvolume_mm3" in tsv_text
            and "\t27\t216\t" in tsv_text
            and "\t8\t64\t" in tsv_text
        ), f"Unexpected exported volumetry TSV content: {tsv_text!r}"

        # 4. Open Offline Readiness dialog -> verify Multi-Model Local AI Manager + Cache JupyterLite Shell
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("Offline / Air-Gapped Workshop Readiness")
        lab.locator(".lm-CommandPalette-item", has_text="Offline / Air-Gapped Workshop Readiness").first.click()
        lab.locator('[data-testid="jupyter-offline-cache-shell"]').wait_for(state="visible", timeout=15000)
        lab.locator('[data-testid="jupyter-offline-local-ai-hw"]').wait_for(state="visible", timeout=10000)
        lab.locator('[data-testid="jupyter-offline-model-Qwen2.5-0.5B-Instruct"]').wait_for(state="visible", timeout=10000)
        lab.locator('[data-testid="jupyter-offline-model-SmolLM2-360M-Instruct"]').wait_for(state="visible", timeout=10000)
        lab.locator('[data-testid="jupyter-offline-model-SmolLM2-135M-Instruct"]').wait_for(state="visible", timeout=10000)

        # Cache JupyterLite Shell -> verifies real precache-manifest.json download into atomic generation cache!
        lab.locator('[data-testid="jupyter-offline-cache-shell"]').click()
        lab.locator('[data-testid="jupyter-offline-app-shell"]', has_text="JupyterLite shell verified").wait_for(
            state="visible",
            timeout=45000,
        )
        app_shell_text = lab.locator('[data-testid="jupyter-offline-app-shell"]').text_content() or ""
        assert "JupyterLite shell verified" in app_shell_text, f"Expected verified shell text, got: {app_shell_text!r}"
        cache_info = page.evaluate(
            """async () => {
                const ptrCache = await caches.open("neurodesk-jupyter-shell-active-v1");
                const ptrUrl = new URL("./jupyter/precache-active.json", location.href).href;
                const reqs = (await ptrCache.keys()).filter(
                    (r) => r.url === ptrUrl || r.url.startsWith(`${ptrUrl}?gen=`),
                );
                if (!reqs.length) return { count: 0, hasIndex: false, hasLabIndex: false, cacheName: null };
                const ptrResp = await ptrCache.match(reqs[reqs.length - 1]);
                if (!ptrResp) return { count: 0, hasIndex: false, hasLabIndex: false, cacheName: null };
                const ptr = await ptrResp.json();
                const c = await caches.open(ptr.cacheName);
                const urls = (await c.keys()).map((r) => new URL(r.url).pathname);
                return {
                    count: urls.length,
                    cacheName: ptr.cacheName,
                    hasIndex: urls.some((u) => u.endsWith("/jupyter/index.html")),
                    hasLabIndex: urls.some((u) => u.endsWith("/jupyter/lab/index.html")),
                };
            }"""
        )
        assert cache_info["count"] >= 600, f"Expected >=600 precached JupyterLite files in active gen cache, got {cache_info}"
        assert cache_info["hasIndex"] and cache_info["hasLabIndex"], (
            f"Active JupyterLite precache generation must include index.html & lab/index.html: {cache_info}"
        )

        # Close offline dialog cleanly
        lab.locator(".jp-Dialog-button", has_text="Close").first.click()
    finally:
        close_context_safely(ctx_jup)

    # 4b. Verify REAL air-gapped offline reload in an isolated BrowserContext against a
    #     cacheable static server (no `Cache-Control: no-store`, no COOP/COEP headers — exact
    #     GitHub Pages model): isolation.js takes control, caches jupyter.html + Vite assets,
    #     caches all 631 JupyterLite files, clears Chromium HTTP cache, shuts down server +
    #     severs network (`set_offline(True)`), reloads jupyter.html, and boots `.jp-LabShell`!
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
    ctx_off = wire_aux_context(smoke, viewport={"width": 1280, "height": 800})
    server_stopped = False
    try:
        page_off = ctx_off.new_page()
        off_errors: list[str] = []
        page_off.on("pageerror", lambda exc: off_errors.append(str(exc)))
        page_off.goto(f"http://127.0.0.1:{off_port}/jupyter.html", wait_until="domcontentloaded", timeout=30000)
        # Wait for isolation.js to register, reload once, and achieve crossOriginIsolated + bridge ready.
        page_off.wait_for_function(
            "() => Boolean(window.crossOriginIsolated && navigator.serviceWorker.controller && window.__neurodesk && window.__neurodesk.cacheJupyterShell)",
            timeout=30000,
        )
        wait_for_jupyter_frame(page_off, timeout_s=45.0).locator(".jp-LabShell").first.wait_for(
            state="visible",
            timeout=45000,
        )
        precache_res = page_off.evaluate("async () => await window.__neurodesk.cacheJupyterShell()")
        assert precache_res["cachedFiles"] >= 600, f"Expected >=600 precached files, got {precache_res}"
        app_check = next((c for c in precache_res["report"]["checks"] if c["id"] == "app-shell"), None)
        assert app_check and app_check["status"] == "ready", f"Expected app-shell READY, got {app_check}"

        # Clear Chromium HTTP cache, shut down the HTTP server, and set the context offline.
        cdp = ctx_off.new_cdp_session(page_off)
        cdp.send("Network.clearBrowserCache")
        off_server.shutdown()
        off_server.server_close()
        server_stopped = True
        ctx_off.set_offline(True)
        off_errors.clear()

        page_off.reload(wait_until="domcontentloaded", timeout=30000)
        page_off.wait_for_function("() => window.crossOriginIsolated === true", timeout=20000)
        off_lab = wait_for_jupyter_frame(page_off, timeout_s=30.0)
        off_lab.locator("#main.jp-LabShell, .jp-LabShell").first.wait_for(
            state="visible",
            timeout=45000,
        )
        assert not off_errors, f"Unexpected pageerror(s) during air-gapped offline reload: {off_errors}"
    finally:
        close_context_safely(ctx_off)
        if not server_stopped:
            off_server.shutdown()
            off_server.server_close()

    # 5. Containers Storage Panel -> Share Workshop Link Builder modal
    base_url = smoke.url.rsplit("/", 1)[0]
    ctx = wire_aux_context(smoke, viewport={"width": 1280, "height": 800})
    try:
        page_c = ctx.new_page()
        page_c.goto(f"{base_url}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=30000)
        page_c.locator("#storage-menu > summary").wait_for(state="visible", timeout=15000)
        page_c.locator("#storage-menu > summary").click()
        page_c.locator("#storage-share-workshop").wait_for(state="visible", timeout=10000)
        page_c.locator("#storage-share-workshop").click()

        dlg = page_c.locator('[data-testid="workshop-link-dialog"]')
        dlg.wait_for(state="visible", timeout=10000)
        url_in = dlg.locator('[data-testid="workshop-link-url"]')
        url_in.fill("https://github.com/neurodesk/workshops/blob/main/day1.neurodesk-session.zip")
        out_val = dlg.locator('[data-testid="workshop-link-output"]').input_value()
        assert "containers.html?bundle=" in out_val, f"Unexpected containers link: {out_val!r}"
        assert "raw.githubusercontent.com" in out_val, f"Expected GitHub blob->raw rewrite: {out_val!r}"

        dlg.locator('[data-testid="workshop-link-view"]').select_option("jupyter")
        out_jup = dlg.locator('[data-testid="workshop-link-output"]').input_value()
        assert "jupyter.html?bundle=" in out_jup, f"Expected jupyter.html target: {out_jup!r}"

        url_in.fill("https://zenodo.org/records/123456/files/workshop.neurodesk-session.zip")
        badge = dlg.locator('[data-testid="workshop-link-badge"]').text_content() or ""
        assert "Curated academic host" in badge, f"Expected trusted host badge for Zenodo, got: {badge!r}"
        dlg.locator('[data-testid="workshop-link-close"]').click()
    finally:
        close_context_safely(ctx)
