"""Phase 11: Wave Y (Full Desktop index.html UI E2E + Containers lazy boot & multi-app GUI picker)."""

from __future__ import annotations

import json

from .harness import (
    SmokeSession,
    close_context_safely,
    install_hermetic_route,
)


def _wire_aux_context(
    smoke: SmokeSession,
    *,
    viewport: dict[str, int] | None = None,
    device_scale_factor: float = 1.0,
    has_touch: bool = False,
    is_mobile: bool = False,
) -> object:
    ctx = smoke.browser.new_context(
        viewport=viewport or {"width": 1440, "height": 900},
        device_scale_factor=device_scale_factor,
        has_touch=has_touch,
        is_mobile=is_mobile,
    )
    ctx.on("console", smoke.on_console)
    ctx.on("weberror", lambda err: smoke.page_errors.append(f"weberror: {err.error}"))
    if smoke.skip_vm:
        install_hermetic_route(ctx, smoke.url, smoke.blocked_external)
    return ctx


_DESKTOP_FAKE_FSAA_INIT_SCRIPT = """((folderName, initialFiles) => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const tree = new Map();
  const mtimes = new Map();
  let clock = 1700000000000;
  for (const [k, v] of Object.entries(initialFiles)) {
    tree.set(k, enc.encode(v));
    mtimes.set(k, ++clock);
  }
  const cfg = {
    cancelNextPick: false,
    folderName,
    readwritePermission: 'granted',
    permissionRequests: [],
    pickCalls: 0,
  };
  window.__fakeFsaaConfig = cfg;
  window.__fakeHostRead = (rel) => {
    const b = tree.get(rel);
    return b ? dec.decode(b) : null;
  };
  const makeFile = (fullPath) => {
    const leaf = fullPath.split('/').pop();
    return {
      kind: 'file',
      name: leaf,
      async getFile() {
        const bytes = tree.get(fullPath) || new Uint8Array(0);
        return new File([bytes.slice()], leaf, { lastModified: mtimes.get(fullPath) || clock });
      },
      async createWritable(opts) {
        let buf = opts && opts.keepExistingData ? Array.from(tree.get(fullPath) || new Uint8Array(0)) : [];
        let pos = 0;
        return {
          async seek(offset) { pos = offset; },
          async truncate(size) {
            if (size < buf.length) buf.length = size;
            else while (buf.length < size) buf.push(0);
          },
          async write(data) {
            let bytes;
            if (typeof data === 'string') bytes = enc.encode(data);
            else if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
            else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            else bytes = new Uint8Array(data);
            while (buf.length < pos) buf.push(0);
            for (let i = 0; i < bytes.length; i++) buf[pos + i] = bytes[i];
            pos += bytes.length;
          },
          async close() {
            tree.set(fullPath, new Uint8Array(buf));
            mtimes.set(fullPath, ++clock);
          },
          async abort() {},
        };
      },
    };
  };
  const makeDir = (prefix) => {
    const dir = {
      kind: 'directory',
      get name() { return prefix ? prefix.split('/').pop() : cfg.folderName; },
      async queryPermission(opts) {
        if (opts && opts.mode === 'readwrite') return cfg.readwritePermission === 'granted' ? 'prompt' : 'prompt';
        return 'granted';
      },
      async requestPermission(opts) {
        const mode = (opts && opts.mode) || 'read';
        cfg.permissionRequests.push(mode);
        if (mode === 'readwrite') return cfg.readwritePermission;
        return 'granted';
      },
      async isSameEntry(other) { return other === dir; },
      async *values() {
        const seen = new Set();
        const lead = prefix ? prefix + '/' : '';
        for (const fullPath of tree.keys()) {
          if (!fullPath.startsWith(lead)) continue;
          const rest = fullPath.slice(lead.length);
          const slash = rest.indexOf('/');
          if (slash >= 0) {
            const sub = rest.slice(0, slash);
            if (!seen.has(sub)) { seen.add(sub); yield makeDir(lead + sub); }
          } else {
            yield makeFile(fullPath);
          }
        }
      },
      async *entries() {
        for await (const h of dir.values()) yield [h.name, h];
      },
      async getDirectoryHandle(sub, opts) {
        const nextPrefix = prefix ? prefix + '/' + sub : sub;
        const hasChild = [...tree.keys()].some((k) => k.startsWith(nextPrefix + '/'));
        if (!hasChild && !(opts && opts.create)) throw new DOMException('Not found', 'NotFoundError');
        return makeDir(nextPrefix);
      },
      async getFileHandle(fname, opts) {
        const fullPath = prefix ? prefix + '/' + fname : fname;
        if (!tree.has(fullPath)) {
          if (!(opts && opts.create)) throw new DOMException('Not found', 'NotFoundError');
          tree.set(fullPath, new Uint8Array(0));
          mtimes.set(fullPath, ++clock);
        }
        return makeFile(fullPath);
      },
    };
    return dir;
  };
  window.showDirectoryPicker = async () => {
    cfg.pickCalls++;
    if (cfg.cancelNextPick) {
      cfg.cancelNextPick = false;
      throw new DOMException('User cancelled', 'AbortError');
    }
    return makeDir('');
  };
})"""


