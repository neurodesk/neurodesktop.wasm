"""Phase 15: Wave AC (Zero-egress Browser-Local LLM provider + Tutorial 12 in Jupyternaut,
containers.html instant first-paint + .neurodesk-session.zip export/import with conflict preview,
Full Desktop /data storage breakdown + OPFS Reload & Take Lock handoff, and NiiVue surface/tract
controls + .niivue.json persistence)."""

from __future__ import annotations

import json
import struct
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

from .harness import (
    SmokeSession,
    close_context_safely,
    wait_for_jupyter_frame,
    wait_for_niivue_frames,
    wire_aux_context,
    write_workspace_bytes,
    write_workspace_text,
)


def _make_minimal_obj() -> str:
    return (
        "# Minimal cortical triangle mesh for Wave AC E2E\n"
        "v 0.0 0.0 0.0\n"
        "v 10.0 0.0 0.0\n"
        "v 0.0 10.0 0.0\n"
        "v 0.0 0.0 10.0\n"
        "f 1 2 3\n"
        "f 1 2 4\n"
        "f 1 3 4\n"
        "f 2 3 4\n"
    )


def _make_minimal_trk_bytes() -> bytes:
    """Builds a minimal valid TrackVis (.trk) binary file with 1 3-point streamline."""
    hdr = bytearray(1000)
    hdr[0:6] = b"TRACK\x00"
    struct.pack_into("<3h", hdr, 6, 32, 32, 32)  # dim
    struct.pack_into("<3f", hdr, 12, 1.0, 1.0, 1.0)  # voxel_size
    struct.pack_into("<3f", hdr, 24, 0.0, 0.0, 0.0)  # origin
    struct.pack_into("<h", hdr, 36, 0)  # n_scalars
    struct.pack_into("<h", hdr, 238, 0)  # n_properties
    # vox_to_ras identity 4x4 at offset 440
    struct.pack_into(
        "<16f",
        hdr,
        440,
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    )
    hdr[948:952] = b"RAS\x00"
    struct.pack_into("<i", hdr, 988, 1)  # n_count = 1 streamline
    struct.pack_into("<i", hdr, 992, 2)  # version = 2
    struct.pack_into("<i", hdr, 996, 1000)  # hdr_size = 1000

    pts = struct.pack(
        "<i9f",
        3,
        0.0, 0.0, 0.0,
        5.0, 5.0, 5.0,
        10.0, 10.0, 10.0,
    )
    return bytes(hdr) + pts


