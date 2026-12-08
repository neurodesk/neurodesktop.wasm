"""Phase 3: Waves I, J, and K (Diagnostics, Webapps local pairing, DICOM->BIDS, BIDS-Subset, Storage breakdown, EEG ERP, Cohort Summary)."""

from __future__ import annotations

import json
import struct
import time
from playwright.sync_api import Browser, Frame, Page

from .fixtures import (
    make_zero_slope_nifti,
    make_synthetic_edf_plus,
    make_synthetic_nifti2,
)
from .harness import (
    SmokeSession,
    assert_close,
    close_context_safely,
    close_page_safely,
    ensure_bids_panel_open,
    ensure_filebrowser_open,
    ensure_tools_panel_open,
    ensure_webapps_panel_open,
    install_hermetic_route,
    wait_for_jupyter_frame,
    write_workspace_bytes,
    write_workspace_text,
)


def _run_wave_i_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
    blocked_external: list[str] | None = None,
) -> None:
    print("[10/10] Testing Wave I: new descriptors, Diagnostics, Webapps local pairing, BIDS Provenance, Notebook Git diff, cross-view parity, nibabel & two-way ipyniivue…")
    origin = url.rsplit("/", 1)[0]
    # Reload cleanly so Stage 9's mock webapps store in memory is replaced by the real 57 bundled apps.
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 1. Verify the 3 new Wave I3 arm64 Boutiques descriptors (total 12)
    desc_check = page.evaluate(
        """async () => {
          await window.__neurodesk.loadToolDescriptors();
          const ids = window.__neurodesk.toolDescriptors().map((d) => d.id);
          const fslmaths = window.__neurodesk.buildToolArgv('fsl-fslmaths', {
            input: 't1.nii.gz', threshold: 0.5, binarize: true, output: 'sm.nii.gz',
          });
          const antsApply = window.__neurodesk.buildToolArgv('ants-apply-transforms', {
            dim: 3, input: 'mov.nii.gz', reference: 'ref.nii.gz',
            transform1: 'aff.mat', interpolation: 'Linear', output: 'warped.nii.gz',
          });
          const pydeface = window.__neurodesk.buildToolArgv('pydeface', {
            input: 't1.nii.gz', output: 't1_defaced.nii.gz', force: true,
          });
          return { count: ids.length, ids, fslmaths, antsApply, pydeface };
        }"""
    )
    assert desc_check["count"] >= 12, f"Expected >= 12 Boutiques descriptors, got {desc_check}"
    assert desc_check["fslmaths"] == ["fslmaths", "t1.nii.gz", "-thr", "0.5", "-bin", "sm.nii.gz"]
    assert desc_check["antsApply"] == [
        "antsApplyTransforms", "-d", "3", "-i", "mov.nii.gz", "-r", "ref.nii.gz",
        "-o", "warped.nii.gz", "-t", "aff.mat", "-n", "Linear",
    ]
    assert desc_check["pydeface"] == ["pydeface", "t1.nii.gz", "--outfile", "t1_defaced.nii.gz", "--force"]
    print(f"  ✓ All {desc_check['count']} Boutiques descriptors (including fsl-fslmaths, ants-apply-transforms, pydeface) verified")

    # 2. Verify observational System Diagnostics panel (must NOT boot VM/CVMFS in --skip-vm mode)
    ensure_tools_panel_open(lab)
    diag_details = lab.locator(".nd-tools-panel .nd-diagnostics-details").first
    diag_details.wait_for(state="visible", timeout=10000)
    diag_details.locator("summary").first.click()
    diag_details.locator("button:has-text('Copy JSON'):not([disabled])").wait_for(timeout=10000)
    diag_text = diag_details.inner_text()
    assert "COOP/COEP=yes" in diag_text and "CVMFS:" in diag_text and "Caches:" in diag_text, (
        f"System Diagnostics panel missing expected fields: {diag_text!r}"
    )
    if skip_vm:
        diag_snap = page.evaluate("() => window.__neurodesk.diagnostics()")
        assert diag_snap["cvmfs"]["initialized"] is False and diag_snap["cvmfs"]["mode"] == "not-initialized", (
            f"Diagnostics must be strictly observational (no CVMFS boot): {diag_snap}"
        )
    print("  ✓ Observational System Diagnostics panel verified")

    # 3. Verify Webapps "Run locally…" pairing in sidebar AND handoff modal (prefilling Tool Form)
    ensure_webapps_panel_open(lab)
    webapps_panel = lab.locator(".nd-webapps-panel").first
    webapps_panel.wait_for(state="visible", timeout=10000)
    webapps_panel.locator("input[type='search']").first.fill("niimath")
    local_btn = webapps_panel.locator(".nd-webapp-card[data-app-id='niimath'] .nd-webapp-local-btn").first
    local_btn.wait_for(state="visible", timeout=10000)
    local_btn.click()
    form_select = lab.locator(".nd-tool-forms:visible select[aria-label='Select neuroimaging tool']").first
    form_select.wait_for(state="visible", timeout=15000)
    selected_tool = form_select.input_value()
    assert "niimath" in selected_tool.lower(), f"Expected Tool Form to open niimath, got {selected_tool!r}"
    webapps_panel.locator("input[type='search']").first.fill("")

    # Also verify handoff modal local pairing button prefills the Tool Form input!
    write_workspace_bytes(page, "wave_i2_prefill.nii", make_zero_slope_nifti())
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('wave_i2_prefill.nii')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    open_webapp_btn = lab.locator(".jp-ToolbarButtonComponent:has-text('Open in Webapp ↗'):visible").first
    open_webapp_btn.wait_for(state="visible", timeout=20000)
    open_webapp_btn.click()
    handoff_dlg = lab.locator(".jp-Dialog:visible .nd-webapp-handoff-dialog").first
    handoff_dlg.wait_for(state="visible", timeout=10000)
    handoff_local = handoff_dlg.locator("button.nd-webapp-local-handoff-btn[data-descriptor-id='ants-n4']").first
    handoff_local.wait_for(state="visible", timeout=10000)
    handoff_local.click()
    handoff_dlg.wait_for(state="hidden", timeout=10000)
    prefilled_val = lab.locator(".nd-tool-forms:visible input[type='text']").first.input_value()
    assert "wave_i2_prefill.nii" in prefilled_val, f"Expected prefilled ANTs N4 input wave_i2_prefill.nii, got {prefilled_val!r}"
    print("  ✓ Webapps 'Run locally…' sidebar & handoff modal pairing + ANTs N4 Tool Form prefill verified")

    # 3b. Verify untrusted saved ipyniivue MIME output does NOT write sidecar files until user clicks "Sync to Python"
    untrusted_nb = {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {"kernelspec": {"display_name": "Neurodesk Container (Python)", "language": "python", "name": "neurodesk-python"}},
        "cells": [
            {
                "id": "untrusted-nv-cell",
                "cell_type": "code",
                "execution_count": 1,
                "metadata": {},
                "source": ["nv\n"],
                "outputs": [
                    {
                        "output_type": "display_data",
                        "metadata": {},
                        "data": {
                            "text/plain": ["NiiVue(wave_i2_prefill.nii)"],
                            "application/vnd.neurodesk.niivue+json": {
                                "version": 1,
                                "viewerId": "deadbeef1234",
                                "volumes": [{"path": "/data/wave_i2_prefill.nii"}],
                                "meshes": [],
                                "height": 300,
                            },
                        },
                    }
                ],
            }
        ],
    }
    write_workspace_text(page, "untrusted_niivue.ipynb", json.dumps(untrusted_nb))
    fb_refresh = lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first
    if not fb_refresh.is_visible():
        lab.locator("[data-id='filebrowser']").first.click()
    fb_refresh.click()
    ut_item = lab.locator(".jp-DirListing-item:has-text('untrusted_niivue.ipynb')").first
    ut_item.wait_for(state="visible", timeout=15000)
    ut_item.dblclick()
    ut_bar = lab.locator(".nd-niivue-bridge-bar:has-text('Untrusted output')").first
    ut_bar.wait_for(state="visible", timeout=20000)
    page.wait_for_timeout(1200)
    sidecar_before = page.evaluate(
        """async () => {
          try { await window.__neurodesk.stat('.neurodesk-niivue/deadbeef1234.json'); return true; }
          catch { return false; }
        }"""
    )
    assert sidecar_before is False, "Untrusted saved NiiVue MIME output must NOT write sidecar files automatically"
    ut_bar.locator("button[data-nd-niivue-sync='deadbeef1234']").first.click()
    lab.locator(".nd-niivue-bridge-bar:has-text('Synced to Python (deadbeef1234)')").first.wait_for(timeout=15000)
    sidecar_after = page.evaluate(
        """async () => {
          const raw = new TextDecoder().decode(await window.__neurodesk.read('.neurodesk-niivue/deadbeef1234.json'));
          return JSON.parse(raw);
        }"""
    )
    assert sidecar_after["viewerId"] == "deadbeef1234" and sidecar_after["ready"] is True, sidecar_after
    print("  ✓ Untrusted NiiVue MIME output trust boundary (0 auto-writes, explicit Sync to Python OK) verified")

    # 4. Verify Pipeline Builder "Export BIDS Provenance" creates valid BIDS 1.10.0 derivatives bundle
    ensure_tools_panel_open(lab)
    lab.locator(".nd-tools-panel button:has-text('Pipeline Builder')").first.click()
    pipe_panel = lab.locator(".nd-pipeline-builder:visible").first
    pipe_panel.wait_for(state="visible", timeout=15000)
    prov_btn = pipe_panel.locator("button:has-text('Export BIDS Provenance')").first
    prov_btn.wait_for(state="visible", timeout=10000)
    prov_btn.click()
    pipe_panel.locator("pre:has-text('Exported BIDS Derivatives provenance bundle')").wait_for(timeout=15000)
    prov_check = page.evaluate(
        """async () => {
          const entries = await window.__neurodesk.list('derivatives');
          const bundleDir = entries.find((e) => e.dir && e.name.startsWith('neurodesk-'));
          if (!bundleDir) return { found: false, entries };
          const files = await window.__neurodesk.list(bundleDir.path);
          const names = files.map((f) => f.name);
          const dd = JSON.parse(new TextDecoder().decode(await window.__neurodesk.read(bundleDir.path + '/dataset_description.json')));
          const bi = new TextDecoder().decode(await window.__neurodesk.read(bundleDir.path + '/.bidsignore'));
          return { found: true, dir: bundleDir.path, names, dd, bi };
        }"""
    )
    assert prov_check["found"], f"Expected derivatives/neurodesk-* directory: {prov_check}"
    assert prov_check["dd"]["BIDSVersion"] == "1.10.0" and prov_check["dd"]["DatasetType"] == "derivative", prov_check["dd"]
    assert ".neurodesk-pipeline.json" in prov_check["names"] and "neurodesk_run_manifest.json" in prov_check["names"]
    assert "neurodesk_run_manifest.json" in prov_check["bi"]
    print(f"  ✓ Pipeline Builder BIDS Derivatives provenance export verified (/data/{prov_check['dir']})")

    # 5. Verify Visual Git .ipynb Cell-by-Cell Diff + Raw JSON toggle
    nb_v1 = {
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [
            {"id": "cell-a", "cell_type": "code", "metadata": {}, "execution_count": 1, "source": ["alpha = 1\n"], "outputs": []},
            {"id": "cell-b", "cell_type": "code", "metadata": {}, "execution_count": 2, "source": ["beta = 2\n"], "outputs": [{"output_type": "stream", "text": ["2\n"]}]},
        ],
    }
    nb_v2 = {
        "nbformat": 4, "nbformat_minor": 5, "metadata": {},
        "cells": [
            {"id": "cell-a", "cell_type": "code", "metadata": {}, "execution_count": 1, "source": ["alpha = 99\n"], "outputs": []},
            {"id": "cell-b", "cell_type": "code", "metadata": {}, "execution_count": 3, "source": ["beta = 2\n"], "outputs": [{"output_type": "stream", "text": ["22\n"]}]},
            {"id": "cell-c", "cell_type": "markdown", "metadata": {}, "source": ["# Added note\n"]},
        ],
    }
    git_nb_res = page.evaluate(
        """async ({ nb1, nb2 }) => {
          const enc = new TextEncoder();
          await window.__neurodesk.mkdir('nb_diff_repo').catch(() => {});
          await window.__neurodesk.git(['init'], 'nb_diff_repo');
          await window.__neurodesk.write('nb_diff_repo/demo.ipynb', enc.encode(nb1));
          await window.__neurodesk.git(['add', 'demo.ipynb'], 'nb_diff_repo');
          await window.__neurodesk.git(['commit', '-m', 'init nb'], 'nb_diff_repo');
          await window.__neurodesk.write('nb_diff_repo/demo.ipynb', enc.encode(nb2));
          return await window.__neurodesk.gitNotebookDiff('demo.ipynb', 'working', 'nb_diff_repo');
        }""",
        {"nb1": json.dumps(nb_v1, indent=2), "nb2": json.dumps(nb_v2, indent=2)},
    )
    assert git_nb_res["ok"] is True, f"gitNotebookDiff failed: {git_nb_res}"
    assert git_nb_res["summary"]["modified"] == 1 and git_nb_res["summary"]["added"] == 1 and git_nb_res["summary"]["outputsOnly"] == 1, git_nb_res

    lab.locator("[title='Neurodesk Git']").first.click()
    git_panel = lab.locator(".nd-git-panel").first
    git_panel.wait_for(state="visible", timeout=10000)
    git_panel.locator("button:has-text('Refresh')").first.click()
    repo_select = git_panel.locator("select[aria-label='Git repository']").first
    repo_select.locator("option[value='nb_diff_repo']").wait_for(state="attached", timeout=10000)
    repo_select.select_option("nb_diff_repo")
    demo_btn = git_panel.locator("button:has-text('demo.ipynb')").first
    demo_btn.wait_for(state="visible", timeout=10000)
    demo_btn.click()
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="visible", timeout=10000)
    assert "alpha = 99" in git_panel.inner_text()
    git_panel.locator("button:has-text('Raw JSON')").first.click()
    git_panel.locator("button:has-text('Cell diff')").first.wait_for(state="visible", timeout=10000)
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="detached", timeout=10000)
    assert git_panel.locator(".nd-nbdiff-cell").count() == 0, "Raw JSON mode should hide cell diff cards"
    git_panel.locator("button:has-text('Cell diff')").first.click()
    git_panel.locator(".nd-nbdiff-cell").first.wait_for(state="visible", timeout=10000)
    print("  ✓ Visual Git .ipynb cell-by-cell diff & Raw JSON toggle verified")

    # 6. Verify containers.html ML Model Cache cross-view parity UI
    c_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    try:
        if skip_vm:
            install_hermetic_route(c_ctx, url, blocked_external)
        c_page = c_ctx.new_page()
        c_page.on("console", on_console)
        c_page.on("pageerror", lambda err: page_errors.append(str(err)))
        c_page.goto(f"{origin}/containers.html{'?noboot=1' if skip_vm else ''}", wait_until="domcontentloaded", timeout=30000)
        c_page.locator("#storage-menu summary").wait_for(state="visible", timeout=15000)
        c_page.locator("#storage-menu summary").click()
        c_page.locator("#storage-clear-ml").wait_for(state="visible", timeout=10000)
        c_page.locator("#storage-summary:has-text('ML')").wait_for(timeout=10000)
        print("  ✓ containers.html ML model cache visibility & clear button verified")
    finally:
        close_context_safely(c_ctx)

    # 7. Live Pyodide test: %pip install nibabel from same-origin pypi/all.json + two-way ipyniivue round-trip!
    if skip_vm:
        print("  ⚠ Skipping live Pyodide nibabel + two-way ipyniivue test (--skip-vm hermetic mode)")
        return

    i1_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    blocked_nibabel: list[str] = []
    same_origin_nibabel: list[str] = []
    try:
        def intercept_nibabel(route: object) -> None:
            req_url = route.request.url
            if req_url.startswith(origin) and ("/jupyter/pypi/all.json" in req_url or "nibabel-5.5.0" in req_url):
                same_origin_nibabel.append(req_url)
            if not req_url.startswith(origin) and "nibabel" in req_url.lower():
                blocked_nibabel.append(req_url)
                route.abort()
                return
            route.continue_()

        i1_ctx.route("**/*", intercept_nibabel)
        i1_page = i1_ctx.new_page()
        i1_page.on("console", on_console)
        i1_page.on("pageerror", lambda err: page_errors.append(str(err)))
        i1_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        i1_lab = wait_for_jupyter_frame(i1_page, timeout_s=60.0)

        cell1 = (
            "%pip install -q nibabel\n"
            "import numpy as np, nibabel as nib\n"
            "from ipyniivue import NiiVue\n"
            "data = np.arange(8 * 8 * 8, dtype=np.float32).reshape(8, 8, 8)\n"
            "aff = np.diag([2.0, 2.0, 2.0, 1.0])\n"
            "nib.save(nib.Nifti1Image(data, aff), '/drive/i1_vol.nii.gz')\n"
            "img = nib.load('/drive/i1_vol.nii.gz', mmap=False)\n"
            "assert img.shape == (8, 8, 8)\n"
            "print('NIBABEL_OK', nib.__version__, img.shape)\n"
            "nv = NiiVue(height=360)\n"
            "nv.load_volumes(['/data/i1_vol.nii.gz'])\n"
            "nv\n"
        )
        cell2 = (
            "ch = nv.get_crosshair()\n"
            "win = nv.get_window()\n"
            "roi = nv.get_roi_data()\n"
            "roi_n = int((roi == 2).sum()) if roi is not None else 0\n"
            "print('ROUNDTRIP1', ch['vox'], ch['ijk'], win, roi_n)\n"
        )
        cell3 = (
            "ch2 = nv.get_crosshair()\n"
            "win2 = nv.get_window()\n"
            "print('ROUNDTRIP2', ch2['vox'], win2)\n"
        )
        nb_doc = {
            "cells": [
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell1]},
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell2]},
                {"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [cell3]},
            ],
            "metadata": {"kernelspec": {"display_name": "Python (Pyodide)", "language": "python", "name": "python"}},
            "nbformat": 4, "nbformat_minor": 5,
        }
        write_workspace_text(i1_page, "wave_i1_smoke.ipynb", json.dumps(nb_doc))
        i1_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        nb_item = i1_lab.locator(".jp-DirListing-item:has-text('wave_i1_smoke.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb_panel = i1_lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        i1_page.wait_for_timeout(1500)
        run_btn = nb_panel.locator("[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']").first

        # Run Cell 1: %pip install nibabel + display inline NiiVue
        nb_panel.locator(".jp-Cell").nth(0).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('NIBABEL_OK 5.5.0 (8, 8, 8)')").wait_for(timeout=120000)
        sync_btn = nb_panel.locator("button[data-nd-niivue-sync]").first
        sync_btn.wait_for(state="visible", timeout=30000)
        # Wait for inline NiiVue iframe to finish loading the volume
        nb_panel.locator(".nd-niivue-bridge-bar:has-text('Synced to Python')").wait_for(timeout=30000)

        # Mutate crosshair, window/level, and draw an ROI voxel inside the inline NiiVue iframe
        nv_frame = None
        for f in i1_page.frames:
            if "niivue.html" in f.url:
                nv_frame = f
                break
        assert nv_frame is not None, "Inline NiiVue iframe not found"
        nv_frame.evaluate(
            """() => {
              window.ndViewer.setVoxel([3, 4, 5]);
              window.ndViewer.setWindowRange(1.0, 25.0);
              window.ndViewer.drawRoiVoxel(3, 4, 5, 2);
            }"""
        )
        sync_btn.click()
        nb_panel.locator(".nd-niivue-bridge-bar:has-text('+ ROI')").wait_for(timeout=15000)

        # Explicitly select Cell 2 (clicking sync_btn inside Cell 1 output re-focused Cell 1)
        nb_panel.locator(".jp-Cell").nth(1).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP1 (3, 4, 5)')").wait_for(timeout=30000)
        rt1_text = nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP1')").first.inner_text()
        assert "(1.0, 25.0)" in rt1_text and not rt1_text.strip().endswith(" 0"), f"Unexpected ROUNDTRIP1: {rt1_text!r}"

        # Mutate viewer a SECOND time and verify fresh read on /drive (no stale cache!)
        nv_frame.evaluate(
            """() => {
              window.ndViewer.setVoxel([6, 2, 1]);
              window.ndViewer.setWindowRange(2.0, 40.0);
            }"""
        )
        sync_btn.click()
        i1_page.wait_for_timeout(400)

        nb_panel.locator(".jp-Cell").nth(2).locator(".cm-content").click()
        run_btn.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('ROUNDTRIP2 (6, 2, 1) (2.0, 40.0)')").wait_for(timeout=30000)
        assert any("/jupyter/pypi/all.json" in u for u in same_origin_nibabel) and any(
            "nibabel-5.5.0" in u for u in same_origin_nibabel
        ), f"Expected same-origin nibabel index + wheel fetch, saw: {same_origin_nibabel}"
        assert not blocked_nibabel, f"nibabel attempted external PyPI requests: {blocked_nibabel}"
        print("  ✓ Live Pyodide same-origin nibabel 5.5.0 + two-way ipyniivue (crosshair, window, ROI, second-read freshness) verified")
    finally:
        close_context_safely(i1_ctx)


def test_10_wave_i_features(smoke: SmokeSession) -> None:
    _run_wave_i_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        blocked_external=smoke.blocked_external,
    )