def test_30_wave_y_desktop_scale_and_diagnostics(smoke: SmokeSession) -> None:
    """Verify Full Desktop (index.html) Fit/1:1 HiDPI scaling, canvas focus, debounced resize,
    and sanitized Copy diagnostics JSON across ClipboardItem, writeText fallback, and error paths."""
    print("[30/33] Testing Wave Y Full Desktop Fit/1:1 HiDPI scaling & sanitized diagnostics copy…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke, viewport={"width": 1440, "height": 900}, device_scale_factor=2.0)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))
        # Intercept navigator.clipboard in-page so we inspect the real ClipboardItem Blob & fallbacks.
        page.add_init_script(
            """(() => {
              const rec = { mode: 'item', failWith: null, lastText: null, itemCalls: 0, writeTextCalls: 0 };
              window.__clipRec = rec;
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  async write(items) {
                    rec.itemCalls++;
                    if (rec.failWith) throw new Error(rec.failWith);
                    const blob = await items[0].getType('text/plain');
                    rec.lastText = await blob.text();
                  },
                  async writeText(text) {
                    rec.writeTextCalls++;
                    if (rec.failWith) throw new Error(rec.failWith);
                    rec.lastText = text;
                  },
                },
              });
            })();"""
        )

        page.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)

        # Ensure zero VM/CVMFS/desktop-image network requests occurred in noboot mode.
        bad_reqs = [u for u in requested_urls if "cvmfs" in u.lower() or "neurodesktop.erofs" in u.lower()]
        assert not bad_reqs, f"Unexpected VM/CVMFS requests in Desktop noboot mode: {bad_reqs}"

        # 1. Fit -> 1:1 HiDPI toggle (DPR=2).
        scale_btn = page.locator("#display-scale")
        assert scale_btn.is_enabled()
        assert scale_btn.inner_text().strip() == "Fit"
        assert scale_btn.get_attribute("aria-pressed") == "false"
        assert page.locator("#desktop").get_attribute("data-scale") == "fit"

        scale_btn.click()
        assert scale_btn.inner_text().strip() == "1:1"
        assert scale_btn.get_attribute("aria-pressed") == "true"
        assert page.locator("#desktop").get_attribute("data-scale") == "1:1"
        assert page.evaluate("() => document.activeElement?.id") == "screen"

        # Wait for debounced KMS resize (200ms) -> bounded HiDPI size (<= 2560x1600, wider than Fit 1440).
        page.wait_for_function(
            "() => window.__neurodeskDesktopE2E.getState().displaySizes.some(s => s.width > 1440)",
            timeout=10000,
        )
        hi_mode = page.evaluate("() => window.__neurodeskDesktopE2E.getState().currentMode")
        assert 1440 < hi_mode["width"] <= 2560, f"Expected HiDPI width in (1440, 2560], got {hi_mode}"
        assert 900 < hi_mode["height"] <= 1600, f"Expected HiDPI height in (900, 1600], got {hi_mode}"
        css_w = page.evaluate(
            "() => parseFloat(document.querySelector('#screen').style.getPropertyValue('--screen-css-w'))"
        )
        assert abs(css_w - hi_mode["width"] / 2.0) < 1.5, f"Expected --screen-css-w ~ {hi_mode['width']/2}, got {css_w}"

        # Toggle back 1:1 -> Fit.
        scale_btn.click()
        assert scale_btn.inner_text().strip() == "Fit"
        assert scale_btn.get_attribute("aria-pressed") == "false"
        assert page.locator("#desktop").get_attribute("data-scale") == "fit"
        assert page.evaluate("() => document.activeElement?.id") == "screen"
        page.wait_for_function(
            "() => window.__neurodeskDesktopE2E.getState().currentMode.width <= 1440",
            timeout=10000,
        )

        # 2. Copy sanitized diagnostics JSON (ClipboardItem path).
        page.evaluate(
            """() => {
              window.__neurodeskDesktopE2E.setMockCvmfs({
                mode: 'online',
                revision: 71291,
                mirror: 'https://secretuser:secretpass@mirror.example.org/cvmfs/private/repo?token=LEAK_ME#frag',
                laggingMirrors: [
                  { mirror: 'https://user2:pw2@lag.example.org/cvmfs/secret?k=v', revision: 71290 },
                ],
              });
              window.__neurodeskDesktopE2E.appendSessionLog('SESSION_LOG_SECRET_MARKER=/Users/alice/private_study');
            }"""
        )
        page.locator("#diagnostics > summary").click()
        copy_btn = page.locator("#copy-diagnostics")
        copy_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#diagnostics-status')?.textContent?.includes('Copied sanitized')",
            timeout=10000,
        )
        assert copy_btn.is_enabled()
        clip_rec = page.evaluate("() => window.__clipRec")
        assert clip_rec["itemCalls"] == 1
        raw_json = clip_rec["lastText"]
        assert raw_json
        for forbidden in ("secretuser", "secretpass", "LEAK_ME", "/private/", "SESSION_LOG_SECRET_MARKER", "private_study"):
            assert forbidden not in raw_json, f"Diagnostics leaked sensitive token {forbidden!r}"
        parsed = json.loads(raw_json)
        assert parsed["view"] == "desktop"
        assert parsed["opfsState"] == "n/a"
        assert parsed["cvmfs"]["mirror"] == "https://mirror.example.org"
        assert parsed["cvmfs"]["laggingMirrors"][0]["mirror"] == "https://lag.example.org"

        # 3. Fallback to writeText when clipboard.write is absent + failure path feedback.
        page.evaluate(
            """() => {
              const orig = navigator.clipboard;
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: { writeText: orig.writeText },
              });
            }"""
        )
        copy_btn.click()
        page.wait_for_function("() => window.__clipRec.writeTextCalls === 1", timeout=10000)
        assert copy_btn.is_enabled()

        page.evaluate("() => { window.__clipRec.failWith = 'Clipboard denied by policy'; }")
        copy_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#diagnostics-status')?.textContent?.includes('Could not copy diagnostics')",
            timeout=10000,
        )
        assert copy_btn.is_enabled()
    finally:
        close_context_safely(ctx)


