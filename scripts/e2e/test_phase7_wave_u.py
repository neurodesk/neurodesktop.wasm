"""Phase 7: Wave U (Containers Display tab + IndexedDB remembered local folder mounts)."""

from __future__ import annotations

from .harness import (
    SmokeSession,
    close_context_safely,
    ensure_tools_panel_open,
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


def test_22_wave_u_remembered_local_folders(smoke: SmokeSession) -> None:
    """Verify IndexedDB remembered local folders across reloads in jupyter.html AND
    containers.html?noboot=1: zero background prompts on reload, one-click Reconnect
    (always Read-Only), and Forget removes IDB record without touching host files."""
    print("[22/22] Testing Wave U Remembered Local Folders (IDB handle persistence + Reconnect + Forget)…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        # Install a real browser OPFS FileSystemDirectoryHandle (structured-cloneable into real IndexedDB!)
        # with controlled queryPermission / requestPermission tracking via FileSystemDirectoryHandle.prototype.
        ctx.add_init_script(
            """
            (() => {
              const STATE_KEY = '__waveU_perm_mode';
              const REQ_COUNT_KEY = '__waveU_req_count';
              const getPermMode = () => sessionStorage.getItem(STATE_KEY) || 'granted';
              const incReq = () => {
                const n = Number(sessionStorage.getItem(REQ_COUNT_KEY) || '0') + 1;
                sessionStorage.setItem(REQ_COUNT_KEY, String(n));
              };

              const proto = window.FileSystemDirectoryHandle && window.FileSystemDirectoryHandle.prototype;
              if (proto) {
                const origQuery = proto.queryPermission;
                const origReq = proto.requestPermission;
                proto.queryPermission = async function (desc) {
                  if (this.name === 'wave-u-remembered-bids') {
                    if (desc && desc.mode === 'readwrite') return 'prompt';
                    return getPermMode();
                  }
                  return origQuery ? origQuery.call(this, desc) : 'granted';
                };
                proto.requestPermission = async function (desc) {
                  if (this.name === 'wave-u-remembered-bids') {
                    incReq();
                    sessionStorage.setItem(STATE_KEY, 'granted');
                    return 'granted';
                  }
                  return origReq ? origReq.call(this, desc) : 'granted';
                };
              }

              window.showDirectoryPicker = async () => {
                const opfsRoot = await navigator.storage.getDirectory();
                const dir = await opfsRoot.getDirectoryHandle('wave-u-remembered-bids', { create: true });
                const fh = await dir.getFileHandle('sentinel.txt', { create: true });
                const ws = await fh.createWritable();
                await ws.write('HOST_FILE_SURVIVES_FORGET');
                await ws.close();
                return dir;
              };
            })();
            """
        )

        # 1. Mount folder in jupyter.html so its handle is persisted in IndexedDB.
        page = ctx.new_page()
        page.goto(smoke.url, wait_until="domcontentloaded", timeout=60000)
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        ensure_tools_panel_open(lab)

        section = lab.locator("[data-testid='nd-local-mounts-section']").first
        section.wait_for(state="visible", timeout=15000)
        if not section.evaluate("el => el.open"):
            section.locator("summary").click()

        lab.locator("[data-testid='nd-local-mount-ro']").click()
        lab.locator("[data-testid='nd-local-mount-card-wave-u-remembered-bids']").first.wait_for(
            state="visible", timeout=15000
        )

        # 2. Simulate browser reload where permission resets to 'prompt' (no background requestPermission allowed!).
        page.evaluate(
            """() => {
              sessionStorage.setItem('__waveU_perm_mode', 'prompt');
              sessionStorage.setItem('__waveU_req_count', '0');
            }"""
        )
        page.reload(wait_until="domcontentloaded", timeout=60000)
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        ensure_tools_panel_open(lab)

        req_after_reload = page.evaluate("() => Number(sessionStorage.getItem('__waveU_req_count') || '0')")
        assert req_after_reload == 0, f"Background restore must NOT prompt; got {req_after_reload} requestPermission call(s)"

        section = lab.locator("[data-testid='nd-local-mounts-section']").first
        section.wait_for(state="visible", timeout=15000)
        if not section.evaluate("el => el.open"):
            section.locator("summary").click()

        rem_card = lab.locator("[data-testid='nd-remembered-folder-card-wave-u-remembered-bids']").first
        rem_card.wait_for(state="visible", timeout=15000)
        rem_badge = lab.locator("[data-testid='nd-remembered-folder-badge-wave-u-remembered-bids']").inner_text()
        assert rem_badge.strip() == "Needs Permission", f"Expected Needs Permission badge, got {rem_badge!r}"

        # 3. One-click Reconnect mounts read-only and reads sentinel file.
        lab.locator("[data-testid='nd-remembered-folder-reconnect-wave-u-remembered-bids']").click()
        lab.locator("[data-testid='nd-local-mount-card-wave-u-remembered-bids']").first.wait_for(
            state="visible", timeout=15000
        )
        reconnected = page.evaluate(
            """async () => {
              const b = window.__neurodesk;
              const text = new TextDecoder().decode(await b.read('wave-u-remembered-bids/sentinel.txt'));
              const ro = b.isReadOnly('wave-u-remembered-bids/sentinel.txt');
              return { text, ro };
            }"""
        )
        assert reconnected["text"] == "HOST_FILE_SURVIVES_FORGET", f"Unexpected content after reconnect: {reconnected}"
        assert reconnected["ro"] is True, "Reconnected folder must remain Read-Only by default"

        # 4. Open containers.html?noboot=1 (same origin, shared IndexedDB!) with perm='prompt'
        #    to verify cross-view remembered folder UI & Forget button.
        page.evaluate("() => sessionStorage.setItem('__waveU_perm_mode', 'prompt')")
        page.goto(f"{origin}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.locator("[data-testid='containers-remembered-folder-wave-u-remembered-bids']").wait_for(
            state="visible", timeout=20000
        )
        page.locator("[data-testid='containers-local-folder-forget-wave-u-remembered-bids']").click()
        page.locator("[data-testid='containers-remembered-folder-wave-u-remembered-bids']").wait_for(
            state="detached", timeout=10000
        )

        # Verify Forget NEVER deleted the host folder or sentinel file, then clean up test fixture.
        host_intact = page.evaluate(
            """async () => {
              const root = await navigator.storage.getDirectory();
              const dir = await root.getDirectoryHandle('wave-u-remembered-bids');
              const fh = await dir.getFileHandle('sentinel.txt');
              const txt = await (await fh.getFile()).text();
              await root.removeEntry('wave-u-remembered-bids', { recursive: true }).catch(() => {});
              return txt;
            }"""
        )
        assert host_intact == "HOST_FILE_SURVIVES_FORGET", f"Forget altered host file: {host_intact!r}"
        print("  ✓ IndexedDB remembered local folders (reload, 0 bg prompts, Reconnect RO, containers.html parity, Forget) verified")
    finally:
        close_context_safely(ctx)