def _run_wave_j_features(
    page,
    lab,
    url: str,
    browser,
    on_console,
    page_errors: list[str],
    skip_vm: bool = False,
    blocked_external: list[str] | None = None,
) -> None:
    print("[11/11] Testing Wave J (Diagnostics parity, Guided DICOM->BIDS, BIDS-Subset, QC->Provenance, EEG->Notebook, ROI->fslstats)…")
    from urllib.parse import urljoin

    # 11a. Wave J4: containers.html observational Diagnostics popover
    containers_url = urljoin(url, "containers.html?noboot=1" if skip_vm else "containers.html")
    diag_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    if skip_vm:
        install_hermetic_route(diag_ctx, url, blocked_external)
    diag_page = diag_ctx.new_page()
    diag_page.on("console", on_console)
    diag_page.on("pageerror", lambda err: page_errors.append(str(err)))
    try:
        diag_page.goto(containers_url, wait_until="domcontentloaded", timeout=45000)
        diag_menu = diag_page.locator("#diagnostics-menu summary")
        diag_menu.wait_for(state="visible", timeout=15000)
        diag_menu.click()
        diag_out = diag_page.locator("#diagnostics-output")
        diag_out.wait_for(state="visible", timeout=10000)
        deadline = time.time() + 10.0
        diag_text = ""
        while time.time() < deadline:
            diag_text = diag_out.inner_text()
            if "View: containers" in diag_text and "Assets " in diag_text:
                break
            diag_page.wait_for_timeout(150)
        assert "View: containers" in diag_text, f"Expected containers diagnostics report, got: {diag_text!r}"
        assert "Assets " in diag_text, f"Missing hashed asset cache in Caches line: {diag_text!r}"
    finally:
        close_context_safely(diag_ctx)
    print("  ✓ containers.html observational System Diagnostics popover verified")

    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 11b. Wave J1: Guided DICOM -> BIDS Importer UI + atomic commit
    raw_nii = make_synthetic_nifti2()
    write_workspace_bytes(page, "wavej_raw/001_mprage.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/001_mprage.json", json.dumps({"SeriesNumber": 1, "SeriesDescription": "T1w_MPRAGE"}))
    write_workspace_bytes(page, "wavej_raw/002_bold.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/002_bold.json", json.dumps({"SeriesNumber": 2, "SeriesDescription": "ep2d_bold_rest"}))
    write_workspace_bytes(page, "wavej_raw/003_scout.nii.gz", raw_nii)
    write_workspace_text(page, "wavej_raw/003_scout.json", json.dumps({"SeriesNumber": 3, "ImageType": ["DERIVED", "LOCALIZER"], "SeriesDescription": "AAHead_Scout"}))

    ensure_tools_panel_open(lab)
    page.wait_for_timeout(300)
    lab.locator("button:has-text('DICOM → BIDS')").first.click()
    importer = lab.locator(".nd-dicom-bids-importer:visible").first
    importer.wait_for(state="visible", timeout=15000)
    importer.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    importer.locator("[data-testid='nd-dicom-bids-source']").select_option("wavej_raw")
    importer.locator("[data-testid='nd-dicom-bids-dataset']").fill("wavej_bids")
    importer.locator("[data-testid='nd-dicom-bids-subject']").fill("sub-07")
    importer.locator("[data-testid='nd-dicom-bids-scan']").click()
    commit_btn = importer.locator("[data-testid='nd-dicom-bids-commit']")
    deadline = time.time() + 10.0
    while time.time() < deadline and commit_btn.is_disabled():
        page.wait_for_timeout(150)
    assert not commit_btn.is_disabled(), "DICOM->BIDS Commit button should enable once valid series are scanned"
    commit_btn.click()
    deadline = time.time() + 10.0
    while time.time() < deadline:
        if "Committed " in importer.inner_text():
            break
        page.wait_for_timeout(150)
    assert "Committed " in importer.inner_text(), f"Expected commit confirmation, got: {importer.inner_text()[:400]}"

    bids_desc = page.evaluate("""async () => {
        const b = window.__neurodesk;
        const d = new TextDecoder().decode(await b.read('wavej_bids/dataset_description.json'));
        const p = new TextDecoder().decode(await b.read('wavej_bids/participants.tsv'));
        const bj = new TextDecoder().decode(await b.read('wavej_bids/sub-07/func/sub-07_task-rest_bold.json'));
        const t1 = await b.stat('wavej_bids/sub-07/anat/sub-07_T1w.nii.gz');
        return { d: JSON.parse(d), p, bj: JSON.parse(bj), t1Size: t1.size };
    }""")
    assert bids_desc["d"]["DatasetType"] == "raw", f"Unexpected dataset_description: {bids_desc['d']}"
    assert "sub-07" in bids_desc["p"], f"Missing sub-07 in participants.tsv: {bids_desc['p']}"
    assert bids_desc["bj"]["TaskName"] == "rest", f"Missing injected TaskName in bold sidecar: {bids_desc['bj']}"
    assert bids_desc["t1Size"] > 0
    print("  ✓ Guided DICOM -> BIDS Importer scan, validation, TaskName injection, and atomic commit verified")

    # 11c. Wave J2: Smart BIDS-Subset Batch Downloader (route-mocked OpenNeuro S3)
    mock_xml = """<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>openneuro.org</Name>
  <Prefix>ds009999/</Prefix>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>ds009999/dataset_description.json</Key><Size>45</Size></Contents>
  <Contents><Key>ds009999/T1w.json</Key><Size>28</Size></Contents>
  <Contents><Key>ds009999/sub-01/anat/sub-01_T1w.nii.gz</Key><Size>64</Size></Contents>
  <Contents><Key>ds009999/sub-02/anat/sub-02_T1w.nii.gz</Key><Size>64</Size></Contents>
</ListBucketResult>"""

    cors_headers = {"access-control-allow-origin": "*"}

    def mock_openneuro_route(route) -> None:
        u = route.request.url
        if "list-type=2" in u and "ds009999" in u:
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=mock_xml)
        elif u.endswith("dataset_description.json"):
            body = b'{"Name":"Mock ds009999","BIDSVersion":"1.10.0"}'
            route.fulfill(status=200, headers=cors_headers, content_type="application/json", body=body)
        elif u.endswith("T1w.json"):
            body = b'{"MagneticFieldStrength":3}'
            route.fulfill(status=200, headers=cors_headers, content_type="application/json", body=body)
        elif u.endswith("sub-01_T1w.nii.gz"):
            body = b"X" * 64
            route.fulfill(status=200, headers=cors_headers, content_type="application/octet-stream", body=body)
        else:
            route.fulfill(status=404, headers=cors_headers, body=b"not found")

    page.route("https://s3.amazonaws.com/openneuro.org**", mock_openneuro_route)
    try:
        if lab.locator(".nd-bids-panel:visible").count() == 0:
            lab.locator("[data-id='neurodesk-bids-panel']").first.click()
        bids_panel = lab.locator(".nd-bids-panel:visible").first
        bids_panel.wait_for(state="visible", timeout=15000)
        bids_panel.locator("button:has-text('OpenNeuro')").first.click()
        bids_panel.locator("input[type='search']").first.fill("ds009999")
        bids_panel.locator("button:has-text('Search')").first.click()
        bids_panel.locator("button:has-text('Browse Files')").first.wait_for(state="visible", timeout=10000)
        bids_panel.locator("button:has-text('Browse Files')").first.click()
        sub_sel = bids_panel.locator("select[aria-label='Filter subject']")
        sub_sel.wait_for(state="visible", timeout=10000)
        sub_sel.select_option("sub-01")
        dl_subset_btn = bids_panel.locator("[data-testid='nd-bids-subset-download']")
        deadline = time.time() + 10.0
        while time.time() < deadline and dl_subset_btn.is_disabled():
            page.wait_for_timeout(150)
        assert not dl_subset_btn.is_disabled(), "Download Subset button should enable for untruncated listing"
        dl_subset_btn.click()
        deadline = time.time() + 10.0
        while time.time() < deadline:
            if "BIDS subset → /data/ds009999" in bids_panel.inner_text():
                break
            page.wait_for_timeout(150)
        assert "BIDS subset → /data/ds009999" in bids_panel.inner_text()
        subset_check = page.evaluate("""async () => {
            const b = window.__neurodesk;
            const d = await b.stat('ds009999/dataset_description.json');
            const s = await b.stat('ds009999/T1w.json');
            const n = await b.stat('ds009999/sub-01/anat/sub-01_T1w.nii.gz');
            let sub2Exists = false;
            try { await b.stat('ds009999/sub-02/anat/sub-02_T1w.nii.gz'); sub2Exists = true; } catch {}
            return { d: d.size, s: s.size, n: n.size, sub2Exists };
        }""")
        assert subset_check["d"] > 0 and subset_check["s"] > 0 and subset_check["n"] == 64
        assert not subset_check["sub2Exists"], "Unselected sub-02 must not be downloaded"
    finally:
        page.unroute("https://s3.amazonaws.com/openneuro.org**", mock_openneuro_route)
    print("  ✓ Smart BIDS-Subset Batch Downloader (entity filter + inherited sidecar + root metadata) verified")

    # 11d. Wave J3a: Committed QC ratings -> BIDS Provenance bundle (strict root match!)
    write_workspace_text(
        page,
        "wavej_bids/qc_ratings.tsv",
        "file\tsubject\trating\tnote\tdims\tvoxel_mm\ttsv_format\nwavej_bids/sub-07/anat/sub-07_T1w.nii.gz\tsub-07\twarn\t'- mild motion\t8x8x8\t2x2x2\tspreadsheet-v1\n",
    )
    ensure_tools_panel_open(lab)
    lab.locator("button:has-text('Pipeline Builder')").first.click()
    pb = lab.locator(".nd-pipeline-builder:visible").first
    pb.wait_for(state="visible", timeout=15000)
    # Point Step 1 input explicitly at wavej_bids/sub-07/anat/sub-07_T1w.nii.gz so QC matches wavej_bids unambiguously
    step1_input = pb.locator("input[placeholder='or /data relative path…']").first
    step1_input.fill("wavej_bids/sub-07/anat/sub-07_T1w.nii.gz")
    step1_input.dispatch_event("change")
    page.wait_for_timeout(200)
    inc_qc = pb.locator("[data-testid='nd-provenance-include-qc']")
    assert inc_qc.is_checked(), "Include committed QC checkbox should be checked by default"
    pb.locator("button:has-text('Export BIDS Provenance')").first.click()
    deadline = time.time() + 10.0
    pb_text = ""
    while time.time() < deadline:
        pb_text = pb.inner_text()
        if "+QC from /data/wavej_bids" in pb_text:
            break
        page.wait_for_timeout(150)
    assert "+QC from /data/wavej_bids" in pb_text, f"Expected QC attachment from wavej_bids, got: {pb_text[-300:]}"
    qc_prov_check = page.evaluate("""async () => {
        const b = window.__neurodesk;
        const dirs = (await b.list('derivatives')).filter((e) => e.dir && e.name.startsWith('neurodesk-'));
        const latest = dirs[dirs.length - 1];
        const tsv = new TextDecoder().decode(await b.read(`${latest.path}/qc_ratings.tsv`));
        const html = new TextDecoder().decode(await b.read(`${latest.path}/qc_report.html`));
        const manifest = JSON.parse(new TextDecoder().decode(await b.read(`${latest.path}/neurodesk_run_manifest.json`)));
        return { tsv, html, manifest };
    }""")
    assert "sub-07_T1w.nii.gz" in qc_prov_check["tsv"]
    assert "Content-Security-Policy" in qc_prov_check["html"]
    assert "- mild motion" in qc_prov_check["html"] and "'- mild motion" not in qc_prov_check["html"]
    assert qc_prov_check["manifest"]["qcRoot"] == "wavej_bids"
    print("  ✓ Committed QC -> BIDS Provenance export (strict root match, qc_ratings.tsv + CSP qc_report.html + qcRoot) verified")

    # 11e. Wave J3b: EEG Viewer -> Pyodide Analysis Notebook (isolated context so Pyodide CDN boot
    # never leaks into hermetic --skip-vm accounting; executes live in Pyodide when skip_vm is False)
    eeg_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        aborted_pyodide_urls: set[str] = set()
        if skip_vm:
            install_hermetic_route(
                eeg_ctx,
                url,
                blocked_external,
                ignored_prefixes=("https://cdn.jsdelivr.net/pyodide/", "https://pypi.org/", "https://files.pythonhosted.org/"),
                on_ignored_abort=aborted_pyodide_urls.add,
            )
        eeg_page = eeg_ctx.new_page()
        def _eeg_on_console(msg: object) -> None:
            if skip_vm and getattr(msg, "type", "") == "error":
                text = getattr(msg, "text", "")
                loc = getattr(msg, "location", {}) or {}
                loc_url = loc.get("url", "") if isinstance(loc, dict) else ""
                if loc_url in aborted_pyodide_urls and text.startswith("Failed to load resource:"):
                    return
            on_console(msg)
        eeg_page.on("console", _eeg_on_console)
        eeg_page.on("pageerror", lambda err: page_errors.append(str(err)))
        eeg_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        eeg_lab = wait_for_jupyter_frame(eeg_page, timeout_s=60.0)
        write_workspace_bytes(eeg_page, "wavej_eeg.edf", make_synthetic_edf_plus())
        if eeg_lab.locator(".jp-FileBrowser:visible").count() == 0:
            eeg_lab.locator("[data-id='filebrowser']").first.click()
        eeg_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        eeg_page.wait_for_timeout(400)
        edf_item = eeg_lab.locator(".jp-DirListing-item:has-text('wavej_eeg.edf')").first
        edf_item.wait_for(state="visible", timeout=15000)
        edf_item.dblclick()
        eeg_viewer = eeg_lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
        eeg_viewer.wait_for(state="visible", timeout=15000)
        eeg_viewer.locator("[data-testid='nd-eeg-open-notebook']").click()
        deadline = time.time() + 15.0
        eeg_nb = None
        while time.time() < deadline:
            eeg_nb = eeg_page.evaluate("""async () => {
                const b = window.__neurodesk;
                const files = await b.list('');
                const nb = files.find((f) => !f.dir && f.name.startsWith('wavej_eeg_analysis') && f.name.endsWith('.ipynb'));
                if (!nb) return null;
                return JSON.parse(new TextDecoder().decode(await b.read(nb.path)));
            }""")
            if eeg_nb:
                break
            eeg_page.wait_for_timeout(200)
        assert eeg_nb is not None and eeg_nb["nbformat"] == 4, f"Expected generated EEG analysis notebook: {eeg_nb}"
        code_src = "".join(eeg_nb["cells"][1]["source"])
        assert "CFG = json.loads(" in code_src
    finally:
        close_context_safely(eeg_ctx)
    print("  ✓ EEG Viewer -> Pyodide Analysis Notebook generation verified")

    # 11f. Wave J3c: NiiVue Saved ROI -> Tool Runner fsl-fslstats multi-input prefill
    write_workspace_bytes(page, "wavej_roi_bg.nii.gz", raw_nii)
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    bg_item = lab.locator(".jp-DirListing-item:has-text('wavej_roi_bg.nii.gz')").first
    bg_item.wait_for(state="visible", timeout=15000)
    bg_item.dblclick()
    nv_widget = lab.locator(".nd-niivue-widget:visible").first
    nv_widget.wait_for(state="visible", timeout=20000)
    # Button starts disabled until an explicit durable ROI save occurs (JupyterLab ToolbarButton renders <jp-button>)
    measure_btn = lab.locator("jp-button:has-text('Measure ROI (fslstats)'):visible, button:has-text('Measure ROI (fslstats)'):visible").first
    measure_btn.wait_for(state="visible", timeout=15000)
    def is_measure_disabled() -> bool:
        return bool(measure_btn.evaluate("el => Boolean(el.disabled || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true')"))
    assert is_measure_disabled(), "Measure ROI (fslstats) must stay disabled before saving a durable ROI"
    # Draw an ROI voxel and save it durably into /data
    iframe_el = nv_widget.locator("iframe").first.element_handle(timeout=15000)
    assert iframe_el is not None, "Missing NiiVue iframe element"
    nv_frame = iframe_el.content_frame()
    assert nv_frame is not None, "Missing NiiVue content_frame"
    deadline = time.time() + 20.0
    while time.time() < deadline:
        ready = nv_frame.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)")
        if ready:
            break
        page.wait_for_timeout(200)
    saved_roi_path = nv_frame.evaluate("""async () => {
        window.ndViewer.drawRoiVoxel(3, 3, 3, 1);
        return await window.ndViewer.saveDrawingToWorkspace();
    }""")
    assert saved_roi_path and not saved_roi_path.startswith(".neurodesk-niivue/"), f"Unexpected ROI path: {saved_roi_path}"
    deadline = time.time() + 10.0
    while time.time() < deadline and is_measure_disabled():
        page.wait_for_timeout(150)
    assert not is_measure_disabled(), "Measure ROI (fslstats) must enable after durable ROI save"
    measure_btn.click()
    forms = lab.locator(".nd-tool-forms:visible").first
    forms.wait_for(state="visible", timeout=15000)
    preview_txt = forms.locator("pre").first.inner_text()
    assert "fslstats" in preview_txt and "wavej_roi_bg.nii.gz" in preview_txt and saved_roi_path in preview_txt, (
        f"Expected fslstats multi-input prefill with bg + mask, got: {preview_txt}"
    )
    print("  ✓ NiiVue durable ROI save -> Tool Runner fsl-fslstats multi-input prefill verified")