def test_31_wave_y_desktop_folder_sharing_lifecycle_and_failures(smoke: SmokeSession) -> None:
    """Verify Full Desktop (index.html) safe RO-default /mnt/host sharing, EROFS enforcement,
    duplicate-click suppression, Allow writes upgrade, Unmount, and failure/rollback paths."""
    print("[31/33] Testing Wave Y Full Desktop safe RO->RW->Unmount sharing & rollback paths…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = ctx.new_page()
        page.add_init_script(f"{_DESKTOP_FAKE_FSAA_INIT_SCRIPT}('host_study', {{'readme.txt': 'initial-host-bytes'}});")
        page.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)

        share_btn = page.locator("#share")
        upgrade_btn = page.locator("#share-upgrade")
        unmount_btn = page.locator("#share-unmount")
        assert share_btn.is_visible()
        assert upgrade_btn.is_hidden()
        assert unmount_btn.is_hidden()

        # 1. Picker cancellation leaves UI clean with zero mount calls.
        page.evaluate("() => { window.__fakeFsaaConfig.cancelNextPick = true; }")
        share_btn.click()
        page.wait_for_function("() => window.__fakeFsaaConfig.pickCalls === 1 && !document.querySelector('#share').disabled", timeout=10000)
        assert share_btn.inner_text().strip() == "Share folder"
        assert page.evaluate("() => window.__neurodeskDesktopE2E.getState().mountHistory.length") == 0

        # 2. RO mount with pending gate (checks duplicate-click guard while busy) + actual EROFS on write.
        page.evaluate("() => window.__neurodeskDesktopE2E.holdNextMount()")
        share_btn.click()
        page.wait_for_function("() => window.__neurodeskDesktopE2E.isMountHeld()", timeout=10000)
        assert share_btn.is_disabled()
        # Dispatch a synthetic second click while busy: must be ignored.
        page.evaluate("() => document.querySelector('#share').click()")
        page.evaluate("() => window.__neurodeskDesktopE2E.releaseHeldMount()")

        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent === 'host_study at /mnt/host (RO)'",
            timeout=10000,
        )
        assert upgrade_btn.is_visible()
        assert unmount_btn.is_visible()
        assert page.evaluate("() => window.__fakeFsaaConfig.pickCalls") == 2

        ro_write = page.evaluate("() => window.__neurodeskDesktopE2E.tryWriteMounted('blocked.txt', 'nope')")
        assert ro_write["ok"] is False and ro_write.get("code") == "EROFS", f"Expected EROFS on RO mount, got {ro_write}"

        # 3. Allow writes denied -> stays mounted RO.
        page.evaluate("() => { window.__fakeFsaaConfig.readwritePermission = 'denied'; }")
        upgrade_btn.click()
        page.wait_for_function(
            "() => window.__fakeFsaaConfig.permissionRequests.length === 1 && !document.querySelector('#share-upgrade').disabled",
            timeout=10000,
        )
        assert share_btn.inner_text().strip() == "host_study at /mnt/host (RO)"
        assert upgrade_btn.is_visible()

        # 4. RW remount failure rolls back cleanly to RO.
        page.evaluate(
            """() => {
              window.__fakeFsaaConfig.readwritePermission = 'granted';
              window.__neurodeskDesktopE2E.queueMountOutcomes(['Simulated RW remount failure', null]);
            }"""
        )
        upgrade_btn.click()
        page.wait_for_function(
            "() => window.__neurodeskDesktopE2E.getState().activeMount?.readOnly === true && !document.querySelector('#share-upgrade').disabled",
            timeout=10000,
        )
        assert share_btn.inner_text().strip() == "host_study at /mnt/host (RO)"
        ro_write2 = page.evaluate("() => window.__neurodeskDesktopE2E.tryWriteMounted('still_blocked.txt', 'nope')")
        assert ro_write2["ok"] is False and ro_write2.get("code") == "EROFS"

        # 5. Successful Allow writes -> RW mount + actual write reaches fake host handle.
        upgrade_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent === 'host_study at /mnt/host (RW)'",
            timeout=10000,
        )
        assert upgrade_btn.is_hidden()
        assert unmount_btn.is_visible()
        rw_write = page.evaluate("() => window.__neurodeskDesktopE2E.tryWriteMounted('written.txt', 'desktop-rw-ok')")
        assert rw_write["ok"] is True, f"Expected RW write to succeed, got {rw_write}"
        assert page.evaluate("() => window.__fakeHostRead('written.txt')") == "desktop-rw-ok"

        # 6. Busy unmount retains mount.
        page.evaluate("() => window.__neurodeskDesktopE2E.setNextUnmountError('EBUSY: target is busy')")
        unmount_btn.click()
        page.wait_for_function("() => !document.querySelector('#share-unmount').disabled", timeout=10000)
        assert share_btn.inner_text().strip() == "host_study at /mnt/host (RW)"
        assert page.evaluate("() => window.__neurodeskDesktopE2E.getState().activeMount?.readOnly") is False

        # 7. Clean Unmount restores Share folder and permits re-pick + failed rollback test.
        unmount_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent === 'Share folder' && !document.querySelector('#share').disabled",
            timeout=10000,
        )
        assert upgrade_btn.is_hidden()
        assert unmount_btn.is_hidden()

        # Re-pick RO, then fail both RW remount AND RO rollback -> UI returns cleanly to unmounted.
        share_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent === 'host_study at /mnt/host (RO)'",
            timeout=10000,
        )
        page.evaluate("() => window.__neurodeskDesktopE2E.queueMountOutcomes(['RW boom', 'RO rollback boom'])")
        upgrade_btn.click()
        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent === 'Share folder' && !document.querySelector('#share').disabled",
            timeout=10000,
        )
        assert page.evaluate("() => window.__neurodeskDesktopE2E.getState().activeMount") is None
    finally:
        close_context_safely(ctx)


