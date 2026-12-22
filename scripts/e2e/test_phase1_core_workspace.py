"""Phase 1: Core workspace — NiiVue analysis/sync, BIDS inspector, Boutiques tools, Container stdin, Pipeline/QC/EEG, OPFS & CVMFS budget."""

from __future__ import annotations

import json
import os
import struct
import time
import zlib
from playwright.sync_api import Browser, Frame, Page

from .fixtures import (
    make_synthetic_4d_nifti,
    make_zero_slope_nifti,
    make_oblique_nifti,
    make_synthetic_edf_plus,
    make_synthetic_bdf_24bit,
    make_synthetic_bv_mux,
    make_synthetic_bv_vec,
)
from .harness import (
    SmokeSession,
    assert_close,
    close_page_safely,
    ensure_bids_panel_open,
    ensure_filebrowser_open,
    ensure_tools_panel_open,
    ensure_workspace_bytes,
    wait_for_jupyter_frame,
    wait_for_niivue_frames,
    write_workspace_bytes,
    write_workspace_text,
)


def _run_niivue_analysis_and_sync(page: Page, lab: Frame) -> None:
    print("[1/6] Testing NiiVue 4D time-series, zero-slope scaling, drawn-ROI stats, overlay frame isolation, and oblique mouse sync…")
    write_workspace_bytes(page, "synth_4d.nii", make_synthetic_4d_nifti())
    write_workspace_bytes(page, "synth_oblique.nii", make_oblique_nifti())
    write_workspace_bytes(page, "zero_slope.nii", make_zero_slope_nifti())

    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    opened: list[Frame] = []
    seen_frames: set[int] = set()
    for fname in ("synth_4d.nii", "synth_oblique.nii", "zero_slope.nii"):
        item = lab.locator(f".jp-DirListing-item:has-text('{fname}')").first
        item.wait_for(state="visible", timeout=15000)
        item.dblclick()
        ready = wait_for_niivue_frames(page, len(opened) + 1, timeout_s=30.0)
        new_fr = next(fr for fr in ready if id(fr) not in seen_frames)
        seen_frames.add(id(new_fr))
        opened.append(new_fr)
    f1, f_oblique, f_zero = opened[0], opened[1], opened[2]

    # Zero-slope NIfTI-1 (scl_slope=0, scl_inter=10): raw [2, 3] must NOT receive +10 offset
    # for BOTH workspace files AND remote HTTP URLs!
    z_ts0 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([0, 0, 0])")
    z_ts1 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([1, 0, 0])")
    assert_close(z_ts0["values"][0], 2.0, 1e-4, "zero-slope voxel (0,0,0)")
    assert_close(z_ts1["values"][0], 3.0, 1e-4, "zero-slope voxel (1,0,0)")
    f_zero.evaluate("() => { window.ndViewer.drawRoiVoxel(0, 0, 0, 1); window.ndViewer.drawRoiVoxel(1, 0, 0, 1); }")
    z_stats = f_zero.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert_close(z_stats["mean"], 2.5, 1e-4, "zero-slope ROI mean")
    assert_close(z_stats["min"], 2.0, 1e-4, "zero-slope ROI min")
    assert_close(z_stats["max"], 3.0, 1e-4, "zero-slope ROI max")

    # Reload the same viewer with remote HTTP URLs: uncompressed .nii, 1.1 MiB FNAME .nii.gz,
    # lowercase paired .hdr/.img, and query-string paired .hdr?download=1 -> .img.gz?download=1.
    for remote_path, label in (
        ("/__smoke_zero_slope.nii", "remote_zero.nii"),
        ("/__smoke_zero_slope_fname.nii.gz", "remote_zero_fname.nii.gz"),
        ("/__smoke_zero_pair.hdr", "remote_zero_pair.hdr"),
        ("/__smoke_zero_pair_gz.hdr?download=1#view", "remote_zero_pair_gz.hdr"),
        ("/__smoke_zero_pair_501.hdr?download=1#view", "remote_zero_pair_501.hdr"),
    ):
        remote_zero_url = page.evaluate("(p) => new URL(p, location.href).href", remote_path)
        if remote_zero_url.startswith("http://127.0.0.1:"):
            f_zero.evaluate(
                "([url, name]) => window.ndViewer.open({ volumes: [{ url, name }] })",
                [remote_zero_url, label],
            )
            deadline = time.monotonic() + 15.0
            while time.monotonic() < deadline:
                if f_zero.evaluate("() => Boolean(window.ndViewer && window.ndViewer.state().ready)"):
                    break
                page.wait_for_timeout(150)
            rz_ts0 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([0, 0, 0])")
            rz_ts1 = f_zero.evaluate("() => window.ndViewer.getTimeSeries([1, 0, 0])")
            assert_close(rz_ts0["values"][0], 2.0, 1e-4, f"{label} voxel (0,0,0)")
            assert_close(rz_ts1["values"][0], 3.0, 1e-4, f"{label} voxel (1,0,0)")
    f_zero.evaluate("() => window.ndViewer.dispose()")

    # Check 4D voxel time-series at RAS (1, 2, 1) -> native (2, 2, 1) -> scaled [55, 80, 105, 130].
    ts = f1.evaluate("() => window.ndViewer.getTimeSeries([1, 2, 1])")
    assert ts is not None, "Expected 4D time-series object"
    assert ts["frames"] == 4, f"Expected 4 frames, got {ts}"
    assert_close(ts["trSec"], 1.5, 1e-4, "4D TR (s)")
    expected_ts = [55.0, 80.0, 105.0, 130.0]
    assert len(ts["values"]) == 4, f"Expected 4 values, got {len(ts['values'])}"
    for idx, exp in enumerate(expected_ts):
        assert_close(ts["values"][idx], exp, 1e-3, f"Time-series frame {idx}")
    assert_close(ts["min"], 55.0, 1e-3, "Time-series min")
    assert_close(ts["max"], 130.0, 1e-3, "Time-series max")

    # Draw a 2-voxel ROI with label 1 at RAS (1, 2, 1) and RAS (3, 0, 0) [native (0, 0, 0)].
    f1.evaluate(
        """() => {
          window.ndViewer.setFrame4D(0);
          window.ndViewer.drawRoiVoxel(1, 2, 1, 1);
          window.ndViewer.drawRoiVoxel(3, 0, 0, 1);
        }"""
    )
    stats0 = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats0 is not None, "Expected ROI stats at frame 0"
    assert stats0["voxelCount"] == 2, f"Expected 2 voxels, got {stats0}"
    assert stats0["finiteCount"] == 2, f"Expected 2 finite voxels at frame 0, got {stats0}"
    assert_close(stats0["volumeMm3"], 48.0, 1e-3, "ROI volume mm3")
    assert_close(stats0["mean"], 22.5, 1e-3, "ROI frame 0 mean")
    assert_close(stats0["std"], 32.5, 1e-3, "ROI frame 0 std")
    assert_close(stats0["min"], -10.0, 1e-3, "ROI frame 0 min")
    assert_close(stats0["max"], 55.0, 1e-3, "ROI frame 0 max")

    # Advance to frame 2 where native (0, 0, 0) is NaN -> finiteCount=1, mean=105, std=0.
    f1.evaluate("() => window.ndViewer.setFrame4D(2)")
    stats2 = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats2 is not None, "Expected ROI stats at frame 2"
    assert stats2["frame"] == 2, f"Expected frame 2, got {stats2}"
    assert stats2["voxelCount"] == 2, f"Expected 2 ROI voxels at frame 2, got {stats2}"
    assert stats2["finiteCount"] == 1, f"Expected 1 finite voxel at frame 2, got {stats2}"
    assert_close(stats2["volumeMm3"], 48.0, 1e-3, "ROI volume mm3 frame 2")
    assert_close(stats2["mean"], 105.0, 1e-3, "ROI frame 2 mean")
    assert_close(stats2["std"], 0.0, 1e-3, "ROI frame 2 std")
    assert_close(stats2["min"], 105.0, 1e-3, "ROI frame 2 min")
    assert_close(stats2["max"], 105.0, 1e-3, "ROI frame 2 max")

    # Add a 3D overlay (which selects layer 1) and verify ROI stats + 4D plot STILL sample background frame 2!
    f1.evaluate("async () => { await window.ndViewer.addOverlay({ path: 'zero_slope.nii' }); }")
    stats_after_overlay = f1.evaluate("() => window.ndViewer.getRoiStats(1)")
    assert stats_after_overlay["frame"] == 2 and stats_after_overlay["finiteCount"] == 1, (
        f"3D overlay selection corrupted background frame: {stats_after_overlay}"
    )
    assert_close(stats_after_overlay["mean"], 105.0, 1e-3, "ROI mean after 3D overlay selected")

    # Bring tab 1 (`synth_4d.nii`) to front so its toolbar & analysis panel are visible.
    lab.locator(".lm-TabBar-tab:has-text('synth_4d.nii')").first.click()
    # Confirm analysis panel starts truly hidden (display:none, height 0) before toggling on.
    h_hidden = f1.evaluate("() => document.querySelector('.nv-analysis-panel').offsetHeight")
    assert h_hidden == 0, f"Expected hidden analysis panel to have height 0, got {h_hidden}"

    f1.locator("button:has-text('ROI Stats')").click()
    ts_hidden = f1.evaluate("() => document.querySelector('.nv-ts-wrap').offsetHeight")
    assert ts_hidden == 0, f"Expected hidden 4D plot child to have height 0, got {ts_hidden}"

    f1.locator("button:has-text('4D Plot')").click()
    panel_text = f1.locator(".nv-analysis-panel").inner_text()
    assert "48.00 mm³" in panel_text and "105" in panel_text and "finite: 1/2" in panel_text, (
        f"Unexpected ROI stats panel text: {panel_text}"
    )
    assert "synth_4d.nii" in panel_text, f"Expected background layer name in multi-layer analysis panel: {panel_text}"
    assert "Signal" in panel_text, f"Expected 'Signal' label in 4D plot: {panel_text}"
    assert f1.locator(".nv-ts-svg polyline").count() == 1, "Expected rendered SVG polyline for 4D time-series"

    # Toggle both off and verify canvas space is reclaimed (height back to 0).
    f1.locator("button:has-text('ROI Stats')").click()
    f1.locator("button:has-text('4D Plot')").click()
    assert f1.evaluate("() => document.querySelector('.nv-analysis-panel').offsetHeight") == 0, (
        "Toggling analysis panels off did not reclaim canvas space"
    )

    # Enable host-scoped crosshair sync on Tab 1 (axis-aligned) and Tab 2 (30-deg oblique affine),
    # disable drawing on Tab 1 so mouse clicks move the crosshair, and test a REAL mouse click!
    f1.evaluate("() => { window.ndViewer.setDrawing(false); window.ndViewer.setCrosshairSync(true); }")
    f_oblique.evaluate("() => window.ndViewer.setCrosshairSync(true)")
    canvas = f1.locator("canvas").first
    box = canvas.bounding_box()
    assert box is not None and box["width"] > 20 and box["height"] > 20, f"Unexpected canvas box: {box}"
    # Click off-center on the top-left multiplanar slice so crosshair visibly moves.
    page.mouse.click(box["x"] + box["width"] * 0.22, box["y"] + box["height"] * 0.28)
    page.wait_for_timeout(350)
    f1_state = f1.evaluate("() => window.ndViewer.state()")
    f2_state = f_oblique.evaluate("() => window.ndViewer.state()")
    assert f1_state["crosshairMM"] is not None and f1_state["crosshairVox"] is not None, (
        f"Mouse click did not update gl-matrix crosshair coords on Tab 1: {f1_state}"
    )
    assert f2_state["crosshairMM"] is not None and f2_state["crosshairVox"] is not None, (
        f"Oblique viewer did not receive mouse-driven crosshair sync: {f2_state}"
    )
    for axis in range(3):
        assert_close(
            f2_state["crosshairMM"][axis],
            f1_state["crosshairMM"][axis],
            0.5,
            f"Oblique synced crosshair axis {axis} mm",
        )

    # Dispose oblique tab and ensure moving tab 1 cleanly skips unsubscribed listener.
    f_oblique.evaluate("() => window.ndViewer.dispose()")
    f1.evaluate("() => window.ndViewer.setCrosshairMM([4.0, 3.0, 4.0])")
    page.wait_for_timeout(200)
    print("  ✓ NiiVue zero-slope, 4D time-series, ROI stats (NaN + 3D overlay), [hidden] toggle, and oblique mouse sync passed")


