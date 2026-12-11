"""Phase 17: Wave AE (Eager-bundle relief + 15 zero-egress AI tools + Local AI cache UI,
NiiVue v5 interactive histogram + quantitative NMI/Dice RegQC + Save QC PNG,
Hosted Session Bundle ?bundle=<url> conflict-aware import, and VS Code native EEG + NiiVue v5 panes)."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import struct
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit

from .harness import (
    SmokeSession,
    close_context_safely,
    wait_for_jupyter_frame,
    wait_for_niivue_frames,
    wire_aux_context,
    write_workspace_bytes,
)


def _make_synthetic_nifti_gz(shift_x: int = 0) -> bytes:
    nx, ny, nz = 18, 18, 18
    hdr = bytearray(348)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 16)  # DT_FLOAT32
    struct.pack_into("<h", hdr, 72, 32)
    struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<f", hdr, 112, 1.0)
    struct.pack_into("<f", hdr, 116, 0.0)
    hdr[123] = 2
    struct.pack_into("<h", hdr, 252, 1)
    struct.pack_into("<h", hdr, 254, 1)
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -18.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -18.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -18.0)
    hdr[344:348] = b"n+1\x00"

    voxels = bytearray()
    cx = 9 + shift_x
    for z in range(nz):
        for y in range(ny):
            for x in range(nx):
                dx, dy, dz = x - cx, y - 9, z - 9
                r2 = dx * dx + dy * dy + dz * dz
                if r2 <= 30:
                    val = 10.0 if r2 <= 4 else float(80 + x * 2 + y + z)
                else:
                    val = 0.0
                voxels.extend(struct.pack("<f", val))
    return gzip.compress(bytes(hdr) + b"\x00\x00\x00\x00" + bytes(voxels))


def _make_synthetic_edf() -> bytes:
    num_signals = 2
    samples_per_rec = 100
    num_records = 2
    header_bytes = 256 + num_signals * 256

    def pad(s: str, n: int) -> str:
        return s[:n].ljust(n)

    hdr = (
        pad("0", 8)
        + pad("sub-01", 80)
        + pad("Startdate 01-JAN-2026", 80)
        + pad("01.01.26", 8)
        + pad("12.00.00", 8)
        + pad(str(header_bytes), 8)
        + pad("EDF+C", 44)
        + pad(str(num_records), 8)
        + pad("1", 8)
        + pad(str(num_signals), 4)
    )
    hdr += pad("Fp1", 16) + pad("Fp2", 16)
    hdr += pad("AgAgCl", 80) + pad("AgAgCl", 80)
    hdr += pad("uV", 8) + pad("uV", 8)
    hdr += pad("-500", 8) + pad("-500", 8)
    hdr += pad("500", 8) + pad("500", 8)
    hdr += pad("-32768", 8) + pad("-32768", 8)
    hdr += pad("32767", 8) + pad("32767", 8)
    hdr += pad("HP:0.1Hz", 80) + pad("HP:0.1Hz", 80)
    hdr += pad(str(samples_per_rec), 8) + pad(str(samples_per_rec), 8)
    hdr += pad("", 32) + pad("", 32)
    assert len(hdr) == header_bytes

    data = bytearray()
    for _ in range(num_records):
        for s in range(samples_per_rec):
            val = 3000 if (s % 10) < 5 else -3000
            data.extend(struct.pack("<h", val))
        for s in range(samples_per_rec):
            val = 1500 if (s % 20) < 10 else -1500
            data.extend(struct.pack("<h", val))
    return hdr.encode("ascii") + bytes(data)


def _make_hosted_session_zip(filename: str, content: bytes) -> bytes:
    digest = hashlib.sha256(content).hexdigest()
    manifest = {
        "schemaVersion": 1,
        "createdAt": "2026-12-11T00:00:00.000Z",
        "sourceView": "jupyter",
        "pinnedContainers": [],
        "files": [
            {
                "path": filename,
                "sizeBytes": len(content),
                "sha256": digest,
                "category": "bids-meta",
            }
        ],
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        zf.writestr("neurodesk-session.json", json.dumps(manifest, indent=2))
        zf.writestr(filename, content)
    return buf.getvalue()


def test_42_wave_ae_all_tracks(smoke: SmokeSession, tmp_path: Path) -> None:
    print(
        "[42/42] Testing Wave AE (NiiVue v5 Histogram + Quantitative RegQC + PNG report, "
        "Offline Local AI Cache UI, ?bundle= Hosted Workshop Import, VS Code native EEG & NiiVue v5)...",
        flush=True,
    )
    parts = urlsplit(smoke.url)
    base_url = f"{parts.scheme}://{parts.netloc}"

    # ------------------------------------------------------------------
    # Track 2 & Track 3: JupyterLite NiiVue v5 + Brain Mask Bridge + Offline Local AI Cache UI
    # ------------------------------------------------------------------
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        base_nii = _make_synthetic_nifti_gz(shift_x=0)
        overlay_nii = _make_synthetic_nifti_gz(shift_x=1)
        write_workspace_bytes(page, "ae_base.nii.gz", base_nii)
        write_workspace_bytes(page, "ae_overlay.nii.gz", overlay_nii)

        # Verify headless Zero-VM brain mask via host bridge
        mask_res = page.evaluate("() => window.__neurodesk.runBrainMask('ae_base.nii.gz')")
        assert mask_res["brainVoxels"] > 30, f"Unexpected headless brain mask result: {mask_res}"
        assert mask_res["geometryPreservedFromRawHeader"] is True
        assert mask_res["maskPath"].endswith("_brainmask.nii.gz")

        # Open NiiVue on ae_base.nii.gz and add ae_overlay.nii.gz
        lab.locator(".jp-DirListing-item", has_text="ae_base.nii.gz").first.wait_for(state="visible", timeout=15000)
        lab.locator(".jp-DirListing-item", has_text="ae_base.nii.gz").first.dblclick()
        nv_frames = wait_for_niivue_frames(page, 1, timeout_s=30.0)
        nv = nv_frames[0]
        nv.wait_for_function("() => window.ndViewer && window.ndViewer.state().ready === true", timeout=30000)

        # Track 3A: Interactive Voxel Histogram + Percentile Auto-Windowing (starts hidden, toggles cleanly)
        hist_panel = nv.locator('[data-testid="nv-hist-panel"]')
        assert not hist_panel.is_visible(), "Histogram panel must be hidden until Hist toggle is clicked"
        nv.locator('[data-testid="nv-hist-toggle"]').click()
        hist_panel.wait_for(state="visible", timeout=10000)
        nv.locator('[data-testid="nv-hist-p1-99"]').click()
        hist = nv.evaluate("() => window.ndViewer.getVolumeHistogram()")
        assert hist and len(hist["bins"]) == 64, f"Expected 64-bin histogram, got: {hist}"
        assert hist["sampleCount"] > 50
        nv.locator('[data-testid="nv-hist-toggle"]').click()
        hist_panel.wait_for(state="hidden", timeout=10000)

        # Track 3B: Quantitative Registration QC (NMI + Dice) + Save QC PNG Report Card
        nv.evaluate("() => window.ndViewer.addOverlay({ path: 'ae_overlay.nii.gz', colormap: 'hot', opacity: 0.6 })")
        nv.locator('[data-testid="nv-regqc-metrics"]').wait_for(state="visible", timeout=15000)
        metrics_text = nv.locator('[data-testid="nv-regqc-metrics"]').inner_text()
        assert "NMI" in metrics_text and "Dice" in metrics_text, f"Missing NMI/Dice pill text: {metrics_text}"
        metrics = nv.evaluate("() => window.ndViewer.getRegQcMetrics()")
        assert metrics and 1.0 <= metrics["nmi"] <= 2.01 and 0.4 < metrics["dice"] <= 1.0, f"Bad RegQC metrics: {metrics}"

        nv.locator('[data-testid="nv-regqc-export"]').click()
        qc_entries = []
        for _ in range(40):
            qc_entries = page.evaluate("() => window.__neurodesk.list('qc').catch(() => [])")
            if any(e["name"].endswith("_regqc.png") and (e.get("size") or 0) > 100 for e in qc_entries):
                break
            page.wait_for_timeout(250)
        png_entry = next((e for e in qc_entries if e["name"].endswith("_regqc.png")), None)
        assert png_entry is not None, f"Expected *_regqc.png inside /data/qc, found: {qc_entries}"
        png_head = page.evaluate(
            "(p) => window.__neurodesk.read(p).then((b) => Array.from(b.slice(0, 8)))",
            png_entry["path"],
        )
        assert png_head == [137, 80, 78, 71, 13, 10, 26, 10], f"Expected PNG magic bytes, got {png_head}"

        # Track 2: Offline Workshop Readiness Dialog — Local AI Cache Controls
        lab.locator("#jp-top-panel").first.click()
        page.keyboard.press("Control+Shift+C")
        pal = lab.locator(".lm-CommandPalette-input").first
        pal.wait_for(state="visible", timeout=10000)
        pal.fill("Offline / Air-Gapped Workshop Readiness")
        lab.locator(".lm-CommandPalette-item", has_text="Offline / Air-Gapped Workshop Readiness").first.click()
        lab.locator('[data-testid="jupyter-offline-local-ai-model"]').wait_for(state="visible", timeout=15000)
        assert lab.locator('[data-testid="jupyter-offline-cache-local-ai"]').is_visible()
        assert lab.locator('[data-testid="jupyter-offline-clear-local-ai"]').is_visible()
    finally:
        close_context_safely(ctx_jup)

    # ------------------------------------------------------------------
    # Track 4: Hosted Session Bundle (?bundle=<loopback-zip-url>) Conflict-Aware Import
    # ------------------------------------------------------------------
    zip_bytes = _make_hosted_session_zip("dataset_description.json", b'{"Name":"Wave AE Workshop","BIDSVersion":"1.9.0"}\n')

    class _BundleHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(len(zip_bytes)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
            self.end_headers()
            self.wfile.write(zip_bytes)

        def log_message(self, format: str, *args: object) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), _BundleHandler)
    port = server.server_address[1]
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    ctx_bundle = wire_aux_context(smoke)
    try:
        page_c = ctx_bundle.new_page()
        bundle_url = f"http://127.0.0.1:{port}/ae_workshop.neurodesk-session.zip"
        page_c.goto(f"{base_url}/containers.html?noboot=1&bundle={quote(bundle_url, safe='')}", wait_until="domcontentloaded")
        dlg = page_c.locator('[data-testid="hosted-bundle-dialog"]')
        dlg.wait_for(state="visible", timeout=20000)
        assert "ae_workshop.neurodesk-session.zip" in dlg.inner_text()
        assert "dataset_description.json" in dlg.inner_text()
        # File must NOT exist in Explorer before user clicks Import!
        assert page_c.locator("#tree", has_text="dataset_description.json").count() == 0
        dlg.locator('button[data-action="skip"]').click()
        dlg.wait_for(state="hidden", timeout=10000)
        page_c.locator("#tree", has_text="dataset_description.json").wait_for(state="visible", timeout=15000)
        assert "bundle=" not in page_c.url

        # Enable OPFS /data persistence so dataset_description.json survives reload, then re-open ?bundle= -> conflict preview
        persist_cb = page_c.locator("#persist-data")
        if not persist_cb.is_checked():
            persist_cb.check()
        page_c.wait_for_function(
            "() => { const cb = document.querySelector('#persist-data'); return Boolean(cb && cb.checked && !cb.disabled); }",
            timeout=15000,
        )
        page_c.wait_for_timeout(500)
        page_c.goto(f"{base_url}/containers.html?noboot=1&bundle={quote(bundle_url, safe='')}", wait_until="domcontentloaded")
        dlg2 = page_c.locator('[data-testid="hosted-bundle-dialog"]')
        dlg2.wait_for(state="visible", timeout=20000)
        assert "Conflicts:" in dlg2.inner_text()
        assert dlg2.locator('button[data-action="overwrite"]').is_visible()
        dlg2.locator('button[data-action="skip"]').click()
        dlg2.wait_for(state="hidden", timeout=10000)
    finally:
        close_context_safely(ctx_bundle)
        server.shutdown()
        server.server_close()

    # ------------------------------------------------------------------
    # Track 5: VS Code Native EEG Viewer & Upgraded NiiVue v5 Iframe Pane
    # ------------------------------------------------------------------
    ctx_vsc = wire_aux_context(smoke)
    try:
        page_v = ctx_vsc.new_page()
        page_v.goto(f"{base_url}/vscode.html?noboot=1&e2e=1", wait_until="domcontentloaded")
        page_v.wait_for_function("() => Boolean(window.__neurodeskVscodeE2E)", timeout=45000)

        edf_bytes = _make_synthetic_edf()
        nifti_bytes = _make_synthetic_nifti_gz(shift_x=0)
        page_v.evaluate(
            "([name, arr]) => window.__neurodeskVscodeE2E.writeMemoryBytes(name, arr)",
            ["sub-01_rest_eeg.edf", list(edf_bytes)],
        )
        page_v.evaluate(
            "([name, arr]) => window.__neurodeskVscodeE2E.writeMemoryBytes(name, arr)",
            ["vscode_t1w.nii.gz", list(nifti_bytes)],
        )

        # Open EDF file in native VS Code EEG Viewer pane
        page_v.evaluate("() => window.__neurodeskVscodeE2E.executeCommand('vscode.open', 'sub-01_rest_eeg.edf')")
        page_v.locator('[data-testid="vscode-eeg-root"]').wait_for(state="visible", timeout=20000)
        eeg_summary = page_v.locator('[data-testid="vscode-eeg-summary"]').inner_text()
        assert "EDF" in eeg_summary and "2 ch" in eeg_summary and "100.0 Hz" in eeg_summary, (
            f"Unexpected VS Code EEG summary: {eeg_summary}"
        )
        assert page_v.locator('[data-testid="vscode-eeg-canvas"]').is_visible()

        # Open NIfTI file in upgraded full NiiVue v5 iframe pane inside VS Code
        page_v.evaluate("() => window.__neurodeskVscodeE2E.executeCommand('vscode.open', 'vscode_t1w.nii.gz')")
        page_v.locator('[data-testid="vscode-niivue-iframe"]').wait_for(state="visible", timeout=20000)
        vsc_nv = wait_for_niivue_frames(page_v, 1, timeout_s=30.0)[0]
        vsc_nv.wait_for_function("() => window.ndViewer && window.ndViewer.state().ready === true", timeout=30000)
        assert vsc_nv.locator('[data-testid="nv-hist-toggle"]').is_visible()
    finally:
        close_context_safely(ctx_vsc)

    print(
        "[42/42] PASS: Wave AE browser flows verified (NiiVue v5 Histogram/RegQC/PNG, "
        "Offline Local AI Cache UI, ?bundle= fresh & conflict-skip import, VS Code EEG & NiiVue v5).",
        flush=True,
    )