def test_32_wave_y_desktop_responsive_mobile_and_desktop(smoke: SmokeSession) -> None:
    """Verify Full Desktop (index.html) responsive toolbar & viewport-anchored Session panel
    across 375x667 touch mobile and 1440x900 desktop with zero horizontal overflow."""
    print("[32/33] Testing Wave Y Full Desktop responsive 375px touch & 1440px desktop layout…")
    origin = smoke.url.rsplit("/", 1)[0]

    # 1. 375x667 mobile touch layout.
    mobile_ctx = _wire_aux_context(
        smoke,
        viewport={"width": 375, "height": 667},
        has_touch=True,
        is_mobile=True,
    )
    try:
        page = mobile_ctx.new_page()
        page.add_init_script(
            f"{_DESKTOP_FAKE_FSAA_INIT_SCRIPT}('very_long_neuroimaging_study_directory_name_2026', {{'a.txt': 'ok'}});"
        )
        page.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)

        # Below 68rem & 30rem breakpoints, both #share-controls and #display-scale move into #diagnostics .panel.
        in_panel = page.evaluate(
            """() => {
              const panel = document.querySelector('#diagnostics .panel');
              return {
                shareInPanel: panel.contains(document.querySelector('#share-controls')),
                scaleInPanel: panel.contains(document.querySelector('#display-scale')),
                overflow: document.documentElement.scrollWidth > window.innerWidth,
              };
            }"""
        )
        assert in_panel == {"shareInPanel": True, "scaleInPanel": True, "overflow": False}, in_panel

        # Open Session panel, mount long-named folder, and verify panel & document bounds + hit-testing.
        page.locator("#diagnostics > summary").click()
        page.locator("#share").click()
        page.wait_for_function(
            "() => document.querySelector('#share span')?.textContent?.includes('very_long_neuroimaging_study')",
            timeout=10000,
        )
        bounds = page.evaluate(
            """() => {
              const panel = document.querySelector('#diagnostics .panel').getBoundingClientRect();
              const copy = document.querySelector('#copy-diagnostics').getBoundingClientRect();
              const hitEl = document.elementFromPoint(copy.left + copy.width / 2, copy.top + copy.height / 2);
              return {
                scrollW: document.documentElement.scrollWidth,
                innerW: window.innerWidth,
                innerH: window.innerHeight,
                left: panel.left,
                right: panel.right,
                top: panel.top,
                bottom: panel.bottom,
                copyClickable: Boolean(hitEl && document.querySelector('#copy-diagnostics').contains(hitEl)),
              };
            }"""
        )
        assert bounds["scrollW"] <= bounds["innerW"], f"Mobile horizontal overflow: {bounds}"
        assert bounds["left"] >= -1 and bounds["right"] <= bounds["innerW"] + 1, f"Mobile panel clipped X: {bounds}"
        assert bounds["top"] >= -1 and bounds["bottom"] <= bounds["innerH"] + 1, f"Mobile panel clipped Y: {bounds}"
        assert bounds["copyClickable"] is True, f"Copy diagnostics button obstructed: {bounds}"

        # Close Session panel, toggle touch Keyboard toolbar open & dismissed.
        page.locator("#diagnostics > summary").click()
        kb_btn = page.locator("#guest-keyboard")
        kb_btn.click()
        assert page.locator("#keyboard-tools").is_visible()
        assert kb_btn.get_attribute("aria-expanded") == "true"
        page.locator("#keyboard-done").click()
        assert page.locator("#keyboard-tools").is_hidden()
        assert kb_btn.get_attribute("aria-expanded") == "false"
    finally:
        close_context_safely(mobile_ctx)

    # 2. 1440x900 desktop layout + dynamic breakpoint resize to 375x667.
    desk_ctx = _wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = desk_ctx.new_page()
        page.add_init_script(f"{_DESKTOP_FAKE_FSAA_INIT_SCRIPT}('desktop_study', {{'a.txt': 'ok'}});")
        page.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskDesktopE2E)", timeout=20000)

        desk_layout = page.evaluate(
            """() => {
              const panel = document.querySelector('#diagnostics .panel');
              const controls = document.querySelector('.topbar .controls');
              const shareRect = document.querySelector('#share').getBoundingClientRect();
              const hitShare = document.elementFromPoint(shareRect.left + shareRect.width / 2, shareRect.top + shareRect.height / 2);
              return {
                shareInPanel: panel.contains(document.querySelector('#share-controls')),
                scaleInPanel: panel.contains(document.querySelector('#display-scale')),
                shareInControls: controls.contains(document.querySelector('#share-controls')),
                scaleInControls: controls.contains(document.querySelector('#display-scale')),
                overflow: document.documentElement.scrollWidth > window.innerWidth,
                shareClickable: Boolean(hitShare && document.querySelector('#share').contains(hitShare)),
              };
            }"""
        )
        assert desk_layout == {
            "shareInPanel": False,
            "scaleInPanel": False,
            "shareInControls": True,
            "scaleInControls": True,
            "overflow": False,
            "shareClickable": True,
        }, desk_layout

        # Open Session panel on desktop and confirm it fits inside 1440x900 viewport.
        page.locator("#diagnostics > summary").click()
        desk_panel = page.evaluate(
            """() => {
              const r = document.querySelector('#diagnostics .panel').getBoundingClientRect();
              return { scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth, left: r.left, right: r.right };
            }"""
        )
        assert desk_panel["scrollW"] <= desk_panel["innerW"]
        assert desk_panel["left"] >= -1 and desk_panel["right"] <= desk_panel["innerW"] + 1

        # Resize down across both breakpoints (68rem & 30rem) -> controls relocate cleanly.
        page.set_viewport_size({"width": 375, "height": 667})
        page.wait_for_function(
            """() => {
              const panel = document.querySelector('#diagnostics .panel');
              return panel.contains(document.querySelector('#share-controls'))
                && panel.contains(document.querySelector('#display-scale'));
            }""",
            timeout=10000,
        )
        assert page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth") is True
    finally:
        close_context_safely(desk_ctx)