def test_01_niivue_analysis_and_sync(smoke: SmokeSession) -> None:
    # Verify every Neurodesk Launcher card renders a visible, non-zero SVG icon.
    nd_section = smoke.lab.locator(".jp-Launcher-section").filter(
        has=smoke.lab.locator(".jp-Launcher-sectionTitle", has_text="Neurodesk")
    ).first
    nd_section.wait_for(state="visible", timeout=20000)
    launcher_icons = smoke.lab.evaluate(
        """() => {
            const sections = [...document.querySelectorAll('.jp-Launcher-section')];
            const nd = sections.find(s => (s.querySelector('.jp-Launcher-sectionTitle')?.textContent || '').trim() === 'Neurodesk');
            if (!nd) return { found: false, headerSvg: false, cards: [] };
            const hdrSvg = nd.querySelector('.jp-Launcher-sectionHeader svg');
            const hdrRect = hdrSvg ? hdrSvg.getBoundingClientRect() : null;
            const cards = [...nd.querySelectorAll('.jp-LauncherCard')].map(card => {
                const label = (card.querySelector('.jp-LauncherCard-label')?.textContent || card.getAttribute('title') || '').trim();
                const svg = card.querySelector('.jp-LauncherCard-icon svg');
                const rect = svg ? svg.getBoundingClientRect() : null;
                return {
                    label,
                    hasSvg: Boolean(svg),
                    width: rect ? Math.round(rect.width) : 0,
                    height: rect ? Math.round(rect.height) : 0,
                };
            });
            return {
                found: true,
                headerSvg: Boolean(hdrSvg && hdrRect && hdrRect.width >= 16 && hdrRect.height >= 16),
                cards,
            };
        }"""
    )
    assert launcher_icons["found"], "Expected 'Neurodesk' section in JupyterLab Launcher"
    assert launcher_icons["headerSvg"], "Expected visible SVG icon in Neurodesk Launcher section header"
    assert len(launcher_icons["cards"]) >= 9, f"Expected >= 9 Neurodesk launcher cards, got {launcher_icons['cards']}"
    missing_icons = [c for c in launcher_icons["cards"] if not c["hasSvg"] or c["width"] < 20 or c["height"] < 20]
    assert not missing_icons, f"Neurodesk Launcher cards missing visible SVG icons: {missing_icons}"
    _run_niivue_analysis_and_sync(smoke.page, smoke.lab)


