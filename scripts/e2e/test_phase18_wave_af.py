"""Phase 18: Wave AF (True Air-Gapped JupyterLite Shell Precache & 100% READY,
Zero-VM Multi-Label Atlas Volumetry + TSV Export & 3D Volume/Mask Math,
Share Workshop Link Builder in Containers & JupyterLite, and Multi-Model Local AI Manager)."""

from __future__ import annotations

import gzip
import struct

from .harness import (
    SmokeSession,
    close_context_safely,
    wait_for_jupyter_frame,
    wait_for_niivue_frames,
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
    page = smoke.page
    lab = wait_for_jupyter_frame(page)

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
    nv_frames = wait_for_niivue_frames(page, 1, timeout_s=30.0)
    nv = nv_frames[-1]
    nv.wait_for_function("() => window.ndViewer && window.ndViewer.state().ready === true", timeout=30000)
    nv.evaluate('() => window.ndViewer.addOverlay({ path: "af_atlas_dseg.nii.gz", colormap: "hot", opacity: 0.5 })')
    nv.locator('[data-testid="nv-volumetry"]').wait_for(state="visible", timeout=15000)
    nv.locator('[data-testid="nv-volumetry"]').click()
    nv.locator('[data-testid="nv-volumetry-panel"]').wait_for(state="visible", timeout=10000)
    panel_text = nv.locator('[data-testid="nv-volumetry-panel"]').text_content() or ""
    assert "2 label(s)" in panel_text, f"Expected 2 labels in volumetry panel, got: {panel_text!r}"

    nv.locator('[data-testid="nv-volumetry-export"]').click()
    page.wait_for_function(
        """async () => {
            try {
                const st = await window.__neurodesk.stat("af_t1_volumetry.tsv");
                return Boolean(st && !st.dir && st.size > 40);
            } catch {
                return false;
            }
        }""",
        timeout=15000,
    )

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

    # Cache JupyterLite Shell -> verifies real precache-manifest.json download into CacheStorage!
    lab.locator('[data-testid="jupyter-offline-cache-shell"]').click()
    lab.locator('[data-testid="jupyter-offline-app-shell"]', has_text="JupyterLite shell verified").wait_for(
        state="visible",
        timeout=45000,
    )
    app_shell_text = lab.locator('[data-testid="jupyter-offline-app-shell"]').text_content() or ""
    assert "JupyterLite shell verified" in app_shell_text, f"Expected verified shell text, got: {app_shell_text!r}"
    cached_count = page.evaluate(
        """async () => {
            const c = await caches.open("neurodesk-jupyter-shell-v1");
            return (await c.keys()).length;
        }"""
    )
    assert cached_count >= 500, f"Expected >=500 precached JupyterLite files in CacheStorage, got {cached_count}"

    # Close offline dialog cleanly
    lab.locator(".jp-Dialog-button", has_text="Close").first.click()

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
