"""Phase 8: Wave V (Lazy LocalMounts headroom, Containers Copy/Export parity, GUI Display v2)."""

from __future__ import annotations

from .harness import (
    SmokeSession,
    close_context_safely,
    install_hermetic_route,
    wait_for_jupyter_frame,
)


def _wire_aux_context(smoke: SmokeSession) -> object:
    ctx = smoke.browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.on("console", smoke.on_console)
    ctx.on("weberror", lambda err: smoke.page_errors.append(f"weberror: {err.error}"))
    if smoke.skip_vm:
        install_hermetic_route(ctx, smoke.url, smoke.blocked_external)
    return ctx


def test_23_wave_v_jupyter_lazy_mounts_and_display_overlay(smoke: SmokeSession) -> None:
    """Verify jupyter.html defers LocalMounts & Display/XServer chunks on a cold profile,
    and exercises the lazy parent-page X11 Display overlay (Fit/1:1, Paste, Stop/Restart, Close)."""
    print("[23/24] Testing Wave V jupyter.html lazy mounts + lazy Display overlay…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))

        page.goto(f"{origin}/jupyter.html?e2e=1", wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page, timeout_s=60)
        page.wait_for_function("() => Boolean(window.__neurodeskJupyterE2E)", timeout=20000)

        # On a cold profile with zero remembered handles, LocalMounts & Display chunks must stay unloaded.
        loaded_state = page.evaluate(
            "() => ({ mounts: window.__neurodeskJupyterE2E.localMountsLoaded(), display: window.__neurodeskJupyterE2E.displayHostLoaded() })"
        )
        assert loaded_state["mounts"] is False, f"Expected LocalMounts deferred on cold profile: {loaded_state}"
        assert loaded_state["display"] is False, f"Expected DisplayHost deferred on cold profile: {loaded_state}"
        eager_deferred = [
            u for u in requested_urls
            if "local-mounts-lazy-" not in u
            and "mount-handles-schema-" not in u
            and any(k in u for k in ("local-mounts-", "mount-handles-", "mount-transfer-", "display-overlay-", "display-host-", "display-tab-", "xserver-"))
        ]
        assert not eager_deferred, f"Unexpected eager deferred chunk requests on jupyter.html: {eager_deferred}"

        # Bridge reports displayAvailable() === true by default.
        assert page.evaluate("() => window.__neurodesk.displayAvailable()") is True

        # Open lazy parent-page Display overlay and exercise Display v2 controls.
        page.evaluate("() => window.__neurodeskJupyterE2E.openMockDisplay()")
        overlay = page.locator('[data-testid="jupyter-display-overlay"]')
        overlay.wait_for(state="visible", timeout=15000)
        assert page.evaluate("() => window.__neurodeskJupyterE2E.isDisplayOpen()") is True

        # Status bar shows DISPLAY=:0 and image MiB readout.
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"display-status\"]')?.textContent || '').includes('24 MiB')",
            timeout=10000,
        )

        # Toggle Fit -> 1:1 -> Fit.
        scale_btn = overlay.locator('[data-testid="display-scale-toggle"]')
        assert scale_btn.inner_text() == "Fit"
        scale_btn.click()
        assert scale_btn.inner_text() == "1:1"
        assert scale_btn.get_attribute("aria-pressed") == "true"
        scale_btn.click()
        assert scale_btn.inner_text() == "Fit"

        # Exercise Stop X11 -> idle -> Restart X11 -> running.
        overlay.locator('[data-testid="display-stop"]').click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"display-status\"]')?.textContent || '').includes('idle')",
            timeout=10000,
        )
        overlay.locator('[data-testid="display-restart"]').click()
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"display-status\"]')?.textContent || '').includes('DISPLAY=:0')",
            timeout=10000,
        )

        # Close overlay cleanly.
        overlay.locator('[data-testid="display-close"]').click()
        overlay.wait_for(state="hidden", timeout=10000)
        assert page.evaluate("() => window.__neurodeskJupyterE2E.isDisplayOpen()") is False

        # Verify ?gui=0 disables displayAvailable().
        page.goto(f"{origin}/jupyter.html?gui=0&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodesk)", timeout=20000)
        assert page.evaluate("() => window.__neurodesk.displayAvailable()") is False

        print("  ✓ jupyter.html lazy mounts, lazy Display overlay v2 controls, and ?gui=0 verified")
    finally:
        close_context_safely(ctx)