def _run_local_bids_inspector(page: Page, lab: Frame) -> None:
    print("[2/6] Testing Local BIDS Metadata Inspector (inheritance, ambiguity, derivatives skip, partial workspace)…")
    write_workspace_text(page, "bids_smoke/bold.json", json.dumps({"RepetitionTime": 2.0, "TaskName": "rest"}))
    write_workspace_bytes(page, "bids_smoke/sub-01/func/sub-01_task-rest_bold.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_smoke/sub-01/dwi/sub-01_dwi.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_smoke/sub-01/anat/sub-01_T1w.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_text(page, "bids_smoke/sub-01/anat/broken.json", "{invalid-json")
    # Derivatives directory must be skipped cleanly without polluting subjects or warnings.
    write_workspace_bytes(page, "bids_smoke/derivatives/sub-99/anat/bad_prefix.nii.gz", b"\x1f\x8b\x08\x00")

    report = page.evaluate("() => window.__neurodesk.inspectLocalBids('bids_smoke')")
    assert report["partialWorkspace"] is True, f"Expected partialWorkspace=True: {report}"
    assert report["imagingCount"] == 3, f"Expected 3 imaging files (derivatives skipped): {report}"
    assert report["subjects"] == ["sub-01"], f"Expected ['sub-01'] (sub-99 skipped): {report}"
    assert set(report["modalities"]) == {"anat", "dwi", "func"}, f"Unexpected modalities: {report['modalities']}"
    assert any("absent from this local workspace" in n for n in report["absentNotes"]), f"Missing absent note: {report}"

    codes = {(f["code"], f["severity"], f["path"]) for f in report["findings"]}
    assert ("INVALID_JSON", "error", "sub-01/anat/broken.json") in codes, f"Missing INVALID_JSON: {codes}"
    assert ("MISSING_DWI_GRADIENTS", "info", "sub-01/dwi/sub-01_dwi.nii.gz") in codes, f"Expected partial-workspace DWI info: {codes}"
    assert ("INHERITED_SIDECAR", "info", "sub-01/func/sub-01_task-rest_bold.nii.gz") in codes, f"Missing inheritance info: {codes}"
    assert ("ABSENT_SIDECAR", "info", "sub-01/anat/sub-01_T1w.nii.gz") in codes, f"Missing absent sidecar info: {codes}"
    assert not any(f["code"] in ("MISSING_REPETITION_TIME", "MISSING_TASK_NAME") for f in report["findings"]), (
        f"Unexpected func warnings despite inherited bold.json: {report['findings']}"
    )

    # Full dataset with ambiguous same-level sidecars -> AMBIGUOUS_SIDECAR error + DWI warning.
    write_workspace_text(page, "bids_ambig/dataset_description.json", json.dumps({"Name": "Ambig", "BIDSVersion": "1.9.0"}))
    write_workspace_text(page, "bids_ambig/participants.tsv", "participant_id\nsub-01\n")
    write_workspace_text(page, "bids_ambig/bold.json", json.dumps({"RepetitionTime": 2.0, "TaskName": "rest"}))
    write_workspace_text(page, "bids_ambig/task-rest_bold.json", json.dumps({"RepetitionTime": 1.5, "TaskName": "rest"}))
    write_workspace_bytes(page, "bids_ambig/sub-01/func/sub-01_task-rest_bold.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_bytes(page, "bids_ambig/sub-01/dwi/sub-01_dwi.nii.gz", b"\x1f\x8b\x08\x00")
    write_workspace_text(page, "bids_ambig/sub-01/dwi/sub-01_dwi.json", json.dumps({"PhaseEncodingDirection": "j-"}))
    ambig_report = page.evaluate("() => window.__neurodesk.inspectLocalBids('bids_ambig')")
    ambig_codes = {(f["code"], f["severity"], f["path"]) for f in ambig_report["findings"]}
    assert ("AMBIGUOUS_SIDECAR", "error", "sub-01/func/sub-01_task-rest_bold.nii.gz") in ambig_codes, (
        f"Expected AMBIGUOUS_SIDECAR error: {ambig_codes}"
    )
    assert ("MISSING_DWI_GRADIENTS", "warning", "sub-01/dwi/sub-01_dwi.nii.gz") in ambig_codes, (
        f"Expected full-dataset DWI warning: {ambig_codes}"
    )

    # Exercise the sidebar UI too.
    ensure_bids_panel_open(lab)
    lab.locator(".nd-bids-panel button:has-text('Local BIDS')").click()
    lab.locator(".nd-bids-panel select[aria-label='Local BIDS folder in /data']").select_option("bids_smoke")
    lab.locator(".nd-bids-panel button:has-text('Inspect')").click()
    lab.locator(".nd-bids-panel:has-text('Absent from this local workspace:')").wait_for(timeout=10000)
    panel_text = lab.locator(".nd-bids-panel").inner_text()
    assert "INVALID_JSON" in panel_text and "INHERITED_SIDECAR" in panel_text, f"Unexpected BIDS UI: {panel_text}"
    print("  ✓ Local BIDS inspector (inheritance, ambiguity, derivatives skip, partial vs full, UI) passed")


def test_02_local_bids_inspector(smoke: SmokeSession) -> None:
    _run_local_bids_inspector(smoke.page, smoke.lab)


def _run_boutiques_descriptors(page: Page) -> None:
    print("[3/7] Testing expanded Boutiques tool descriptors (9 tools, resolveToolOutputs, hardened validation)…")
    result = page.evaluate(
        """async () => {
          await window.__neurodesk.loadToolDescriptors();
          const descs = window.__neurodesk.toolDescriptors();
          const names = descs.map(d => d.name);
          const ids = descs.map(d => d.id);
          const flirtArgv = window.__neurodesk.buildToolArgv('fsl flirt', {
            input: 't1.nii.gz',
            reference: 'mni.nii.gz',
            output: 'reg.nii.gz',
            dof: 6,
            cost: 'mutualinfo',
            interp: 'spline',
            omat: 'affine.mat',
          });
          const fastArgv = window.__neurodesk.buildToolArgv('fsl fast', {
            input: 'brain.nii.gz',
            out_prefix: 'seg_out',
            image_type: 1,
            classes: 3,
            bias_corrected: true,
          });
          const fslstatsArgv = window.__neurodesk.buildToolArgv('fsl-fslstats', {
            input: 'brain.nii.gz',
            min_max: true,
            mean: true,
            std: true,
            volume: true,
          });
          const n4Argv = window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz',
            output: 't1_n4.nii.gz',
            shrink: 4,
          });
          const synArgv = window.__neurodesk.buildToolArgv('ants-syn', {
            fixed: 'ref.nii.gz',
            moving: 'mov.nii.gz',
            out_prefix: 'syn_',
            transform: 'r',
            threads: 2,
          });
          const aladinArgv = window.__neurodesk.buildToolArgv('niftyreg-aladin', {
            reference: 'ref.nii.gz',
            floating: 'flo.nii.gz',
            output: 'res.nii.gz',
            affine: 'aff.txt',
            rigid_only: true,
          });
          const fastOutputs = window.__neurodesk.resolveToolOutputs('fsl-fast', {
            input: 'brain.nii.gz',
            out_prefix: 'seg_out',
            bias_corrected: true,
          });
          const aladinOutputs = window.__neurodesk.resolveToolOutputs('niftyreg-aladin', {
            reference: 'ref.nii.gz',
            floating: 'flo.nii.gz',
            output: 'res.nii.gz',
            affine: 'aff.txt',
          });
          const rejects = (fn) => { try { fn(); return false; } catch { return true; } };
          const rejectedTraversal = rejects(() => window.__neurodesk.buildToolArgv('fsl flirt', {
            input: '../escape.nii.gz', reference: 'mni.nii.gz', output: 'reg.nii.gz',
          }));
          const rejectedNaN = rejects(() => window.__neurodesk.buildToolArgv('fsl-bet', {
            input: 't1.nii.gz', output: 'b.nii.gz', fraction: Number.NaN,
          }));
          const rejectedChoice = rejects(() => window.__neurodesk.buildToolArgv('fsl-flirt', {
            input: 't1.nii.gz', reference: 'mni.nii.gz', output: 'reg.nii.gz', cost: 'bogus_cost',
          }));
          const rejectedLeadingDash = rejects(() => window.__neurodesk.buildToolArgv('fsl-fast', {
            input: 'brain.nii.gz', out_prefix: '-evil',
          }));
          const rejectedBrackets = rejects(() => window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz', output: '[corr.nii.gz,bias.nii.gz]',
          }));
          const n4NoShrinkArgv = window.__neurodesk.buildToolArgv('ants-n4', {
            input: 't1.nii.gz', output: 't1_n4.nii.gz', shrink: undefined,
          });
          const allowedNiimathOps = window.__neurodesk.buildToolArgv('niimath', {
            input: 't1.nii.gz', operations: '-s 2 -thr 10', output: 'out.nii.gz',
          });
          return {
            names, ids, flirtArgv, fastArgv, fslstatsArgv, n4Argv, n4NoShrinkArgv, synArgv, aladinArgv,
            fastOutputs, aladinOutputs,
            rejectedTraversal, rejectedNaN, rejectedChoice, rejectedLeadingDash, rejectedBrackets, allowedNiimathOps,
          };
        }"""
    )
    for expected in (
        "niimath", "fsl bet", "fsl flirt", "fsl fast", "fsl fslstats",
        "ants N4BiasFieldCorrection", "ants SyNQuick", "niftyreg reg_aladin", "dcm2niix",
    ):
        assert expected in result["names"], f"Missing descriptor {expected}: {result['names']}"
    assert result["flirtArgv"] == [
        "flirt", "-in", "t1.nii.gz", "-ref", "mni.nii.gz", "-out", "reg.nii.gz",
        "-dof", "6", "-cost", "mutualinfo", "-interp", "spline", "-omat", "affine.mat",
    ], f"Unexpected flirt argv: {result['flirtArgv']}"
    assert result["fastArgv"] == [
        "fast", "-t", "1", "-n", "3", "-B", "-o", "seg_out", "brain.nii.gz",
    ], f"Unexpected fast argv: {result['fastArgv']}"
    assert result["fslstatsArgv"] == [
        "fslstats", "brain.nii.gz", "-R", "-M", "-S", "-V",
    ], f"Unexpected fslstats argv: {result['fslstatsArgv']}"
    assert result["n4Argv"] == [
        "N4BiasFieldCorrection", "-d", "3", "-i", "t1.nii.gz", "-s", "4", "-o", "t1_n4.nii.gz",
    ], f"Unexpected N4 argv: {result['n4Argv']}"
    assert result["synArgv"] == [
        "antsRegistrationSyNQuick.sh", "-d", "3", "-f", "ref.nii.gz", "-m", "mov.nii.gz", "-o", "syn_", "-t", "r", "-n", "2",
    ], f"Unexpected SyNQuick argv: {result['synArgv']}"
    assert result["aladinArgv"] == [
        "reg_aladin", "-ref", "ref.nii.gz", "-flo", "flo.nii.gz", "-res", "res.nii.gz", "-aff", "aff.txt", "-rigOnly",
    ], f"Unexpected reg_aladin argv: {result['aladinArgv']}"
    fast_paths = {o["id"]: o["path"] for o in result["fastOutputs"]}
    assert fast_paths.get("seg") == "seg_out_seg.nii.gz" and fast_paths.get("restore") == "seg_out_restore.nii.gz", (
        f"Unexpected fast outputs: {result['fastOutputs']}"
    )
    aladin_paths = {o["id"]: o["path"] for o in result["aladinOutputs"]}
    assert aladin_paths.get("resampled") == "res.nii.gz" and aladin_paths.get("affine") == "aff.txt", (
        f"Unexpected aladin outputs: {result['aladinOutputs']}"
    )
    assert result["rejectedTraversal"] is True, "Expected path traversal to be rejected"
    assert result["rejectedNaN"] is True, "Expected NaN numeric input to be rejected"
    assert result["rejectedChoice"] is True, "Expected invalid value-choices option to be rejected"
    assert result["rejectedLeadingDash"] is True, "Expected leading '-' flag injection to be rejected"
    assert result["rejectedBrackets"] is True, "Expected ANTs [corr,bias] bracket output syntax to be rejected"
    assert result["n4NoShrinkArgv"] == [
        "N4BiasFieldCorrection", "-d", "3", "-i", "t1.nii.gz", "-o", "t1_n4.nii.gz",
    ], f"Optional N4 shrink omitted must not leave dangling -s: {result['n4NoShrinkArgv']}"
    assert result["allowedNiimathOps"] == ["niimath", "t1.nii.gz", "-s", "2", "-thr", "10", "out.nii.gz"], (
        f"niimath operations parsing broken: {result['allowedNiimathOps']}"
    )
    print("  ✓ All 9 Boutiques descriptors, resolveToolOutputs, and hardened argv validation passed")


def test_03_boutiques_descriptors(smoke: SmokeSession) -> None:
    _run_boutiques_descriptors(smoke.page)


def _run_pinning_and_container_stdin(page: Page, lab: Frame, skip_vm: bool) -> None:
    print("[4/6] Testing per-notebook container pinning (metadata.neurodesk)…")
    nb_base = {
        "cells": [
            {
                "cell_type": "code",
                "execution_count": None,
                "metadata": {},
                "outputs": [],
                "source": ["print('pinned-ready')\n"],
            }
        ],
        "metadata": {
            "kernelspec": {
                "display_name": "Neurodesk Container (Python)",
                "language": "python",
                "name": "neurodesk-python",
            },
            "neurodesk": {"build": "fsl_0.0.0_19990101", "tool": "fsl"},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    }
    write_workspace_text(page, "pinned_fsl.ipynb", json.dumps(nb_base))

    # Verify programmatic pin command writes & clears metadata.neurodesk cleanly on a second notebook.
    nb2 = json.loads(json.dumps(nb_base))
    del nb2["metadata"]["neurodesk"]
    write_workspace_text(page, "pin_target.ipynb", json.dumps(nb2))

    # Verify the Pin Container UI dialog writes metadata.neurodesk into pin_target.ipynb.
    ensure_tools_panel_open(lab)
    lab.locator(".nd-tools-panel button:has-text('Pin Container')").click()
    pin_dlg = lab.locator(".jp-Dialog").first
    pin_dlg.wait_for(state="visible", timeout=10000)
    pin_inputs = pin_dlg.locator("input[type='text']")
    pin_inputs.nth(0).fill("pin_target.ipynb")
    pin_inputs.nth(1).fill("niimath")
    pin_inputs.nth(2).fill("")
    pin_inputs.nth(3).fill("")
    pin_dlg.locator("button:has-text('Pin Container')").click()
    pin_dlg.wait_for(state="hidden", timeout=10000)
    saved_pin = page.evaluate(
        """async () => {
          const bytes = await window.__neurodesk.read('pin_target.ipynb');
          return JSON.parse(new TextDecoder().decode(bytes)).metadata?.neurodesk;
        }"""
    )
    assert saved_pin == {"tool": "niimath"}, f"Expected pinned metadata.neurodesk={{'tool':'niimath'}}, got {saved_pin}"
    print("  ✓ Pin Container UI dialog wrote metadata.neurodesk to .ipynb")

    if skip_vm:
        print("  ⚠ Skipping live Linux VM / CVMFS kernel tests (--skip-vm set)")
        return

    print("[5/6] Testing live Container kernel: pinned fallback + input() + getpass() + interrupt/stray reply…")
    # Select a non-fsl container in the top bar (or verify pinned_fsl.ipynb still resolves to fsl!)
    page.evaluate("() => window.__neurodesk.selectContainer('niimath')")

    # Open pinned_fsl.ipynb in JupyterLab
    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    item = lab.locator(".jp-DirListing-item:has-text('pinned_fsl.ipynb')").first
    item.wait_for(state="visible", timeout=15000)
    item.dblclick()

    # Wait for notebook panel to appear
    nb_panel = lab.locator(".jp-NotebookPanel:visible").first
    nb_panel.wait_for(state="visible", timeout=20000)

    # Wait a moment for session/kernel initialization, then run Cell 1.
    page.wait_for_timeout(1500)
    run_btn = nb_panel.locator(
        "[data-command='notebook:run-cell-and-select-next'], [title^='Run this cell']"
    ).first
    run_btn.click()

    # Wait up to 180s for CVMFS + Linux VM + FSL container boot and fallback notice + output.
    nb_panel.locator(".jp-OutputArea-output:has-text('pinned-ready')").wait_for(timeout=180000)
    out_text = nb_panel.locator(".jp-OutputArea").first.inner_text()
    assert "Pinned build" in out_text and "fell back to" in out_text and "fsl_" in out_text, (
        f"Expected stale-build fallback notice to fsl in output, got: {out_text!r}"
    )

    # Test interactive input() and getpass() through the JupyterLab notebook UI!
    # Cell 2 is already selected after run-cell-and-select-next.
    def set_active_cell_and_run(code: str) -> None:
        editor = nb_panel.locator(".jp-Cell.jp-mod-active .cm-content").first
        editor.click()
        page.keyboard.press("Control+A")
        page.keyboard.press("Backspace")
        page.keyboard.insert_text(code)
        run_btn.click()

    set_active_cell_and_run(
        "import getpass, hashlib\n"
        "u = input('User: ')\n"
        "p = getpass.getpass('Pass: ')\n"
        "digest = hashlib.sha256(p.encode()).hexdigest()[:12]\n"
        "print('GOT_USER=' + u, 'HASH=' + digest)\n"
    )

    stdin_input = nb_panel.locator(".jp-Stdin-input").first
    stdin_input.wait_for(state="visible", timeout=30000)
    assert stdin_input.get_attribute("type") != "password", "Expected plain input for input()"
    stdin_input.fill("neurodesk_user")
    stdin_input.press("Enter")

    # Wait for getpass password input
    pw_input = nb_panel.locator(".jp-Stdin-input[type='password']").first
    pw_input.wait_for(state="visible", timeout=30000)
    pw_input.fill("s3cr3t!")
    pw_input.press("Enter")

    import hashlib
    expected_hash = hashlib.sha256(b"s3cr3t!").hexdigest()[:12]
    nb_panel.locator(
        f".jp-OutputArea-output:has-text('GOT_USER=neurodesk_user HASH={expected_hash}')"
    ).wait_for(timeout=30000)
    outputs_text = "\n".join(nb_panel.locator(".jp-OutputArea").all_inner_texts())
    assert "s3cr3t!" not in outputs_text, f"Password secret was leaked into notebook output: {outputs_text!r}"

    # Test interrupt while waiting on input(): verify EXACTLY 1 KeyboardInterrupt error (no duplicate!)
    set_active_cell_and_run("input('Will interrupt: ')\n")
    nb_panel.locator(".jp-Stdin-input").first.wait_for(state="visible", timeout=30000)
    interrupt_btn = nb_panel.locator(
        "[data-command='notebook:interrupt-kernel'], [title^='Interrupt the kernel']"
    ).first
    interrupt_btn.click()
    nb_panel.locator(".jp-OutputArea-output:has-text('KeyboardInterrupt')").wait_for(timeout=30000)
    # Wait for the interrupted cell to finish unwinding and kernel status to return to Idle.
    lab.locator("#jp-main-statusbar:has-text('Idle')").wait_for(timeout=30000)
    ki_outputs = nb_panel.locator(".jp-OutputArea-output:has-text('KeyboardInterrupt')").count()
    assert ki_outputs == 1, f"Expected exactly 1 KeyboardInterrupt output (no IPython duplicate), got {ki_outputs}"

    # Verify a cell catching KeyboardInterrupt and prompting again does NOT get stranded!
    last_cell = nb_panel.locator(".jp-Cell").last
    last_cell.locator(".cm-content").click()
    page.keyboard.press("Control+A")
    page.keyboard.press("Backspace")
    page.keyboard.insert_text(
        "try:\n"
        "    input('First prompt: ')\n"
        "except KeyboardInterrupt:\n"
        "    ans = input('Recovered prompt: ')\n"
        "    print('CAUGHT_OK=' + ans)\n"
    )
    run_btn.click()
    nb_panel.locator(".jp-Stdin:has-text('First prompt:') .jp-Stdin-input").first.wait_for(state="visible", timeout=30000)
    interrupt_btn.click()
    recovered_input = nb_panel.locator(".jp-Stdin:has-text('Recovered prompt:') .jp-Stdin-input").first
    recovered_input.wait_for(state="visible", timeout=30000)
    # Wait past the 5-second SIGINT fallback deadline to prove the fallback timer was cleared on re-prompt!
    page.wait_for_timeout(5600)
    recovered_input.fill("yes_recovered")
    recovered_input.press("Enter")
    nb_panel.locator(".jp-OutputArea-output:has-text('CAUGHT_OK=yes_recovered')").wait_for(timeout=30000)
    lab.locator("#jp-main-statusbar:has-text('Idle')").wait_for(timeout=30000)

    # Verify live FLIRT execution inside resolved arm64 FSL container creates output volume!
    flirt_run = page.evaluate(
        """async () => {
          return await window.__neurodesk.runToolDescriptor('fsl flirt', {
            input: 'zero_slope.nii',
            reference: 'zero_slope.nii',
            output: 'flirt_smoke.nii.gz',
            dof: 6,
            omat: 'flirt_smoke.mat',
          });
        }"""
    )
    assert flirt_run["exitCode"] == 0, f"Live FSL FLIRT descriptor execution failed: {flirt_run}"
    flirt_stat = page.evaluate("() => window.__neurodesk.stat('flirt_smoke.nii.gz')")
    assert flirt_stat["size"] > 0, f"Expected non-empty flirt_smoke.nii.gz: {flirt_stat}"

    # Verify direct kernel handle protocol checks: allow_stdin=False, stray late reply, complete & inspect.
    proto_ok = page.evaluate(
        r"""async () => {
          const build = await window.__neurodesk.resolveBuild('fsl');
          const handle = await window.__neurodesk.startKernel(build, '');
          try {
            // 1. allow_stdin=false raises StdinNotImplementedError
            let errName = '';
            const st1 = await handle.execute("input('no stdin')", (m) => {
              if (m.type === 'error') errName = m.ename;
            }, { allowStdin: false });

            // 2. stray sendInputReply when idle returns false and doesn't poison next cell
            const stray = handle.sendInputReply('999:1', 'stale');
            let out2 = '';
            const st2 = await handle.execute("x_val = 123\nprint('OK2', x_val)", (m) => {
              if (m.type === 'stream') out2 += m.text;
            });

            // 3. side-effect-free complete & inspect regression
            const comp = await handle.complete("x_v", 3);
            const insp = await handle.inspect("len", 3, 0);
            return { st1, errName, stray, st2, out2: out2.trim(), matches: comp.matches, found: insp.found };
          } finally {
            handle.shutdown();
          }
        }"""
    )
    assert proto_ok["st1"] == "error" and proto_ok["errName"] == "StdinNotImplementedError", (
        f"Expected StdinNotImplementedError when allowStdin=false: {proto_ok}"
    )
    assert proto_ok["stray"] is False, f"Expected stray sendInputReply to return false: {proto_ok}"
    assert proto_ok["st2"] == "ok" and "OK2 123" in proto_ok["out2"], f"Cell after stray reply failed: {proto_ok}"
    assert "x_val" in proto_ok["matches"], f"Completion regression: {proto_ok}"
    assert proto_ok["found"] is True, f"Inspection regression: {proto_ok}"
    print("  ✓ Pinned container fallback, input(), getpass(), interrupt recovery, allow_stdin=False, and complete/inspect passed")


def test_04_pinning_and_container_stdin(smoke: SmokeSession) -> None:
    ensure_workspace_bytes(smoke.page, "zero_slope.nii", make_zero_slope_nifti)
    _run_pinning_and_container_stdin(smoke.page, smoke.lab, skip_vm=smoke.skip_vm)


def _run_pipeline_qc_and_eeg(page: Page, lab: Frame, skip_vm: bool) -> None:
    print("[7/7] Testing Visual Pipeline Builder, QC Slice Mosaic Gallery, and Native Browser EEG Viewer…")

    # 1. Visual Pipeline Builder: preview, pinned .ipynb export, and execution
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('Pipeline Builder')").click()
    pipe = lab.locator(".nd-pipeline-builder").first
    pipe.wait_for(state="visible", timeout=15000)

    # Refresh /data so synth_4d.nii is in the file selector, then select synth_4d.nii for Step 1 input
    pipe.locator("button:has-text('Refresh /data')").click()
    page.wait_for_timeout(400)
    step1_input_select = pipe.locator("select[aria-label^='step-1']").first
    step1_input_select.select_option("synth_4d.nii")
    page.wait_for_timeout(200)

    preview_txt = pipe.locator("pre").first.inner_text()
    assert "niimath synth_4d.nii -s 2 pipe_smooth.nii.gz" in preview_txt, f"Unexpected pipeline preview: {preview_txt!r}"
    assert "fslstats pipe_smooth.nii.gz -R -M -S -V" in preview_txt, f"Unexpected step 2 pipeline preview: {preview_txt!r}"

    # Export pinned .ipynb and verify nbformat 4.5, cell IDs, os.chdir('/data'), and metadata.neurodesk_pipeline
    pipe.locator("button:has-text('Export Pinned .ipynb')").click()
    page.wait_for_timeout(800)
    exported_nb = page.evaluate(
        """async () => {
          const bytes = await window.__neurodesk.read('neurodesk_pipeline.ipynb');
          return JSON.parse(new TextDecoder().decode(bytes));
        }"""
    )
    assert exported_nb["nbformat"] == 4 and exported_nb["nbformat_minor"] == 5, (
        f"Expected nbformat 4.5 in exported pipeline notebook: {exported_nb.get('nbformat')}.{exported_nb.get('nbformat_minor')}"
    )
    assert all(isinstance(c.get("id"), str) and len(c["id"]) > 0 for c in exported_nb["cells"]), (
        "Every cell in exported pipeline notebook must have a non-empty id"
    )
    joined_src = "\n".join("".join(c.get("source", [])) for c in exported_nb["cells"])
    assert "os.chdir('/data')" in joined_src, f"Exported notebook missing os.chdir('/data'): {joined_src!r}"
    assert "neurodesk" in exported_nb["metadata"] and "neurodesk_pipeline" in exported_nb["metadata"], (
        f"Exported notebook missing metadata.neurodesk / neurodesk_pipeline: {exported_nb['metadata']}"
    )
    assert len(exported_nb["metadata"]["neurodesk_pipeline"]["steps"]) == 2, (
        f"Expected 2 steps in neurodesk_pipeline metadata: {exported_nb['metadata']['neurodesk_pipeline']}"
    )

    # Bring Pipeline Builder tab back to front (export opened the .ipynb tab) and run!
    lab.locator(".lm-TabBar-tab:has-text('Pipeline Builder')").first.click()
    pipe.wait_for(state="visible", timeout=10000)
    if skip_vm:
        # Remove step 2 (fslstats) when --skip-vm is set so Step 1 (niimath WASM) still executes end-to-end!
        pipe.locator("button:has-text('Remove')").nth(1).click()
        page.wait_for_timeout(150)
    pipe.locator("button:has-text('Run Pipeline')").click()
    # Pipeline opens the final NIfTI output in NiiVue automatically on success, covering the tab;
    # poll until the pipeline log reports completion (either 'Pipeline finished' or all steps done).
    expected_steps = 1 if skip_vm else 2
    deadline = time.monotonic() + 180.0
    while time.monotonic() < deadline:
        log_txt = pipe.locator("pre").nth(1).text_content() or ""
        if f"Step {expected_steps} completed" in log_txt:
            break
        if "Pipeline error:" in log_txt or "failed (" in log_txt or "missing expected output" in log_txt:
            raise AssertionError(f"Pipeline execution failed: {log_txt!r}")
        page.wait_for_timeout(250)
    else:
        raise TimeoutError(f"Timed out waiting for Pipeline Builder step {expected_steps}: {pipe.locator('pre').nth(1).text_content()!r}")
    pipe_out_stat = page.evaluate("() => window.__neurodesk.stat('pipe_smooth.nii.gz')")
    assert pipe_out_stat["size"] > 0, f"Expected non-empty pipe_smooth.nii.gz from pipeline run: {pipe_out_stat}"
    print("  ✓ Visual Pipeline Builder (template, preview, pinned .ipynb export, and live run) passed")

    # 2. QC Slice Mosaic Gallery: orthogonal thumbnails, unsupported >256KiB .nii.gz error (no hang!),
    #    TSV rating roundtrip + escaping, same-size content stale detection
    # Write a >256 KiB compressed INT64 NIfTI-1 (datatype=1024) that previously deadlocked DecompressionStream!
    bad_hdr = bytearray(352)
    struct.pack_into("<i", bad_hdr, 0, 348)
    struct.pack_into("<8h", bad_hdr, 40, 3, 4, 4, 4, 1, 1, 1, 1)
    struct.pack_into("<h", bad_hdr, 70, 1024)  # INT64 (unsupported in QC thumbnailer)
    struct.pack_into("<h", bad_hdr, 72, 64)
    struct.pack_into("<f", bad_hdr, 108, 352.0)
    bad_hdr[344:348] = b"n+1\x00"
    # Uncompressible random-ish tail > 300 KiB so compressed .nii.gz exceeds 256 KiB chunk size
    import hashlib as _hl
    tail_blocks = b"".join(_hl.sha256(struct.pack("<I", i)).digest() for i in range(11000))
    comp = zlib.compressobj(level=1, method=zlib.DEFLATED, wbits=16 + zlib.MAX_WBITS)
    bad_nii_gz = comp.compress(bytes(bad_hdr) + tail_blocks) + comp.flush()
    assert len(bad_nii_gz) > 300_000
    write_workspace_bytes(page, "unsupported_int64.nii.gz", bad_nii_gz)

    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    lab.locator(".nd-tools-panel button:has-text('QC Gallery')").click()
    qc = lab.locator(".nd-qc-gallery").first
    qc.wait_for(state="visible", timeout=15000)

    # Verify unsupported_int64.nii.gz fails gracefully WITHOUT stalling later cards (zero_slope.nii)!
    qc.locator("[data-qc-path='unsupported_int64.nii.gz']:has-text('Unsupported')").wait_for(state="visible", timeout=20000)

    # Wait for zero_slope.nii and synth_4d.nii canvases to finish rendering
    z_card = qc.locator("[data-qc-path='zero_slope.nii']")
    z_card.locator("canvas").wait_for(state="visible", timeout=20000)
    s_card = qc.locator("[data-qc-path='synth_4d.nii']")
    s_card.locator("canvas").wait_for(state="visible", timeout=20000)
    # Remove the large dummy fixture so OPFS tests stay fast
    page.evaluate("() => window.__neurodesk.remove('unsupported_int64.nii.gz')")

    non_empty_pixels = lab.evaluate(
        """() => {
          const check = (sel) => {
            const c = document.querySelector(sel);
            if (!c) return 0;
            const ctx = c.getContext('2d');
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            let bright = 0;
            for (let i = 0; i < d.length; i += 4) {
              if (d[i] > 20 || d[i+1] > 20 || d[i+2] > 20) bright++;
            }
            return bright;
          };
          return {
            zero: check("[data-qc-path='zero_slope.nii'] canvas"),
            synth: check("[data-qc-path='synth_4d.nii'] canvas"),
          };
        }"""
    )
    assert non_empty_pixels["zero"] > 50 and non_empty_pixels["synth"] > 50, (
        f"Expected non-blank rendered QC mosaic canvases, got {non_empty_pixels}"
    )

    # Rate zero_slope.nii as Pass with tab/backslash note and export qc_ratings.tsv
    z_card.locator("button:has-text('Pass')").click()
    z_card.locator("input[placeholder^='QC note']").fill("clean\tbrain\\ok")
    qc.locator("button:has-text('Export qc_ratings.tsv')").click()
    page.wait_for_timeout(400)
    tsv_text = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('qc_ratings.tsv'))"
    )
    assert "zero_slope.nii\t" in tsv_text and "\tpass\t" in tsv_text and "clean\\tbrain\\\\ok" in tsv_text, (
        f"Unexpected escaped qc_ratings.tsv content: {tsv_text!r}"
    )

    # Mutate a single voxel inside zero_slope.nii (EXACT SAME byte length & immediate write),
    # click Scan NIfTI, and verify fingerprint-based stale detection catches it!
    mutated_zero = bytearray(make_zero_slope_nifti())
    struct.pack_into("<f", mutated_zero, 352, 9.0)  # change voxel (0,0,0) from 2.0 to 9.0
    write_workspace_bytes(page, "zero_slope.nii", bytes(mutated_zero))
    qc.locator("button:has-text('Scan NIfTI')").click()
    qc.locator("[data-qc-path='zero_slope.nii']:has-text('(stale)')").wait_for(state="visible", timeout=15000)
    # Editing note while stale must NOT clear the stale warning!
    z_card.locator("input[placeholder^='QC note']").fill("edited-while-stale")
    assert "(stale)" in z_card.inner_text().lower(), f"Editing note must not clear stale QC badge: {z_card.inner_text()!r}"
    # Restore clean zero_slope.nii
    write_workspace_bytes(page, "zero_slope.nii", make_zero_slope_nifti())
    print("  ✓ QC Slice Mosaic Gallery (RAS rendering, >256KiB gzip error recovery, TSV escape, fingerprint stale detection) passed")

    # 3. Native Browser EEG Viewer: EDF+ TAL, BDF 24-bit signed extrema + Status, BrainVision MUX & VEC + CAR
    write_workspace_bytes(page, "smoke_edf_plus.edf", make_synthetic_edf_plus())
    write_workspace_bytes(page, "smoke_bdf_24bit.bdf", make_synthetic_bdf_24bit())
    bv_mux_vhdr, bv_mux_eeg, bv_mux_vmrk = make_synthetic_bv_mux()
    write_workspace_text(page, "smoke_bv_mux.vhdr", bv_mux_vhdr)
    write_workspace_bytes(page, "smoke_bv_mux.eeg", bv_mux_eeg)
    write_workspace_text(page, "smoke_bv_mux.vmrk", bv_mux_vmrk)
    bv_vec_vhdr, bv_vec_eeg = make_synthetic_bv_vec()
    write_workspace_text(page, "smoke_bv_vec.vhdr", bv_vec_vhdr)
    write_workspace_bytes(page, "smoke_bv_vec.eeg", bv_vec_eeg)

    ensure_filebrowser_open(lab)
    lab.locator("[title='Refresh File List'], [data-command='filebrowser:refresh']").first.click()
    page.wait_for_timeout(400)

    def open_eeg_and_read_state(filename: str) -> tuple[object, dict]:
        item = lab.locator(f".jp-DirListing-item:has-text('{filename}')").first
        item.wait_for(state="visible", timeout=15000)
        item.dblclick()
        viewer = lab.locator(".nd-eeg-viewer[data-eeg-state]:visible").first
        viewer.wait_for(state="visible", timeout=15000)
        state = json.loads(viewer.get_attribute("data-eeg-state") or "{}")
        return viewer, state

    # 3a. EDF+ with TAL annotation at 0.500s and spike (+80 uV, -40 uV)
    v_edf, st_edf = open_eeg_and_read_state("smoke_edf_plus.edf")
    assert st_edf["format"] == "EDF+", f"Expected EDF+, got {st_edf}"
    assert st_edf["channelCount"] == 1, f"EDF Annotations channel must not be plotted as signal: {st_edf}"
    assert_close(st_edf["durationSec"], 2.0, 1e-3, "EDF+ duration")
    assert any(m["label"] == "StimA" and abs(m["onsetSec"] - 0.5) < 1e-3 for m in st_edf["markers"]), (
        f"Missing EDF+ TAL annotation StimA @ 0.5s: {st_edf['markers']}"
    )
    # Turn off Demean to verify exact raw spike amplitude (+80 uV, -40 uV)
    v_edf.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_edf_raw = json.loads(v_edf.get_attribute("data-eeg-state") or "{}")
    assert_close(st_edf_raw["stats"][0]["max"], 80.0, 0.2, "EDF+ Fp1 raw max")
    assert_close(st_edf_raw["stats"][0]["min"], -40.0, 0.2, "EDF+ Fp1 raw min")

    # 3b. BDF 24-bit signed extrema (-100 uV, +100 uV) + Status trigger @ 0.25s
    v_bdf, st_bdf = open_eeg_and_read_state("smoke_bdf_24bit.bdf")
    assert st_bdf["format"] == "BDF", f"Expected BDF, got {st_bdf}"
    assert st_bdf["channelCount"] == 2, f"BDF Status channel must be parsed as triggers, not plotted: {st_bdf}"
    assert any(m["label"] == "S5" and abs(m["onsetSec"] - 0.25) < 0.02 for m in st_bdf["markers"]), (
        f"Missing BDF Status S5 @ 0.25s: {st_bdf['markers']}"
    )
    s7_markers = [m for m in st_bdf["markers"] if m["label"] == "S7"]
    assert len(s7_markers) == 1, f"BDF trigger held across record boundary must emit exactly 1 S7 marker, got {s7_markers}"
    v_bdf.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_bdf_raw = json.loads(v_bdf.get_attribute("data-eeg-state") or "{}")
    assert_close(st_bdf_raw["stats"][0]["min"], -100.0, 0.1, "BDF 24-bit -8388608 min")
    assert_close(st_bdf_raw["stats"][0]["max"], 100.0, 0.1, "BDF 24-bit +8388607 max")

    # 3c. BrainVision MULTIPLEXED INT_16 + 1-based marker at sample 1 -> 0.0s + CAR cancellation
    v_mux, st_mux = open_eeg_and_read_state("smoke_bv_mux.vhdr")
    assert st_mux["format"] == "BrainVision", f"Expected BrainVision, got {st_mux}"
    assert st_mux["channelCount"] == 3, f"Expected 3 BV MUX channels: {st_mux}"
    assert any(abs(m["onsetSec"] - 0.0) < 1e-6 for m in st_mux["markers"]), (
        f"BrainVision 1-based marker at sample 1 must map to onsetSec=0.0: {st_mux['markers']}"
    )
    assert any(abs(m["onsetSec"] - 0.5) < 1e-4 for m in st_mux["markers"]), (
        f"BrainVision marker at sample 51 @ 100 Hz must map to onsetSec=0.5: {st_mux['markers']}"
    )
    # Disable Demean and switch to CAR: alternating ±100 uV common-mode cancels completely!
    v_mux.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    v_mux.locator("select[aria-label='Montage']").select_option("car")
    page.wait_for_timeout(250)
    st_mux_car = json.loads(v_mux.get_attribute("data-eeg-state") or "{}")
    assert st_mux_car["carPoolSize"] == 3, f"Expected 3-channel CAR pool: {st_mux_car}"
    assert_close(st_mux_car["stats"][0]["min"], 20.0, 0.1, "BV CAR Fz min")
    assert_close(st_mux_car["stats"][0]["max"], 20.0, 0.1, "BV CAR Fz max")
    assert_close(st_mux_car["stats"][1]["max"], 0.0, 0.1, "BV CAR Cz max")
    assert_close(st_mux_car["stats"][2]["min"], -20.0, 0.1, "BV CAR Pz min")

    # 3d. BrainVision VECTORIZED IEEE_FLOAT_32
    v_vec, st_vec = open_eeg_and_read_state("smoke_bv_vec.vhdr")
    v_vec.locator("label:has-text('Demean') input[type='checkbox']").uncheck()
    page.wait_for_timeout(200)
    st_vec_raw = json.loads(v_vec.get_attribute("data-eeg-state") or "{}")
    assert st_vec_raw["channelCount"] == 2, f"Expected 2 BV VEC channels: {st_vec_raw}"
    assert_close(st_vec_raw["stats"][0]["min"], 0.0, 0.1, "BV VEC O1 min")
    assert_close(st_vec_raw["stats"][0]["max"], 49.0, 0.1, "BV VEC O1 max")
    assert_close(st_vec_raw["stats"][1]["min"], -98.0, 0.1, "BV VEC O2 min")
    assert_close(st_vec_raw["stats"][1]["max"], 0.0, 0.1, "BV VEC O2 max")

    print("  ✓ Native EEG Viewer (EDF+ TAL, BDF 24-bit/Status, BrainVision MUX/VEC, 1-based markers, CAR) passed")


def test_05_pipeline_qc_and_eeg(smoke: SmokeSession) -> None:
    ensure_workspace_bytes(smoke.page, "zero_slope.nii", make_zero_slope_nifti)
    ensure_workspace_bytes(smoke.page, "synth_4d.nii", make_synthetic_4d_nifti)
    _run_pipeline_qc_and_eeg(smoke.page, smoke.lab, skip_vm=smoke.skip_vm)


def _run_opfs_and_cvmfs_budget(
    page: Page,
    lab: Frame,
    base_url: str,
    on_console: object,
    page_errors: list[str],
    skip_vm: bool,
) -> None:
    print("[6/6] Testing CVMFS budget UI, OPFS reload persistence, two-tab writer lock, and cross-view handoff…")

    # 1. CVMFS Cache Budget selector & "Prune now" in JupyterLite Storage sidebar
    if not lab.locator(".nd-tools-panel").first.is_visible():
        lab.locator("[title='Neurodesk Tools & Modules']").first.click()
    storage_details = lab.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
    storage_details.locator("summary").click()
    budget_select = storage_details.locator("#nd-cvmfs-budget")
    budget_select.wait_for(state="visible", timeout=10000)

    budget_select.select_option("1g")
    page.wait_for_timeout(200)
    st_1g = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_1g["cvmfsBudgetPreset"] == "1g", f"Expected budget preset 1g, got {st_1g}"
    assert st_1g["cvmfsBudgetBytes"] == 1024 ** 3, f"Expected 1 GiB budget, got {st_1g}"

    budget_select.select_option("unlimited")
    page.wait_for_timeout(200)
    st_unlim = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_unlim["cvmfsBudgetPreset"] == "unlimited", f"Expected unlimited preset, got {st_unlim}"
    assert st_unlim.get("cvmfsBudgetBytes") is None, f"Expected undefined budget bytes for unlimited, got {st_unlim}"

    budget_select.select_option("auto")
    page.wait_for_timeout(200)
    storage_details.locator("button:has-text('Prune now')").click()
    page.wait_for_timeout(300)
    panel_txt = storage_details.inner_text()
    assert ("Pruned " in panel_txt) or ("already within budget" in panel_txt), (
        f"Expected prune confirmation in storage panel: {panel_txt!r}"
    )

    # 1b. Container source policy toggle (`cvmfs` <-> `auto`) & Clear Archive Ranges
    source_select = storage_details.locator("#nd-container-source")
    source_select.wait_for(state="visible", timeout=10000)
    assert source_select.input_value() == "cvmfs", f"Expected default container source 'cvmfs', got {source_select.input_value()!r}"
    source_select.select_option("auto")
    page.wait_for_timeout(200)
    st_auto = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_auto["containerSource"] == "auto", f"Expected containerSource='auto', got {st_auto}"
    source_select.select_option("cvmfs")
    page.wait_for_timeout(200)
    st_cvmfs = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert st_cvmfs["containerSource"] == "cvmfs", f"Expected containerSource='cvmfs', got {st_cvmfs}"
    storage_details.locator("button:has-text('Clear Archive Ranges')").click()
    page.wait_for_timeout(200)

    # 2. OPFS reload persistence (including user file literally named `.neurodesk-symlinks.json`)
    write_workspace_text(page, "opfs_roundtrip/note.txt", "hello-from-jupyter")
    write_workspace_text(page, ".neurodesk-symlinks.json", "user-owned-manifest")
    st_enabled = page.evaluate("() => window.__neurodesk.setPersistData(true)")
    assert st_enabled["opfsState"] == "writing" and st_enabled["persistEnabled"] is True, (
        f"Expected OPFS writing state after enable: {st_enabled}"
    )
    # Refresh Storage panel and confirm read-only banner stays truly hidden in writer mode!
    storage_details.locator("button:has-text('Refresh')").click()
    page.wait_for_timeout(200)
    assert storage_details.locator("[data-testid='opfs-readonly-banner']").is_visible() is False, (
        "Read-only lock banner must NOT be visible in writer mode"
    )
    write_workspace_text(page, "opfs_roundtrip/after_enable.txt", "incremental-write")
    # Wave A.5: plain deletion must stay incremental (must NOT flip active.txt to another slot),
    # while rapid rm + recreate inside the debounce window must NOT resurrect orphaned files!
    write_workspace_text(page, "plain_delete_me.txt", "temp-to-remove")
    page.evaluate("() => window.__neurodesk.flushPersistData()")
    ptr_before_rm = page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const c = await root.getDirectoryHandle('neurodesk-opfs');
          return (await (await (await c.getFileHandle('active.txt')).getFile()).text()).trim();
        }"""
    )
    page.evaluate("async () => { await window.__neurodesk.remove('plain_delete_me.txt'); await window.__neurodesk.flushPersistData(); }")
    ptr_after_rm = page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const c = await root.getDirectoryHandle('neurodesk-opfs');
          return (await (await (await c.getFileHandle('active.txt')).getFile()).text()).trim();
        }"""
    )
    assert ptr_before_rm == ptr_after_rm, (
        f"Plain OPFS remove() must stay incremental without flipping slot ({ptr_before_rm!r} -> {ptr_after_rm!r})"
    )

    write_workspace_text(page, "orphan_dir/stale_a.txt", "should-be-deleted-a")
    write_workspace_text(page, "orphan_dir/stale_b.txt", "should-be-deleted-b")
    page.evaluate("() => window.__neurodesk.flushPersistData()")
    page.evaluate(
        """async () => {
          await window.__neurodesk.remove('orphan_dir');
          await window.__neurodesk.mkdir('orphan_dir');
          await window.__neurodesk.write('orphan_dir/fresh_only.txt', new TextEncoder().encode('survived'));
        }"""
    )
    if not skip_vm:
        link_ok = page.evaluate(
            """async () => {
              const build = await window.__neurodesk.resolveBuild('fsl');
              const k = await window.__neurodesk.startKernel(build, '');
              try {
                const st = await k.execute(
                  "import os; os.symlink('note.txt', '/data/opfs_roundtrip/link_to_note.txt')",
                  () => {},
                );
                return st === 'ok';
              } finally {
                k.shutdown();
              }
            }"""
        )
        assert link_ok is True, "Failed to create test symlink in /data/opfs_roundtrip"
    page.evaluate("() => window.__neurodesk.flushPersistData()")

    # Reload jupyter.html and verify files, symlinks, and user `.neurodesk-symlinks.json` survive cleanly
    page.reload(wait_until="domcontentloaded", timeout=60000)
    lab = wait_for_jupyter_frame(page, timeout_s=60.0)
    reloaded = page.evaluate(
        """async (checkLink) => {
          const dec = new TextDecoder();
          const info = await window.__neurodesk.storageInfo();
          const note = dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt'));
          const inc = dec.decode(await window.__neurodesk.read('opfs_roundtrip/after_enable.txt'));
          const userMeta = dec.decode(await window.__neurodesk.read('.neurodesk-symlinks.json'));
          const freshOnly = dec.decode(await window.__neurodesk.read('orphan_dir/fresh_only.txt'));
          const orphanEntries = (await window.__neurodesk.list('orphan_dir')).map(e => e.name);
          let linkStat = null;
          if (checkLink) {
            linkStat = await window.__neurodesk.stat('opfs_roundtrip/link_to_note.txt');
          }
          return { info, note, inc, userMeta, freshOnly, orphanEntries, linkStat };
        }""",
        not skip_vm,
    )
    assert reloaded["info"]["opfsState"] == "writing", f"Expected writing state after reload: {reloaded['info']}"
    assert reloaded["note"] == "hello-from-jupyter", f"Reload lost note.txt: {reloaded}"
    assert reloaded["inc"] == "incremental-write", f"Reload lost incremental file: {reloaded}"
    assert reloaded["userMeta"] == "user-owned-manifest", f"v2 OPFS collided with user .neurodesk-symlinks.json: {reloaded}"
    assert reloaded["freshOnly"] == "survived", f"Recreated file lost after rm+recreate: {reloaded}"
    assert reloaded["orphanEntries"] == ["fresh_only.txt"], (
        f"Rapid rm+recreate resurrected orphan OPFS files: {reloaded['orphanEntries']}"
    )
    if not skip_vm:
        assert reloaded["linkStat"] and reloaded["linkStat"].get("symlink") is True, (
            f"Reload lost symlink in OPFS v2 meta.json: {reloaded['linkStat']}"
        )

    # 3. Two-tab single-writer lock + read-only banner + read-only tab cannot clobber writer
    page2 = page.context.new_page()
    try:
        page2.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        lab2 = wait_for_jupyter_frame(page2, timeout_s=60.0)
        tab2 = page2.evaluate(
            """async () => {
              const dec = new TextDecoder();
              const info = await window.__neurodesk.storageInfo();
              const note = dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt'));
              const noteEl = document.querySelector('#workspace-note')?.textContent || '';
              await window.__neurodesk.write('tab2_should_not_persist.txt', new TextEncoder().encode('readonly'));
              return { info, note, noteEl };
            }"""
        )
        assert tab2["info"]["opfsState"] == "readonly", f"Expected second tab to be readonly: {tab2['info']}"
        assert "not saving in this tab" in tab2["noteEl"].lower(), f"Expected read-only header note: {tab2['noteEl']!r}"
        assert tab2["note"] == "hello-from-jupyter", f"Second tab failed to restore read-only snapshot: {tab2}"

        # Confirm the read-only banner IS visible in Tab 2's Storage sidebar.
        lab2.locator("[title='Neurodesk Tools & Modules']").first.click()
        st2_details = lab2.locator(".nd-tools-panel details:has(summary:has-text('Storage & CVMFS Cache'))").first
        st2_details.locator("summary").click()
        st2_details.locator("[data-testid='opfs-readonly-banner']").wait_for(state="visible", timeout=10000)

        # Writer Tab 1 updates note.txt and disables persistence (releasing lock).
        write_workspace_text(page, "opfs_roundtrip/note.txt", "updated-by-writer")
        page.evaluate("() => window.__neurodesk.flushPersistData()")
        page.evaluate("() => window.__neurodesk.setPersistData(false)")

        # Read-only Tab 2 MUST refuse to enable persistence (requiring reload) so it cannot clobber Tab 1!
        ro_err = page2.evaluate(
            """async () => {
              try {
                await window.__neurodesk.setPersistData(true);
                return '';
              } catch (e) {
                return String(e?.message || e);
              }
            }"""
        )
        assert "reload" in ro_err.lower(), f"Expected read-only enable refusal asking to reload, got: {ro_err!r}"
    finally:
        close_page_safely(page2)

    # 3b. Stale revision guard: Tab 1 is disabled at rev R1; fresh Tab 3 writes rev R2; Tab 1 re-enable MUST refuse!
    page3 = page.context.new_page()
    try:
        page3.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page3, timeout_s=60.0)
        page3.evaluate("() => window.__neurodesk.setPersistData(true)")
        write_workspace_text(page3, "opfs_roundtrip/tab3_newer.txt", "written-by-tab3")
        page3.evaluate("() => window.__neurodesk.flushPersistData()")
        page3.evaluate("() => window.__neurodesk.setPersistData(false)")
    finally:
        close_page_safely(page3)

    stale_err = page.evaluate(
        """async () => {
          try {
            await window.__neurodesk.setPersistData(true);
            return '';
          } catch (e) {
            return String(e?.message || e);
          }
        }"""
    )
    assert stale_err and ("newer changes" in stale_err.lower() or "reload" in stale_err.lower()), (
        f"Expected stale-revision enable refusal, got: {stale_err!r}"
    )

    # 3c. Verify Tab 3's write survived stale Tab 1's refused enable, then test stale-clear guard:
    #     Tab 1 (still disabled with prior _loadedRevision) MUST refuse if another tab clears OPFS!
    page4 = page.context.new_page()
    try:
        page4.goto(base_url, wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page4, timeout_s=60.0)
        page4.evaluate("() => window.__neurodesk.setPersistData(true)")
        tab3_survived = page4.evaluate(
            """async () => {
              const dec = new TextDecoder();
              return {
                note: dec.decode(await window.__neurodesk.read('opfs_roundtrip/note.txt')),
                tab3: dec.decode(await window.__neurodesk.read('opfs_roundtrip/tab3_newer.txt')),
              };
            }"""
        )
        assert tab3_survived["note"] == "updated-by-writer", f"Writer edit lost: {tab3_survived}"
        assert tab3_survived["tab3"] == "written-by-tab3", f"Tab 3 newer edit lost: {tab3_survived}"
        page4.evaluate("() => window.__neurodesk.clearOpfsData()")
    finally:
        close_page_safely(page4)

    cleared_err = page.evaluate(
        """async () => {
          try {
            await window.__neurodesk.setPersistData(true);
            return '';
          } catch (e) {
            return String(e?.message || e);
          }
        }"""
    )
    assert "cleared" in cleared_err.lower() and "reload" in cleared_err.lower(), (
        f"Expected stale-clear enable refusal, got: {cleared_err!r}"
    )
    # Verify Tab 1 did NOT recreate OPFS data!
    still_empty = page.evaluate("() => window.__neurodesk.storageInfo()")
    assert still_empty["opfsFiles"] == 0, f"Stale tab recreated cleared OPFS data: {still_empty}"

    # Reload Tab 1 cleanly and re-seed persisted state for the cross-view handoff test.
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    write_workspace_text(page, "opfs_roundtrip/note.txt", "updated-by-writer")
    page.evaluate("() => window.__neurodesk.setPersistData(true)")

    # 4. Cross-view handoff via View Switcher: jupyter.html -> containers.html (flushing dirty file automatically!)
    write_workspace_text(page, "handoff_j2c.txt", "from-jupyter-to-containers")
    if skip_vm:
        # Defer Linux VM / CVMFS boot in Containers so --skip-vm stays 100% hermetic.
        page.evaluate("() => sessionStorage.setItem('neurodesk.noboot', '1')")
    page.locator("details.view-switcher summary").click()
    page.locator("details.view-switcher .view-links a:has-text('Containers')").click()
    page.wait_for_url("**/containers.html*", timeout=30000)

    # Containers explorer should render persisted files restored BEFORE refresh()/start()
    page.locator("#tree .row:has-text('handoff_j2c.txt')").wait_for(state="visible", timeout=30000)
    page.locator("#tree .row:has-text('opfs_roundtrip')").wait_for(state="visible", timeout=30000)
    containers_state = page.evaluate(
        """() => ({
          checked: document.querySelector('#persist-data')?.checked,
          noteHidden: document.querySelector('#persist-note')?.hidden,
          hasTab2File: document.querySelector('#tree')?.textContent?.includes('tab2_should_not_persist.txt') || false,
        })"""
    )
    assert containers_state["checked"] is True, f"Expected Containers #persist-data checked: {containers_state}"
    assert containers_state["noteHidden"] is True, f"Expected Containers to acquire writer lock (no readonly note): {containers_state}"
    assert containers_state["hasTab2File"] is False, f"Read-only Tab 2 leaked a file into OPFS: {containers_state}"

    # Wave A.5: verify Containers header Storage popover renders stats, budget, source, and Prune action!
    page.locator("#storage-menu summary").click()
    page.locator("#storage-summary:has-text('CVMFS')").wait_for(state="visible", timeout=15000)
    c_storage_txt = page.locator("#storage-summary").inner_text()
    assert "OPFS" in c_storage_txt and "CVMFS" in c_storage_txt, f"Unexpected Containers storage stats: {c_storage_txt!r}"
    assert page.locator("#cvmfs-budget").is_visible(), "Expected #cvmfs-budget in Containers Storage popover"
    assert page.locator("#container-source").is_visible(), "Expected #container-source in Containers Storage popover"
    page.locator("#storage-prune").click()
    page.wait_for_timeout(300)
    page.locator("#storage-menu summary").click()

    # Switch back to JupyterLite via Containers' View Switcher
    page.locator("details.view-switcher summary").click()
    page.locator("details.view-switcher .view-links a:has-text('JupyterLite')").click()
    page.wait_for_url("**/jupyter.html*", timeout=30000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    back_text = page.evaluate(
        "async () => new TextDecoder().decode(await window.__neurodesk.read('handoff_j2c.txt'))"
    )
    assert back_text == "from-jupyter-to-containers", f"Cross-view return lost handoff_j2c.txt: {back_text!r}"

    # 5. Legacy v1 migration fixture with BOTH user `files/` directory AND user `meta.json` file + legacy pref key
    page.evaluate(
        """async () => {
          await window.__neurodesk.clearOpfsData();
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: true });
          const writeTxt = async (dir, name, txt) => {
            const fh = await dir.getFileHandle(name, { create: true });
            const w = await fh.createWritable();
            await w.write(txt);
            await w.close();
          };
          await writeTxt(container, 'active.txt', 'slot-a');
          const slotA = await container.getDirectoryHandle('slot-a', { create: true });
          const userFiles = await slotA.getDirectoryHandle('files', { create: true });
          await writeTxt(userFiles, 'inside.txt', 'from-legacy-files-dir');
          await writeTxt(slotA, 'meta.json', '{"userOwned":true}');
          await writeTxt(slotA, 'top.txt', 'from-legacy-root');
          await writeTxt(slotA, '.neurodesk-symlinks.json', JSON.stringify({ legacy_link: 'top.txt' }));
          localStorage.removeItem('neurodesk.persistData');
          localStorage.setItem('neurodesk.jupyter.persistData', '1');
        }"""
    )
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    migrated = page.evaluate(
        """async () => {
          const dec = new TextDecoder();
          const info = await window.__neurodesk.storageInfo();
          const inside = dec.decode(await window.__neurodesk.read('files/inside.txt'));
          const userMeta = dec.decode(await window.__neurodesk.read('meta.json'));
          const top = dec.decode(await window.__neurodesk.read('top.txt'));
          const linkStat = await window.__neurodesk.stat('legacy_link');
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: false });
          const activePtr = (await (await (await container.getFileHandle('active.txt')).getFile()).text()).trim();
          return {
            info,
            inside,
            userMeta,
            top,
            linkStat,
            activePtr,
            newPref: localStorage.getItem('neurodesk.persistData'),
            legacyPref: localStorage.getItem('neurodesk.jupyter.persistData'),
          };
        }"""
    )
    assert migrated["info"]["opfsState"] == "writing", f"Legacy v1 migration failed to enter writing: {migrated['info']}"
    assert migrated["inside"] == "from-legacy-files-dir", f"Legacy files/ dir corrupted: {migrated}"
    assert migrated["userMeta"] == '{"userOwned":true}', f"Legacy user meta.json corrupted: {migrated}"
    assert migrated["top"] == "from-legacy-root", f"Legacy top-level file lost: {migrated}"
    assert migrated["linkStat"].get("symlink") is True, f"Legacy symlink lost: {migrated}"
    assert migrated["activePtr"].startswith("v2:"), f"Expected migrated v2 pointer in active.txt, got {migrated['activePtr']!r}"
    assert migrated["newPref"] == "1" and migrated["legacyPref"] is None, f"Legacy pref migration failed: {migrated}"

    # 6. Corrupt active.txt must enter error state, pause writes, and preserve user preference!
    page.evaluate(
        """async () => {
          const root = await navigator.storage.getDirectory();
          const container = await root.getDirectoryHandle('neurodesk-opfs', { create: false });
          const fh = await container.getFileHandle('active.txt', { create: true });
          const w = await fh.createWritable();
          await w.write('corrupt-slot-value');
          await w.close();
        }"""
    )
    page.reload(wait_until="domcontentloaded", timeout=60000)
    wait_for_jupyter_frame(page, timeout_s=60.0)
    corrupt_state = page.evaluate(
        """async () => ({
          info: await window.__neurodesk.storageInfo(),
          pref: localStorage.getItem('neurodesk.persistData'),
        })"""
    )
    assert corrupt_state["info"]["opfsState"] == "error", f"Corrupt active.txt did not enter error state: {corrupt_state}"
    assert corrupt_state["info"]["persistEnabled"] is False, f"Corrupt active.txt must pause writes: {corrupt_state}"
    assert corrupt_state["pref"] == "1", f"Corrupt error must NOT wipe user preference: {corrupt_state}"

    page.evaluate("() => window.__neurodesk.clearOpfsData()")
    print("  ✓ CVMFS cache budget UI, OPFS reload/v1-migration/corrupt-pointer/stale-rev/two-tab-lock/cross-view handoff passed")


def test_06_opfs_and_cvmfs_budget(smoke: SmokeSession) -> None:
    _run_opfs_and_cvmfs_budget(smoke.page, smoke.lab, smoke.url, smoke.on_console, smoke.page_errors, skip_vm=smoke.skip_vm)
    smoke.refresh_lab()
