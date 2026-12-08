"""Phase 5: Waves O, P4, and Q (BIDS Health, BAD_*/ERSP/Grand-Avg ERP, lazy Boutiques, Tutorial 11, Pyodide runtime cache)."""

from __future__ import annotations

from collections.abc import Callable
import time
from playwright.sync_api import Browser, ConsoleMessage, Frame, FrameLocator, Page

from .harness import (
    SmokeSession,
    ensure_bids_panel_open,
    wait_for_jupyter_frame,
)


def _run_wave_o_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[16/16] Testing Wave O (O1 BIDS Health + two-sided Scene Bookmarks, O2 EEG BAD_*/ERSP + SPM Scrub TSV + Cohort Grand-Avg ERP, O3 Boutiques list:true + 23 descriptors, O4 Tutorial 10)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 16a. O1: Local BIDS Health probes (truncated .nii + qform/sform warning) + severity filter chips
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        await b.write('wave_o_bids/dataset_description.json', enc.encode(JSON.stringify({ Name: 'Wave O Health', BIDSVersion: '1.9.0' })));
        await b.write('wave_o_bids/participants.tsv', enc.encode('participant_id\\tgroup\\nsub-01\\tctrl\\n'));
        // Truncated uncompressed .nii (header declares 4x4x4 float32 = 256B payload, only 16B written)
        const trunc = new Uint8Array(352 + 16);
        const dv = new DataView(trunc.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 3, true);
        dv.setInt16(42, 4, true); dv.setInt16(44, 4, true); dv.setInt16(46, 4, true);
        dv.setInt16(70, 16, true); dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 2, true); dv.setFloat32(84, 2, true); dv.setFloat32(88, 2, true);
        dv.setFloat32(108, 352, true);
        dv.setInt16(252, 1, true); dv.setInt16(254, 1, true);
        dv.setFloat32(280, 2, true); dv.setFloat32(300, 2, true); dv.setFloat32(320, 2, true);
        trunc.set([110, 43, 49, 0], 344);
        await b.write('wave_o_bids/sub-01/anat/sub-01_T1w.nii', trunc);
        await b.write('wave_o_bids/sub-01/anat/sub-01_T1w.json', enc.encode('{}'));
    }""")
    ensure_bids_panel_open(lab)
    bids_panel = lab.locator(".nd-bids-panel:visible").first
    bids_panel.wait_for(state="visible", timeout=15000)
    bids_panel.locator("button:has-text('Local BIDS')").first.click()
    bids_panel.locator("button[title='Refresh folders in /data']").first.click()
    page.wait_for_timeout(300)
    bids_panel.locator("select[aria-label='Local BIDS folder in /data'] option[value='wave_o_bids']").wait_for(state="attached", timeout=10000)
    bids_panel.locator("select[aria-label='Local BIDS folder in /data']").select_option("wave_o_bids")
    bids_panel.locator("button:has-text('Inspect')").first.click()
    bids_panel.locator('[data-testid="nd-bids-severity-filters"]').wait_for(state="visible", timeout=15000)
    bids_panel.locator('[data-testid="nd-bids-severity-filters"] button[data-severity="error"]').click()
    page.wait_for_timeout(200)
    bids_txt = bids_panel.inner_text()
    assert "TRUNCATED_NIFTI_BINARY" in bids_txt, f"Expected TRUNCATED_NIFTI_BINARY health finding:\n{bids_txt}"
    print("  ✓ O1: Zero-VM BIDS Health probes + severity filter chips verified")

    # 16b. O2: NiiVue SPM rp_*.txt detection + Save Scrub TSV + Two-Sided Scene Bookmark round-trip
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        const nx = 4, ny = 4, nz = 4, nt = 6, nv = nx * ny * nz;
        const buf = new Uint8Array(352 + nv * nt * 4);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 4, true);
        dv.setInt16(42, nx, true); dv.setInt16(44, ny, true); dv.setInt16(46, nz, true); dv.setInt16(48, nt, true);
        dv.setInt16(70, 16, true); dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 3, true); dv.setFloat32(84, 3, true); dv.setFloat32(88, 3, true); dv.setFloat32(92, 2, true);
        dv.setFloat32(108, 352, true); dv.setFloat32(112, 1, true);
        buf[123] = 10;
        dv.setInt16(254, 1, true);
        dv.setFloat32(280, 3, true); dv.setFloat32(300, 3, true); dv.setFloat32(320, 3, true);
        buf.set([110, 43, 49, 0], 344);
        new Float32Array(buf.buffer, 352).fill(500);
        await b.write('wave_o_motion/sub-01_bold.nii', buf);
        const rp = [
            '0 0 0 0 0 0',
            '0.05 0 0 0 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
            '0.95 0 0 0.002 0 0',
        ].join('\\n') + '\\n';
        await b.write('wave_o_motion/rp_sub-01_bold.txt', enc.encode(rp));
    }""")
    lab.evaluate("async () => { await window.__ndLabApp?.commands?.execute?.('docmanager:open', { path: 'wave_o_motion/sub-01_bold.nii', factory: 'NiiVue' }); }")
    # Fallback via filebrowser if __ndLabApp isn't exposed
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    root_crumb = lab.locator(".jp-FileBrowser-crumbs .jp-BreadCrumbs-home").first
    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(200)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('wave_o_motion')").first.dblclick()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('sub-01_bold.nii')").first.dblclick()
    nv_o = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and st.get("backgroundPath") == "wave_o_motion/sub-01_bold.nii":
                        nv_o = fr
                        break
                except Exception:
                    pass
        if nv_o is not None:
            break
        page.wait_for_timeout(200)
    assert nv_o is not None, "NiiVue failed to open wave_o_motion/sub-01_bold.nii"
    nv_o.locator("button:has-text('4D Plot')").click()
    nv_o.locator('[data-testid="nv-motion-save-scrub"]').wait_for(state="visible", timeout=10000)
    mot_txt = nv_o.locator('[data-testid="nv-motion-fd-summary"]').inner_text()
    assert "SPM rp_.txt" in mot_txt and "max 1.00 mm" in mot_txt, f"Unexpected SPM FD summary: {mot_txt!r}"
    nv_o.locator('[data-testid="nv-motion-save-scrub"]').click()
    scrub_saved = False
    deadline = time.time() + 10.0
    while time.time() < deadline:
        scrub_saved = page.evaluate("""async () => {
            try {
                const raw = await window.__neurodesk.read('wave_o_motion/sub-01_bold_desc-motion_scrub.tsv');
                const txt = new TextDecoder().decode(raw);
                return txt.includes('framewise_displacement\\tmotion_outlier00') && txt.includes('1.000000\\t1');
            } catch { return false; }
        }""")
        if scrub_saved:
            break
        page.wait_for_timeout(200)
    assert scrub_saved, "Expected NiiVue Save Scrub TSV to write wave_o_motion/sub-01_bold_desc-motion_scrub.tsv"
    # Verify two-sided .niivue.json Scene Bookmark reload restores colormapNegative & cal_minNeg/cal_maxNeg
    page.evaluate("""async () => {
        const bmk = {
            schemaVersion: 1,
            volumes: [{
                path: 'wave_o_motion/sub-01_bold.nii',
                colormap: 'warm',
                cal_min: 1.5,
                cal_max: 5.0,
                colormapNegative: 'winter',
                cal_minNeg: -5.0,
                cal_maxNeg: -1.5,
            }],
        };
        await window.__neurodesk.write('wave_o_motion/two_sided.niivue.json', new TextEncoder().encode(JSON.stringify(bmk)));
    }""")
    bmk_roundtrip = nv_o.evaluate("""async () => {
        await window.ndViewer?.loadSceneBookmark?.('wave_o_motion/two_sided.niivue.json');
        const st = window.ndViewer?.exportSceneBookmark?.();
        return { vol0: st?.volumes?.[0] ?? null };
    }""")
    vol0_bmk = bmk_roundtrip.get("vol0") or {}
    assert vol0_bmk.get("colormapNegative") == "winter" and vol0_bmk.get("cal_minNeg") == -5.0 and vol0_bmk.get("cal_maxNeg") == -1.5, f"Two-sided bookmark round-trip mismatch: {vol0_bmk}"
    print("  ✓ O1+O2: NiiVue SPM rp_*.txt FD + Save Scrub TSV + Two-Sided Scene Bookmark verified")

    # 16c. O2: EEG Viewer ERSP + Excl. BAD + Cohort Grand-Average ERP + BIDS Health button
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const enc = new TextEncoder();
        const makeEdf = (phaseOffset) => {
            const fs = 128, nRec = 10, nTot = fs * nRec;
            const pad = (s, n) => s.slice(0, n).padEnd(n, ' ');
            const hdrStr =
                pad('0', 8) + pad('sub', 80) + pad('Startdate 01-JAN-2026', 80) +
                pad('01.01.26', 8) + pad('00.00.00', 8) + pad(String(512), 8) +
                pad('', 44) + pad(String(nRec), 8) + pad('1', 8) + pad('1', 4) +
                pad('Cz', 16) + pad('Ag/AgCl', 80) + pad('uV', 8) +
                pad('-500', 8) + pad('500', 8) + pad('-32768', 8) + pad('32767', 8) +
                pad('', 80) + pad(String(fs), 8) + pad('', 32);
            const hdr = enc.encode(hdrStr);
            const buf = new Uint8Array(hdr.byteLength + nTot * 2);
            buf.set(hdr, 0);
            const dv = new DataView(buf.buffer, hdr.byteLength);
            for (let i = 0; i < nTot; i++) {
                const t = i / fs;
                let v = 10 * Math.sin(2 * Math.PI * 10 * t + phaseOffset);
                for (const on of [2.0, 4.5, 7.0]) {
                    if (t >= on + 0.1 && t <= on + 0.6) v = 2.5 * Math.sin(2 * Math.PI * 10 * t + phaseOffset) + 12 * Math.exp(-Math.pow((t - (on + 0.3)) / 0.05, 2));
                }
                const dig = Math.max(-32768, Math.min(32767, Math.round((v + 500) / 1000 * 65535 - 32768)));
                dv.setInt16(i * 2, dig, true);
            }
            return buf;
        };
        const evTsv = 'onset\\tduration\\ttrial_type\\n2.0\\t0.1\\tstim\\n4.5\\t0.1\\tstim\\n7.0\\t0.1\\tstim\\n4.3\\t0.5\\tBAD_muscle\\n';
        await b.write('wave_o_eeg/dataset_description.json', enc.encode(JSON.stringify({ Name: 'Wave O EEG', BIDSVersion: '1.9.0' })));
        await b.write('wave_o_eeg/participants.tsv', enc.encode('participant_id\\tgroup\\nsub-01\\tctrl\\nsub-02\\tctrl\\n'));
        await b.write('wave_o_eeg/sub-01/eeg/sub-01_task-erd_eeg.edf', makeEdf(0));
        await b.write('wave_o_eeg/sub-01/eeg/sub-01_task-erd_events.tsv', enc.encode(evTsv));
        await b.write('wave_o_eeg/sub-02/eeg/sub-02_task-erd_eeg.edf', makeEdf(0.2));
        await b.write('wave_o_eeg/sub-02/eeg/sub-02_task-erd_events.tsv', enc.encode(evTsv));
    }""")
    # Open Cohort Workbench, test BIDS Health button + eeg_bids_qc BAD Segs column + Grand-Average ERP SVG!
    cohort_o = lab.locator(".nd-cohort-widget:visible").first
    if cohort_o.count() == 0:
        cohort_tab = lab.locator(".lm-TabBar-tab:has-text('BIDS Cohort Summary')").first
        if cohort_tab.count() > 0:
            cohort_tab.click()
        else:
            if lab.locator(".nd-bids-panel:visible").count() == 0:
                lab.locator("[data-id='neurodesk-bids-panel']").first.click()
            lab.locator('.nd-bids-panel:visible [data-testid="nd-bids-open-cohort"]').first.click()
        cohort_o.wait_for(state="visible", timeout=15000)
    cohort_o.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_o.locator('[data-testid="nd-cohort-root"] option[value="wave_o_eeg"]').wait_for(state="attached", timeout=10000)
    cohort_o.locator('[data-testid="nd-cohort-root"]').select_option("wave_o_eeg")
    cohort_o.locator('[data-testid="nd-cohort-bids-health"]').click()
    cohort_o.locator('[data-testid="nd-cohort-health-banner"]').wait_for(state="visible", timeout=15000)
    deadline = time.time() + 10.0
    health_txt = ""
    while time.time() < deadline:
        health_txt = cohort_o.locator('[data-testid="nd-cohort-health-banner"]').inner_text()
        if "probed" in health_txt:
            break
        page.wait_for_timeout(150)
    assert "2 EEG probed" in health_txt, f"Unexpected Cohort BIDS Health banner: {health_txt!r}"

    cohort_o.locator('[data-testid="nd-cohort-mask-mode"]').select_option("eeg_bids_qc")
    cohort_o.locator('[data-testid="nd-cohort-run"]').click()
    cohort_o.locator("td:has-text('sub-02_task-erd_eeg.edf')").wait_for(state="visible", timeout=15000)
    assert "1 (0.5s)" in cohort_o.inner_text(), "Expected BAD Segs (s) column showing 1 (0.5s)"
    cohort_o.locator('[data-testid="nd-cohort-grand-avg-run"]').click()
    cohort_o.locator('[data-testid="nd-cohort-grand-avg-svg"]').wait_for(state="visible", timeout=15000)
    assert "N=2 subj" in cohort_o.locator('[data-testid="nd-cohort-grand-avg-host"]').inner_text()

    # Open sub-01 EEG from Cohort table and verify Excl. BAD + ERSP + ERSP CSV!
    cohort_o.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    eeg_o = lab.locator(".nd-eeg-viewer:visible").first
    eeg_o.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(500)
    eeg_o.locator('[data-testid="nd-eeg-ersp-toggle"]').first.click()
    page.wait_for_timeout(800)
    csv_o = eeg_o.locator('[data-testid="nd-eeg-analysis-csv"]').first
    assert "ERSP CSV" in (csv_o.text_content() or ""), f"Expected ERSP CSV button, got {csv_o.text_content()!r}"
    ersp_state = eeg_o.evaluate("el => el.__ndEegState?.()")
    assert ersp_state and ersp_state.get("ersp", {}).get("available") is True, f"Expected valid ERSP state: {ersp_state}"
    assert ersp_state["ersp"]["rejectedBad"] == 1, f"Expected 1 BAD-segment rejected epoch in ERSP: {ersp_state['ersp']}"
    print("  ✓ O2: EEG Excl. BAD + ERSP + ERSP CSV + Cohort BIDS Health & Grand-Average ERP SVG verified")

    # 16d. O3: Tool Runner ordered multi-file list UI (fsl-fslmerge) + fsl-cluster = separator
    args_check = page.evaluate("""async () => {
        const b = window.__neurodesk;
        await b.loadToolDescriptors();
        const mergeArgv = b.buildToolArgv('fsl-fslmerge', { axis: '-t', output: 'm.nii.gz', inputs: ['a.nii.gz', 'b.nii.gz', 'c.nii.gz'] });
        const clusArgv = b.buildToolArgv('fsl-cluster', { input: 'z.nii.gz', threshold: 3.1, connectivity: 26, othresh: 'thr.nii.gz' });
        return { mergeArgv, clusArgv };
    }""")
    assert args_check["mergeArgv"] == ["fslmerge", "-t", "m.nii.gz", "a.nii.gz", "b.nii.gz", "c.nii.gz"]
    assert "--connectivity=26" in args_check["clusArgv"] and "--othresh=thr.nii.gz" in args_check["clusArgv"]
    print("  ✓ O3: Boutiques list:true (fsl-fslmerge) & command-line-flag-separator (fsl-cluster) verified")

    # 16e. O4: Tutorial 10 (bids-health-ersp-scrub) install (+ live Pyodide execution when not skip_vm)
    tut_ids_o = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "bids-health-ersp-scrub" in tut_ids_o and len(tut_ids_o) == 11, f"Expected 11 tutorials including bids-health-ersp-scrub, got {tut_ids_o}"
    tut10_path = page.evaluate("async () => await window.__neurodesk.installTutorial('bids-health-ersp-scrub')")
    assert tut10_path.endswith("10_bids_validation_and_ersp_qc.ipynb"), f"Unexpected Tutorial 10 path: {tut10_path}"
    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        if root_crumb.is_visible():
            root_crumb.click()
            page.wait_for_timeout(250)
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(300)
        lab.locator(".jp-DirListing-item:has-text('tutorials')").first.dblclick()
        page.wait_for_timeout(300)
        nb10_item = lab.locator(".jp-DirListing-item:has-text('10_bids_validation_and_ersp_qc.ipynb')").first
        nb10_item.wait_for(state="visible", timeout=15000)
        nb10_item.dblclick()
        nb10 = lab.locator(".jp-NotebookPanel:visible").first
        nb10.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb10_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb10_out = nb10.inner_text()
            if "SPM rp_*.txt Power FD max=" in nb10_out:
                break
            if "Traceback (most recent call last)" in nb10_out:
                raise AssertionError(f"Live Pyodide Tutorial 10 failed:\n{nb10_out[-800:]}")
            page.wait_for_timeout(500)
        assert "rejected_bad=1" in nb10_out and "SPM rp_*.txt Power FD max=1.25 mm" in nb10_out, f"Tutorial 10 missing expected output:\n{nb10_out[-600:]}"
        # Verify Tutorial 10 wrote into Pyodide's shared /drive mount (visible on window.__neurodesk /data)!
        tut10_visible = page.evaluate("""async () => {
            try {
                const st1 = await window.__neurodesk.stat('tutorial10_bids/sub-01/eeg/sub-01_task-erd_eeg.edf');
                const st2 = await window.__neurodesk.stat('tutorial10_bids/sub-01/func/sub-01_task-rest_bold_desc-motion_scrub.tsv');
                return st1.size > 0 && st2.size > 0;
            } catch { return false; }
        }""")
        assert tut10_visible, "Tutorial 10 outputs must be visible to the Neurodesk /data bridge (written to /drive)"
        print("  ✓ O4: Tutorial 10 (10_bids_validation_and_ersp_qc.ipynb) + LIVE Pyodide execution & /data bridge visibility verified")
    else:
        print("  ✓ O4: Tutorial 10 (10_bids_validation_and_ersp_qc.ipynb, 11 tutorials total) install verified")


def test_16_wave_o_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_o_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    if not smoke.skip_vm:
        smoke.pyodide_ran = True


def _run_wave_p4_features(
    page: Page,
    lab: FrameLocator,
    url: str,
    browser: Browser,
    on_console: Callable[[ConsoleMessage], None],
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[17/17] Testing Wave P4 (P4a lazy Boutiques tool runtime in jupyter.html, P4b modular renderers/panels, P4c Tutorial 11)…")
    # 17a. P4a: Reload jupyter.html cleanly and verify the Boutiques registry is NOT eagerly loaded on boot
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    cold_guard = page.evaluate("""() => {
        try {
            window.__neurodesk.toolDescriptors();
            return { threw: false, msg: '' };
        } catch (err) {
            return { threw: true, msg: String(err) };
        }
    }""")
    assert cold_guard["threw"] and "loadToolDescriptors" in cold_guard["msg"], (
        f"Expected toolDescriptors() to be lazily deferred before loadToolDescriptors(): {cold_guard}"
    )

    # Opening Tool Forms from the sidebar must transparently lazy-load the Boutiques registry
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Tool Forms')").first.click()
    lab.locator(".nd-tool-forms").first.wait_for(state="visible", timeout=15000)
    hydrated_count = page.evaluate("() => window.__neurodesk.toolDescriptors().length")
    assert hydrated_count == 23, f"Expected 23 descriptors hydrated after opening Tool Forms, got {hydrated_count}"
    print("  ✓ P4a: Cold-boot lazy Boutiques deferral + transparent Tool Forms hydration (23 tools) verified")

    # 17b. P4c: Tutorial 11 (seed-connectivity-group-stats) install (+ live Pyodide execution when not skip_vm)
    tut_ids_p4 = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "seed-connectivity-group-stats" in tut_ids_p4 and len(tut_ids_p4) == 11, (
        f"Expected 11 tutorials including seed-connectivity-group-stats, got {tut_ids_p4}"
    )
    tut11_path = page.evaluate("async () => await window.__neurodesk.installTutorial('seed-connectivity-group-stats')")
    assert tut11_path.endswith("11_seed_connectivity_and_group_stats.ipynb"), f"Unexpected Tutorial 11 path: {tut11_path}"
    tut11_cells = page.evaluate(
        "async (p) => JSON.parse(new TextDecoder().decode(await window.__neurodesk.read(p))).cells.length",
        tut11_path,
    )
    assert tut11_cells == 4, f"Expected 4 cells in Tutorial 11, got {tut11_cells}"

    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        root_crumb = lab.locator(".jp-FileBrowser-crumbs .jp-BreadCrumbs-home").first
        if root_crumb.is_visible():
            root_crumb.click()
            page.wait_for_timeout(250)
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(300)
        lab.locator(".jp-DirListing-item:has-text('tutorials')").first.dblclick()
        page.wait_for_timeout(300)
        nb11_item = lab.locator(".jp-DirListing-item:has-text('11_seed_connectivity_and_group_stats.ipynb')").first
        nb11_item.wait_for(state="visible", timeout=15000)
        nb11_item.dblclick()
        nb11 = lab.locator(".jp-NotebookPanel:visible").first
        nb11.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb11_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb11_out = "\n".join(nb11.locator(".jp-OutputArea-output").all_inner_texts())
            if "Traceback (most recent call last)" in nb11_out:
                raise AssertionError(f"Live Pyodide Tutorial 11 failed:\n{nb11_out[-800:]}")
            if "TUTORIAL11_FDR_DONE sig=" in nb11_out:
                break
            page.wait_for_timeout(500)
        assert "scrubbed 4/60 frames: [12, 27, 41, 52]" in nb11_out and "Saved Fisher-z connectivity map" in nb11_out, (
            f"Tutorial 11 missing expected connectivity output:\n{nb11_out[-600:]}"
        )
        assert "TUTORIAL11_FDR_DONE sig=DMN_PCC_mPFC,DMN_DLPFC_anti" in nb11_out, (
            f"Tutorial 11 missing expected BH-FDR group stats output:\n{nb11_out[-600:]}"
        )
        tut11_visible = page.evaluate("""async () => {
            try {
                const st1 = await window.__neurodesk.stat('tutorial11_bids/sub-01/func/sub-01_task-rest_stat-z_statmap.nii.gz');
                const st2 = await window.__neurodesk.stat('tutorial11_bids/derivatives/connectivity_cohort_z.tsv');
                return st1.size > 0 && st2.size > 0;
            } catch { return false; }
        }""")
        assert tut11_visible, "Tutorial 11 outputs must be visible to the Neurodesk /data bridge (written to /drive)"
        print("  ✓ P4c: Tutorial 11 (11_seed_connectivity_and_group_stats.ipynb) + LIVE Pyodide execution & /data bridge visibility verified")
    else:
        print("  ✓ P4c: Tutorial 11 (11_seed_connectivity_and_group_stats.ipynb, 11 tutorials total) install verified")


def test_17_wave_p4_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_p4_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    smoke.refresh_lab()
    if not smoke.skip_vm:
        smoke.pyodide_ran = True


def _run_wave_q_features(
    page: Page,
    lab: FrameLocator,
    url: str,
    browser: Browser,
    on_console: Callable[[ConsoleMessage], None],
    page_errors: list[str],
    skip_vm: bool,
    pyodide_ran: bool = True,
    pyodide_attempted: bool = False,
) -> None:
    print("[18/18] Testing Wave Q (Q1 coincident Atomics.waitAsync hardening, Q2 Pyodide runtime cache visibility & targeted clear)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    if not skip_vm and pyodide_ran:
        live_py_cache = page.evaluate(
            "async () => { const s = await window.__neurodesk.storageInfo(); return { entries: s.pyodideCacheEntries, bytes: s.pyodideCacheBytes }; }"
        )
        assert live_py_cache["entries"] >= 2 and live_py_cache["bytes"] > 100_000, (
            f"Expected isolation.js to cache live Pyodide runtime assets after live Pyodide execution: {live_py_cache}"
        )
        print(f"  ✓ Q2 (live): isolation.js cached {live_py_cache['entries']} Pyodide runtime assets ({live_py_cache['bytes']:,} bytes)")
    elif not skip_vm and pyodide_attempted:
        print("  ⚠ Skipping live Pyodide cache count check (earlier live Pyodide phase did not complete)")
    elif not skip_vm:
        print("  ⚠ Skipping live Pyodide cache count check (no prior live Pyodide phase ran in this session)")

    # 18a. Verify Pyodide runtime cache summary & targeted clearPyodideCache() preserves unrelated caches
    py_cache_check = page.evaluate("""async () => {
        const pyCache = await caches.open('neurodesk-pyodide-runtime-v314.0.6');
        const dummyUrl = 'https://cdn.jsdelivr.net/pyodide/v314.0.6/full/_smoke_test_dummy.json';
        await pyCache.put(dummyUrl, new Response('{"ok":true}', {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '11' },
        }));
        const keepCache = await caches.open('neurodesk-unrelated-smoke-keep');
        await keepCache.put('https://example.invalid/keep', new Response('keep', { status: 200 }));

        const before = await window.__neurodesk.storageInfo();
        const diagBefore = await window.__neurodesk.diagnostics();
        const after = await window.__neurodesk.clearPyodideCache();
        const stillKept = await caches.has('neurodesk-unrelated-smoke-keep');
        await caches.delete('neurodesk-unrelated-smoke-keep');
        return {
            beforeEntries: before.pyodideCacheEntries,
            beforeBytes: before.pyodideCacheBytes,
            diagEntries: diagBefore.report.caches.pyodideCacheEntries,
            afterEntries: after.pyodideCacheEntries,
            afterBytes: after.pyodideCacheBytes,
            stillKept,
        };
    }""")
    assert py_cache_check["beforeEntries"] >= 1 and py_cache_check["beforeBytes"] >= 11, (
        f"Expected Pyodide runtime cache entry to be reported: {py_cache_check}"
    )
    assert py_cache_check["diagEntries"] == py_cache_check["beforeEntries"], (
        f"Diagnostics Pyodide cache count mismatch: {py_cache_check}"
    )
    assert py_cache_check["afterEntries"] == 0 and py_cache_check["afterBytes"] == 0, (
        f"clearPyodideCache() did not empty Pyodide cache: {py_cache_check}"
    )
    assert py_cache_check["stillKept"] is True, "clearPyodideCache() must not delete unrelated origin caches"

    # 18b. Verify Storage & CVMFS Cache UI displays Pyodide runtime line and Clear Pyodide Cache button
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    storage_details = lab.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
    if not storage_details.evaluate("el => el.open"):
        storage_details.locator("summary").click()
    storage_details.locator("button:has-text('Refresh')").click()
    storage_details.locator(":text('Pyodide runtime:')").wait_for(state="visible", timeout=10000)
    assert storage_details.locator("button:has-text('Clear Pyodide Cache')").count() == 1, (
        "Expected 'Clear Pyodide Cache' button in Storage & CVMFS Cache panel"
    )
    print("  ✓ Q2: Pyodide runtime cache visibility, Diagnostics parity & targeted Clear Pyodide Cache verified")


def test_18_wave_q_features(smoke: SmokeSession) -> None:
    _run_wave_q_features(
        smoke.page,
        smoke.lab,
        smoke.url,
        smoke.browser,
        smoke.on_console,
        smoke.page_errors,
        skip_vm=smoke.skip_vm,
        pyodide_ran=smoke.pyodide_ran,
        pyodide_attempted=smoke.pyodide_attempted,
    )