def test_24_wave_v_containers_transfer_parity_and_display_v2(smoke: SmokeSession) -> None:
    """Verify containers.html Copy-to-Workspace & Export-to-Folder local folder parity,
    Display Tab v2 controls (Fit/1:1, Paste dialog, Stop/Restart X11), and Explorer
    'Open in GUI App…' argv safety for paths with spaces & shell metacharacters."""
    print("[24/24] Testing Wave V containers.html transfer parity, Display v2 & Explorer GUI launch…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        page = ctx.new_page()
        page.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)

        # 1. Mount fake FSAA local folder and verify Copy to /data… & Export /data -> Folder… buttons.
        page.evaluate(
            """() => window.__neurodeskContainersE2E.mountFakeLocalFolder('study_a', {
              'sub-01/README.txt': 'hello from host study_a'
            })"""
        )
        copy_btn = page.locator('[data-testid="containers-local-folder-copy-study_a"]')
        export_btn = page.locator('[data-testid="containers-local-folder-export-study_a"]')
        copy_btn.wait_for(state="visible", timeout=10000)
        export_btn.wait_for(state="visible", timeout=10000)

        # Click Copy to /data… and confirm in-page ask() dialog.
        copy_btn.click()
        confirm_copy = page.locator("dialog.ask button.primary", has_text="Copy to /data")
        confirm_copy.wait_for(state="visible", timeout=10000)
        confirm_copy.click()
        page.wait_for_function(
            """async () => {
              try {
                const txt = await window.__neurodeskContainersE2E.readWorkspaceText('imported/study_a/sub-01/README.txt');
                return txt === 'hello from host study_a';
              } catch { return false; }
            }""",
            timeout=15000,
        )

        # Write workspace derivative output and export back to host folder via Export button.
        page.evaluate(
            """() => window.__neurodeskContainersE2E.writeWorkspaceFile(
              'derivatives/study_a/result.txt',
              'computed output v1'
            )"""
        )
        export_btn.click()
        prompt_ok = page.locator('[data-testid="containers-local-folder-prompt-ok"]')
        prompt_ok.wait_for(state="visible", timeout=10000)
        prompt_ok.click()
        confirm_export = page.locator("dialog.ask button.primary", has_text="Export to Disk")
        confirm_export.wait_for(state="visible", timeout=10000)
        confirm_export.click()
        page.wait_for_function(
            """() => window.__neurodeskContainersE2E.readFakeHostFile(
              'study_a',
              'neurodesk_exports/study_a/result.txt'
            ) === 'computed output v1'""",
            timeout=15000,
        )
        # Verify mount stayed Read-Only after explicit export!
        assert page.locator('[data-testid="containers-local-folder-badge-study_a"]').inner_text() == "Read-Only"

        # 2. Open mock Display Tab v2 and verify MiB readout, Fit/1:1, Paste, Stop & Restart X11.
        page.evaluate("() => window.__neurodeskContainersE2E.openMockDisplayTab()")
        panel = page.locator('[data-testid="display-panel"]')
        panel.wait_for(state="visible", timeout=15000)
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"display-status\"]')?.textContent || '').includes('42 MiB')",
            timeout=10000,
        )

        # Toggle Fit -> 1:1
        scale_btn = panel.locator('[data-testid="display-scale-toggle"]')
        scale_btn.click()
        assert scale_btn.inner_text() == "1:1"
        assert scale_btn.get_attribute("aria-pressed") == "true"

        # Paste dialog -> verify raw special-character text delivered to x.pasteText()
        panel.locator('[data-testid="display-paste"]').click()
        paste_input = page.locator('[data-testid="display-paste-input"]')
        paste_input.wait_for(state="visible", timeout=10000)
        paste_payload = "echo 'hi' $(id)"
        paste_input.fill(paste_payload)
        page.locator('[data-testid="display-paste-submit"]').click()
        page.wait_for_function(
            "() => (window.__neurodeskContainersE2E.getMockDisplayState()?.pastedTexts || []).length === 1",
            timeout=10000,
        )
        disp_state = page.evaluate("() => window.__neurodeskContainersE2E.getMockDisplayState()")
        assert disp_state["pastedTexts"] == [paste_payload]

        # Stop X11 & Restart X11
        panel.locator('[data-testid="display-stop"]').click()
        page.wait_for_function(
            "() => window.__neurodeskContainersE2E.getMockDisplayState()?.stopCount === 1",
            timeout=10000,
        )
        panel.locator('[data-testid="display-restart"]').click()
        page.wait_for_function(
            "() => window.__neurodeskContainersE2E.getMockDisplayState()?.restartCount === 1",
            timeout=10000,
        )

        # 3. Explorer "Open in GUI App…" passes `/data/<path>` as a single argv element without shell interpolation.
        page.evaluate(
            """async () => {
              window.__neurodeskContainersE2E.seedMockGuiApps([{ label: 'FSLeyes', exec: 'fsleyes' }]);
              await window.__neurodeskContainersE2E.writeWorkspaceFile("weird name;echo$.nii.gz", "fake-nifti");
            }"""
        )
        file_row = page.locator('#tree .row[data-path="weird name;echo$.nii.gz"]')
        file_row.wait_for(state="visible", timeout=10000)
        file_row.click(button="right")
        gui_menu_item = page.locator(".context-menu button", has_text="Open in GUI App")
        gui_menu_item.wait_for(state="visible", timeout=10000)
        gui_menu_item.click()
        page.wait_for_function("() => window.__neurodeskContainersE2E.getGuiLaunches().length === 1", timeout=10000)
        launches = page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches()")
        assert launches == [
            {"label": "FSLeyes", "exec": "fsleyes", "args": ["/data/weird name;echo$.nii.gz"]}
        ], f"Unexpected GUI launches: {launches}"

        print("  ✓ containers.html Copy/Export parity, Display Tab v2, and Explorer Open in GUI App verified")
    finally:
        close_context_safely(ctx)
