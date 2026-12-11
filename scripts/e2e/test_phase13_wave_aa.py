"""Phase 13: Wave AA (Light/Dark theme visual & contrast audit across all 4 pages,
jupyter.html instant first-paint shell + non-blocking switcher navigation, Full Desktop OPFS UI,
and stateful view switching + ?open= handoff)."""

from __future__ import annotations

from urllib.parse import parse_qs, urlparse

from .harness import (
    SmokeSession,
    close_context_safely,
    wire_aux_context,
)

CONTRAST_HELPER_JS = """() => {
  const parseRgb = (str) => {
    const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i.exec(str || '');
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const relLum = ([r, g, b]) => {
    const ch = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const effectiveBg = (el) => {
    let cur = el;
    while (cur && cur !== document.documentElement) {
      const rgb = parseRgb(getComputedStyle(cur).backgroundColor);
      if (rgb && rgb[3] > 0.1) return rgb;
      cur = cur.parentElement;
    }
    const rootBg = parseRgb(getComputedStyle(document.body || document.documentElement).backgroundColor);
    if (rootBg && rootBg[3] > 0.1) return rootBg;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? [24, 24, 24, 1] : [255, 255, 255, 1];
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const overflowX = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  const header = document.querySelector('body > header, #toolbar, .monaco-workbench');
  const headerRect = header ? header.getBoundingClientRect() : null;
  const switcher = document.querySelector('.view-switcher img');
  const switcherRect = switcher ? switcher.getBoundingClientRect() : null;
  const textEl = document.querySelector('body > header h1, body > header #apps-open, body > header #runtime, .monaco-workbench .part.statusbar [id*="neurodesk.views"] .statusbar-item-label');
  let headerContrast = null;
  let bgLum = null;
  if (textEl) {
    const fg = parseRgb(getComputedStyle(textEl).color);
    const bg = effectiveBg(textEl);
    if (fg && bg) {
      headerContrast = Number(contrastRatio(fg, bg).toFixed(2));
      bgLum = Number(relLum(bg).toFixed(3));
    }
  }
  const workbenchBg = header ? effectiveBg(header) : null;
  return {
    overflowX,
    headerVisible: Boolean(headerRect && headerRect.width > 100 && headerRect.height > 20),
    switcherLogoWidth: switcherRect ? Math.round(switcherRect.width) : 0,
    switcherLogoHeight: switcherRect ? Math.round(switcherRect.height) : 0,
    headerContrast,
    bgLum,
    workbenchBgLum: workbenchBg ? Number(relLum(workbenchBg).toFixed(3)) : null,
  };
}"""

JUPYTER_LAUNCHER_AUDIT_JS = """() => {
  const parseRgb = (str) => {
    const m = /rgba?\\(\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)\\s*,\\s*(\\d+(?:\\.\\d+)?)(?:\\s*,\\s*(\\d+(?:\\.\\d+)?))?\\s*\\)/i.exec(str || '');
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const relLum = ([r, g, b]) => {
    const ch = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const effectiveBg = (el) => {
    let cur = el;
    while (cur && cur !== document.documentElement) {
      const rgb = parseRgb(getComputedStyle(cur).backgroundColor);
      if (rgb && rgb[3] > 0.1) return rgb;
      cur = cur.parentElement;
    }
    return [255, 255, 255, 1];
  };
  const contrastRatio = (fg, bg) => {
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const svgPaintContrast = (svg, bg) => {
    const shapes = [...svg.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line')];
    const targets = shapes.length ? shapes : [svg];
    let best = 0;
    for (const el of targets) {
      const st = getComputedStyle(el);
      for (const prop of ['fill', 'stroke']) {
        const val = st[prop];
        if (!val || val === 'none' || val === 'transparent') continue;
        const rgb = parseRgb(val) || (val === 'currentcolor' ? parseRgb(st.color) : null);
        if (rgb && rgb[3] > 0.1) {
          best = Math.max(best, contrastRatio(rgb, bg));
        }
      }
    }
    if (best === 0) {
      const fallback = parseRgb(getComputedStyle(svg).color);
      if (fallback) best = contrastRatio(fallback, bg);
    }
    return Number(best.toFixed(2));
  };
  const sections = [...document.querySelectorAll('.jp-Launcher-section')];
  const nd = sections.find(s => (s.querySelector('.jp-Launcher-sectionTitle')?.textContent || '').trim() === 'Neurodesk');
  if (!nd) return { found: false, cards: [] };
  const cards = [...nd.querySelectorAll('.jp-LauncherCard')].map(card => {
    const labelEl = card.querySelector('.jp-LauncherCard-label');
    const label = (labelEl?.textContent || card.getAttribute('title') || '').trim();
    const svg = card.querySelector('.jp-LauncherCard-icon svg');
    const rect = svg ? svg.getBoundingClientRect() : null;
    const bg = effectiveBg(card);
    const labelFg = labelEl ? parseRgb(getComputedStyle(labelEl).color) : null;
    return {
      label,
      hasSvg: Boolean(svg),
      width: rect ? Math.round(rect.width) : 0,
      height: rect ? Math.round(rect.height) : 0,
      labelContrast: labelFg ? Number(contrastRatio(labelFg, bg).toFixed(2)) : 0,
      iconContrast: svg ? svgPaintContrast(svg, bg) : 0,
    };
  });
  return {
    found: true,
    theme: document.body.dataset.jpThemeName || '',
    cards,
  };
}"""


