"""Phase 12: Wave Z (Desktop & VS Code instant first paint, two-tab OPFS lock handoff, and cross-tab local mount sync)."""

from __future__ import annotations

from .harness import (
    SmokeSession,
    close_context_safely,
    close_page_safely,
    wire_aux_context,
)


def test_34_wave_z_desktop_and_vscode_first_paint(smoke: SmokeSession) -> None:
    """Verify index.html and vscode.html paint their interactive shells BEFORE their
    deferred heavy chunks download, replay early Desktop clicks, and dismiss the VS Code
    boot splash once the workbench finishes mounting."""
    print("[34/36] Testing Wave Z Desktop & VS Code first-paint shells and early-click replay…")
    origin = smoke.url.rsplit("/", 1)[0]

    # Part A: Desktop index.html instant shell + early #apps-open click replay
    desk_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = desk_ctx.new_page()
        held_desktop_routes: list[object] = []

        def hold_desktop_boot(route: object) -> None:
            held_desktop_routes.append(route)

        page.route("**/assets/desktop-boot-*.js", hold_desktop_boot)
        page.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)

        # Wait until desktop-boot chunk request is paused in flight.
        page.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=15000)
        deadline_loops = 0
        while not held_desktop_routes and deadline_loops < 50:
            page.wait_for_timeout(50)
            deadline_loops += 1
        assert held_desktop_routes, "Expected index.html to request deferred desktop-boot-*.js"

        # Shell controls must already be visible before desktop-boot resolves.
        apps_btn = page.locator("#apps-open")
        apps_btn.wait_for(state="visible", timeout=10000)
        assert page.locator("#apps").evaluate("el => el.open") is False

        # Click #apps-open BEFORE desktop-boot resolves -> latches with aria-busy="true".
        apps_btn.click()
        assert apps_btn.get_attribute("aria-busy") == "true"

        # Release desktop-boot chunk -> early click replays and opens #apps dialog!
        for r in held_desktop_routes:
            r.continue_()
        held_desktop_routes.clear()

        page.wait_for_function("() => Boolean(document.querySelector('#apps')?.open)", timeout=20000)
        assert apps_btn.get_attribute("aria-busy") is None
        page.locator("#apps-close").click()
        page.wait_for_function("() => !document.querySelector('#apps')?.open", timeout=10000)
    finally:
        close_context_safely(desk_ctx)

    # Part B: VS Code vscode.html instant #boot-splash before workbench-main chunk loads
    vsc_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = vsc_ctx.new_page()
        held_vsc_routes: list[object] = []

        def hold_workbench(route: object) -> None:
            held_vsc_routes.append(route)

        page.route("**/assets/workbench-main-*.js", hold_workbench)
        page.goto(f"{origin}/vscode.html?noboot=1", wait_until="domcontentloaded", timeout=60000)

        # #boot-splash must be visible immediately while workbench-main-*.js is held.
        splash = page.locator("#boot-splash")
        splash.wait_for(state="visible", timeout=15000)
        status_text = (page.locator("#boot-splash-status").text_content() or "").strip()
        assert status_text, "Expected non-empty status text inside #boot-splash"

        deadline_loops = 0
        while not held_vsc_routes and deadline_loops < 80:
            page.wait_for_timeout(50)
            deadline_loops += 1
        assert held_vsc_routes, "Expected vscode.html to request deferred workbench-main-*.js"
        assert splash.is_visible(), "#boot-splash must remain visible while workbench-main is loading"

        # Release workbench-main -> workbench boots and dismisses #boot-splash.
        for r in held_vsc_routes:
            r.continue_()
        held_vsc_routes.clear()

        page.locator(".monaco-workbench").wait_for(state="visible", timeout=60000)
        page.wait_for_function(
            "() => !document.querySelector('#boot-splash') || document.querySelector('#boot-splash').hidden",
            timeout=20000,
        )
    finally:
        close_context_safely(vsc_ctx)