def test_11_wave_j_features(smoke: SmokeSession) -> None:
    _run_wave_j_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        blocked_external=smoke.blocked_external,
    )


def _run_wave_k_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = True,
    blocked_external: list[str] | None = None,
) -> None:
    print("[12/12] Testing Wave K (Storage/OPFS handoff, OpenNeuro prefix, EEG ERP, NiiVue ROI/Auto-Window/WASM niimath, BIDS Cohort Summary, 15 arm64 descriptors & Tutorial 07)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 12a. Wave K4: /data Space Breakdown + safe targeted delete
    write_workspace_bytes(page, "wavek_del_dir/payload.bin", b"A" * 4096)
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.wait_for(state="visible", timeout=15000)
    storage_details = tools_panel.locator("details:has(summary:has-text('Storage & CVMFS Cache'))").first
    if not storage_details.evaluate("el => el.open"):
        storage_details.locator("summary").click()
    storage_details.locator("button:has-text('Refresh')").first.click()
    usage_box = tools_panel.locator("[data-testid='nd-workspace-usage']")
    usage_box.locator("text=wavek_del_dir").wait_for(state="visible", timeout=10000)
    del_row = usage_box.locator("div:has-text('wavek_del_dir')").first
    del_row.locator("button:has-text('Delete')").click()
    lab.locator(".jp-Dialog button:has-text('Delete')").first.click()
    deadline = time.time() + 10.0
    while time.time() < deadline:
        exists = page.evaluate("async () => { try { await window.__neurodesk.stat('wavek_del_dir'); return true; } catch { return false; } }")
        if not exists:
            break
        page.wait_for_timeout(150)
    assert not page.evaluate("async () => { try { await window.__neurodesk.stat('wavek_del_dir'); return true; } catch { return false; } }"), (
        "wavek_del_dir should have been deleted via /data Space Breakdown"
    )
    print("  ✓ /data Space Breakdown & safe targeted delete verified")

    # 12b. Wave K4: Two-tab OPFS writer close -> live 'Reload & Take Lock' handoff banner
    opfs_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        if skip_vm:
            install_hermetic_route(opfs_ctx, url, blocked_external)
        tab1 = opfs_ctx.new_page()
        tab1.on("console", on_console)
        tab1.on("pageerror", lambda err: page_errors.append(str(err)))
        tab1.goto(url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(tab1, timeout_s=60.0)
        t1_info = tab1.evaluate("async () => await window.__neurodesk.setPersistData(true)")
        if t1_info.get("opfsSupported") and t1_info.get("opfsState") == "writing":
            tab2 = opfs_ctx.new_page()
            tab2.on("console", on_console)
            tab2.on("pageerror", lambda err: page_errors.append(str(err)))
            tab2.goto(url, wait_until="domcontentloaded", timeout=60000)
            lab2 = wait_for_jupyter_frame(tab2, timeout_s=60.0)
            ensure_tools_panel_open(lab2)
            banner = lab2.locator("[data-testid='opfs-readonly-banner']")
            banner.wait_for(state="visible", timeout=15000)
            assert "not saving" in banner.inner_text().lower()
            close_page_safely(tab1)
            deadline = time.time() + 12.0
            while time.time() < deadline:
                if "Reload & Take Lock" in banner.inner_text():
                    break
                tab2.wait_for_timeout(200)
            assert "Reload & Take Lock" in banner.inner_text(), f"Expected Reload & Take Lock banner, got: {banner.inner_text()!r}"
            tab2.evaluate("async () => await window.__neurodesk.setPersistData(false)")
    finally:
        close_context_safely(opfs_ctx)
    print("  ✓ Two-tab OPFS writer release -> live 'Reload & Take Lock' banner verified")

    # 12c. Wave K2a: OpenNeuro S3 prefix narrowing (hermetic mocked route)
    cors_headers = {"Access-Control-Allow-Origin": "*"}
    def mock_prefix_route(route) -> None:
        u = route.request.url
        if "prefix=ds009998%2Fsub-01%2F" in u:
            body = (
                "<ListBucketResult><IsTruncated>false</IsTruncated>"
                "<Contents><Key>ds009998/sub-01/anat/sub-01_T1w.nii.gz</Key><Size>128</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        elif "prefix=ds009998%2F" in u and "delimiter=%2F" in u:
            body = (
                "<ListBucketResult><IsTruncated>false</IsTruncated>"
                "<Contents><Key>ds009998/dataset_description.json</Key><Size>42</Size></Contents>"
                "<Contents><Key>ds009998/participants.tsv</Key><Size>64</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        elif "prefix=ds009998%2F" in u:
            # Unscoped root listing reports truncated!
            body = (
                "<ListBucketResult><IsTruncated>true</IsTruncated>"
                "<Contents><Key>ds009998/dataset_description.json</Key><Size>42</Size></Contents>"
                "<Contents><Key>ds009998/sub-010/anat/sub-010_T1w.nii.gz</Key><Size>128</Size></Contents>"
                "</ListBucketResult>"
            )
            route.fulfill(status=200, headers=cors_headers, content_type="application/xml", body=body)
        else:
            route.fulfill(status=404, headers=cors_headers, body=b"not found")

    page.route("https://s3.amazonaws.com/openneuro.org**", mock_prefix_route)
    try:
        if lab.locator(".nd-bids-panel:visible").count() == 0:
            lab.locator("[data-id='neurodesk-bids-panel']").first.click()
        bids_panel = lab.locator(".nd-bids-panel:visible").first
        bids_panel.wait_for(state="visible", timeout=15000)
        bids_panel.locator("button:has-text('OpenNeuro')").first.click()
        if bids_panel.locator("button:has-text('← Datasets'):visible").count() > 0:
            bids_panel.locator("button:has-text('← Datasets'):visible").first.click()
        bids_panel.locator("input[type='search']").first.fill("ds009998")
        bids_panel.locator("button:has-text('Search')").first.click()
        bids_panel.locator("button:has-text('Browse Files')").first.wait_for(state="visible", timeout=10000)
        bids_panel.locator("button:has-text('Browse Files')").first.click()
        pref_input = bids_panel.locator("[data-testid='nd-openneuro-prefix-input']")
        pref_input.wait_for(state="visible", timeout=10000)
        pref_input.fill("sub-01")
        bids_panel.locator("[data-testid='nd-openneuro-prefix-btn']").click()
        deadline = time.time() + 10.0
        while time.time() < deadline:
            txt = bids_panel.inner_text()
            if "ds009998/sub-01/" in txt and "sub-01_T1w.nii.gz" in txt and "participants.tsv" in txt:
                break
            page.wait_for_timeout(150)
        txt = bids_panel.inner_text()
        assert "ds009998/sub-01/" in txt and "participants.tsv" in txt and "sub-010_T1w" not in txt, (
            f"Unexpected narrowed OpenNeuro panel text: {txt[:400]}"
        )
    finally:
        page.unroute("https://s3.amazonaws.com/openneuro.org**", mock_prefix_route)
    print("  ✓ OpenNeuro S3 prefix narrowing (folder boundary + ancestor sidecars) verified")

    # 12d. Wave K2b: EEG Event-Locked ERP Drawer
    sf = 100
    pts = 10 * sf
    vals = [0.0] * pts
    for t0 in (1.0, 3.0, 5.0):
        vals[round((t0 + 0.3) * sf)] = 30.0
    vals[round((7.0 + 0.2) * sf)] = 250.0  # artifact > 150 uV
    eeg_bytes = struct.pack(f"<{pts}f", *vals)
    vhdr_txt = "\n".join([
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-01_task-erp_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        "NumberOfChannels=1",
        "SamplingInterval=10000",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        "Ch1=Cz,,1,uV",
    ])
    events_txt = "onset\tduration\ttrial_type\n1.0\t0\tstim\n3.0\t0\tstim\n5.0\t0\tstim\n7.0\t0\tstim\n0.05\t0\tstim\n"
    write_workspace_bytes(page, "sub-01_task-erp_eeg.eeg", eeg_bytes)
    write_workspace_text(page, "sub-01_task-erp_eeg.vhdr", vhdr_txt)
    write_workspace_text(page, "sub-01_task-erp_events.tsv", events_txt)
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    erp_item = lab.locator(".jp-DirListing-item:has-text('sub-01_task-erp_eeg.vhdr')").first
    erp_item.wait_for(state="visible", timeout=15000)
    erp_item.dblclick()
    eeg_v = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_v.wait_for(state="visible", timeout=15000)
    eeg_v.locator("[data-testid='nd-eeg-erp-toggle']").click()
    deadline = time.time() + 15.0
    erp_state = None
    while time.time() < deadline:
        st = json.loads(eeg_v.get_attribute("data-eeg-state") or "{}")
        if st.get("analysisMode") == "erp" and st.get("erp") and st["erp"].get("available"):
            erp_state = st["erp"]
            break
        page.wait_for_timeout(200)
    assert erp_state is not None, f"ERP drawer did not compute: {eeg_v.get_attribute('data-eeg-state')}"
    assert erp_state["acceptedEpochs"] == 3 and erp_state["rejectedArtifact"] == 1 and erp_state["skippedBoundary"] == 1, (
        f"Unexpected ERP counts: {erp_state}"
    )
    assert_close(erp_state["peakLatencyMs"], 300.0, 15.0, "ERP peak latency")
    assert_close(erp_state["peakAmplitudeUv"], 30.0, 1.5, "ERP peak amplitude")
    print("  ✓ EEG Event-Locked ERP drawer (baseline subtraction, artifact rejection, peak readout) verified")

    # 12e. Wave K2c: NiiVue Auto 2-98% Window, Multi-Label ROI Table, and Zero-VM WASM niimath Quick Op
    import gzip as _gzip
    raw_k = make_zero_slope_nifti()
    write_workspace_bytes(page, "wavek_nv.nii.gz", _gzip.compress(raw_k))
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    nv_item = lab.locator(".jp-DirListing-item:has-text('wavek_nv.nii.gz')").first
    nv_item.wait_for(state="visible", timeout=15000)
    nv_item.dblclick()
    nv_w = lab.locator(".nd-niivue-widget:visible").first
    nv_w.wait_for(state="visible", timeout=20000)
    nv_iframe = nv_w.locator("iframe").first.element_handle(timeout=15000)
    assert nv_iframe is not None
    nv_f = nv_iframe.content_frame()
    assert nv_f is not None
    deadline = time.time() + 20.0
    while time.time() < deadline:
        if nv_f.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)"):
            break
        page.wait_for_timeout(200)
    multi_roi = nv_f.evaluate("""() => {
        window.ndViewer.drawRoiVoxel(1, 1, 1, 1);
        window.ndViewer.drawRoiVoxel(2, 2, 2, 2);
        return window.ndViewer.getMultiLabelRoiStats();
    }""")
    assert len(multi_roi) == 2 and [r["label"] for r in multi_roi] == [1, 2], f"Expected 2 ROI labels, got {multi_roi}"
    nv_f.locator("button:has-text('ROI Stats')").click()
    nv_f.locator("[data-testid='nv-roi-csv']").wait_for(state="visible", timeout=5000)
    auto_res = nv_f.evaluate("() => window.ndViewer.autoWindowRange()")
    assert auto_res is not None and auto_res["calMax"] > auto_res["calMin"], f"Unexpected autoWindowRange: {auto_res}"
    quick_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('smooth2mm')")
    assert quick_res["outputPath"].endswith(".nii.gz") and quick_res["bytes"] > 0, f"Unexpected WASM quick op: {quick_res}"
    otsu_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('otsuMask')")
    assert otsu_res["outputPath"].endswith(".nii.gz") and otsu_res["bytes"] > 0, f"Unexpected Otsu quick op: {otsu_res}"
    inm_res = nv_f.evaluate("async () => await window.ndViewer.runQuickOp('inm1000')")
    assert inm_res["outputPath"].endswith(".nii.gz") and inm_res["bytes"] > 0, f"Unexpected inm quick op: {inm_res}"
    assert nv_f.evaluate("() => window.ndViewer.state().volumes") == 4, "WASM quick op outputs must load as overlays"
    print("  ✓ NiiVue Auto 2–98%, Multi-Label ROI table/CSV, and all 3 zero-VM WASM niimath quick ops verified")

    # 12f. Wave K1: BIDS Cohort & ROI Summary Workbench + Export TSV + Group Notebook (+ live Pyodide exec when not skip_vm)
    def make_cohort_nii(vals_list: list[float]) -> bytes:
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 3, 2, 2, 2, 1, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<4f", hdr, 76, 1.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<2f", hdr, 112, 1.0, 0.0)
        hdr[123] = 2
        struct.pack_into("<h", hdr, 254, 1)
        struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, 0.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, 0.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, 0.0)
        hdr[344:348] = b"n+1\x00"
        return bytes(hdr) + struct.pack("<8f", *vals_list)

    s1 = make_cohort_nii([-4.0, -2.0, 0.0, 2.0, 0.0, 0.0, 0.0, 0.0])
    s2 = make_cohort_nii([10.0, 12.0, 14.0, 16.0, 0.0, 0.0, 0.0, 0.0])
    s3 = make_cohort_nii([50.0, 50.0, 50.0, 50.0, 0.0, 0.0, 0.0, 0.0])
    msk = make_cohort_nii([1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0])
    write_workspace_bytes(page, "wavek_cohort/sub-01/anat/sub-01_T1w.nii", s1)
    write_workspace_bytes(page, "wavek_cohort/sub-01/anat/sub-01_T1w_mask.nii", msk)
    write_workspace_bytes(page, "wavek_cohort/sub-02/anat/sub-02_T1w.nii", s2)
    write_workspace_bytes(page, "wavek_cohort/sub-02/anat/sub-02_T1w_mask.nii", msk)
    write_workspace_bytes(page, "wavek_cohort/sub-03/anat/sub-03_T1w.nii", s3)
    write_workspace_bytes(page, "wavek_cohort/sub-03/anat/sub-03_T1w_mask.nii", msk)
    write_workspace_text(page, "wavek_cohort/participants.tsv", "participant_id\tgroup\nsub-01\tctrl\nsub-02\tpat\nsub-03\tpat\n")
    write_workspace_text(
        page,
        "wavek_cohort/qc_ratings.tsv",
        "\n".join([
            "file\tsubject\trating\tnote\tdims\tvoxel_mm\tsize_bytes\tmtime_ms\tupdated_at\tfingerprint\toverlay_path\toverlay_fingerprint\ttsv_format",
            f"wavek_cohort/sub-01/anat/sub-01_T1w.nii\tsub-01\tpass\tclean\t2x2x2\t2x2x2\t{len(s1)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
            f"wavek_cohort/sub-02/anat/sub-02_T1w.nii\tsub-02\tpass\tclean\t2x2x2\t2x2x2\t{len(s2)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
            f"wavek_cohort/sub-03/anat/sub-03_T1w.nii\tsub-03\tfail\tartifact\t2x2x2\t2x2x2\t{len(s3)}\t0\t2026-01-01\t\t\t\tspreadsheet-v1",
        ]) + "\n",
    )

    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator("[data-testid='nd-cohort-root']").select_option("wavek_cohort")
    cohort_w.locator("[data-testid='nd-cohort-mask-mode']").select_option("paired_mask")
    cohort_w.locator("[data-testid='nd-cohort-run']").click()
    deadline = time.time() + 15.0
    c_state = None
    while time.time() < deadline:
        raw_st = cohort_w.get_attribute("data-cohort-state")
        if raw_st:
            c_state = json.loads(raw_st)
            if c_state.get("root") == "wavek_cohort":
                break
        page.wait_for_timeout(200)
    assert c_state and c_state["total"] == 3 and c_state["included"] == 2 and c_state["excluded"] == 1, (
        f"Unexpected cohort summary state: {c_state}"
    )
    cohort_w.locator("[data-testid='nd-cohort-export-tsv']").click()
    deadline = time.time() + 10.0
    tsv_out = ""
    while time.time() < deadline:
        try:
            tsv_out = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('wavek_cohort/group_summary.tsv'))")
            if tsv_out:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "\t-1\t" in tsv_out and "qc_fail" in tsv_out, f"Unexpected group_summary.tsv:\n{tsv_out}"

    if not skip_vm:
        # Live Pyodide execution of generated Cohort Group Analysis notebook!
        cohort_w.locator("[data-testid='nd-cohort-open-nb']").click()
        nb_panel = lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        # Execute all cells via JupyterLab Run menu
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        deadline = time.time() + 120.0
        nb_out = ""
        while time.time() < deadline:
            nb_out = nb_panel.inner_text()
            if "Total scans: 3 | Included: 2 | Excluded: 1" in nb_out and "Metric mean (n=2):" in nb_out:
                break
            if "Traceback (most recent call last)" in nb_out:
                raise AssertionError(f"Live Pyodide cohort notebook failed:\n{nb_out}")
            page.wait_for_timeout(500)
        assert "Total scans: 3 | Included: 2 | Excluded: 1" in nb_out, f"Timed out running Pyodide cohort notebook:\n{nb_out[-500:]}"
        print("  ✓ BIDS Cohort Workbench + TSV export + LIVE Pyodide Group Notebook execution verified")
    else:
        print("  ✓ BIDS Cohort Workbench + spreadsheet-safe group_summary.tsv verified")

    # 12g. Wave K3: 15 Verified arm64 Boutiques Descriptors + Tutorial 07
    k3 = page.evaluate("""async () => {
        const b = window.__neurodesk;
        await b.loadToolDescriptors();
        const ids = b.toolDescriptors().map((d) => d.id);
        const tuts = b.tutorials().map((t) => t.id);
        const tutPath = await b.installTutorial('bids-cohort-qc-group');
        const tutNb = JSON.parse(new TextDecoder().decode(await b.read(tutPath)));
        return { ids, tuts, tutPath, cells: tutNb.cells.length };
    }""")
    assert len(k3["ids"]) >= 15, f"Expected >= 15 Boutiques descriptors, got {len(k3['ids'])}: {k3['ids']}"
    for req_id in ("synthstrip", "fsl-fslreorient2std", "dwidenoise2"):
        assert req_id in k3["ids"], f"Missing Wave K3 descriptor {req_id}"
    assert "bids-cohort-qc-group" in k3["tuts"] and k3["tutPath"].endswith("07_bids_cohort_qc_group.ipynb") and k3["cells"] >= 3
    print("  ✓ Wave K3 (verified arm64 Boutiques descriptors + Tutorial 07) verified")


def test_12_wave_k_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_k_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        blocked_external=smoke.blocked_external,
    )
    if not smoke.skip_vm:
        smoke.pyodide_ran = True
