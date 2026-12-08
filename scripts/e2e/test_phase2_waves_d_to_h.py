"""Phase 2: Waves D/E, F/G, and H (EEG v2/v3, QC v2/v3, NiiVue v3, Connectors, lmLite ML & Webapps)."""

from __future__ import annotations

import json
import os
import struct
from playwright.sync_api import Frame, Page

from .fixtures import (
    make_zero_slope_nifti,
    make_synthetic_nifti2,
    make_synthetic_bids_eeg_edf,
    make_nv3_4d_nifti,
    make_synthetic_atlas_nifti,
)
from .harness import (
    SmokeSession,
    close_context_safely,
    close_page_safely,
    ensure_bids_panel_open,
    ensure_filebrowser_open,
    ensure_tools_panel_open,
    ensure_webapps_panel_open,
    ensure_workspace_bytes,
    install_hermetic_route,
    is_allowed_hermetic_url,
    wait_for_jupyter_frame,
    wait_for_new_niivue_frame,
    write_workspace_bytes,
    write_workspace_text,
)


def _run_wave_de_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
    blocked_external: list[str] | None = None,
) -> None:
    print("[7/7] Testing Wave D/E: EEG v2 (DSP/Bipolar/PSD/BIDS), QC v2 (NIfTI-2/Overlay/Keys), #pipeline= sharing, Tutorials 04-05…")

    # 1. Tutorials catalog must include Tutorials 04 & 05
    tuts = page.evaluate("() => window.__neurodesk.tutorials().map(t => t.id)")
    assert "pipeline-qc" in tuts and "eeg-bids" in tuts, f"Missing Wave E tutorials: {tuts}"

    # 2. EEG Viewer v2: BIDS *_events.tsv + Bipolar 10-20 + Butterworth HP/Notch + Welch PSD peak @ 10 Hz
    write_workspace_bytes(page, "sub-01_task-rest_eeg.edf", make_synthetic_bids_eeg_edf())
    write_workspace_text(
        page,
        "sub-01_task-rest_events.tsv",
        "onset\tduration\ttrial_type\n1.0\t0.5\teyes_closed\n2.5\tn/a\tstim_b\n",
    )
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)

    item = lab.locator(".jp-DirListing-item:has-text('sub-01_task-rest_eeg.edf')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    viewer = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    viewer.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(300)

    st_bids = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
    assert st_bids["bidsEventsPath"] == "sub-01_task-rest_events.tsv", f"BIDS events sidecar not loaded: {st_bids}"
    assert any(m["label"] == "eyes_closed" and m["source"] == "bids" for m in st_bids["markers"]), (
        f"Missing BIDS eyes_closed event: {st_bids['markers']}"
    )

    # Enable HP 0.5 Hz + Notch 60 Hz + Bipolar 10-20 + PSD drawer
    viewer.locator("select[aria-label='High-pass filter']").select_option("0.5")
    viewer.locator("select[aria-label='Notch filter']").select_option("60")
    viewer.locator("select[aria-label='Montage']").select_option("bipolar")
    viewer.locator("button:has-text('PSD')").click()
    page.wait_for_timeout(350)

    st_v2 = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
    deriv_labels = [d["label"] for d in st_v2["derivations"]]
    assert deriv_labels == ["Fp1-F7", "F7-T3", "T3-T5"], f"Expected 10-20 double-banana pairs, got {deriv_labels}"
    assert st_v2["psd"] is not None, f"Expected Welch PSD summary: {st_v2}"
    assert abs(st_v2["psd"]["peakFreqHz"] - 10.0) <= 0.6, f"Expected 10 Hz PSD peak, got {st_v2['psd']}"
    print(f"  ✓ EEG Viewer v2 passed (BIDS events, Bipolar {deriv_labels}, HP+Notch, Welch peak {st_v2['psd']['peakFreqHz']} Hz)")

    # 3. QC Gallery v2: NIfTI-2 + aligned mask overlay + misaligned translated mask refusal + keyboard shortcuts
    write_workspace_bytes(page, "qc_v2/sub-02_T1w.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=80.0))
    write_workspace_bytes(page, "qc_v2/sub-02_T1w_mask.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=1.0))
    write_workspace_bytes(page, "qc_v2/sub-02_shifted.nii", make_synthetic_nifti2((2.0, 0.0, 0.0, -4.0), fill=1.0))

    # Open QC Gallery directly on qc_v2 via Tools sidebar
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('QC Gallery')").click()
    qc = lab.locator(".nd-qc-gallery:visible").first
    qc.wait_for(state="visible", timeout=15000)
    qc.locator("input[placeholder*='Folder in /data']").fill("qc_v2")
    qc.locator("button:has-text('Scan NIfTI')").click()

    t1_card = qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']")
    t1_card.wait_for(state="visible", timeout=15000)
    t1_card.locator("canvas").wait_for(state="visible", timeout=15000)
    t1_meta = t1_card.inner_text()
    assert "NIfTI-2" in t1_meta and "mask: sub-02_T1w_mask.nii" in t1_meta, (
        f"Expected NIfTI-2 + auto-paired aligned mask in QC card: {t1_meta!r}"
    )

    # Select the translated mask -> must refuse overlay with affine mismatch message!
    t1_card.locator("select").select_option("qc_v2/sub-02_shifted.nii")
    t1_card.locator(".nd-qc-overlay-error").wait_for(state="visible", timeout=15000)
    ov_err = t1_card.locator(".nd-qc-overlay-error").inner_text()
    assert "affine" in ov_err.lower(), f"Expected affine mismatch error, got {ov_err!r}"

    # Switch back to aligned mask and test keyboard shortcut rating ('1' -> PASS) + TSV export
    t1_card.locator("select").select_option("qc_v2/sub-02_T1w_mask.nii")
    page.wait_for_timeout(350)
    t1_card.click()
    page.keyboard.press("1")
    page.wait_for_timeout(200)
    assert "PASS" in t1_card.inner_text().upper(), f"Keyboard shortcut '1' did not rate PASS: {t1_card.inner_text()!r}"

    qc.locator("button:has-text('Export qc_ratings.tsv')").click()
    page.wait_for_timeout(300)
    tsv_text = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('qc_v2/qc_ratings.tsv'))")
    header_cols = tsv_text.splitlines()[0].split("\t")
    assert header_cols[-3:] == ["overlay_path", "overlay_fingerprint", "tsv_format"], f"Unexpected trailing TSV cols: {header_cols}"
    assert "qc_v2/sub-02_T1w_mask.nii" in tsv_text, f"Missing overlay_path in exported TSV: {tsv_text}"
    print("  ✓ QC Gallery v2 passed (NIfTI-2, affine-checked mask overlay, mismatch refusal, keyboard shortcuts, TSV overlay cols)")

    # 4. Shareable #pipeline= fragment roundtrip (loads draft into Pipeline Builder, strips hash, never auto-runs)
    sample_draft = json.dumps({
        "schemaVersion": 1,
        "name": "shared_smoke_pipe",
        "steps": [
            {
                "stepId": "step-1",
                "descriptorId": "niimath",
                "values": {"input": "mni152.nii.gz", "operations": "-s 2", "output": "shared_out.nii.gz"},
                "bindings": {},
            }
        ],
    })
    import base64
    frag = base64.urlsafe_b64encode(sample_draft.encode("utf-8")).decode("ascii").rstrip("=")
    share_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        if skip_vm:
            install_hermetic_route(share_ctx, url, blocked_external)
        sp = share_ctx.new_page()
        sp.on("console", on_console)
        sp.on("pageerror", lambda err: page_errors.append(str(err)))
        sp.goto(f"{url}#pipeline={frag}", wait_until="domcontentloaded", timeout=60000)
        slab = wait_for_jupyter_frame(sp, timeout_s=60.0)
        banner = slab.locator(".nd-pipeline-import-banner:visible").first
        banner.wait_for(state="visible", timeout=20000)
        banner_txt = banner.inner_text()
        assert "shared_smoke_pipe" in banner_txt and "Review" in banner_txt, f"Unexpected import banner: {banner_txt!r}"
        assert sp.evaluate("() => location.hash") == "", "Expected #pipeline= hash to be stripped after one-shot handoff"
        # Confirm it did NOT auto-run or create shared_out.nii.gz!
        exists_out = sp.evaluate("async () => { try { await window.__neurodesk.stat('shared_out.nii.gz'); return true; } catch { return false; } }")
        assert exists_out is False, "Imported pipeline must NEVER auto-run!"
    finally:
        close_context_safely(share_ctx)
    print("  ✓ Shareable #pipeline= draft handoff passed (validated banner, hash stripped, not auto-run)")

    # 5. Live .simg SquashFS streaming + CVMFS fallback verification (live-VM mode only)
    if not skip_vm:
        print("  Testing live .simg SquashFS streaming (containerSource='auto') + S3-blocked CVMFS fallback…")
        s3_206_urls: list[str] = []
        stream_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        try:
            sp = stream_ctx.new_page()
            sp.on("console", on_console)
            sp.on("pageerror", lambda err: page_errors.append(str(err)))
            sp.on("response", lambda r: s3_206_urls.append(r.url) if (r.status == 206 and "s3.us-east-2.amazonaws.com" in r.url) else None)
            sp.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(sp, timeout_s=60.0)
            write_workspace_bytes(sp, "stream_test.nii", make_zero_slope_nifti())
            before_info = sp.evaluate("async () => { await window.__neurodesk.clearArchiveRanges(); await window.__neurodesk.setContainerSource('auto'); return window.__neurodesk.storageInfo(); }")
            res = sp.evaluate(
                """async () => window.__neurodesk.runToolDescriptor('fsl-fslstats', {
                  input: 'stream_test.nii', min_max: true
                })"""
            )
            after_info = sp.evaluate("() => window.__neurodesk.storageInfo()")
            assert res["exitCode"] == 0, f"Live .simg fslstats failed: {res}"
            assert res["source"] in ("stream", "local"), f"Expected .simg source under auto, got: {res}"
            assert len(s3_206_urls) > 0, "Expected at least one S3 HTTP 206 range response for live .simg stream"
            assert after_info["archiveRangeEntries"] > before_info["archiveRangeEntries"], (
                f"Expected positive archive range cache delta: {before_info} -> {after_info}"
            )
            print(f"    ✓ Live .simg stream verified: build={res.get('build')} source={res['source']} s3_206={len(s3_206_urls)} range_delta=+{after_info['archiveRangeEntries'] - before_info['archiveRangeEntries']}")
        finally:
            close_context_safely(stream_ctx)

        # Now test prepare-time fallback to CVMFS when S3 mirror is unreachable (fresh context, S3 aborted)
        fb_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
        try:
            fb_ctx.route("**/*neurocontainers.s3.us-east-2.amazonaws.com/**", lambda route: route.abort())
            fp = fb_ctx.new_page()
            fp.on("pageerror", lambda err: page_errors.append(str(err)))
            fp.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(fp, timeout_s=60.0)
            write_workspace_bytes(fp, "fb_test.nii", make_zero_slope_nifti())
            fp.evaluate("async () => { await window.__neurodesk.setContainerSource('auto'); }")
            fb_res = fp.evaluate(
                """async () => window.__neurodesk.runToolDescriptor('fsl-fslstats', {
                  input: 'fb_test.nii', min_max: true
                })"""
            )
            assert fb_res["exitCode"] == 0, f"Fallback fslstats failed: {fb_res}"
            assert fb_res["source"] == "cvmfs", f"Expected prepare-time fallback to cvmfs when S3 blocked, got: {fb_res}"
            print(f"    ✓ S3-blocked prepare-time fallback to CVMFS verified: build={fb_res.get('build')} source={fb_res['source']}")

            # Wave F1: Verify Mirror-Unreachable Offline CVMFS fallback using the snapshot + catalogs warmed above!
            fb_ctx.route("**/*cvmfs*.neurodesk.org/**", lambda route: route.abort())
            fb_ctx.route("**/*.ardc.edu.au/**", lambda route: route.abort())
            fb_ctx.route("**/*.openhtc.io/**", lambda route: route.abort())
            off_p = fb_ctx.new_page()
            off_p.on("pageerror", lambda err: page_errors.append(str(err)))
            off_p.goto(url, wait_until="domcontentloaded", timeout=60000)
            wait_for_jupyter_frame(off_p, timeout_s=60.0)
            off_build = off_p.evaluate("async () => window.__neurodesk.resolveBuild('fsl')")
            off_status = off_p.evaluate("() => window.__neurodesk.runtimeStatus()")
            assert off_build and "fsl" in off_build, f"Expected offline catalog build resolution, got: {off_build!r}"
            assert "Offline (cached CVMFS r" in off_status, f"Expected Offline CVMFS status badge, got: {off_status!r}"
            print(f"    ✓ Wave F1 mirror-unreachable offline CVMFS verified: {off_status}")
            close_page_safely(off_p)
        finally:
            close_context_safely(fb_ctx)


def test_07_wave_de_features(smoke: SmokeSession) -> None:
    _run_wave_de_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        blocked_external=smoke.blocked_external,
    )


def _run_wave_fg_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = False,
    blocked_external: list[str] | None = None,
) -> None:
    print("[8/8] Testing Wave F/G: QC v3 (Filters/Compare/HTML), EEG v3 (STFT/Topomap/Lossless Events), NiiVue v3 (Atlas/Cine/Bookmarks), Public S3 & Zenodo Connectors…")

    # 1. QC Gallery v3: BIDS entity filters, Side-by-Side Compare (matched diff + mismatch refusal), CSP-hardened HTML report
    qc = lab.locator(".nd-qc-gallery:visible").first
    if qc.count() == 0:
        if lab.locator(".nd-tools-panel:visible").count() == 0:
            lab.locator("[title='Neurodesk Tools & Modules']").first.click()
        lab.locator(".nd-tools-panel button:has-text('QC Gallery')").first.click()
        qc = lab.locator(".nd-qc-gallery:visible").first
        qc.wait_for(state="visible", timeout=15000)
    root_input = qc.locator("input[placeholder*='Folder in /data']")
    if root_input.input_value().strip() != "qc_v2" or qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']").count() == 0:
        root_input.fill("qc_v2")
        qc.locator("button:has-text('Scan NIfTI')").click()
        qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']").wait_for(state="visible", timeout=15000)
        qc.locator("text=/Loaded \\d+\\/\\d+ NIfTI volume/").wait_for(state="visible", timeout=15000)

    qc.locator("select[aria-label='Filter by BIDS subject']").select_option("sub-02")
    assert qc.locator("[data-qc-path='qc_v2/sub-02_T1w.nii']").is_visible(), "BIDS subject filter hid sub-02"
    qc.locator("select[aria-label='Filter by BIDS subject']").select_option("")

    qc.locator("select[aria-label='Compare volume A (before)']").select_option("qc_v2/sub-02_T1w.nii")
    qc.locator("select[aria-label='Compare volume B (after)']").select_option("qc_v2/sub-02_T1w_mask.nii")
    qc.locator("button:has-text('Compare A vs B')").click()
    cmp_panel = qc.locator(".nd-qc-compare-panel:visible").first
    cmp_panel.wait_for(state="visible", timeout=15000)
    cmp_panel.locator("canvas").nth(2).wait_for(state="visible", timeout=15000)
    assert "B − A" in cmp_panel.inner_text(), f"Expected signed B-A diff pane: {cmp_panel.inner_text()!r}"

    # Mismatched geometry disables voxel subtraction with warning
    qc.locator("select[aria-label='Compare volume B (after)']").select_option("qc_v2/sub-02_shifted.nii")
    qc.locator("button:has-text('Compare A vs B')").click()
    cmp_panel.locator(".nd-qc-compare-mismatch").wait_for(state="visible", timeout=15000)
    qc.locator("button:has-text('Close Comparison')").click()

    # Export script-free HTML QC report
    qc.locator("button:has-text('Export HTML Report')").click()
    page.wait_for_timeout(400)
    report_html = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('qc_v2/qc_report.html'))")
    assert "Content-Security-Policy" in report_html and "default-src 'none'" in report_html, "Missing strict CSP meta in qc_report.html"
    assert "<script" not in report_html.lower(), "Unexpected <script> tag in script-free qc_report.html"
    assert "data:image/png;base64," in report_html, "Missing embedded PNG thumbnail in qc_report.html"
    print("  ✓ QC Gallery v3 passed (BIDS filters, matched B−A diff, mismatch refusal, CSP-hardened HTML report)")

    # 2. EEG Viewer v3: STFT Spectrogram, 10-20 Topomap, and Lossless *_events.tsv editing
    write_workspace_bytes(page, "sub-03_task-rest_eeg.edf", make_synthetic_bids_eeg_edf())
    write_workspace_text(
        page,
        "sub-03_task-rest_events.tsv",
        "onset\tduration\ttrial_type\tcustom_meta\n0.5\t0.5\tstart\tkeep_alpha\nn/a\tn/a\tboundary\tkeep_na\n",
    )
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    eeg_item = lab.locator(".jp-DirListing-item:has-text('sub-03_task-rest_eeg.edf')").first
    eeg_item.wait_for(state="visible", timeout=15000)
    eeg_item.dblclick()
    eeg_v3 = lab.locator(".nd-eeg-viewer:visible").first
    eeg_v3.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(400)

    eeg_v3.locator("button:has-text('STFT')").click()
    page.wait_for_timeout(300)
    st_stft = eeg_v3.evaluate("el => el.__ndEegState()")
    assert st_stft["analysisMode"] == "stft" and st_stft["stft"] and st_stft["stft"]["nCols"] > 0, f"STFT failed: {st_stft}"

    eeg_v3.locator("button:has-text('Topomap')").click()
    page.wait_for_timeout(300)
    st_topo = eeg_v3.evaluate("el => el.__ndEegState()")
    assert st_topo["analysisMode"] == "topomap" and st_topo["topomap"] and st_topo["topomap"]["available"] is True, (
        f"Topomap failed: {st_topo}"
    )

    eeg_v3.locator("button:has-text('Edit Events')").click()
    ev_drawer = eeg_v3.locator(".nd-eeg-events-drawer:visible").first
    ev_drawer.wait_for(state="visible", timeout=10000)
    ev_drawer.locator("input[aria-label='Event onset seconds']").fill("1.5")
    ev_drawer.locator("input[aria-label='Event label']").fill("blink_test")
    ev_drawer.locator("button:has-text('+ Add')").click()
    ev_drawer.locator("button:has-text('Save *_events.tsv')").click()
    page.wait_for_timeout(300)
    saved_ev = page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('sub-03_task-rest_events.tsv'))")
    assert "0.5\t0.5\tstart\tkeep_alpha\n" in saved_ev, f"Untouched row not preserved: {saved_ev!r}"
    assert "n/a\tn/a\tboundary\tkeep_na\n" in saved_ev, f"n/a row not preserved: {saved_ev!r}"
    assert "1.5\t0\tblink_test\tn/a\n" in saved_ev, f"Added event missing or corrupted: {saved_ev!r}"
    print("  ✓ EEG Viewer v3 passed (STFT spectrogram, 10-20 topomap, lossless *_events.tsv editor)")

    # 3. NiiVue v3: Label Atlas lookup, 4D Cine playback, and .niivue.json Scene Bookmarks
    write_workspace_bytes(page, "nv3_4d.nii", make_nv3_4d_nifti(4, 4))
    write_workspace_bytes(page, "nv3_atlas.nii", make_synthetic_atlas_nifti())
    write_workspace_text(page, "nv3_atlas.tsv", "index\tname\n17\tLeft Hippocampus\n")
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    nv_item = lab.locator(".jp-DirListing-item:has-text('nv3_4d.nii')").first
    nv_item.wait_for(state="visible", timeout=15000)
    existing_nv = {id(fr) for fr in page.frames if "niivue.html" in fr.url}
    nv_item.dblclick()
    nv_frame = wait_for_new_niivue_frame(page, existing_nv, timeout_s=30.0)
    atlas_res = nv_frame.evaluate("async () => window.ndViewer.loadLabelAtlas('nv3_atlas.nii')")
    assert atlas_res["lutEntries"] == 1, f"Atlas LUT failed: {atlas_res}"
    nv_frame.evaluate("() => window.ndViewer.setCrosshairMM([0, -2, 2])")
    st_nv = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_nv.get("coordinateSpace") == "MNI", f"Expected MNI space for sform_code=4: {st_nv}"
    assert st_nv.get("atlasHit") and st_nv["atlasHit"]["name"] == "Left Hippocampus", f"Expected atlas hit: {st_nv}"

    # 4D Cine playback starts, advances frames, and pauses cleanly
    nv_frame.evaluate("() => window.ndViewer.setFrame4D(0)")
    nv_frame.evaluate("() => window.ndViewer.setCinePlayback(true, 10)")
    nv_frame.wait_for_function(
        "() => { const s = window.ndViewer.state(); return s.cinePlaying === true && (s.frame4D || 0) > 0; }",
        timeout=5000,
    )
    st_cine = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_cine.get("cinePlaying") is True and st_cine.get("frame4D", 0) > 0, f"4D cine did not advance: {st_cine}"
    nv_frame.evaluate("() => window.ndViewer.setCinePlayback(false)")

    # Scene bookmark roundtrip
    bm_path = nv_frame.evaluate("async () => window.ndViewer.saveSceneBookmark('nv3_scene.niivue.json')")
    assert bm_path == "nv3_scene.niivue.json"
    nv_frame.evaluate("() => { window.ndViewer.setSliceType('axial'); window.ndViewer.clearLabelAtlas(); }")
    nv_frame.evaluate("async () => window.ndViewer.loadSceneBookmark('nv3_scene.niivue.json')")
    st_restored = nv_frame.evaluate("() => window.ndViewer.state()")
    assert st_restored.get("atlasPath") == "nv3_atlas.nii", f"Bookmark did not restore atlas: {st_restored}"
    print("  ✓ NiiVue v3 passed (MNI sform space, user label atlas lookup, 4D cine playback, .niivue.json bookmark)")

    # 4. Wave F3: Public S3 + Zenodo Connectors (hermetic Playwright route fixtures)
    conn_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        def connector_route(route: object) -> None:
            req_url = route.request.url
            if is_allowed_hermetic_url(req_url, url):
                route.continue_()
            elif req_url.startswith("https://mock-neuro.s3.amazonaws.com/?list-type=2"):
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/xml", "access-control-allow-origin": "*"},
                    body="<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>sub-01/demo.txt</Key><Size>11</Size></Contents></ListBucketResult>",
                )
            elif req_url == "https://mock-neuro.s3.amazonaws.com/sub-01/demo.txt":
                route.fulfill(
                    status=200,
                    headers={"content-type": "text/plain", "access-control-allow-origin": "*"},
                    body="hello-s3-ok",
                )
            elif req_url.startswith("https://zenodo.org/api/records?"):
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/json", "access-control-allow-origin": "*"},
                    body=json.dumps({"hits": {"hits": [{"id": 98765, "metadata": {"title": "Mock Zenodo MRI", "description": "<b>Demo</b>"}, "files": [{"size": 12}]}]}}),
                )
            elif req_url == "https://zenodo.org/api/records/98765":
                route.fulfill(
                    status=200,
                    headers={"content-type": "application/json", "access-control-allow-origin": "*"},
                    body=json.dumps({"id": 98765, "metadata": {"title": "Mock Zenodo MRI"}, "files": [{"key": "sample.txt", "size": 12, "links": {"self": "https://zenodo.org/api/records/98765/files/sample.txt/content"}}]}),
                )
            elif req_url == "https://zenodo.org/api/records/98765/files/sample.txt/content":
                route.fulfill(
                    status=200,
                    headers={"content-type": "text/plain", "access-control-allow-origin": "*"},
                    body="zenodo-ok-12",
                )
            else:
                if skip_vm and blocked_external is not None:
                    blocked_external.append(req_url)
                route.abort()

        conn_ctx.route("**/*", connector_route)
        cp = conn_ctx.new_page()
        cp.on("console", on_console)
        cp.on("pageerror", lambda err: page_errors.append(str(err)))
        cp.goto(url, wait_until="domcontentloaded", timeout=60000)
        clab = wait_for_jupyter_frame(cp, timeout_s=60.0)
        ensure_bids_panel_open(clab)
        panel = clab.locator(".nd-bids-panel:visible").first

        # Public S3 tab
        panel.locator("button:has-text('Public S3')").click()
        panel.locator("input[aria-label='Public S3 bucket URL']").fill("https://mock-neuro.s3.amazonaws.com")
        panel.locator("button:has-text('List S3'):visible").click()
        panel.locator("button:has-text('Download'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Download'):visible").first.click()
        cp.wait_for_timeout(400)
        s3_data = cp.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('s3-mock-neuro/sub-01/demo.txt'))")
        assert s3_data == "hello-s3-ok", f"Unexpected S3 downloaded content: {s3_data!r}"

        # Zenodo tab
        panel.locator("button:has-text('Zenodo')").click()
        panel.locator("input[aria-label='Zenodo search query']").fill("brain")
        panel.locator("button:has-text('Search'):visible").first.click()
        panel.locator("button:has-text('Browse Files'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Browse Files'):visible").first.click()
        panel.locator("button:has-text('Download'):visible").first.wait_for(state="visible", timeout=10000)
        panel.locator("button:has-text('Download'):visible").first.click()
        cp.wait_for_timeout(400)
        z_data = cp.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('zenodo-98765/sample.txt'))")
        assert z_data == "zenodo-ok-12", f"Unexpected Zenodo downloaded content: {z_data!r}"
        print("  ✓ Public Data Connectors passed (hermetic Public S3 + Zenodo streaming downloads)")
    finally:
        close_context_safely(conn_ctx)


