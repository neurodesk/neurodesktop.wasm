"""Phase 16: Wave AD (Local AI v2 browser-local tool calling + status badge,
NiiVue Registration QC Wipe/Checkerboard/Blink + 3D Clip-Plane bookmark persistence +
Zero-VM Browser Brain Mask fast path, 4-view Session Bundle & Offline Readiness parity,
and vscode.html instant first-paint shell)."""

from __future__ import annotations

import gzip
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
)


def _make_synthetic_brain_nifti_gz() -> bytes:
    """Builds a compact 20x20x20 float32 NIfTI-1 phantom with a brain sphere + dark ventricle cavity."""
    nx, ny, nz = 20, 20, 20
    hdr = bytearray(348)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 16)  # DT_FLOAT32
    struct.pack_into("<h", hdr, 72, 32)  # bitpix
    struct.pack_into("<8f", hdr, 76, 1.0, 2.0, 2.0, 2.0, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<f", hdr, 108, 352.0)  # vox_offset
    struct.pack_into("<f", hdr, 112, 1.0)  # scl_slope
    struct.pack_into("<f", hdr, 116, 0.0)  # scl_inter
    hdr[123] = 2  # mm
    struct.pack_into("<h", hdr, 252, 1)  # qform_code
    struct.pack_into("<h", hdr, 254, 1)  # sform_code
    struct.pack_into("<4f", hdr, 280, 2.0, 0.0, 0.0, -20.0)
    struct.pack_into("<4f", hdr, 296, 0.0, 2.0, 0.0, -20.0)
    struct.pack_into("<4f", hdr, 312, 0.0, 0.0, 2.0, -20.0)
    hdr[344:348] = b"n+1\x00"

    voxels = bytearray()
    for z in range(nz):
        for y in range(ny):
            for x in range(nx):
                dx, dy, dz = x - 10, y - 10, z - 10
                r2 = dx * dx + dy * dy + dz * dz
                if r2 <= 36:
                    val = 5.0 if r2 <= 4 else 120.0
                elif (x, y, z) == (1, 1, 1):
                    val = 150.0
                else:
                    val = 0.0
                voxels.extend(struct.pack("<f", val))
    return gzip.compress(bytes(hdr) + b"\x00\x00\x00\x00" + bytes(voxels))


def test_41_wave_ad_all_tracks(smoke: SmokeSession, tmp_path: Path) -> None:
    print(
        "[41/41] Testing Wave AD (Local AI v2 tool calling + progress badge, "
        "NiiVue RegQC/ClipPlane/Zero-VM Brain Mask, Offline Readiness & 4-view parity)...",
        flush=True,
    )
    parts = urlsplit(smoke.url)
    base_url = f"{parts.scheme}://{parts.netloc}"

    # ------------------------------------------------------------------
    # Track 1 + Track 3: JupyterLite Local AI v2 Tool Calling & NiiVue RegQC + Brain Mask
    # ------------------------------------------------------------------
    ctx_jup = wire_aux_context(smoke)
    try:
        page = ctx_jup.new_page()
        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # Seed a synthetic 3D brain NIfTI into /data
        phantom_gz = _make_synthetic_brain_nifti_gz()
        write_workspace_bytes(page, "t1w_demo.nii.gz", phantom_gz)

        external_urls: list[str] = []
        page.on(
            "request",
            lambda req: external_urls.append(req.url)
            if req.url.startswith(("http://", "https://")) and not req.url.startswith(base_url)
            else None,
        )

        # Configure Browser-Local provider in Jupyternaut and verify multi-turn tool calling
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
        dialog.get_by_placeholder("e.g., My Anthropic Config, Work Provider").fill("Local Qwen Tools")
        dialog.get_by_role("button", name="Add").click()
        dialog.wait_for(state="hidden", timeout=10000)

        lab_frame = next(f for f in page.frames if "/jupyter/" in f.url)
        lab_frame.evaluate(
            """() => {
              let turn = 0;
              window.__neurodeskLocalLlmGenerate = async (req) => {
                turn += 1;
                const toolReply = req.messages.find((m) => m.content.includes("<tool_response>"));
                if (!toolReply) {
                  const call = 'Inspecting workspace...\\n<tool_call>{"name": "neurodesk_workspace_summary", "arguments": {"maxDepth": 3}}</tool_call>';
                  req.onToken?.("Inspecting workspace...\\n");
                  req.onToken?.('<tool_call>{"name": "neurodesk_workspace_summary", "arguments": {"maxDepth": 3}}</tool_call>');
                  return { text: call, device: "mock" };
                }
                const hasT1w = toolReply.content.includes("t1w_demo.nii.gz");
                const finalMsg = `LOCAL_TOOL_CALL_VERIFIED hasT1w=${hasT1w} turns=${turn}`;
                req.onToken?.(finalMsg);
                return { text: finalMsg, device: "mock" };
              };
            }"""
        )

        lab.locator('.lm-TabBar-tab:has-text(".chat")').first.click()
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.wait_for(state="visible", timeout=10000)
        chat_input.click()
        chat_input.fill("Summarize my workspace files using your Neurodesk tools.")
        chat_input.press("Enter")

        lab.get_by_text("LOCAL_TOOL_CALL_VERIFIED hasT1w=true").first.wait_for(state="visible", timeout=30000)
        badge = lab.locator('[data-testid="nd-local-ai-status"]').first
        badge.wait_for(state="visible", timeout=10000)
        assert badge.get_attribute("data-phase") == "ready"
        assert external_urls == [], f"Expected zero external egress requests, saw: {external_urls}"
        print("  ✓ Track 1: Browser-Local LLM v2 multi-turn tool calling + status badge verified", flush=True)

        # Track 3: Open t1w_demo.nii.gz in NiiVue -> run Zero-VM Brain Mask -> test RegQC + Clip-Plane bookmark
        lab.locator('[data-command="filebrowser:refresh"], button[title*="Refresh"]').first.click()
        t1_row = lab.locator('.jp-DirListing-item[title*="t1w_demo.nii.gz"]').first
        t1_row.wait_for(state="visible", timeout=15000)
        t1_row.dblclick()

        nv_frame = wait_for_niivue_frames(page, expected_count=1, timeout_s=30.0)[-1]
        nv_frame.locator('[data-testid="nv-regqc-bar"]').wait_for(state="visible", timeout=20000)
        mask_btn = nv_frame.locator('[data-testid="nv-brain-mask"]')
        mask_btn.wait_for(state="visible", timeout=10000)
        mask_btn.click()

        # Brain mask writes *_brainmask.nii.gz and overlays it -> compare controls appear!
        compare_group = nv_frame.locator('[data-testid="nv-regqc-compare"]')
        compare_group.wait_for(state="visible", timeout=20000)
        mode_select = nv_frame.locator('[data-testid="nv-regqc-mode"]')
        mode_select.select_option("wipe")
        nv_frame.locator('[data-testid="nv-regqc-wipe"]').wait_for(state="visible", timeout=5000)
        mode_select.select_option("checkerboard")
        nv_frame.locator('[data-testid="nv-regqc-tiles"]').wait_for(state="visible", timeout=5000)
        mode_select.select_option("blink")
        mode_select.select_option("blend")

        # Toggle 3D clip-plane ON and save scene bookmark -> verify clipPlane persisted
        clip_btn = nv_frame.locator('[data-testid="nv-clip-toggle"]')
        clip_btn.click()
        assert clip_btn.get_attribute("aria-pressed") == "true"
        nv_frame.locator('[data-testid="nv-clip-controls"]').wait_for(state="visible", timeout=5000)
        nv_frame.get_by_role("button", name="Save Scene").click()

        # Verify both *_brainmask.nii.gz (in derivatives/) and t1w_demo.niivue.json with clipPlane exist in /data
        page.wait_for_function(
            """async () => {
              const root = await window.__neurodesk.list("");
              const deriv = await window.__neurodesk.list("derivatives").catch(() => []);
              const hasMask = [...root, ...deriv].some((e) => e.path.endsWith("_brainmask.nii.gz"));
              const hasBm = root.some((e) => e.path.endsWith(".niivue.json"));
              return hasMask && hasBm;
            }""",
            timeout=15000,
        )
        bm_text = page.evaluate(
            """async () => {
              const entries = await window.__neurodesk.list("");
              const bm = entries.find((e) => e.path.endsWith(".niivue.json"));
              const bytes = await window.__neurodesk.read(bm.path);
              return new TextDecoder().decode(bytes);
            }"""
        )
        bm_data = json.loads(bm_text)
        assert isinstance(bm_data.get("clipPlane"), list) and len(bm_data["clipPlane"]) == 3, (
            f"Expected clipPlane in saved bookmark: {bm_data}"
        )
        print("  ✓ Track 3: NiiVue Zero-VM Brain Mask + RegQC (Wipe/Checkerboard/Blink) + Clip-Plane bookmark verified", flush=True)

        # Track 4 (JupyterLite bridge): verify offlineReadiness() and prepareOfflineWorkspace()
        offline_before = page.evaluate("() => window.__neurodesk.offlineReadiness()")
        assert len(offline_before["checks"]) == 5
        prepared = page.evaluate("() => window.__neurodesk.prepareOfflineWorkspace()")
        assert prepared["report"]["tutorialsInstalled"] == 12
        print("  ✓ Track 4 (Jupyter): Offline readiness + 12 tutorials prepared", flush=True)
    finally:
        close_context_safely(ctx_jup)

    # ------------------------------------------------------------------
    # Track 4 (Containers): Storage popover Offline Readiness + Prepare
    # ------------------------------------------------------------------
    ctx_cnt = wire_aux_context(smoke)
    try:
        cpage = ctx_cnt.new_page()
        cpage.goto(f"{base_url}/containers.html?noboot=1", wait_until="domcontentloaded")
        cpage.locator("#storage-menu > summary").wait_for(state="visible", timeout=20000)
        cpage.locator("#storage-menu > summary").click()
        cpage.locator('[data-testid="storage-offline-tutorials"]').wait_for(state="visible", timeout=15000)
        cpage.locator("#storage-prepare-offline").click()
        cpage.wait_for_function(
            """() => {
              const el = document.querySelector("#storage-offline-status");
              return el && el.textContent && el.textContent.includes("12/12 tutorials");
            }""",
            timeout=20000,
        )
        print("  ✓ Track 4 (Containers): Offline readiness UI & one-click prepare verified", flush=True)
    finally:
        close_context_safely(ctx_cnt)

    # ------------------------------------------------------------------
    # Track 2 + Track 4 (Full Desktop): Session Bundle + Offline Readiness
    # ------------------------------------------------------------------
    ctx_desk = wire_aux_context(smoke, viewport={"width": 1280, "height": 800})
    try:
        dpage = ctx_desk.new_page()
        dpage.goto(f"{base_url}/index.html?noboot=1&e2e=1", wait_until="domcontentloaded")
        dpage.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)
        dpage.locator("#diagnostics > summary").wait_for(state="visible", timeout=20000)
        dpage.locator("#diagnostics > summary").click()
        dpage.evaluate("() => window.__neurodeskDesktopE2E.waitOpfsReady()")
        dpage.locator("#desktop-data-storage > summary").click()
        dpage.locator("#desktop-offline-readiness").click()
        dpage.locator('[data-testid="desktop-offline-tutorials"]').wait_for(state="visible", timeout=15000)
        dpage.locator("#desktop-prepare-offline").click()
        dpage.wait_for_function(
            """() => {
              const el = document.querySelector("#desktop-usage-note");
              return el && el.textContent && el.textContent.includes("Offline workshop prepared");
            }""",
            timeout=20000,
        )
        # Export a session bundle from Full Desktop and inspect ZIP manifest + tutorial entries
        with dpage.expect_download(timeout=20000) as dl_info:
            dpage.locator("#desktop-export-session").click()
        dl_path = tmp_path / dl_info.value.suggested_filename
        dl_info.value.save_as(str(dl_path))
        assert dl_path.name.endswith(".neurodesk-session.zip")
        with zipfile.ZipFile(dl_path, "r") as zf:
            names = set(zf.namelist())
            assert "neurodesk-session.json" in names
            manifest = json.loads(zf.read("neurodesk-session.json").decode("utf-8"))
            assert manifest["sourceView"] == "desktop"
            assert len(manifest["files"]) >= 12
        # Re-import into Full Desktop -> conflict dialog appears -> Cancel keeps workspace intact
        dpage.locator("#desktop-import-session-input").set_input_files(str(dl_path))
        ask_dialog = dpage.locator("dialog.ask[open]").first
        ask_dialog.wait_for(state="visible", timeout=10000)
        assert "conflict" in (ask_dialog.text_content() or "").lower()
        ask_dialog.get_by_role("button", name="Cancel").click()
        ask_dialog.wait_for(state="hidden", timeout=10000)
        print("  ✓ Track 2 & 4 (Full Desktop): Session bundle ZIP verified + conflict cancel + Offline readiness verified", flush=True)
    finally:
        close_context_safely(ctx_desk)

    # ------------------------------------------------------------------
    # Track 2 (VS Code): Instant first-paint shell boots cleanly to workbench
    # ------------------------------------------------------------------
    ctx_vsc = wire_aux_context(smoke)
    try:
        vpage = ctx_vsc.new_page()
        vpage.goto(f"{base_url}/vscode.html?noboot=1", wait_until="domcontentloaded")
        vpage.locator(".monaco-workbench").first.wait_for(state="visible", timeout=45000)
        assert vpage.locator("#boot-splash").count() == 0, "Expected #boot-splash removed after workbench boot"
        print("  ✓ Track 2 (VS Code): Instant first-paint shell -> workbench boot verified", flush=True)
    finally:
        close_context_safely(ctx_vsc)
