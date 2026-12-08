"""Phase 7: Wave U (Containers Display tab lazy loading, ?gui=0, non-colliding display file)."""

from __future__ import annotations

from .harness import SmokeSession, close_context_safely, install_hermetic_route


def _wire_aux_context(smoke: SmokeSession) -> object:
    ctx = smoke.browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.on("console", smoke.on_console)
    ctx.on("weberror", lambda err: smoke.page_errors.append(f"weberror: {err.error}"))
    if smoke.skip_vm:
        install_hermetic_route(ctx, smoke.url, smoke.blocked_external)
    return ctx


def test_21_wave_u_containers_display_smoke(smoke: SmokeSession) -> None:
    """Verify containers.html Display tab wiring: lazy chunks stay unloaded at boot,
    #show-display & #tool-apps exist, creating/opening a file named `display` works
    without colliding with the Display tab key, and ?gui=0 stays clean."""
    print("[21/21] Testing Wave U Containers Display tab smoke (lazy chunks + display file + ?gui=0)…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))

        page.goto(f"{origin}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.locator("#runtime").wait_for(state="visible", timeout=20000)
        page.wait_for_function(
            "() => (document.querySelector('#runtime')?.textContent || '').includes('VM boot deferred')",
            timeout=20000,
        )

        # Display controls exist in DOM and remain hidden before runtime boot.
        assert page.locator("#show-display").count() == 1, "Missing #show-display button"
        assert page.locator("#tool-apps").count() == 1, "Missing #tool-apps section"
        assert page.locator("#app-args").count() == 1, "Missing #app-args input"
        assert page.locator("#show-display").is_hidden(), "#show-display should stay hidden before runtime boot"

        # Lazy Display/XServer chunks must NOT be downloaded eagerly on initial containers.html load.
        eager_x = [u for u in requested_urls if any(k in u for k in ("display-tab", "xserver", "range-file", "neurodesktop"))]
        assert not eager_x, f"Unexpected eager Display/XServer network request(s): {eager_x}"

        # Create and open a file literally named `display` via the Explorer UI to verify
        # it opens cleanly in a tab without colliding with DISPLAY_TAB ("\0display").
        page.locator("#new-file").click()
        inline_input = page.locator("#tree input").first
        inline_input.wait_for(state="visible", timeout=10000)
        inline_input.fill("display")
        inline_input.press("Enter")
        display_tab = page.locator("#tab-bar .tab-label", has_text="display").first
        display_tab.wait_for(state="visible", timeout=15000)
        panel_path = page.locator("#tab-panels .panel-bar code").first.inner_text(timeout=10000)
        assert "/data/display" in panel_path, f"Expected /data/display tab panel, got: {panel_path!r}"

        # Verify ?gui=0 also loads cleanly with zero errors.
        page.goto(f"{origin}/containers.html?noboot=1&gui=0", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function(
            "() => (document.querySelector('#runtime')?.textContent || '').includes('VM boot deferred')",
            timeout=20000,
        )
        assert page.locator("#show-display").is_hidden(), "#show-display must remain hidden under ?gui=0"

        print("  ✓ containers.html Display controls, lazy chunk isolation, /data/display file tab, and ?gui=0 verified")
    finally:
        close_context_safely(ctx)