def test_08_wave_fg_features(smoke: SmokeSession) -> None:
    ensure_workspace_bytes(smoke.page, "qc_v2/sub-02_T1w.nii", lambda: make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=80.0))
    ensure_workspace_bytes(smoke.page, "qc_v2/sub-02_T1w_mask.nii", lambda: make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=1.0))
    ensure_workspace_bytes(smoke.page, "qc_v2/sub-02_shifted.nii", lambda: make_synthetic_nifti2((2.0, 0.0, 0.0, -4.0), fill=1.0))
    _run_wave_fg_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        blocked_external=smoke.blocked_external,
    )


def _run_wave_h_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[9/9] Testing Wave H features (lmLite self-hosted assets + ML cache + Neurodesk Webapps catalog & handoff)…")
    origin = url.rsplit("/", 1)[0]

    # 1. Verify top view switcher includes external Webapps link with safe target/rel
    webapp_nav = page.evaluate(
        """() => {
          const links = Array.from(document.querySelectorAll('.view-switcher .view-links a'));
          const hit = links.find((a) => a.textContent && a.textContent.includes('Webapps'));
          if (!hit) return null;
          return {
            href: hit.getAttribute('href'),
            target: hit.getAttribute('target'),
            rel: hit.getAttribute('rel'),
          };
        }"""
    )
    assert webapp_nav == {
        "href": "https://webapps.neurodesk.org/",
        "target": "_blank",
        "rel": "noopener noreferrer",
    }, f"Expected safe Webapps external link in view switcher, got: {webapp_nav!r}"
    print("  ✓ View switcher includes external Webapps ↗ link (noopener noreferrer)")

    # 2. Verify Wave H1 + Wave I1 staged assets (ipyniivue 0.2.0, lmlite 0.17.0, nibabel 5.5.0, piplite index, vendor/transformers)
    h1_assets = [
        "/jupyter/pypi/all.json",
        "/jupyter/pypi/ipyniivue-0.2.0-py3-none-any.whl",
        "/jupyter/pypi/lmlite-0.17.0-py3-none-any.whl",
        "/jupyter/pypi/nibabel-5.5.0-py3-none-any.whl",
        "/jupyter/vendor/transformers/version.txt",
        "/jupyter/vendor/transformers/transformers.min.js",
        "/jupyter/vendor/transformers/ort.webgpu.min.mjs",
        "/jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.mjs",
        "/jupyter/vendor/transformers/ort-wasm-simd-threaded.asyncify.wasm",
        "/jupyter/vendor/transformers/NOTICE.txt",
    ]
    asset_statuses = page.evaluate(
        """async (paths) => {
          const out = {};
          for (const p of paths) {
            const r = await fetch(p, { method: 'HEAD' });
            out[p] = r.status;
          }
          return out;
        }""",
        h1_assets,
    )
    for asset_path, st in asset_statuses.items():
        assert st == 200, f"Expected HTTP 200 for self-hosted Wave H1 asset {asset_path}, got {st}"
    print(f"  ✓ All {len(h1_assets)} self-hosted lmLite / Transformers.js / ORT assets served same-origin")

    # 3. Verify Tutorial 06 is listed and installs cleanly with OnnxModel.load + model_info() + RUN_ONLINE_EMBEDDER = False
    tut_check = page.evaluate(
        """async () => {
          const tuts = window.__neurodesk.tutorials();
          const h1 = tuts.find((t) => t.id === 'browser-ml-lmlite');
          if (!h1) return { found: false };
          const installedPath = await window.__neurodesk.installTutorial('browser-ml-lmlite');
          const raw = new TextDecoder().decode(await window.__neurodesk.read(installedPath));
          return { found: true, installedPath, raw };
        }"""
    )
    assert tut_check["found"], "Tutorial 06 (browser-ml-lmlite) missing from tutorials()"
    assert "OnnxModel.load" in tut_check["raw"] and "model_info()" in tut_check["raw"], "Tutorial 06 missing OnnxModel.load/model_info()"
    assert "RUN_ONLINE_MODEL = False" in tut_check["raw"] and "RUN_ONLINE_EMBEDDER = False" in tut_check["raw"], (
        "Tutorial 06 online model & embedder cells must default to False"
    )
    assert "nibabel" in tut_check["raw"] and "get_crosshair()" in tut_check["raw"], (
        "Tutorial 06 should demonstrate nibabel and two-way ipyniivue"
    )
    print(f"  ✓ Tutorial 06 installed cleanly at {tut_check['installedPath']}")

    # 4. Verify ML Cache visibility + targeted clear preserves unrelated sentinel cache
    ml_cache_check = page.evaluate(
        """async () => {
          const keep = await caches.open('unrelated-sentinel-cache');
          await keep.put(new Request('/h1-sentinel-keep'), new Response('keep-me', { headers: { 'Content-Length': '7' } }));
          const ml1 = await caches.open('lmlite-onnx-models');
          await ml1.put(new Request('/h1-model-a.onnx'), new Response(new Uint8Array(2048), { headers: { 'Content-Length': '2048' } }));
          const ml2 = await caches.open('transformers-cache');
          await ml2.put(new Request('/h1-tokenizer.json'), new Response('{"ok":true}', { headers: { 'Content-Length': '11' } }));
          const before = await window.__neurodesk.storageInfo();
          const after = await window.__neurodesk.clearMlCache();
          const hasSentinel = await caches.has('unrelated-sentinel-cache');
          let sentinelText = '';
          if (hasSentinel) {
            const m = await (await caches.open('unrelated-sentinel-cache')).match('/h1-sentinel-keep');
            sentinelText = m ? await m.text() : '';
          }
          await caches.delete('unrelated-sentinel-cache');
          return { before, after, hasSentinel, sentinelText };
        }"""
    )
    assert ml_cache_check["before"]["mlCacheEntries"] >= 2, f"Expected >=2 ML cache entries, got {ml_cache_check['before']}"
    assert ml_cache_check["before"]["mlCacheBytes"] >= 2059, f"Expected >=2059 ML cache bytes, got {ml_cache_check['before']}"
    assert ml_cache_check["after"]["mlCacheEntries"] == 0, f"Expected 0 ML cache entries after clear, got {ml_cache_check['after']}"
    assert ml_cache_check["hasSentinel"] and ml_cache_check["sentinelText"] == "keep-me", "Unrelated cache must be preserved on ML cache clear"
    print("  ✓ ML Cache summary and targeted clear (preserving unrelated caches) verified")

    # 5. Verify Wave H3 Neurodesk Webapps sidebar: offline 57 apps, SCT -> ./sct/, search, live DOMParser refresh, atomic reject
    ensure_webapps_panel_open(lab)
    panel = lab.locator(".nd-webapps-panel").first
    panel.wait_for(state="visible", timeout=15000)

    initial_count = panel.locator(".nd-webapp-card").count()
    assert initial_count >= 50, f"Expected >= 50 bundled Neurodesk webapps in sidebar, got {initial_count}"

    search_input = panel.locator("input[type='search']").first
    search_input.fill("spinalcordtoolbox")
    sct_card = panel.locator(".nd-webapp-card[data-app-id='spinalcordtoolbox']").first
    sct_card.wait_for(state="visible", timeout=5000)
    sct_link = sct_card.locator("a").first
    assert sct_link.get_attribute("href") == "https://webapps.neurodesk.org/sct/", f"Wrong SCT href: {sct_link.get_attribute('href')}"
    assert sct_link.get_attribute("target") == "_blank"
    assert sct_link.get_attribute("rel") == "noopener noreferrer"

    search_input.fill("brainchop")
    bc_card = panel.locator(".nd-webapp-card[data-app-id='brainchop']").first
    bc_card.wait_for(state="visible", timeout=5000)
    assert bc_card.locator("a").first.get_attribute("href") == "https://webapps.neurodesk.org/brainchop/"
    search_input.fill("")

    # Route-mock live refresh (35 valid cards + duplicate category + off-origin injection + #elsewhere-apps)
    def build_mock_webapps_html(count: int) -> str:
        cards = []
        for idx in range(count):
            app_id = "spinalcordtoolbox" if idx == 0 else f"mock-neuro-app-{idx:02d}"
            slug = "sct" if idx == 0 else f"mock-neuro-app-{idx:02d}"
            title = "Spinal Cord Toolbox Live" if idx == 0 else f"Mock Neuro App {idx:02d}"
            cards.append(
                f'<a class="app-card" href="./{slug}/" data-app-card data-app-id="{app_id}" data-category="segmentation">'
                f'<h3>{title}</h3><p>Live description {idx}</p>'
                f'<ul class="app-card__tags"><li>DICOM, NIfTI</li><li>WebGPU optional</li></ul></a>'
            )
        if count >= 30:
            # Duplicate SCT in second category + malicious off-origin card + elsewhere JSON block
            cards.append(
                '<a class="app-card" href="./sct/" data-app-card data-app-id="spinalcordtoolbox" data-category="registration">'
                '<h3>Spinal Cord Toolbox Live</h3><p>Dup category</p>'
                '<ul class="app-card__tags"><li>Compute server option</li></ul></a>'
                '<a class="app-card" href="https://mskapps.sciget.org/musclemap/" data-app-card data-app-id="evil-offorigin" data-category="segmentation">'
                '<h3>Evil Off Origin</h3><p>Must be dropped</p></a>'
            )
        return (
            "<!doctype html><html><body>"
            + "".join(cards)
            + '<script type="application/json" id="elsewhere-apps">[{"id":"musclemap","href":"https://mskapps.sciget.org/musclemap/"}]</script>'
            + "</body></html>"
        )

    mock_mode = {"count": 35}

    def handle_webapps_mock(route: object) -> None:
        route.fulfill(
            status=200,
            headers={
                "content-type": "text/html; charset=utf-8",
                "access-control-allow-origin": "*",
            },
            body=build_mock_webapps_html(mock_mode["count"]),
        )

    page.route("https://webapps.neurodesk.org/**", handle_webapps_mock)
    try:
        panel.locator("button:has-text('Refresh')").click()
        panel.locator(".nd-webapps-status:has-text('Synced 35 Neurodesk webapps')").wait_for(timeout=10000)
        assert panel.locator(".nd-webapp-card").count() == 35, "Live refresh must deduplicate and drop off-origin/elsewhere cards"
        assert panel.locator(".nd-webapp-card[data-app-id='evil-offorigin']").count() == 0
        assert panel.locator(".nd-webapp-card[data-app-id='musclemap']").count() == 0

        # Now return a truncated 4-card page and verify atomic rejection preserves the 35-app catalog
        mock_mode["count"] = 4
        panel.locator("button:has-text('Refresh')").click()
        panel.locator(".nd-webapps-status:has-text('only 4 valid')").wait_for(timeout=10000)
        assert panel.locator(".nd-webapp-card").count() == 35, "Truncated HTML must not overwrite valid catalog"
    finally:
        page.unroute("https://webapps.neurodesk.org/**", handle_webapps_mock)
        # Clear cached mock catalog from localStorage so subsequent UI checks see the real bundled 57 apps
        lab.evaluate("() => localStorage.removeItem('neurodesk.webapps.catalog.v1')")
    print("  ✓ Neurodesk Webapps sidebar, live DOMParser refresh, off-origin filtering & atomic rejection verified")

    # 6. Verify two-step "Open in Neurodesk Webapp…" modal via NiiVue toolbar on zero_slope.nii
    write_workspace_bytes(page, "webapp_handoff_test.nii", make_zero_slope_nifti())
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('webapp_handoff_test.nii')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()
    open_webapp_btn = lab.locator(".jp-ToolbarButtonComponent:has-text('Open in Webapp ↗'):visible").first
    open_webapp_btn.wait_for(state="visible", timeout=20000)
    open_webapp_btn.click()

    dlg = lab.locator(".jp-Dialog:visible .nd-webapp-handoff-dialog").first
    dlg.wait_for(state="visible", timeout=10000)
    # Step 1: verify explicit download button triggers browser download of webapp_handoff_test.nii
    with page.expect_download(timeout=10000) as dl_info:
        dlg.locator(".nd-webapp-save-btn").first.click()
    assert dl_info.value.suggested_filename == "webapp_handoff_test.nii", (
        f"Expected download filename webapp_handoff_test.nii, got {dl_info.value.suggested_filename!r}"
    )
    dlg.locator(".nd-webapp-download-status:has-text('Saved')").wait_for(timeout=10000)

    # Step 2: verify every rendered webapp anchor is a strict https://webapps.neurodesk.org/<slug>/ link with zero path leakage
    handoff_links = dlg.evaluate(
        """(el) => Array.from(el.querySelectorAll('a.nd-webapp-open-link')).map((a) => ({
          href: a.getAttribute('href'),
          target: a.getAttribute('target'),
          rel: a.getAttribute('rel'),
        }))"""
    )
    assert len(handoff_links) >= 1, "Expected compatible webapp links in Step 2"
    for lk in handoff_links:
        assert lk["target"] == "_blank" and lk["rel"] == "noopener noreferrer", f"Unsafe link attrs: {lk}"
        assert lk["href"] and lk["href"].startswith("https://webapps.neurodesk.org/") and lk["href"].endswith("/"), f"Bad href: {lk}"
        assert "webapp_handoff_test" not in lk["href"] and "?" not in lk["href"] and "#" not in lk["href"], (
            f"Filename/query leaked into external URL: {lk['href']}"
        )
    lab.locator(".jp-Dialog:visible button:has-text('Close')").first.click()
    dlg.wait_for(state="hidden", timeout=10000)
    print(f"  ✓ Two-step Open in Neurodesk Webapp modal verified ({len(handoff_links)} safe anchors, Step 1 download OK)")

    # 7. In full live mode (not --skip-vm), execute lmLite OnnxModel inside a real Pyodide notebook with ML CDNs blocked!
    if skip_vm:
        print("  ⚠ Skipping live Pyodide lmLite execution (--skip-vm hermetic mode)")
        return

    py_ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    blocked_ml_cdns: list[str] = []
    try:
        def block_external_ml(route: object) -> None:
            req_url = route.request.url
            if not req_url.startswith(origin) and any(
                tok in req_url for tok in ("huggingface.co", "hf.co", "onnxruntime", "transformers", "@huggingface")
            ):
                blocked_ml_cdns.append(req_url)
                route.abort()
            else:
                route.continue_()

        py_ctx.route("**/*", block_external_ml)
        py_page = py_ctx.new_page()
        py_page.on("console", on_console)
        py_page.on("pageerror", lambda err: page_errors.append(str(err)))
        py_page.goto(url, wait_until="domcontentloaded", timeout=60000)
        py_lab = wait_for_jupyter_frame(py_page, timeout_s=60.0)

        nb_code = (
            "import os, struct, js, numpy as np, lmlite\n"
            "from lmlite import OnnxModel\n"
            "def _vi_enc(v):\n"
            "    o = bytearray()\n"
            "    while True:\n"
            "        b = v & 0x7F; v >>= 7; o.append(b | (0x80 if v else 0))\n"
            "        if not v: return bytes(o)\n"
            "def _ld(f, b): return _vi_enc((f << 3) | 2) + _vi_enc(len(b)) + b\n"
            "def _vi(f, v): return _vi_enc((f << 3) | 0) + _vi_enc(v)\n"
            "def _tt(t, d): return _ld(1, _vi(1, t) + _ld(2, b''.join(_ld(1, _vi(1, x)) for x in d)))\n"
            "def _vp(n, t, d): return _ld(1, n.encode()) + _ld(2, _tt(t, d))\n"
            "def _init(n, vals): return _vi(1, len(vals)) + _vi(2, 1) + _ld(8, n.encode()) + _ld(9, struct.pack(f'<{len(vals)}f', *vals))\n"
            "onnx_bytes = _vi(1, 8) + _ld(7, _ld(1, _ld(1, b'X') + _ld(1, b'Scale') + _ld(2, b'S') + _ld(4, b'Mul')) + _ld(1, _ld(1, b'S') + _ld(2, b'Y') + _ld(4, b'Relu')) + _ld(2, b'smoke') + _ld(5, _init('Scale', [2.0]*4)) + _ld(11, _vp('X', 1, [4])) + _ld(12, _vp('Y', 1, [4]))) + _ld(8, _vi(2, 13))\n"
            "in_txt = open('/drive/h1_in.txt').read()\n"
            "coi = bool(getattr(js.self, 'crossOriginIsolated', False))\n"
            "model = await OnnxModel.load(onnx_bytes, backend='wasm')\n"
            "out = await model.run({'X': np.array([-1.5, 0.0, 1.5, 3.0], dtype=np.float32)})\n"
            "vals = [float(v) for v in out['Y'].ravel()]\n"
            "await model.dispose()\n"
            "with open('/drive/h1_out.txt', 'w') as f: f.write(','.join(str(v) for v in vals))\n"
            "print('WAVE_H1_PASS', lmlite.__version__, coi, in_txt, vals)\n"
        )
        nb_doc = {
            "cells": [{"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [nb_code]}],
            "metadata": {"kernelspec": {"display_name": "Python (Pyodide)", "language": "python", "name": "python"}},
            "nbformat": 4,
            "nbformat_minor": 5,
        }
        write_workspace_text(py_page, "h1_in.txt", "host-to-pyodide-ok")
        write_workspace_text(py_page, "wave_h1_smoke.ipynb", json.dumps(nb_doc))
        py_lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        nb_item = py_lab.locator(".jp-DirListing-item:has-text('wave_h1_smoke.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb_panel = py_lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        py_page.wait_for_timeout(1500)
        nb_panel.locator("[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']").first.click()
        nb_panel.locator(".jp-OutputArea-output:has-text('WAVE_H1_PASS')").wait_for(timeout=90000)
        out_text = nb_panel.locator(".jp-OutputArea").first.inner_text()
        assert "0.17.0 True host-to-pyodide-ok [0.0, 0.0, 3.0, 6.0]" in out_text, f"Unexpected lmLite output: {out_text!r}"
        host_back = py_page.evaluate("async () => new TextDecoder().decode(await window.__neurodesk.read('h1_out.txt'))")
        assert host_back == "0.0,0.0,3.0,6.0", f"Pyodide -> /drive -> host roundtrip mismatch: {host_back!r}"
        assert not blocked_ml_cdns, f"lmLite attempted external ML CDN requests: {blocked_ml_cdns}"
        print("  ✓ Live Pyodide lmLite 0.17.0 ONNX inference (COI=True, 0 external ML CDN requests, /drive roundtrip) verified")
    finally:
        close_context_safely(py_ctx)


def test_09_wave_h_features(smoke: SmokeSession) -> None:
    _run_wave_h_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
