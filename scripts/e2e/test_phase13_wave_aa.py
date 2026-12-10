"""Phase 13: Wave AA (Light/Dark theme visual & contrast audit across all 4 pages,
jupyter.html instant first-paint shell, Full Desktop OPFS UI, and stateful view switching)."""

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
  const textEl = document.querySelector('body > header h1, body > header #apps-open, body > header #runtime, .monaco-workbench');
  let headerContrast = null;
  if (textEl) {
    const fg = parseRgb(getComputedStyle(textEl).color);
    const bg = effectiveBg(textEl);
    if (fg && bg) headerContrast = Number(contrastRatio(fg, bg).toFixed(2));
  }
  return {
    overflowX,
    headerVisible: Boolean(headerRect && headerRect.width > 100 && headerRect.height > 20),
    switcherLogoWidth: switcherRect ? Math.round(switcherRect.width) : 0,
    switcherLogoHeight: switcherRect ? Math.round(switcherRect.height) : 0,
    headerContrast,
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
    const svgFg = svg ? parseRgb(getComputedStyle(svg).color) : null;
    return {
      label,
      hasSvg: Boolean(svg),
      width: rect ? Math.round(rect.width) : 0,
      height: rect ? Math.round(rect.height) : 0,
      labelContrast: labelFg ? Number(contrastRatio(labelFg, bg).toFixed(2)) : 0,
      iconContrast: svgFg ? Number(contrastRatio(svgFg, bg).toFixed(2)) : 0,
    };
  });
  return {
    found: true,
    theme: document.body.dataset.jpThemeName || '',
    cards,
  };
}"""


def test_37_wave_aa_light_and_dark_theme_visual_audit(smoke: SmokeSession) -> None:
    """Audit all 4 Neurodesk pages in both light and dark color schemes:
    zero horizontal overflow, visible switcher/headers, Full Desktop OPFS controls,
    and legible Neurodesk Launcher SVG icons + labels in both JupyterLab Light & Dark themes."""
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
            assert (desk_audit["headerContrast"] or 0) >= 3.0, f"index.html ({scheme}) low header contrast: {desk_audit}"
            # Verify Full Desktop OPFS /data persistence checkbox is mounted in Diagnostics
            desk.locator("#diagnostics summary").click()
            persist_cb = desk.locator("#persist-data")
            persist_cb.wait_for(state="visible", timeout=10000)
            assert desk.locator("#persist-status").is_visible()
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
            assert (cont_audit["headerContrast"] or 0) >= 3.0, f"containers.html ({scheme}) low header contrast: {cont_audit}"
            cont.close()

            # 3. VS Code (vscode.html)
            vsc = ctx.new_page()
            vsc.emulate_media(color_scheme=scheme)
            vsc.goto(f"{origin}/vscode.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
            vsc.locator(".monaco-workbench").wait_for(state="visible", timeout=60000)
            vsc_audit = vsc.evaluate(CONTRAST_HELPER_JS)
            assert vsc_audit["overflowX"] <= 2, f"vscode.html ({scheme}) horizontal overflow: {vsc_audit}"
            assert vsc_audit["headerVisible"], f"vscode.html ({scheme}) workbench not visible: {vsc_audit}"
            vsc.close()

            # 4. JupyterLite host bar (jupyter.html)
            jup = ctx.new_page()
            jup.emulate_media(color_scheme=scheme)
            jup.goto(f"{origin}/jupyter.html", wait_until="domcontentloaded", timeout=60000)
            jup.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=20000)
            jup_audit = jup.evaluate(CONTRAST_HELPER_JS)
            assert jup_audit["overflowX"] <= 2, f"jupyter.html ({scheme}) horizontal overflow: {jup_audit}"
            assert jup_audit["headerVisible"], f"jupyter.html ({scheme}) header not visible: {jup_audit}"
            assert jup_audit["switcherLogoWidth"] >= 40, f"jupyter.html ({scheme}) logo missing: {jup_audit}"
            assert (jup_audit["headerContrast"] or 0) >= 3.0, f"jupyter.html ({scheme}) low header contrast: {jup_audit}"
            jup.close()
        finally:
            close_context_safely(ctx)

    # 5. JupyterLab Launcher icons & contrast in BOTH JupyterLab Light and JupyterLab Dark themes
    nd_section = smoke.lab.locator(".jp-Launcher-section").filter(
        has=smoke.lab.locator(".jp-Launcher-sectionTitle", has_text="Neurodesk")
    ).first
    nd_section.wait_for(state="visible", timeout=20000)
    light_audit = smoke.lab.evaluate(JUPYTER_LAUNCHER_AUDIT_JS)
    assert light_audit["found"] and len(light_audit["cards"]) >= 9, f"Light Launcher cards missing: {light_audit}"
    bad_light = [
        c for c in light_audit["cards"]
        if not c["hasSvg"] or c["width"] < 20 or c["height"] < 20 or c["labelContrast"] < 3.0 or c["iconContrast"] < 3.0
    ]
    assert not bad_light, f"JupyterLab Light Launcher icon/contrast issues: {bad_light}"

    # Switch JupyterLab to Dark theme via the real Settings -> Theme menu, audit Launcher icons, then restore Light.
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
            if not c["hasSvg"] or c["width"] < 20 or c["height"] < 20 or c["labelContrast"] < 3.0 or c["iconContrast"] < 3.0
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
    and verify stateful view-switcher URLs carry active container and workspace file via ?open=."""
    print("[38/38] Testing Wave AA jupyter.html first-paint shell & stateful view switching…")
    origin = smoke.url.rsplit("/", 1)[0]

    # Part A: jupyter.html instant first-paint shell before host-main-*.js resolves
    jup_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = jup_ctx.new_page()
        held_host_routes: list[object] = []

        def hold_host_main(route: object) -> None:
            held_host_routes.append(route)

        page.route("**/assets/host-main-*.js", hold_host_main)
        page.goto(f"{origin}/jupyter.html?container=niimath", wait_until="domcontentloaded", timeout=60000)

        # Shell & view switcher must render immediately while host-main-*.js is held.
        page.wait_for_function("() => document.querySelectorAll('.view-switcher a').length >= 3", timeout=15000)
        loops = 0
        while not held_host_routes and loops < 60:
            page.wait_for_timeout(50)
            loops += 1
        assert held_host_routes, "Expected jupyter.html to lazily request deferred host-main-*.js"
        assert page.locator("#loading").is_visible(), "#loading status must be visible before host-main loads"

        # View switcher links should already carry ?container=niimath from initial shell state.
        page.locator(".view-switcher summary").click()
        containers_href = page.locator('.view-switcher a:has-text("Containers")').get_attribute("href") or ""
        assert "container=niimath" in containers_href, f"Expected container=niimath in {containers_href!r}"
        page.locator(".view-switcher summary").click()

        # Release host-main -> JupyterLab iframe mounts and initializes cleanly.
        for r in held_host_routes:
            r.continue_()
        held_host_routes.clear()
        page.locator("#stage iframe").wait_for(state="attached", timeout=30000)
    finally:
        close_context_safely(jup_ctx)

    # Part B: Containers stateful view switching carries container + active workspace file via ?open=
    cont_ctx = wire_aux_context(smoke, viewport={"width": 1440, "height": 900})
    try:
        page = cont_ctx.new_page()
        page.goto(f"{origin}/containers.html?noboot=1&e2e=1&container=niimath", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)
        page.evaluate(
            """async () => {
                await window.__neurodeskContainersE2E.writeWorkspaceFile('wave_aa_handoff.txt', 'hello wave aa\\n');
            }"""
        )
        # Click the file in the explorer to make it the active tab.
        file_row = page.locator('#tree [data-path="wave_aa_handoff.txt"]').first
        file_row.wait_for(state="visible", timeout=10000)
        file_row.click()
        page.locator(".tab-label", has_text="wave_aa_handoff.txt").wait_for(state="visible", timeout=10000)

        # Open view switcher -> refreshLinks() updates target hrefs with container + ?open=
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
    finally:
        close_context_safely(cont_ctx)
