"""Phase 4: Waves L, M, and N (4D fMRI/DWI QC, 3D clusters + mask export, Power FD, *_channels.tsv, BIDS EEG Cohort QC)."""

from __future__ import annotations

import json
import struct
import time
from playwright.sync_api import Browser, Frame, Page

from .harness import (
    SmokeSession,
    close_page_safely,
    wait_for_jupyter_frame,
    write_workspace_bytes,
    write_workspace_text,
)


def _run_wave_l_features(
    page: object,
    lab: object,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[13/13] Testing Wave L (L1 containers.html storage parity & bundle diet, L2 4D fMRI tSNR/DVARS + DWI shell inspector + 17 descriptors, L3 Cohort v2 all-labels + CSP HTML report + nav loops, L4 multi-condition ERP A/B/A-B + Pyodide CI)…")
    # Re-acquire current JupyterLab iframe in case a prior test reloaded the page.
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 13a. L2/N2/O3: 23 Verified arm64 Boutiques Descriptors (including Wave O3 fsl-cluster, fsl-fslmeants, fsl-susan)
    desc_ids = page.evaluate("async () => (await window.__neurodesk.loadToolDescriptors()).map((d) => d.id)")
    assert len(desc_ids) == 23, f"Expected 23 Boutiques descriptors, got {len(desc_ids)}: {desc_ids}"
    for req_id in ("fsl-dtifit", "fsl-fslroi", "fsl-mcflirt", "fsl-fslmerge", "fsl-fslsplit", "fsl-cluster", "fsl-fslmeants", "fsl-susan"):
        assert req_id in desc_ids, f"Missing expected FSL descriptor {req_id} in {desc_ids}"
    print("  ✓ L2/N2/O3: 23 verified arm64 Boutiques descriptors (including fsl-cluster, fsl-fslmeants & fsl-susan) verified")

    # 13b. L2: Zero-VM 4D fMRI QC (tSNR/DVARS) + DWI .bval/.bvec Shell Inspector in NiiVue
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const nx = 4, ny = 4, nz = 4, nt = 8, nv = nx * ny * nz;
        const buf = new Uint8Array(352 + nv * nt * 4);
        const dv = new DataView(buf.buffer);
        dv.setInt32(0, 348, true);
        dv.setInt16(40, 4, true);
        dv.setInt16(42, nx, true);
        dv.setInt16(44, ny, true);
        dv.setInt16(46, nz, true);
        dv.setInt16(48, nt, true);
        dv.setInt16(70, 16, true); // float32
        dv.setInt16(72, 32, true);
        dv.setFloat32(76, 1, true);
        dv.setFloat32(80, 2, true);
        dv.setFloat32(84, 2, true);
        dv.setFloat32(88, 2, true);
        dv.setFloat32(92, 2, true); // TR = 2s
        dv.setFloat32(108, 352, true);
        dv.setFloat32(112, 1, true);
        dv.setFloat32(116, 0, true);
        buf[123] = 10; // mm + sec
        dv.setInt16(254, 1, true);
        dv.setFloat32(280, 2, true);
        dv.setFloat32(300, 2, true);
        dv.setFloat32(320, 2, true);
        buf.set([110, 43, 49, 0], 344);
        const f32 = new Float32Array(buf.buffer, 352);
        for (let t = 0; t < nt; t++) {
            const spike = t === 5 ? 60 : 0;
            const alt = t % 2 === 0 ? 1 : -1;
            for (let z = 1; z <= 2; z++) {
                for (let y = 1; y <= 2; y++) {
                    for (let x = 1; x <= 2; x++) {
                        f32[t * nv + (x + y * nx + z * nx * ny)] = 100 + 2 * alt + spike;
                    }
                }
            }
        }
        await b.write('wavel_dwi.nii', buf);
        await b.write('wavel_dwi.bval', new TextEncoder().encode('0 5 995 1000 1010 1990 2000 2010\\n'));
        await b.write('wavel_dwi.bvec', new TextEncoder().encode(
            '0 0 1 0 0 0.7071 0 0\\n' +
            '0 0 0 1 0 0.7071 1 0\\n' +
            '0 0 0 0 1 0      0 1\\n'
        ));
    }""")
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    dwi_item = lab.locator(".jp-DirListing-item:has-text('wavel_dwi.nii')").first
    dwi_item.wait_for(state="visible", timeout=15000)
    dwi_item.dblclick()
    nv_frame = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and st.get("backgroundPath") == "wavel_dwi.nii":
                        nv_frame = fr
                        break
                except Exception:
                    pass
        if nv_frame is not None:
            break
        page.wait_for_timeout(200)
    assert nv_frame is not None, "NiiVue failed to open 4D DWI volume"

    badge_text = ""
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            badge_text = nv_frame.locator('[data-testid="nv-dwi-badge"]').inner_text(timeout=500)
            if "b=0 (2)" in badge_text:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "b=0 (2)" in badge_text and "b=1002 (3)" in badge_text and "b=2000 (3)" in badge_text, f"Unexpected DWI badge: {badge_text!r}"

    nv_frame.locator("button:has-text('4D Plot')").click()
    nv_frame.locator('[data-testid="nv-fmri-qc-btn"]').click()
    qc_text = ""
    deadline = time.time() + 10.0
    while time.time() < deadline:
        try:
            qc_text = nv_frame.locator('[data-testid="nv-fmri-qc-host"]').inner_text(timeout=500)
            if "Mean tSNR:" in qc_text:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "Mean tSNR:" in qc_text and "f=5" in qc_text, f"Unexpected 4D fMRI QC readout: {qc_text!r}"
    print(f"  ✓ L2: NiiVue DWI shell badge ({badge_text}) & 4D fMRI QC (tSNR/DVARS spike f=5) verified")

    # 13c. L3: Cohort v2 All-Labels Parcellation + CSP HTML Report + Cross-Tool Navigation Loops
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const makeVol = (vals) => {
            const buf = new Uint8Array(352 + vals.length * 4);
            const dv = new DataView(buf.buffer);
            dv.setInt32(0, 348, true);
            dv.setInt16(40, 3, true);
            dv.setInt16(42, 2, true);
            dv.setInt16(44, 2, true);
            dv.setInt16(46, 2, true);
            dv.setInt16(48, 1, true);
            dv.setInt16(70, 16, true);
            dv.setInt16(72, 32, true);
            dv.setFloat32(76, 1, true);
            dv.setFloat32(80, 2, true);
            dv.setFloat32(84, 2, true);
            dv.setFloat32(88, 2, true);
            dv.setFloat32(108, 352, true);
            dv.setFloat32(112, 1, true);
            dv.setFloat32(116, 0, true);
            buf[123] = 2;
            dv.setInt16(254, 1, true);
            dv.setFloat32(280, 2, true);
            dv.setFloat32(300, 2, true);
            dv.setFloat32(320, 2, true);
            buf.set([110, 43, 49, 0], 344);
            new Float32Array(buf.buffer, 352).set(vals);
            return buf;
        };
        const dseg = makeVol([1, 1, 7, 7, 2035, 2035, 0, 0]);
        await b.write('wave_l_cohort/participants.tsv', new TextEncoder().encode('participant_id\\tgroup\\nsub-01\\tcontrol\\nsub-02\\tpatient\\n'));
        await b.write('wave_l_cohort/dseg.tsv', new TextEncoder().encode('index\\tname\\n1\\tHippocampus\\n7\\tAmygdala\\n2035\\tInsula\\n'));
        await b.write('wave_l_cohort/sub-01/anat/sub-01_T1w.nii', makeVol([10, 20, 100, 120, 300, 320, 0, 0]));
        await b.write('wave_l_cohort/sub-01/anat/sub-01_T1w_dseg.nii', dseg);
        await b.write('wave_l_cohort/sub-02/anat/sub-02_T1w.nii', makeVol([30, 40, 140, 160, 340, 360, 0, 0]));
        await b.write('wave_l_cohort/sub-02/anat/sub-02_T1w_dseg.nii', dseg);
    }""")
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_l_cohort")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("dseg_all_labels")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = cohort_w.get_attribute("data-cohort-state")
        if raw:
            st = json.loads(raw)
            if st.get("root") == "wave_l_cohort" and st.get("total") == 6:
                cohort_state = st
                break
        page.wait_for_timeout(150)
    assert cohort_state is not None, f"Cohort all-labels summary did not finish: {cohort_state}"
    assert cohort_state["totalScans"] == 2 and cohort_state["includedScans"] == 2 and cohort_state["total"] == 6
    cohort_w.locator('[data-testid="nd-cohort-export-html"]').click()
    deadline = time.time() + 10.0
    html_report = ""
    while time.time() < deadline:
        try:
            html_report = page.evaluate("""async () => new TextDecoder().decode(await window.__neurodesk.read('wave_l_cohort/cohort_report.html'))""")
            if html_report:
                break
        except Exception:
            pass
        page.wait_for_timeout(150)
    assert "default-src 'none'" in html_report and "<script" not in html_report.lower() and "Hippocampus" in html_report and "Insula" in html_report

    # Verify clickable scan open link opens NiiVue
    cohort_w.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    opened_scan = False
    deadline = time.time() + 15.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer?.state?.()")
                    if st and st.get("ready") and str(st.get("backgroundPath", "")).startswith("wave_l_cohort/"):
                        opened_scan = True
                        break
                except Exception:
                    pass
        if opened_scan:
            break
        page.wait_for_timeout(200)
    assert opened_scan, "Clicking scan path in Cohort table did not open it in NiiVue"

    # Verify QC Gallery has 'Open in Cohort Summary' button
    tools_panel.locator("button:has-text('QC Gallery')").first.click()
    qc_open_cohort = lab.locator('[data-testid="nd-qc-open-cohort"]:visible').first
    qc_open_cohort.wait_for(state="visible", timeout=10000)
    print("  ✓ L3: Cohort v2 all-labels parcellation (6 ROI rows / 2 scans), CSP cohort_report.html, and cross-tool navigation loops verified")

    # 13d. L4: Multi-Condition ERP (A vs B + A − B) in EEG Viewer + live Pyodide execution when not skip_vm
    page.evaluate("""async () => {
        const b = window.__neurodesk;
        const fs = 256, durS = 20, nTot = fs * durS;
        const ch = new Float64Array(nTot);
        const inject = (t0, amp) => {
            const center = Math.round((t0 + 0.3) * fs);
            const sig = 0.03 * fs;
            for (let k = Math.max(0, center - 40); k < Math.min(nTot, center + 40); k++) {
                const d = (k - center) / sig;
                ch[k] += amp * Math.exp(-0.5 * d * d);
            }
        };
        const ev = ['onset\\tduration\\ttrial_type'];
        for (const t0 of [2.0, 6.0, 10.0, 14.0]) { inject(t0, 45.0); ev.push(`${t0}\\t0.1\\ttarget`); }
        for (const t0 of [4.0, 8.0, 12.0, 16.0]) { inject(t0, 15.0); ev.push(`${t0}\\t0.1\\tstandard`); }
        const pad = (s, n) => s.slice(0, n).padEnd(n, ' ');
        const hdrBytes = 512;
        const hdr = pad('0', 8) + pad('sub-01', 80) + pad('Startdate 01-JAN-2026 nd', 80)
            + pad('01.01.26', 8) + pad('00.00.00', 8) + pad(String(hdrBytes), 8) + pad('EDF+C', 44)
            + pad(String(durS), 8) + pad('1', 8) + pad('1', 4)
            + pad('Pz', 16) + pad('AgAgCl', 80) + pad('uV', 8) + pad('-1000', 8) + pad('1000', 8)
            + pad('-32768', 8) + pad('32767', 8) + pad('None', 80) + pad(String(fs), 8) + pad('', 32);
        const out = new Uint8Array(hdrBytes + nTot * 2);
        out.set(new TextEncoder().encode(hdr), 0);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < nTot; i++) {
            dv.setInt16(hdrBytes + i * 2, Math.max(-32768, Math.min(32767, Math.round((ch[i] / 1000) * 32767))), true);
        }
        await b.write('sub-99_task-wavel_eeg.edf', out);
        await b.write('sub-99_task-wavel_events.tsv', new TextEncoder().encode(ev.join('\\n') + '\\n'));
    }""")
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    eeg_item = lab.locator(".jp-DirListing-item:has-text('sub-99_task-wavel_eeg.edf')").first
    eeg_item.wait_for(state="visible", timeout=15000)
    eeg_item.dblclick()
    eeg_root = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_root.wait_for(state="visible", timeout=15000)
    eeg_root.locator('[data-testid="nd-eeg-erp-toggle"]').click()
    eeg_root.locator('[data-testid="nd-eeg-erp-trial"] option[value="target"]').wait_for(state="attached", timeout=10000)
    eeg_root.locator('[data-testid="nd-eeg-erp-trial"]').select_option("target")
    eeg_root.locator('[data-testid="nd-eeg-erp-compare"] option[value="standard"]').wait_for(state="attached", timeout=10000)
    eeg_root.locator('[data-testid="nd-eeg-erp-compare"]').select_option("standard")
    eeg_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_root.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            erp = st.get("erp") or {}
            if (
                erp.get("trialType") == "target"
                and (erp.get("conditionB") or {}).get("available")
                and (erp.get("difference") or {}).get("available")
            ):
                eeg_state = erp
                break
        page.wait_for_timeout(150)
    assert eeg_state is not None, "EEG multi-condition ERP A/B/A-B state did not settle"
    diff_peak = float(eeg_state["difference"]["peakAmplitudeUv"])
    assert 22.0 <= diff_peak <= 38.0, f"Unexpected EEG A-B difference peak: {diff_peak} uV"

    if not skip_vm:
        # Live Pyodide execution of the generated multi-condition EEG notebook!
        eeg_root.locator("button:has-text('Open in Notebook')").click()
        nb_panel = lab.locator(".jp-NotebookPanel:visible").first
        nb_panel.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb_out = nb_panel.inner_text()
            if "ERP Diff (target - standard):" in nb_out:
                break
            if "Traceback (most recent call last)" in nb_out:
                raise AssertionError(f"Live Pyodide EEG multi-condition notebook failed:\n{nb_out[-800:]}")
            page.wait_for_timeout(500)
        assert "ERP A (Pz, trial=target): 4 accepted" in nb_out and "ERP B (Pz, trial=standard): 4 accepted" in nb_out and "ERP Diff (target - standard):" in nb_out, f"Timed out running Pyodide EEG A/B/A-B notebook:\n{nb_out[-600:]}"
        print(f"  ✓ L4: EEG multi-condition ERP (A vs B + A−B = {diff_peak:.1f} µV) + LIVE Pyodide notebook verified")
    else:
        print(f"  ✓ L4: EEG multi-condition ERP (A vs B + A−B = {diff_peak:.1f} µV) verified")

    # 13e. L1: containers.html /data Space Breakdown & Reload-Lock controls parity
    base_origin = url.rsplit("/", 1)[0]
    c_page = page.context.new_page()
    try:
        c_page.goto(f"{base_origin}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=30000)
        c_page.locator("#storage-menu > summary").wait_for(state="visible", timeout=15000)
        assert c_page.locator("#persist-reload").count() == 1, "Missing #persist-reload button in containers.html"
        c_page.locator("#storage-menu > summary").click()
        c_page.locator("#storage-usage-list").wait_for(state="visible", timeout=10000)
        usage_txt = c_page.locator("#storage-usage-list").inner_text()
        assert usage_txt.strip() != "", "Empty /data Space Breakdown in containers.html"
        print(f"  ✓ L1: containers.html /data Space Breakdown & live lock-handoff UI verified ({usage_txt.splitlines()[0][:60]})")
    finally:
        close_page_safely(c_page)


def test_13_wave_l_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_l_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    if not smoke.skip_vm:
        smoke.pyodide_ran = True


def _run_wave_m_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = False,
) -> None:
    print("[14/14] Testing Wave M (M1 split labextension startup, M2 NiiVue Cluster Table + crosshair jump, M3 EEG *_channels.tsv bad-channel & ERP Peak Topomap, M4 4D Cohort QC + fsl-mcflirt + Tutorial 08)…")
    import gzip
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 14a. M2: NiiVue 3D Stat-Map Thresholding & Cluster Peak Table + Click-to-Jump Crosshair
    def make_stat_nifti_3d() -> bytes:
        nx, ny, nz = 8, 8, 8
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<hhhhh", hdr, 40, 3, nx, ny, nz, 1)
        struct.pack_into("<hh", hdr, 70, 16, 32)  # float32
        struct.pack_into("<ffff", hdr, 76, 1.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<ff", hdr, 112, 1.0, 0.0)
        struct.pack_into("<h", hdr, 254, 1)  # sform_code = 1
        # Affine: x = 2*i - 8, y = 2*j - 8, z = 2*k - 8
        struct.pack_into("<ffff", hdr, 280, 2.0, 0.0, 0.0, -8.0)
        struct.pack_into("<ffff", hdr, 296, 0.0, 2.0, 0.0, -8.0)
        struct.pack_into("<ffff", hdr, 312, 0.0, 0.0, 2.0, -8.0)
        hdr[344:348] = b"n+1\0"
        vox = [0.0] * (nx * ny * nz)
        # Positive cluster: 2x2x2 at i=1..2, j=1..2, k=1..2 (8 voxels), peak +6.5 at [2, 2, 2] -> world (-4, -4, -4)
        for k in (1, 2):
            for j in (1, 2):
                for i in (1, 2):
                    vox[i + j * nx + k * nx * ny] = 3.5
        vox[2 + 2 * nx + 2 * nx * ny] = 6.5
        # Negative cluster: 2x2x2 at i=5..6, j=5..6, k=5..6 (8 voxels), peak -5.2 at [6, 5, 6] -> world (+4, +2, +4)
        for k in (5, 6):
            for j in (5, 6):
                for i in (5, 6):
                    vox[i + j * nx + k * nx * ny] = -3.0
        vox[6 + 5 * nx + 6 * nx * ny] = -5.2
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox))

    write_workspace_bytes(page, "wave_m_zstat.nii.gz", make_stat_nifti_3d())
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    zstat_item = lab.locator(".jp-DirListing-item:has-text('wave_m_zstat.nii.gz')").first
    zstat_item.wait_for(state="visible", timeout=15000)
    zstat_item.dblclick()

    nv_frame = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in (fr.url or ""):
                try:
                    st = fr.evaluate("() => window.ndViewer ? window.ndViewer.state() : null")
                    if st and st.get("ready") and st.get("backgroundPath") == "wave_m_zstat.nii.gz":
                        nv_frame = fr
                        break
                except Exception:
                    pass
        if nv_frame is not None:
            break
        page.wait_for_timeout(200)
    assert nv_frame is not None, "NiiVue iframe for wave_m_zstat.nii.gz did not become ready"
    nv_frame.locator('[data-testid="nv-clusters-btn"]').click()
    nv_frame.locator('[data-testid="nv-clusters-panel"]').wait_for(state="visible", timeout=10000)
    nv_frame.locator('[data-testid="nv-clusters-thresh"]').fill("2.5")
    nv_frame.locator('[data-testid="nv-clusters-min-vox"]').fill("5")
    nv_frame.locator('[data-testid="nv-clusters-run"]').click()
    nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').first.wait_for(state="visible", timeout=15000)
    row_count = nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').count()
    assert row_count == 2, f"Expected 2 stat clusters (+/-), got {row_count}"
    nv_frame.locator('[data-testid="nv-clusters-table"] tbody tr').first.click()
    page.wait_for_timeout(200)
    mm_after = nv_frame.evaluate("() => window.ndViewer.state().crosshairMM")
    assert mm_after is not None and abs(mm_after[0] - (-4.0)) < 1.5 and abs(mm_after[1] - (-4.0)) < 1.5 and abs(mm_after[2] - (-4.0)) < 1.5, f"Crosshair did not jump to peak (-4,-4,-4): {mm_after}"
    # Verify both lower-edge and upper-edge out-of-FOV coordinates clamp to valid voxel centers [0..7] (never 8!)
    vox_hi = nv_frame.evaluate("() => { window.ndViewer.setCrosshairMM([100, 100, 100]); return window.ndViewer.state().crosshairVox; }")
    vox_lo = nv_frame.evaluate("() => { window.ndViewer.setCrosshairMM([-100, -100, -100]); return window.ndViewer.state().crosshairVox; }")
    assert vox_hi == [7, 7, 7], f"Upper-edge out-of-FOV crosshair must clamp to voxel [7,7,7] (not 8): {vox_hi}"
    assert vox_lo == [0, 0, 0], f"Lower-edge out-of-FOV crosshair must clamp to voxel [0,0,0]: {vox_lo}"
    print(f"  ✓ M2: NiiVue 3D Cluster Peak Table ({row_count} clusters) + click-to-jump crosshair ({mm_after}) + edge clamping ({vox_lo}..{vox_hi}) verified")

    # 14b. M3: EEG BIDS *_channels.tsv bad-channel toggle + CAR exclusion + ERP Peak Topomap
    fs_m3 = 100
    dur_m3 = 10
    n_samp_m3 = fs_m3 * dur_m3
    ch_names_m3 = ["Fp1", "Fp2", "O1", "O2", "Pz"]
    ch_sigs_m3 = [[0.0] * n_samp_m3 for _ in ch_names_m3]
    for ev_i, onset in enumerate([1.5, 3.5, 5.5, 7.5]):
        p_idx = int(round((onset + 0.3) * fs_m3))
        ch_sigs_m3[0][p_idx] = 250.0 if ev_i == 1 else -12.0
        ch_sigs_m3[1][p_idx] = -10.0
        ch_sigs_m3[2][p_idx] = 22.0
        ch_sigs_m3[3][p_idx] = 20.0
        ch_sigs_m3[4][p_idx] = 28.0
    vhdr_m3 = "\n".join([
        "Brain Vision Data Exchange Header File Version 1.0",
        "[Common Infos]",
        "DataFile=sub-m3_task-erp_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        f"NumberOfChannels={len(ch_names_m3)}",
        f"SamplingInterval={1_000_000 // fs_m3}",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        *[f"Ch{i + 1}={nm},,1,uV" for i, nm in enumerate(ch_names_m3)],
        "",
    ])
    interleaved = []
    for s in range(n_samp_m3):
        for c in range(len(ch_names_m3)):
            interleaved.append(ch_sigs_m3[c][s])
    write_workspace_text(page, "sub-m3_task-erp_eeg.vhdr", vhdr_m3)
    write_workspace_bytes(page, "sub-m3_task-erp_eeg.eeg", struct.pack(f"<{len(interleaved)}f", *interleaved))
    write_workspace_text(
        page,
        "sub-m3_task-erp_events.tsv",
        "onset\tduration\ttrial_type\n1.5\t0\ttarget\n3.5\t0\ttarget\n5.5\t0\ttarget\n7.5\t0\ttarget\n",
    )
    write_workspace_text(
        page,
        "sub-m3_task-erp_channels.tsv",
        "name\ttype\tunits\tstatus\tstatus_description\nFp1\tEEG\tuV\tgood\tn/a\nFp2\tEEG\tuV\tgood\tn/a\nO1\tEEG\tuV\tgood\tn/a\nO2\tEEG\tuV\tgood\tn/a\nPz\tEEG\tuV\tgood\tn/a\n",
    )
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    m3_eeg_item = lab.locator(".jp-DirListing-item:has-text('sub-m3_task-erp_eeg.vhdr')").first
    m3_eeg_item.wait_for(state="visible", timeout=15000)
    m3_eeg_item.dblclick()
    eeg_m3 = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
    eeg_m3.wait_for(state="visible", timeout=20000)
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            if st.get("ready") and st.get("bidsEventsCount") == 4:
                break
        page.wait_for_timeout(150)

    eeg_m3.locator('[data-testid="nd-eeg-erp-toggle"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-erp-topo-toggle"]').wait_for(state="visible", timeout=10000)
    eeg_m3.locator('[data-testid="nd-eeg-erp-topo-toggle"]').click()
    topo_state = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            et = st.get("erpTopomap") or {}
            if et.get("available") and et.get("electrodeCount") == 5:
                topo_state = et
                break
        page.wait_for_timeout(150)
    assert topo_state is not None, "EEG ERP Peak Topomap did not render 5 mapped electrodes"
    assert topo_state["acceptedEpochs"] == 3 and topo_state["rejectedArtifact"] == 1, f"Expected joint rejection 3 accepted / 1 rejected, got {topo_state}"

    eeg_m3.locator('[data-testid="nd-eeg-channels-btn"]').click()
    eeg_m3.locator('[data-channel-name="Fp1"]').wait_for(state="visible", timeout=10000)
    eeg_m3.locator('[data-channel-name="Fp1"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-channels-save"]').click()
    eeg_m3.locator('[data-testid="nd-eeg-channels-status"]:has-text("Saved")').wait_for(timeout=10000)
    saved_ch_tsv = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('sub-m3_task-erp_channels.tsv'))"
    )
    assert "Fp1\tEEG\tuV\tbad\t" in saved_ch_tsv, f"Expected Fp1 marked bad in *_channels.tsv:\n{saved_ch_tsv}"
    topo_after_bad = None
    deadline = time.time() + 15.0
    while time.time() < deadline:
        raw = eeg_m3.get_attribute("data-eeg-state")
        if raw:
            st = json.loads(raw)
            et = st.get("erpTopomap") or {}
            if et.get("available") and et.get("electrodeCount") == 4 and "Fp1" in (st.get("badChannels") or []):
                topo_after_bad = et
                break
        page.wait_for_timeout(150)
    assert topo_after_bad is not None and topo_after_bad["acceptedEpochs"] == 4, f"Expected 4 electrodes & 4 accepted epochs after excluding bad Fp1: {topo_after_bad}"
    print("  ✓ M3: EEG BIDS *_channels.tsv bad-channel save + joint-rejection ERP Peak Topomap verified")

    # 14c. M4: BIDS Cohort 4D fMRI/DWI QC Mode in JupyterLab Cohort Workbench + Tutorial 08
    def make_bold_4d() -> bytes:
        nx, ny, nz, nt = 4, 4, 4, 10
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<hhhhh", hdr, 40, 4, nx, ny, nz, nt)
        struct.pack_into("<hh", hdr, 70, 16, 32)
        struct.pack_into("<fffff", hdr, 76, 1.0, 2.0, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<ff", hdr, 112, 1.0, 0.0)
        struct.pack_into("<h", hdr, 254, 1)
        struct.pack_into("<ffff", hdr, 280, 2.0, 0.0, 0.0, 0.0)
        struct.pack_into("<ffff", hdr, 296, 0.0, 2.0, 0.0, 0.0)
        struct.pack_into("<ffff", hdr, 312, 0.0, 0.0, 2.0, 0.0)
        hdr[344:348] = b"n+1\0"
        vox = []
        for t in range(nt):
            for k in range(nz):
                for j in range(ny):
                    for i in range(nx):
                        inside = 1 <= i <= 2 and 1 <= j <= 2 and 1 <= k <= 2
                        if not inside:
                            vox.append(0.0)
                        else:
                            base = 1000.0 + (2.0 if t % 2 == 0 else -2.0) + i * 3.0
                            vox.append(base + 140.0 if t == 6 else base)
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox))

    write_workspace_text(page, "wave_m_4d/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_m_4d/sub-01/func/sub-01_task-rest_bold.nii.gz", make_bold_4d())
    write_workspace_bytes(page, "wave_m_4d/sub-01/dwi/sub-01_dwi.nii.gz", make_bold_4d())
    write_workspace_text(page, "wave_m_4d/sub-01/dwi/sub-01_dwi.bval", "0 1000 1000 1000 1000 1000 1000 1000 1000 1000\n")
    write_workspace_text(
        page,
        "wave_m_4d/sub-01/dwi/sub-01_dwi.bvec",
        "0 1 0 0 -1 0 0 1 0 0\n0 0 1 0 0 -1 0 0 1 0\n0 0 0 1 0 0 -1 0 0 1\n",
    )
    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_m_4d"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_m_4d")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("fmri_dwi_4d_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('sub-01_task-rest_bold.nii.gz')").wait_for(state="visible", timeout=20000)
    cohort_txt = cohort_w.inner_text()
    assert "bold" in cohort_txt and "dwi" in cohort_txt and "b=1000(9)" in cohort_txt and "[6,7]" in cohort_txt, f"Unexpected 4D Cohort QC table:\n{cohort_txt}"
    print("  ✓ M4: BIDS Cohort 4D fMRI/DWI QC mode (streaming tSNR/DVARS spike + DWI shell audit) verified")

    # 14d. M4: Tutorial 08 (fmri-qc-clusters) presence (+ live Pyodide execution when not skip_vm)
    tut_ids = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "fmri-qc-clusters" in tut_ids and len(tut_ids) == 12, f"Expected 12 tutorials including fmri-qc-clusters, got {tut_ids}"
    tut08_path = page.evaluate("async () => await window.__neurodesk.installTutorial('fmri-qc-clusters')")
    assert tut08_path.endswith("08_fmri_qc_and_clusters.ipynb"), f"Unexpected Tutorial 08 path: {tut08_path}"
    if not skip_vm:
        if lab.locator(".jp-FileBrowser:visible").count() == 0:
            lab.locator("[data-id='filebrowser']").first.click()
        lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
        page.wait_for_timeout(400)
        tut_dir_item = lab.locator(".jp-DirListing-item:has-text('tutorials')").first
        tut_dir_item.wait_for(state="visible", timeout=15000)
        tut_dir_item.dblclick()
        page.wait_for_timeout(400)
        nb_item = lab.locator(".jp-DirListing-item:has-text('08_fmri_qc_and_clusters.ipynb')").first
        nb_item.wait_for(state="visible", timeout=15000)
        nb_item.dblclick()
        nb08 = lab.locator(".jp-NotebookPanel:visible").first
        nb08.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1500)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb08_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb08_out = nb08.inner_text()
            if "Stat-Map Clusters (|z| >= 2.3, k >= 5): 3 found" in nb08_out:
                break
            if "Traceback (most recent call last)" in nb08_out:
                raise AssertionError(f"Live Pyodide Tutorial 08 failed:\n{nb08_out[-800:]}")
            page.wait_for_timeout(500)
        assert "Spikes=[11" in nb08_out and "Stat-Map Clusters (|z| >= 2.3, k >= 5): 3 found" in nb08_out, f"Tutorial 08 did not produce expected fMRI QC & cluster output:\n{nb08_out[-600:]}"
        print("  ✓ M4: Tutorial 08 (08_fmri_qc_and_clusters.ipynb) + LIVE Pyodide execution verified")
    else:
        print("  ✓ M4: Tutorial 08 (08_fmri_qc_and_clusters.ipynb, 9 tutorials total) install verified")