def test_33_wave_y_containers_lazy_boot_and_multi_app_gui_picker(smoke: SmokeSession) -> None:
    """Verify containers.html ?noboot=1 downloads zero heavy runtime/terminal/form chunks,
    and Explorer Open in GUI App… shows a keyboard-accessible multi-app picker across builds
    with Escape cancel and mid-dialog file-replacement rejection."""
    print("[33/33] Testing Wave Y containers.html lazy boot & multi-app GUI picker parity…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))

        page.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)

        # 1. Cold ?noboot=1 startup must request zero heavy runtime / SQLite / xterm / form / registry chunks.
        forbidden_prefixes = (
            "core-",
            "cpus-",
            "sql-wasm-",
            "runtime-",
            "boot-",
            "terminal-",
            "xterm-",
            "form-",
            "registry-",
            "library-",
            "modules-",
            "kernel-",
            "cache-",
        )
        eager_heavy = [
            u
            for u in requested_urls
            for base in (u.split("?", 1)[0].rsplit("/", 1)[-1],)
            if base.startswith(forbidden_prefixes)
        ]
        assert not eager_heavy, f"containers.html ?noboot=1 eagerly requested deferred runtime chunk(s): {eager_heavy}"
        assert page.locator("#terminal .terminal-placeholder").is_visible()
        assert page.locator("#terminal .xterm").count() == 0

        # 2. Seed two GUI apps from different tools/builds and write a NIfTI file.
        page.evaluate(
            """async () => {
              window.__neurodeskContainersE2E.seedMockGuiApps([
                { label: 'ITK-SNAP', exec: 'itksnap', tool: 'itksnap', build: 'itksnap_arm64_4.2.0_20260101' },
                { label: 'FSLeyes', exec: 'fsleyes', tool: 'fsl', build: 'fsl_arm64_6.0.7_20260101' },
              ]);
              await window.__neurodeskContainersE2E.writeWorkspaceFile('anat.nii.gz', 'nifti-v1');
            }"""
        )

        row = page.locator('#tree .row[data-path="anat.nii.gz"]')
        row.wait_for(state="visible", timeout=15000)
        ctx_menu = page.locator(".context-menu")

        # 3. Right-click -> Open in GUI App… -> picker opens with FSLeyes preferred; Escape cancels quietly.
        row.click(button="right")
        ctx_menu.locator("button", has_text="Open in GUI App…").click()
        dialog = page.locator('[data-testid="containers-gui-app-picker"]')
        dialog.wait_for(state="visible", timeout=10000)
        selected_btn = dialog.locator('.pick-item[data-selected="true"]')
        assert "FSLeyes" in selected_btn.inner_text()
        page.keyboard.press("Escape")
        dialog.wait_for(state="detached", timeout=10000)
        assert page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches().length") == 0
        assert page.locator(".toast.error").count() == 0

        # 4. Open picker again -> choose non-default ITK-SNAP -> launches with ITK-SNAP's build.
        row.click(button="right")
        ctx_menu.locator("button", has_text="Open in GUI App…").click()
        dialog.wait_for(state="visible", timeout=10000)
        dialog.locator(".pick-item", has_text="ITK-SNAP").click()
        page.wait_for_function("() => window.__neurodeskContainersE2E.getGuiLaunches().length === 1", timeout=10000)
        launches = page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches()")
        assert launches[0]["label"] == "ITK-SNAP"
        assert launches[0]["exec"] == "itksnap"
        assert launches[0]["build"] == "itksnap_arm64_4.2.0_20260101"
        assert launches[0]["args"] == ["/data/anat.nii.gz"]

        # 5. Mid-dialog file replacement rejection: replace file while picker is open -> rejected, no 2nd launch.
        row.click(button="right")
        ctx_menu.locator("button", has_text="Open in GUI App…").click()
        dialog.wait_for(state="visible", timeout=10000)
        page.evaluate(
            """async () => {
              await window.__neurodeskContainersE2E.removeWorkspacePath('anat.nii.gz', false);
              await window.__neurodeskContainersE2E.writeWorkspaceFile('anat.nii.gz', 'replaced-mid-dialog-payload');
            }"""
        )
        dialog.locator(".pick-item", has_text="FSLeyes").click()
        page.locator(".toast.error", has_text="changed or was replaced during app selection").wait_for(
            state="visible", timeout=10000
        )
        assert page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches().length") == 1
    finally:
        close_context_safely(ctx)