def test_35_wave_z_two_tab_opfs_lock_and_reload_takeover(smoke: SmokeSession) -> None:
    """Verify two real tabs in the same BrowserContext share OPFS single-writer Web Locks:
    Tab 2 opens read-only with Tab 1's persisted file, detects lock release when Tab 1 closes,
    and clicking Reload & Take Lock promotes Tab 2 to writer cleanly."""
    print("[35/36] Testing Wave Z two-tab OPFS writer lock & Reload & Take Lock takeover…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        # Tab 1: enable OPFS persistence and write a file.
        tab1 = ctx.new_page()
        tab1.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        tab1.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        tab1.wait_for_function("() => !document.querySelector('#persist-data').disabled", timeout=15000)

        persist1 = tab1.locator("#persist-data")
        if not persist1.is_checked():
            persist1.click()
        tab1.wait_for_function(
            "() => document.querySelector('#persist-data').checked && !document.querySelector('#persist-data').disabled",
            timeout=15000,
        )

        tab1.evaluate("() => window.__neurodeskContainersE2E.writeWorkspaceFile('lock-handoff.txt', 'from-tab-1')")
        tab1.locator('#tree .row[data-path="lock-handoff.txt"]').wait_for(state="visible", timeout=15000)
        # Allow debounced OPFS flush (120ms) to commit cleanly to OPFS before opening Tab 2.
        tab1.wait_for_timeout(600)

        # Tab 2: opens in same BrowserContext while Tab 1 holds the writer lock -> read-only!
        tab2 = ctx.new_page()
        tab2.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        tab2.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        tab2.locator('#tree .row[data-path="lock-handoff.txt"]').wait_for(state="visible", timeout=20000)

        note2 = tab2.locator("#persist-note")
        note2.wait_for(state="visible", timeout=15000)
        assert "read-only" in (note2.text_content() or "").lower()
        assert tab2.locator("#persist-reload").is_hidden()

        # Close Tab 1 -> releases Web Lock and posts BroadcastChannel writer-released hint.
        close_page_safely(tab1)

        # Tab 2 reveals #persist-reload ("Reload & Take Lock") without manual refresh.
        reload_btn = tab2.locator("#persist-reload")
        reload_btn.wait_for(state="visible", timeout=15000)

        # Click Reload & Take Lock -> Tab 2 reloads and becomes the active writer.
        with tab2.expect_navigation(wait_until="domcontentloaded", timeout=30000):
            reload_btn.click()
        tab2.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        tab2.wait_for_function(
            "() => document.querySelector('#persist-data').checked && !document.querySelector('#persist-data').disabled",
            timeout=20000,
        )
        assert tab2.locator("#persist-note").is_hidden()
        assert tab2.locator("#persist-reload").is_hidden()
        tab2.locator('#tree .row[data-path="lock-handoff.txt"]').wait_for(state="visible", timeout=15000)
    finally:
        close_context_safely(ctx)


def test_36_wave_z_two_tab_local_mount_broadcast_and_forget(smoke: SmokeSession) -> None:
    """Verify mounting a remembered folder in Tab 1 broadcasts over BroadcastChannel and
    lazily restores in Tab 2, and Forget removes it from Tab 1 and clears IndexedDB so
    reloading Tab 2 does not re-mount it (without yanking Tab 2's active session mount)."""
    print("[36/36] Testing Wave Z two-tab BroadcastChannel local-mount sync & Forget…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    # Return a real OPFS FileSystemDirectoryHandle from showDirectoryPicker so IndexedDB
    # stores a genuine structured-cloneable handle visible across both tabs in the context.
    ctx.add_init_script(
        """(() => {
          const proto = typeof FileSystemDirectoryHandle !== 'undefined' ? FileSystemDirectoryHandle.prototype : null;
          if (proto) {
            proto.queryPermission = async () => 'granted';
            proto.requestPermission = async () => 'granted';
          }
          window.showDirectoryPicker = async () => {
            const root = await navigator.storage.getDirectory();
            const hostParent = await root.getDirectoryHandle('__wave_z_fake_host__', { create: true });
            const study = await hostParent.getDirectoryHandle('study-sync', { create: true });
            const fh = await study.getFileHandle('notes.txt', { create: true });
            const w = await fh.createWritable();
            await w.write('shared-mount-payload');
            await w.close();
            return study;
          };
        })();"""
    )
    try:
        tab1 = ctx.new_page()
        tab2 = ctx.new_page()
        tab1.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        tab2.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        tab1.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        tab2.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)

        # Mount in Tab 1 -> appears in Tab 1 AND propagates via BroadcastChannel to Tab 2.
        tab1.locator("#mount").click()
        tab1.locator('#tree .row[data-path="study-sync"]').wait_for(state="visible", timeout=15000)
        tab1.locator("#local-folders", has_text="study-sync").wait_for(state="visible", timeout=15000)

        tab2.locator('#tree .row[data-path="study-sync"]').wait_for(state="visible", timeout=20000)
        tab2.locator("#local-folders", has_text="study-sync").wait_for(state="visible", timeout=15000)

        # Forget in Tab 1 -> removes from Tab 1 immediately and durably clears IndexedDB
        # so reloading Tab 2 does not re-mount it (without yanking Tab 2's active session mount).
        tab1.locator("#local-folders button", has_text="Forget").first.click()

        tab1.locator('#tree .row[data-path="study-sync"]').wait_for(state="detached", timeout=15000)
        tab1.locator("#local-folders").wait_for(state="hidden", timeout=15000)

        tab2.reload(wait_until="domcontentloaded", timeout=60000)
        tab2.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        tab2.wait_for_timeout(500)
        assert tab2.locator('#tree .row[data-path="study-sync"]').count() == 0
        assert tab2.locator("#local-folders").is_hidden()
    finally:
        close_context_safely(ctx)