def test_37_wave_aa_light_and_dark_theme_visual_audit(smoke: SmokeSession) -> None:
    """Audit all 4 Neurodesk pages in both light and dark themes:
    zero horizontal overflow, visible switcher/headers, WCAG AA >= 4.5 text contrast,
    Full Desktop OPFS controls, real VS Code Dark & Light workbench theme contrast + switcher item,
    and legible Neurodesk Launcher SVG painted fill/stroke icons + labels in JupyterLab Light & Dark."""
    print("[37/38] Auditing light & dark themes across all 4 pages (overflow, contrast, icons, Desktop OPFS)…")
    origin = smoke.url.rsplit("/", 1)[0]

    for scheme in ("light", "dark"):
        ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
        try:
            # 1. Full Desktop (index.html)
            desk = ctx.new_page()
            desk.emulate_media(color_scheme=scheme)
            desk.goto(f"{origin}/index.html?e2e=1&noboot=1", wait_until="domcontentloaded", timeout=60000)
            desk.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=20000)
            desk_audit = desk.evaluate(CONTRAST_HELPER_JS)
            assert desk_audit["overflowX"] <= 2, f"index.html ({scheme}) horizontal overflow: {desk_audit}"
            assert desk_audit["headerVisible"], f"index.html ({scheme}) header not visible: {desk_audit}"
            assert desk_audit["switcherLogoWidth"] >= 40, f"index.html ({scheme}) logo missing: {desk_audit}"
            assert (desk_audit["headerContrast"] or 0) >= 4.5, f"index.html ({scheme}) low header contrast: {desk_audit}"
            # Verify Full Desktop OPFS /data persistence checkbox is mounted in Diagnostics
            desk.locator("#diagnostics > summary").click()
            persist_cb = desk.locator("#persist-data")
            persist_cb.wait_for(state="visible", timeout=10000)
            desk.locator("#persist-status").wait_for(state="visible", timeout=10000)
            desk.close()

            # 2. Containers (containers.html)
            cont = ctx.new_page()
            cont.emulate_media(color_scheme=scheme)
            cont.goto(f"{origin}/containers.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
            cont.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=20000)
            cont_audit = cont.evaluate(CONTRAST_HELPER_JS)
            assert cont_audit["overflowX"] <= 2, f"containers.html ({scheme}) horizontal overflow: {cont_audit}"
            assert cont_audit["headerVisible"], f"containers.html ({scheme}) header not visible: {cont_audit}"
            assert cont_audit["switcherLogoWidth"] >= 40, f"containers.html ({scheme}) logo missing: {cont_audit}"
            assert (cont_audit["headerContrast"] or 0) >= 4.5, f"containers.html ({scheme}) low header contrast: {cont_audit}"
            cont.close()

            # 3. JupyterLite host bar (jupyter.html)
            jup = ctx.new_page()
            jup.emulate_media(color_scheme=scheme)
            jup.goto(f"{origin}/jupyter.html", wait_until="domcontentloaded", timeout=60000)
            jup.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=20000)
            jup_audit = jup.evaluate(CONTRAST_HELPER_JS)
            assert jup_audit["overflowX"] <= 2, f"jupyter.html ({scheme}) horizontal overflow: {jup_audit}"
            assert jup_audit["headerVisible"], f"jupyter.html ({scheme}) header not visible: {jup_audit}"
            assert jup_audit["switcherLogoWidth"] >= 40, f"jupyter.html ({scheme}) logo missing: {jup_audit}"
            assert (jup_audit["headerContrast"] or 0) >= 4.5, f"jupyter.html ({scheme}) low header contrast: {jup_audit}"
            jup.close()
        finally:
            close_context_safely(ctx)

    # 4. VS Code (vscode.html) — audit BOTH real Dark Modern and Light Modern workbench themes + Neurodesk switcher status item
    vsc_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        vsc = vsc_ctx.new_page()
        vsc.goto(f"{origin}/vscode.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
        vsc.locator(".monaco-workbench").wait_for(state="visible", timeout=60000)
        vsc.locator(".statusbar-item", has_text="VS Code").first.wait_for(state="visible", timeout=20000)
        # Wait for Default Dark Modern theme to finish painting (initial pre-theme render uses blue #007acc).
        vsc.wait_for_function(
            """() => {
                const wb = document.querySelector('.monaco-workbench');
                const sb = document.querySelector('.monaco-workbench .part.statusbar');
                if (!wb?.classList.contains('vs-dark') || !sb) return false;
                const m = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?/.exec(getComputedStyle(sb).backgroundColor || '');
                const alpha = m && m[4] !== undefined ? Number(m[4]) : 1;
                return Boolean(m && alpha > 0.1 && Number(m[1]) <= 60 && Number(m[2]) <= 60 && Number(m[3]) <= 60);
            }""",
            timeout=15000,
        )
        dark_vsc = vsc.evaluate(CONTRAST_HELPER_JS)
        assert dark_vsc["overflowX"] <= 2, f"vscode.html (dark) horizontal overflow: {dark_vsc}"
        assert dark_vsc["headerVisible"], f"vscode.html (dark) workbench not visible: {dark_vsc}"
        assert (dark_vsc["headerContrast"] or 0) >= 4.5, f"vscode.html (dark) low statusbar contrast: {dark_vsc}"

        # Switch VS Code workbench to Light Modern via Command Palette and confirm the theme genuinely changes!
        vsc.keyboard.press("F1")
        quick_input = vsc.locator(".quick-input-widget input.input").first
        quick_input.wait_for(state="visible", timeout=10000)
        quick_input.fill(">Preferences: Color Theme")
        theme_cmd = vsc.locator(".quick-input-list .monaco-list-row", has_text="Preferences: Color Theme").first
        theme_cmd.wait_for(state="visible", timeout=10000)
        theme_cmd.click()
        light_opt = vsc.locator(".quick-input-list .monaco-list-row", has_text="Light Modern").first
        light_opt.wait_for(state="visible", timeout=10000)
        light_opt.click()
        vsc.wait_for_function(
            """() => {
                const wb = document.querySelector('.monaco-workbench');
                const sb = document.querySelector('.monaco-workbench .part.statusbar');
                if (!wb?.classList.contains('vs') || !sb) return false;
                const m = /rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/.exec(getComputedStyle(sb).backgroundColor || '');
                return Boolean(m && Number(m[1]) >= 200 && Number(m[2]) >= 200 && Number(m[3]) >= 200);
            }""",
            timeout=15000,
        )
        light_vsc = vsc.evaluate(CONTRAST_HELPER_JS)
        assert light_vsc["overflowX"] <= 2, f"vscode.html (light) horizontal overflow: {light_vsc}"
        assert (light_vsc["headerContrast"] or 0) >= 4.5, f"vscode.html (light) low statusbar contrast: {light_vsc}"
        assert dark_vsc["workbenchBgLum"] != light_vsc["workbenchBgLum"], (
            f"Expected VS Code dark and light themes to render distinct backgrounds: dark={dark_vsc}, light={light_vsc}"
        )
        vsc.close()
    finally:
        close_context_safely(vsc_ctx)

    # 5. JupyterLab Launcher icons (real painted SVG fill/stroke) & contrast in BOTH Light and Dark themes
    nd_section = smoke.lab.locator(".jp-Launcher-section").filter(
        has=smoke.lab.locator(".jp-Launcher-sectionTitle", has_text="Neurodesk")
    ).first
    nd_section.wait_for(state="visible", timeout=20000)
    light_audit = smoke.lab.evaluate(JUPYTER_LAUNCHER_AUDIT_JS)
    assert light_audit["found"] and len(light_audit["cards"]) >= 9, f"Light Launcher cards missing: {light_audit}"
    bad_light = [
        c for c in light_audit["cards"]
        if not c["hasSvg"] or c["width"] < 20 or c["height"] < 20 or c["labelContrast"] < 4.5 or c["iconContrast"] < 3.0
    ]
    assert not bad_light, f"JupyterLab Light Launcher icon/contrast issues: {bad_light}"

    def _switch_jlab_theme(theme_name: str) -> None:
        smoke.lab.locator(".lm-MenuBar-itemLabel", has_text="Settings").first.click(timeout=10000)
        smoke.lab.locator(".lm-Menu-itemLabel", has_text="Theme").first.hover(timeout=10000)
        smoke.lab.locator(".lm-Menu-itemLabel", has_text=theme_name).first.click(timeout=10000)

    _switch_jlab_theme("JupyterLab Dark")
    try:
        smoke.lab.wait_for_function(
            "() => (document.body.dataset.jpThemeName || '').toLowerCase().includes('dark')",
            timeout=15000,
        )
        dark_audit = smoke.lab.evaluate(JUPYTER_LAUNCHER_AUDIT_JS)
        assert dark_audit["found"] and len(dark_audit["cards"]) >= 9, f"Dark Launcher cards missing: {dark_audit}"
        bad_dark = [
            c for c in dark_audit["cards"]
            if not c["hasSvg"] or c["width"] < 20 or c["height"] < 20 or c["labelContrast"] < 4.5 or c["iconContrast"] < 3.0
        ]
        assert not bad_dark, f"JupyterLab Dark Launcher icon/contrast issues: {bad_dark}"
    finally:
        _switch_jlab_theme("JupyterLab Light")
        smoke.lab.wait_for_function(
            "() => !(document.body.dataset.jpThemeName || '').toLowerCase().includes('dark')",
            timeout=15000,
        )


def test_38_wave_aa_jupyter_first_paint_and_stateful_view_switch(smoke: SmokeSession) -> None:
    """Verify jupyter.html paints its interactive header shell BEFORE deferred host-main-*.js loads,
    allows immediate view-switcher navigation while host-main is still pending,
    and carries active container and workspace file via ?open= across views."""
    print("[38/38] Testing Wave AA jupyter.html first-paint shell, non-blocking switcher & stateful ?open= handoff…")
    origin = smoke.url.rsplit("/", 1)[0]

    # Part A: jupyter.html instant first-paint shell + release -> iframe mounts cleanly
    jup_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = jup_ctx.new_page()
        held_host_routes: list[object] = []

        def hold_host_main(route: object) -> None:
            held_host_routes.append(route)

        page.route("**/assets/host-main-*.js", hold_host_main)
        page.goto(f"{origin}/jupyter.html?container=niimath", wait_until="domcontentloaded", timeout=60000)

        page.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=15000)
        loops = 0
        while not held_host_routes and loops < 60:
            page.wait_for_timeout(50)
            loops += 1
        assert held_host_routes, "Expected jupyter.html to lazily request deferred host-main-*.js"
        assert page.locator("#loading").is_visible(), "#loading status must be visible before host-main loads"

        # Clicking Containers WHILE host-main-*.js is STILL HELD must navigate immediately without stalling!
        page.locator(".view-switcher summary").click()
        containers_link = page.locator('.view-switcher a:has-text("Containers")')
        containers_href = containers_link.get_attribute("href") or ""
        assert "container=niimath" in containers_href, f"Expected container=niimath in {containers_href!r}"
        # Set sessionStorage noboot flag so destination containers.html doesn't boot live VM during hermetic E2E.
        page.evaluate("() => sessionStorage.setItem('neurodesk.noboot', '1')")
        containers_link.click()
        page.wait_for_url("**/containers.html*container=niimath*", timeout=10000)
        assert held_host_routes, "Navigation must complete while host-main-*.js is still held"
        page.unroute("**/assets/host-main-*.js")
        held_host_routes.clear()
    finally:
        close_context_safely(jup_ctx)

    # Part B: Containers stateful view switching carries container + active workspace file via ?open=,
    # and opening containers.html?open=<file> with OPFS enabled restores and opens that file tab!
    cont_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = cont_ctx.new_page()
        page.goto(f"{origin}/containers.html?noboot=1&e2e=1&container=niimath", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        page.wait_for_function("() => !document.querySelector('#persist-data').disabled", timeout=15000)
        persist_cb = page.locator("#persist-data")
        if not persist_cb.is_checked():
            persist_cb.click()
            page.wait_for_function(
                "() => document.querySelector('#persist-data').checked && !document.querySelector('#persist-data').disabled",
                timeout=15000,
            )
        page.evaluate(
            """async () => {
                await window.__neurodeskContainersE2E.writeWorkspaceFile('wave_aa_handoff.txt', 'hello wave aa\\n');
            }"""
        )
        file_row = page.locator('#tree [data-path="wave_aa_handoff.txt"]').first
        file_row.wait_for(state="visible", timeout=10000)
        file_row.click()
        page.locator(".tab-label", has_text="wave_aa_handoff.txt").wait_for(state="visible", timeout=10000)

        page.locator(".view-switcher summary").click()
        jup_href = page.locator('.view-switcher a:has-text("JupyterLite")').get_attribute("href") or ""
        vsc_href = page.locator('.view-switcher a:has-text("VS Code")').get_attribute("href") or ""
        desk_href = page.locator('.view-switcher a:has-text("Desktop")').get_attribute("href") or ""

        jup_q = parse_qs(urlparse(jup_href).query)
        vsc_q = parse_qs(urlparse(vsc_href).query)
        desk_q = parse_qs(urlparse(desk_href).query)
        assert jup_q.get("container") == ["niimath"], f"JupyterLite link missing container: {jup_href}"
        assert jup_q.get("open") == ["wave_aa_handoff.txt"], f"JupyterLite link missing open file: {jup_href}"
        assert vsc_q.get("container") == ["niimath"], f"VS Code link missing container: {vsc_href}"
        assert vsc_q.get("open") == ["wave_aa_handoff.txt"], f"VS Code link missing open file: {vsc_href}"
        assert desk_q == {}, f"Desktop link should remain clean without query params: {desk_href}"

        # Flush OPFS by clicking JupyterLite (or navigating same-tab to containers.html?open=wave_aa_handoff.txt)
        page.locator('.view-switcher a:has-text("JupyterLite")').click()
        page.wait_for_url("**/jupyter.html*open=wave_aa_handoff.txt*", timeout=15000)
        # Wait for JupyterLab to mount and verify Containers opens ?open=wave_aa_handoff.txt on navigation back!
        page.locator("#stage iframe").wait_for(state="attached", timeout=30000)
        page.goto(f"{origin}/containers.html?noboot=1&e2e=1&open=wave_aa_handoff.txt", wait_until="domcontentloaded", timeout=60000)
        page.locator(".tab-label", has_text="wave_aa_handoff.txt").wait_for(state="visible", timeout=20000)
    finally:
        close_context_safely(cont_ctx)