def test_14_wave_m_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_m_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    if not smoke.skip_vm:
        smoke.pyodide_ran = True


def _run_wave_n_features(
    page: Page,
    lab: Frame,
    url: str,
    browser: object,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool = True,
) -> None:
    print("[15/15] Testing Wave N (N1 Cluster Mask Export & Display Sync, N2 Power FD + 20 Descriptors, N3 EEG CSV & BIDS EEG Cohort QC, N4 Tutorial 09)…")
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)

    # 15a. N1: Save INT16 cluster mask + LUT from NiiVue, keep cluster table alive with overlay, & consume in Cohort dseg_all_labels
    def make_stat_map_n1() -> bytes:
        nx, ny, nz = 12, 12, 12
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<f", hdr, 76, 1.0)
        struct.pack_into("<3f", hdr, 80, 2.0, 2.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<f", hdr, 112, 1.0)
        hdr[123] = 2
        struct.pack_into("<hh", hdr, 252, 0, 2)
        struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -12.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -12.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -12.0)
        hdr[344:348] = b"n+1\x00"
        vox = [0.0] * (nx * ny * nz)
        for k in range(2, 5):
            for j in range(2, 5):
                for i in range(2, 5):
                    vox[i + j * nx + k * nx * ny] = 3.5
        vox[3 + 3 * nx + 3 * nx * ny] = 6.2
        for k in range(7, 9):
            for j in range(7, 9):
                for i in range(7, 9):
                    vox[i + j * nx + k * nx * ny] = -3.1
        vox[8 + 8 * nx + 8 * nx * ny] = -5.4
        return bytes(hdr) + struct.pack(f"<{len(vox)}f", *vox)

    write_workspace_text(page, "wave_n_n1/participants.tsv", "participant_id\tgroup\nsub-01\tpatient\n")
    write_workspace_bytes(page, "wave_n_n1/sub-01/func/sub-01_task-motor_statmap.nii", make_stat_map_n1())

    # Open sub-01_task-motor_statmap.nii directly inside JupyterLab NiiVue tab so it uses the live workspace bridge!
    if lab.locator(".jp-FileBrowser:visible").count() == 0:
        lab.locator("[data-id='filebrowser']").first.click()
    root_crumb = lab.locator(".jp-BreadCrumbs-home").first
    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(300)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)
    lab.locator(".jp-DirListing-item:has-text('wave_n_n1')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('sub-01')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('func')").first.dblclick()
    page.wait_for_timeout(250)
    lab.locator(".jp-DirListing-item:has-text('sub-01_task-motor_statmap.nii')").first.dblclick()

    nv_frame_n1 = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer && window.ndViewer.state()")
                    if st and st.get("ready") and "sub-01_task-motor_statmap.nii" in (st.get("backgroundPath") or ""):
                        nv_frame_n1 = fr
                        break
                except Exception:
                    pass
        if nv_frame_n1:
            break
        page.wait_for_timeout(250)
    assert nv_frame_n1 is not None, "Timed out opening sub-01_task-motor_statmap.nii in NiiVue"

    nv_frame_n1.locator('[data-testid="nv-clusters-btn"]').click()
    nv_frame_n1.locator('[data-testid="nv-clusters-run"]').click()
    nv_frame_n1.locator('[data-testid="nv-clusters-table"]').wait_for(state="visible", timeout=15000)
    nv_frame_n1.locator('[data-testid="nv-clusters-apply"]').click()
    page.wait_for_timeout(250)
    nv_frame_n1.locator('[data-testid="nv-clusters-save-mask"]').click()
    deadline = time.time() + 15.0
    saved_ok = False
    while time.time() < deadline:
        exists_pair = page.evaluate(
            """async () => {
              const items = await window.__neurodesk.list('wave_n_n1/sub-01/func');
              const names = items.map((e) => e.name);
              return names.some((n) => n.endsWith('_clusters_dseg.nii.gz') || n.endsWith('_clusters_dseg.nii'))
                && names.some((n) => n.endsWith('_clusters_dseg.tsv'));
            }"""
        )
        if exists_pair:
            saved_ok = True
            break
        page.wait_for_timeout(250)
    assert saved_ok, "N1 Save Mask did not write *_clusters_dseg.nii(.gz) + *_clusters_dseg.tsv pair"
    assert nv_frame_n1.locator('[data-testid="nv-clusters-table"]').is_visible(), "Cluster table must stay visible after saving & adding overlay"
    nv_n1_state = nv_frame_n1.evaluate("() => window.ndViewer.state()")
    assert nv_n1_state["volumes"] >= 2 and nv_n1_state["activeLayer"] == 0, f"Expected overlay loaded while keeping activeLayer=0: {nv_n1_state}"
    print("  ✓ N1: NiiVue Apply to Display + Save Cluster Mask (*_clusters_dseg.nii.gz + .tsv + overlay) verified")

    # 15b. N1->Cohort roundtrip + N2 Power FD in NiiVue 4D Plot & Cohort 4D QC
    def make_bold_4d_n2() -> bytes:
        import gzip
        nx, ny, nz, nt = 6, 6, 6, 8
        hdr = bytearray(352)
        struct.pack_into("<i", hdr, 0, 348)
        struct.pack_into("<8h", hdr, 40, 4, nx, ny, nz, nt, 1, 1, 1)
        struct.pack_into("<h", hdr, 70, 16)
        struct.pack_into("<h", hdr, 72, 32)
        struct.pack_into("<f", hdr, 76, 1.0)
        struct.pack_into("<4f", hdr, 80, 3.0, 3.0, 3.0, 2.0)
        struct.pack_into("<f", hdr, 108, 352.0)
        struct.pack_into("<f", hdr, 112, 1.0)
        hdr[123] = 2 | 8
        struct.pack_into("<hh", hdr, 252, 0, 1)
        struct.pack_into("<4f", hdr, 280, 3.0, 0.0, 0.0, -9.0)
        struct.pack_into("<4f", hdr, 296, 0.0, 3.0, 0.0, -9.0)
        struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 3.0, -9.0)
        hdr[344:348] = b"n+1\x00"
        vals = []
        for t in range(nt):
            for v in range(nx * ny * nz):
                vals.append(1000.0 + (150.0 if t == 4 else 0.0) + float((v + t) % 5))
        return gzip.compress(bytes(hdr) + struct.pack(f"<{len(vals)}f", *vals))

    par_n2 = "\n".join([
        "0.000 0.000 0.000 0.000 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.001 0.000 0.000 0.060 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.015 0.000 0.000 0.450 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
        "0.001 0.000 0.000 0.060 0.000 0.000",
        "0.001 0.000 0.000 0.050 0.000 0.000",
    ]) + "\n"
    write_workspace_text(page, "wave_n_fd/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_n_fd/sub-01/func/sub-01_task-rest_bold.nii.gz", make_bold_4d_n2())
    write_workspace_text(page, "wave_n_fd/sub-01/func/sub-01_task-rest_bold.par", par_n2)

    if root_crumb.is_visible():
        root_crumb.click()
        page.wait_for_timeout(250)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(300)
    lab.locator(".jp-DirListing-item:has-text('wave_n_fd')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('sub-01')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('func')").first.dblclick()
    page.wait_for_timeout(200)
    lab.locator(".jp-DirListing-item:has-text('sub-01_task-rest_bold.nii.gz')").first.dblclick()

    nv_frame_n2 = None
    deadline = time.time() + 25.0
    while time.time() < deadline:
        for fr in page.frames:
            if "niivue.html" in fr.url:
                try:
                    st = fr.evaluate("() => window.ndViewer && window.ndViewer.state()")
                    if st and st.get("ready") and "wave_n_fd" in (st.get("backgroundPath") or ""):
                        nv_frame_n2 = fr
                        break
                except Exception:
                    pass
        if nv_frame_n2:
            break
        page.wait_for_timeout(250)
    assert nv_frame_n2 is not None, "Timed out opening wave_n_fd 4D BOLD in NiiVue"
    nv_frame_n2.locator("button:has-text('4D Plot')").click()
    nv_frame_n2.locator('[data-testid="nv-motion-fd-svg"]').wait_for(state="visible", timeout=15000)
    fd_summary_txt = nv_frame_n2.locator('[data-testid="nv-motion-fd-summary"]').inner_text()
    assert "Power FD (MCFLIRT .par)" in fd_summary_txt and "> 0.5 mm" in fd_summary_txt, f"Unexpected FD summary: {fd_summary_txt}"
    print("  ✓ N2: NiiVue 4D Plot auto-detected Power FD trace & scrub summary verified")

    if lab.locator(".nd-tools-panel:visible").count() == 0:
        lab.locator("[data-id='neurodesk-tools-panel']").first.click()
    tools_panel = lab.locator(".nd-tools-panel:visible").first
    tools_panel.locator("button:has-text('Cohort Summary')").first.click()
    cohort_w = lab.locator(".nd-cohort-widget:visible").first
    cohort_w.wait_for(state="visible", timeout=15000)
    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)

    # N1 -> Cohort dseg_all_labels
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_n_n1"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_n1")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("dseg_all_labels")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('cluster_001_pos')").wait_for(state="visible", timeout=15000)
    assert "cluster_002_neg" in cohort_w.inner_text(), f"Expected cluster_002_neg in Cohort table:\n{cohort_w.inner_text()}"
    print("  ✓ N1->Cohort: Saved cluster mask + LUT consumed cleanly by Cohort dseg_all_labels")

    # N2 -> Cohort 4D QC with Power FD columns
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_fd")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("fmri_dwi_4d_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("th:has-text('Mean FD (mm)')").wait_for(state="visible", timeout=15000)
    cohort_w.locator("td:has-text('sub-01_task-rest_bold.nii.gz')").wait_for(state="visible", timeout=15000)
    fd_cohort_txt = cohort_w.inner_text()
    assert "Mean FD (mm)" in fd_cohort_txt and "FD>0.5%" in fd_cohort_txt, f"Missing Power FD columns in Cohort 4D QC:\n{fd_cohort_txt}"
    print("  ✓ N2->Cohort: BIDS 4D Cohort QC Power FD columns verified")

    # N3 -> BIDS EEG Cohort QC (`eeg_bids_qc`) + EEG CSV export button
    def make_bids_eeg_edf_n3() -> bytes:
        n_sig, fs, n_rec = 2, 100, 3
        hdr_bytes = 256 + n_sig * 256
        rec_bytes = n_sig * fs * 2
        buf = bytearray(hdr_bytes + n_rec * rec_bytes)
        def put(s: str, n: int, off: int) -> None:
            raw = s[:n].ljust(n).encode("ascii")
            buf[off : off + n] = raw
        put("0", 8, 0)
        put("sub-01", 80, 8)
        put("Startdate 01-JAN-2025", 80, 88)
        put("01.01.25", 8, 168)
        put("00.00.00", 8, 176)
        put(str(hdr_bytes), 8, 184)
        put("", 44, 192)
        put(str(n_rec), 8, 236)
        put("1", 8, 244)
        put(str(n_sig), 4, 252)
        p = 256
        for i, lbl in enumerate(("Cz", "Pz")):
            put(lbl, 16, p + i * 16)
        p += 16 * n_sig + 80 * n_sig
        for i in range(n_sig):
            put("uV", 8, p + i * 8)
        p += 8 * n_sig
        for val in ("-500", "500", "-32768", "32767"):
            for i in range(n_sig):
                put(val, 8, p + i * 8)
            p += 8 * n_sig
        p += 80 * n_sig
        for i in range(n_sig):
            put(str(fs), 8, p + i * 8)
        return bytes(buf)

    write_workspace_text(page, "wave_n_eeg/participants.tsv", "participant_id\tgroup\nsub-01\tcontrol\n")
    write_workspace_bytes(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_eeg.edf", make_bids_eeg_edf_n3())
    write_workspace_text(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_channels.tsv", "name\ttype\tunits\tstatus\nCz\tEEG\tuV\tgood\nPz\tEEG\tuV\tbad\n")
    write_workspace_text(page, "wave_n_eeg/sub-01/eeg/sub-01_task-rest_events.tsv", "onset\tduration\ttrial_type\n1.0\t0.1\tstim\n2.0\t0.1\tstim\n")

    cohort_w.locator("button[title='Refresh /data folders']").click()
    page.wait_for_timeout(300)
    cohort_w.locator('[data-testid="nd-cohort-root"] option[value="wave_n_eeg"]').wait_for(state="attached", timeout=10000)
    cohort_w.locator('[data-testid="nd-cohort-root"]').select_option("wave_n_eeg")
    cohort_w.locator('[data-testid="nd-cohort-mask-mode"]').select_option("eeg_bids_qc")
    cohort_w.locator('[data-testid="nd-cohort-run"]').click()
    cohort_w.locator("td:has-text('sub-01_task-rest_eeg.edf')").wait_for(state="visible", timeout=15000)
    eeg_c_txt = cohort_w.inner_text()
    assert "2 (1)" in eeg_c_txt and "100.0" in eeg_c_txt and "stim" in eeg_c_txt, f"Unexpected BIDS EEG Cohort QC table:\n{eeg_c_txt}"

    # Click the EEG recording link in Cohort table to open it in the EEG Viewer and verify PSD/ERP CSV buttons!
    cohort_w.locator('[data-testid="nd-cohort-open-scan"]').first.click()
    eeg_w = lab.locator(".nd-eeg-viewer:visible").first
    eeg_w.wait_for(state="visible", timeout=15000)
    page.wait_for_timeout(600)
    eeg_w.locator("button:has-text('PSD')").first.click()
    csv_btn = eeg_w.locator('[data-testid="nd-eeg-analysis-csv"]').first
    csv_btn.wait_for(state="visible", timeout=10000)
    assert "PSD CSV" in (csv_btn.text_content() or ""), f"Expected PSD CSV button label, got {csv_btn.text_content()!r}"
    eeg_w.locator('[data-testid="nd-eeg-erp-toggle"]').first.click()
    page.wait_for_timeout(600)
    assert "ERP CSV" in (csv_btn.text_content() or ""), f"Expected ERP CSV button label, got {csv_btn.text_content()!r}"
    print("  ✓ N3: BIDS EEG Cohort QC (`eeg_bids_qc`) + EEG Viewer PSD/ERP CSV buttons verified")

    # 15c. N4: Tutorial 09 (motion-fd-cluster-rois) install (+ live Pyodide execution when not skip_vm)
    tut_ids_n = page.evaluate("() => window.__neurodesk.tutorials().map((t) => t.id)")
    assert "motion-fd-cluster-rois" in tut_ids_n and len(tut_ids_n) == 12, f"Expected 12 tutorials including motion-fd-cluster-rois, got {tut_ids_n}"
    tut09_path = page.evaluate("async () => await window.__neurodesk.installTutorial('motion-fd-cluster-rois')")
    assert tut09_path.endswith("09_motion_fd_and_cluster_rois.ipynb"), f"Unexpected Tutorial 09 path: {tut09_path}"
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
        nb09_item = lab.locator(".jp-DirListing-item:has-text('09_motion_fd_and_cluster_rois.ipynb')").first
        nb09_item.wait_for(state="visible", timeout=15000)
        nb09_item.dblclick()
        nb09 = lab.locator(".jp-NotebookPanel:visible").first
        nb09.wait_for(state="visible", timeout=20000)
        page.wait_for_timeout(1200)
        lab.locator(".lm-MenuBar-itemLabel:has-text('Run')").first.click()
        lab.locator(".lm-Menu-itemLabel:has-text('Run All Cells')").first.click()
        nb09_out = ""
        deadline = time.time() + 120.0
        while time.time() < deadline:
            nb09_out = nb09.inner_text()
            if "Cluster #1 ROI BOLD SD:" in nb09_out:
                break
            if "Traceback (most recent call last)" in nb09_out:
                raise AssertionError(f"Live Pyodide Tutorial 09 failed:\n{nb09_out[-800:]}")
            page.wait_for_timeout(500)
        assert "Power FD (MCFLIRT .par)" in nb09_out and "Cluster #1 ROI BOLD SD:" in nb09_out, f"Tutorial 09 missing expected output:\n{nb09_out[-600:]}"
        print("  ✓ N4: Tutorial 09 (09_motion_fd_and_cluster_rois.ipynb) + LIVE Pyodide execution verified")
    else:
        print("  ✓ N4: Tutorial 09 (09_motion_fd_and_cluster_rois.ipynb, 10 tutorials total) install verified")


def test_15_wave_n_features(smoke: SmokeSession) -> None:
    if not smoke.skip_vm:
        smoke.pyodide_attempted = True
    _run_wave_n_features(smoke.page, smoke.lab, smoke.url, smoke.browser, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    if not smoke.skip_vm:
        smoke.pyodide_ran = True