def test_40_wave_ac_all_tracks(smoke: SmokeSession, tmp_path: Path) -> None:
    print(
        "[40/40] Testing Wave AC (Browser-Local Zero-Egress LLM + Tutorial 12, "
        "containers.html .neurodesk-session.zip, Desktop /data parity + OPFS handoff, "
        "and NiiVue surface/tract controls)...",
        flush=True,
    )
    parts = urlsplit(smoke.url)
    base_url = f"{parts.scheme}://{parts.netloc}"

    # ------------------------------------------------------------------
    # Track 1: Zero-Egress Browser-Local LLM Provider + Tutorial 12
    # ------------------------------------------------------------------
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # Verify Tutorial 12 is registered (12 total) and installs cleanly into /data/tutorials/
        tuts = page.evaluate("() => window.__neurodesk.tutorials()")
        assert len(tuts) == 12, f"Expected 12 tutorials, got {len(tuts)}"
        assert any(t["id"] == "ai-assisted-neuroimaging" for t in tuts), f"Tutorial 12 missing: {tuts}"
        installed_path = page.evaluate("() => window.__neurodesk.installTutorial('ai-assisted-neuroimaging')")
        assert installed_path == "tutorials/12_ai_assisted_neuroimaging.ipynb", f"Unexpected path: {installed_path}"

        # Track external requests during local LLM chat to prove zero egress
        external_urls: list[str] = []
        page.on(
            "request",
            lambda req: external_urls.append(req.url)
            if req.url.startswith(("http://", "https://")) and not req.url.startswith(base_url)
            else None,
        )

        # Open Jupyternaut chat, configure the built-in Browser-Local provider (no API key!)
        chat_card = lab.locator('.jp-LauncherCard[title*="chat" i], .jp-LauncherCard:has-text("Chat")').first
        chat_card.wait_for(state="visible", timeout=30000)
        chat_card.click()

        lab.get_by_role("button", name="Open AI Settings").first.click()
        add_provider_btn = lab.get_by_role("button", name="Add Provider").first
        add_provider_btn.wait_for(state="visible", timeout=15000)
        add_provider_btn.click()

        dialog = lab.locator('[role="dialog"]').first
        dialog.wait_for(state="visible", timeout=10000)
        dialog.locator('[role="combobox"]').first.click()
        local_opt = lab.get_by_role("option", name="Neurodesk Local (WebGPU/WASM — Zero Egress)")
        local_opt.wait_for(state="visible", timeout=10000)
        local_opt.click()

        # Verify no API key field is required/shown
        assert dialog.get_by_placeholder("Enter your API key...").count() == 0, (
            "Browser-Local provider should hide API key input (apiKeyRequirement: 'none')"
        )
        dialog.get_by_placeholder("e.g., My Anthropic Config, Work Provider").fill("Browser Local Qwen")
        dialog.get_by_role("button", name="Add").click()
        dialog.wait_for(state="hidden", timeout=10000)

        # Inject loopback deterministic generator on the JupyterLab iframe to exercise real IProviderRegistry -> doStream
        lab_frame = next(f for f in page.frames if "/jupyter/" in f.url)
        lab_frame.evaluate(
            """() => {
              window.__neurodeskLocalLlmGenerate = async (req) => {
                const reply = `LOCAL_ZERO_EGRESS_OK model=${req.modelId}`;
                req.onToken?.("LOCAL_ZERO_EGRESS_OK ");
                req.onToken?.(`model=${req.modelId}`);
                return { text: reply, device: "mock" };
              };
            }"""
        )

        lab.locator('.lm-TabBar-tab:has-text(".chat")').first.click()
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.wait_for(state="visible", timeout=10000)
        chat_input.click()
        chat_input.fill("Verify zero-egress browser-local inference.")
        chat_input.press("Enter")

        lab.get_by_text("LOCAL_ZERO_EGRESS_OK model=onnx-community/Qwen2.5-0.5B-Instruct").first.wait_for(
            state="visible", timeout=25000
        )
        assert external_urls == [], f"Expected zero external egress requests, saw: {external_urls}"
        print("  ✓ Track 1: Zero-egress Browser-Local LLM provider + Tutorial 12 verified", flush=True)

        # ------------------------------------------------------------------
        # Track 4B: NiiVue Surface (.obj) + Tractography (.trk) controls & .niivue.json persistence
        # ------------------------------------------------------------------
        write_workspace_text(page, "surf_demo.obj", _make_minimal_obj())
        write_workspace_bytes(page, "tract_demo.trk", _make_minimal_trk_bytes())

        # Refresh file browser and double-click surf_demo.obj to open in NiiVue
        lab.locator('[data-command="filebrowser:refresh"], button[title*="Refresh"]').first.click()
        surf_row = lab.locator('.jp-DirListing-item[title*="surf_demo.obj"]').first
        surf_row.wait_for(state="visible", timeout=15000)
        surf_row.dblclick()

        nv_frames = wait_for_niivue_frames(page, expected_count=1, timeout_s=25.0)
        surf_frame = nv_frames[-1]
        surf_frame.locator('[data-testid="nv-mesh-bar"]').wait_for(state="visible", timeout=10000)
        assert not surf_frame.locator('[data-testid="nv-tract-controls"]').is_visible()

        surf_frame.locator('[data-testid="nv-mesh-shader"]').select_option("Toon")
        surf_frame.locator('[data-testid="nv-mesh-opacity"]').evaluate(
            """(el) => {
              el.value = "0.65";
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }"""
        )
        surf_frame.get_by_role("button", name="Save Scene").click()
        page.wait_for_function(
            """async () => {
              try {
                const raw = new TextDecoder().decode(await window.__neurodesk.read("surf_demo.niivue.json"));
                const bm = JSON.parse(raw);
                return bm.meshes?.[0]?.shader === "Toon" && Math.abs((bm.meshes?.[0]?.opacity ?? 0) - 0.65) < 0.01;
              } catch { return false; }
            }""",
            timeout=10000,
        )

        # Open tractogram (.trk) in NiiVue -> verify tract controls appear & persist in bookmark
        tract_row = lab.locator('.jp-DirListing-item[title*="tract_demo.trk"]').first
        tract_row.wait_for(state="visible", timeout=15000)
        tract_row.dblclick()

        nv_frames2 = wait_for_niivue_frames(page, expected_count=2, timeout_s=25.0)
        tract_frame = next(
            f for f in nv_frames2 if f.locator('[data-testid="nv-tract-controls"]').is_visible()
        )
        tract_frame.locator('[data-testid="nv-fiber-color"]').select_option("Local")
        tract_frame.locator('[data-testid="nv-fiber-radius"]').evaluate(
            """(el) => {
              el.value = "0.8";
              el.dispatchEvent(new Event("input", { bubbles: true }));
            }"""
        )
        tract_frame.get_by_role("button", name="Save Scene").click()
        page.wait_for_function(
            """async () => {
              try {
                const raw = new TextDecoder().decode(await window.__neurodesk.read("tract_demo.niivue.json"));
                const bm = JSON.parse(raw);
                return bm.meshes?.[0]?.fiberColor === "Local" && Math.abs((bm.meshes?.[0]?.fiberRadius ?? 0) - 0.8) < 0.01;
              } catch { return false; }
            }""",
            timeout=10000,
        )
        # Restore saved scene bookmarks via loadSceneBookmark and verify both surface & tract controls round-trip
        tract_frame.evaluate("async () => window.ndViewer.loadSceneBookmark('surf_demo.niivue.json')")
        tract_frame.wait_for_function(
            """() => {
              const sh = document.querySelector('[data-testid="nv-mesh-shader"]');
              const op = document.querySelector('[data-testid="nv-mesh-opacity"]');
              const tc = document.querySelector('[data-testid="nv-tract-controls"]');
              return sh?.value === "Toon" && Math.abs(Number(op?.value ?? 0) - 0.65) < 0.02 && tc?.hidden === true;
            }""",
            timeout=15000,
        )
        tract_frame.evaluate("async () => window.ndViewer.loadSceneBookmark('tract_demo.niivue.json')")
        tract_frame.wait_for_function(
            """() => {
              const fc = document.querySelector('[data-testid="nv-fiber-color"]');
              const fr = document.querySelector('[data-testid="nv-fiber-radius"]');
              const tc = document.querySelector('[data-testid="nv-tract-controls"]');
              return tc?.hidden === false && fc?.value === "Local" && Math.abs(Number(fr?.value ?? 0) - 0.8) < 0.02;
            }""",
            timeout=15000,
        )
        print("  ✓ Track 4B: NiiVue surface shader/opacity + tract fiber controls & .niivue.json save/restore verified", flush=True)
    finally:
        close_context_safely(ctx_jup)

    # ------------------------------------------------------------------
    # Track 2 & Track 4A/4B: containers.html first-paint, Session Bundle ZIP,
    # and NiiVue Surface/Mesh + Tractography controls & bookmark persistence
    # ------------------------------------------------------------------
    ctx_cnt = wire_aux_context(smoke)
    try:
        page = ctx_cnt.new_page()
        page.goto(f"{base_url}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded")
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        assert page.locator("header .view-switcher").is_visible()

        # Seed reproducible artifacts for Session Bundle export/import
        nb_payload = json.dumps(
            {
                "nbformat": 4,
                "nbformat_minor": 5,
                "metadata": {"neurodesk": {"build": "fsl_arm64_6.0.7_20250101"}},
                "cells": [],
            }
        )
        pipe_payload = json.dumps(
            {
                "schemaVersion": 1,
                "name": "wave_ac_pipe",
                "steps": [{"stepId": "s1", "descriptorId": "niimath", "values": {}, "bindings": {}}],
            }
        )
        bm_payload = json.dumps({"schemaVersion": 1, "volumes": [{"path": "mni152.nii.gz"}]})
        qc_payload = "subject\tstatus\nsub-01\tpass\n"

        page.evaluate(
            """async ([nb, pipe, bm, qc]) => {
              const api = window.__neurodeskContainersE2E;
              await api.writeWorkspaceFile("wave_ac.ipynb", nb);
              await api.writeWorkspaceFile("wave_ac.neurodesk-pipeline.json", pipe);
              await api.writeWorkspaceFile("wave_ac.niivue.json", bm);
              await api.writeWorkspaceFile("qc_ratings.tsv", qc);
            }""",
            [nb_payload, pipe_payload, bm_payload, qc_payload],
        )

        # Export .neurodesk-session.zip from Storage popover
        page.locator("#storage-menu summary").click()
        with page.expect_download(timeout=15000) as dl_info:
            page.locator("#storage-export-session").click()
        dl = dl_info.value
        assert dl.suggested_filename.endswith(".neurodesk-session.zip"), dl.suggested_filename
        bundle_path = tmp_path / dl.suggested_filename
        dl.save_as(str(bundle_path))

        with zipfile.ZipFile(bundle_path, "r") as zf:
            names = set(zf.namelist())
            assert "neurodesk-session.json" in names
            assert {"wave_ac.ipynb", "wave_ac.neurodesk-pipeline.json", "wave_ac.niivue.json", "qc_ratings.tsv"} <= names
            manifest = json.loads(zf.read("neurodesk-session.json").decode("utf-8"))
            assert manifest["schemaVersion"] == 1
            assert any(p["container"] == "fsl_arm64_6.0.7_20250101" for p in manifest["pinnedContainers"])

        # Modify one file and delete another:
        # 1) First click Cancel on conflict dialog -> verify zero writes (modified file intact, deleted file stays absent)
        page.evaluate(
            """async () => {
              const api = window.__neurodeskContainersE2E;
              await api.writeWorkspaceFile("wave_ac.ipynb", '{"modified":true}');
              await api.removeWorkspacePath("qc_ratings.tsv");
            }"""
        )
        page.locator("#storage-import-session-input").set_input_files(str(bundle_path))
        ask_dialog = page.locator("dialog.ask[open]").first
        ask_dialog.wait_for(state="visible", timeout=10000)
        assert "conflict" in (ask_dialog.text_content() or "").lower()
        ask_dialog.get_by_role("button", name="Cancel").click()
        ask_dialog.wait_for(state="hidden", timeout=10000)
        after_cancel = page.evaluate(
            """async () => {
              const api = window.__neurodeskContainersE2E;
              const nb = await api.readWorkspaceText("wave_ac.ipynb");
              let qcExists = true;
              try { await api.readWorkspaceText("qc_ratings.tsv"); } catch { qcExists = false; }
              return { nb, qcExists };
            }"""
        )
        assert after_cancel["nb"] == '{"modified":true}', f"Cancel mutated notebook: {after_cancel}"
        assert after_cancel["qcExists"] is False, f"Cancel unexpectedly wrote non-conflicting file: {after_cancel}"

        # 2) Re-import and choose Overwrite & Import -> verify full restore
        page.locator("#storage-import-session-input").set_input_files(str(bundle_path))
        ask_dialog = page.locator("dialog.ask[open]").first
        ask_dialog.wait_for(state="visible", timeout=10000)
        ask_dialog.get_by_role("button", name="Overwrite & Import").click()
        ask_dialog.wait_for(state="hidden", timeout=10000)

        page.wait_for_function(
            """async () => {
              const api = window.__neurodeskContainersE2E;
              try {
                const raw = await api.readWorkspaceText("wave_ac.ipynb");
                const qc = await api.readWorkspaceText("qc_ratings.tsv");
                return raw.includes("fsl_arm64_6.0.7_20250101") && qc.includes("sub-01");
              } catch { return false; }
            }""",
            timeout=10000,
        )
        page.locator("#storage-menu summary").click()
        print("  ✓ Track 2 & 4A: containers.html instant shell + .neurodesk-session.zip round-trip verified", flush=True)
    finally:
        close_context_safely(ctx_cnt)

    # ------------------------------------------------------------------
    # Track 3: Full Desktop (index.html) /data Storage Parity + OPFS Lock Handoff
    # ------------------------------------------------------------------
    ctx_desk = wire_aux_context(smoke, viewport={"width": 1280, "height": 800})
    try:
        tab1 = ctx_desk.new_page()
        tab1.goto(f"{base_url}/index.html?noboot=1&e2e=1", wait_until="domcontentloaded")
        tab1.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)

        # Open Session popover, enable OPFS persistence, write file, and delete via /data Space Breakdown
        tab1.locator("#diagnostics > summary").click()
        tab1.evaluate("() => window.__neurodeskDesktopE2E.waitOpfsReady()")
        persist_cb = tab1.locator("#persist-data")
        if not persist_cb.is_checked():
            persist_cb.check()
            tab1.wait_for_function(
                "() => (document.querySelector('#persist-status')?.textContent || '').includes('Saving /data')",
                timeout=15000,
            )

        tab1.evaluate("() => window.__neurodeskDesktopE2E.writeDataFile('desktop_parity.txt', 'hello desktop opfs')")
        tab1.locator("#desktop-data-storage > summary").click()
        del_btn = tab1.locator('[data-testid="desktop-usage-delete-desktop_parity.txt"]')
        del_btn.wait_for(state="visible", timeout=10000)
        del_btn.click()
        confirm_dlg = tab1.locator("dialog.ask[open]").first
        confirm_dlg.wait_for(state="visible", timeout=10000)
        confirm_dlg.get_by_role("button", name="Delete").click()
        confirm_dlg.wait_for(state="hidden", timeout=10000)
        tab1.wait_for_function(
            "async () => !(await window.__neurodeskDesktopE2E.listDataFiles()).includes('desktop_parity.txt')",
            timeout=10000,
        )

        # Verify OPFS live lock handoff: open Tab 2 while Tab 1 holds the write lock -> close Tab 1 -> Tab 2 reveals #persist-reload
        tab2 = ctx_desk.new_page()
        tab2.goto(f"{base_url}/index.html?noboot=1&e2e=1", wait_until="domcontentloaded")
        tab2.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)
        tab2.locator("#diagnostics > summary").click()
        tab2.wait_for_function(
            "() => (document.querySelector('#persist-status')?.textContent || '').toLowerCase().includes('read-only')",
            timeout=15000,
        )
        assert not tab2.locator("#persist-reload").is_visible()

        tab1.close()
        tab2.locator("#persist-reload").wait_for(state="visible", timeout=15000)
        # Click Reload & Take Lock -> verify Tab 2 reloads and actually acquires the OPFS write lock!
        with tab2.expect_navigation(wait_until="domcontentloaded", timeout=20000):
            tab2.locator("#persist-reload").click()
        tab2.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)
        tab2.locator("#diagnostics > summary").click()
        tab2.evaluate("() => window.__neurodeskDesktopE2E.waitOpfsReady()")
        tab2.wait_for_function(
            "() => (document.querySelector('#persist-status')?.textContent || '').includes('Saving /data')",
            timeout=15000,
        )
        print("  ✓ Track 3: Full Desktop /data Space Breakdown delete + OPFS Reload & Take Lock handoff verified", flush=True)
    finally:
        close_context_safely(ctx_desk)
