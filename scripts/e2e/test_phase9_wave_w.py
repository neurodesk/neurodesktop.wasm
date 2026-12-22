"""Phase 9: Wave W (Jupyter GUI app discovery + argv safety, VS Code Display & transfer parity)."""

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


def test_25_wave_w_jupyter_gui_app_discovery(smoke: SmokeSession) -> None:
    """Verify jupyter.html GUI app discovery, default viewer selection, safe single-argv
    path handling (spaces & shell punctuation), path rejection, and ?gui=0 gating."""
    print("[25/26] Testing Wave W jupyter.html GUI app discovery & safe launch…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))

        page.goto(f"{origin}/jupyter.html?e2e=1", wait_until="domcontentloaded", timeout=60000)
        wait_for_jupyter_frame(page, timeout_s=60)
        page.wait_for_function("() => Boolean(window.__neurodeskJupyterE2E)", timeout=20000)

        # Neither nd-gui-apps nor display-overlay should be eagerly loaded on startup.
        eager = [u for u in requested_urls if "nd-gui-apps" in u or "display-overlay-" in u]
        assert not eager, f"Unexpected eager GUI app/overlay chunk requests: {eager}"

        # Seed deterministic mock GUI apps and write a workspace file with spaces & shell punctuation.
        result = page.evaluate(
            """async () => {
              const state = window.__neurodeskJupyterE2E.seedMockGuiApps([
                { build: 'itksnap_arm64_4.2_20260101', tool: 'itksnap', label: 'ITK-SNAP', exec: 'itksnap' },
                { build: 'fsl_arm64_6.0.7_20260101', tool: 'fsl', label: 'FSLeyes', exec: 'fsleyes' },
              ]);
              await window.__neurodesk.mkdir('sub-01');
              const tricky = 'sub-01/a b;$(echo).nii.gz';
              await window.__neurodesk.write(tricky, new Uint8Array([1, 2, 3, 4]));

              const allApps = await window.__neurodesk.listGuiApps();
              const fslOnly = await window.__neurodesk.listGuiApps('fsl_arm64_6.0.7_20260101');
              const opened = await window.__neurodesk.openInGuiApp('Neurodesk:' + tricky);

              const rejected = [];
              for (const bad of ['../etc/passwd', '/etc/passwd', 'RTC:foreign.nii.gz', 'sub-01/missing.nii.gz']) {
                try {
                  await window.__neurodesk.openInGuiApp(bad);
                  rejected.push({ path: bad, ok: true });
                } catch (err) {
                  rejected.push({ path: bad, ok: false, msg: err instanceof Error ? err.message : String(err) });
                }
              }
              return { allApps, fslOnly, opened, launches: state.launches, rejected };
            }"""
        )

        assert len(result["allApps"]) == 2, f"Expected 2 mock GUI apps: {result['allApps']}"
        assert len(result["fslOnly"]) == 1 and result["fslOnly"][0]["exec"] == "fsleyes"
        assert result["opened"]["started"] is True
        assert result["opened"]["app"]["exec"] == "fsleyes", "Expected defaultGuiAppForFile to prefer FSLeyes"
        assert result["opened"]["guestPath"] == "/data/sub-01/a b;$(echo).nii.gz"
        assert len(result["launches"]) == 1
        assert result["launches"][0] == {
            "build": "fsl_arm64_6.0.7_20260101",
            "exec": "fsleyes",
            "args": ["/data/sub-01/a b;$(echo).nii.gz"],
        }, f"Unexpected recorded launch: {result['launches']}"
        for r in result["rejected"]:
            assert r["ok"] is False, f"Expected path to be rejected: {r}"

        # Verify ?gui=0 blocks openInGuiApp and hides display availability.
        page.goto(f"{origin}/jupyter.html?gui=0&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodesk)", timeout=20000)
        disabled_check = page.evaluate(
            """async () => {
              const avail = window.__neurodesk.displayAvailable();
              let err = '';
              try {
                await window.__neurodesk.openInGuiApp('sub-01/a.nii.gz');
              } catch (e) {
                err = e instanceof Error ? e.message : String(e);
              }
              return { avail, err };
            }"""
        )
        assert disabled_check["avail"] is False
        assert "disabled" in disabled_check["err"].lower()

        print("  ✓ jupyter.html GUI app discovery, safe single-argv launch, path validation, and ?gui=0 verified")
    finally:
        close_context_safely(ctx)


def test_26_wave_w_vscode_parity_lazy_mounts_transfers_and_display(smoke: SmokeSession) -> None:
    """Verify vscode.html defers LocalMounts & Display/XServer chunks on cold startup,
    reuses the shared X11 Display overlay with key isolation, supports Copy/Export
    local folder transfer parity, and respects ?gui=0."""
    print("[26/26] Testing Wave W vscode.html lazy mounts, transfer parity & Display overlay…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))

        # Inject a minimal fake showDirectoryPicker for hermetic FSAA mount + Copy/Export verification.
        page.add_init_script(
            """(() => {
              const hostFiles = new Map([['README.txt', 'hello from vscode host folder']]);
              function makeFileHandle(name) {
                return {
                  kind: 'file',
                  name,
                  async getFile() {
                    const text = hostFiles.get(name) ?? '';
                    return new File([text], name, { type: 'text/plain', lastModified: 1700000000000 });
                  },
                  async createWritable() {
                    let chunks = [];
                    return {
                      async write(data) {
                        if (typeof data === 'string') chunks.push(new TextEncoder().encode(data));
                        else if (data instanceof Uint8Array) chunks.push(new Uint8Array(data));
                        else if (data instanceof ArrayBuffer) chunks.push(new Uint8Array(data));
                      },
                      async close() {
                        const total = chunks.reduce((s, c) => s + c.byteLength, 0);
                        const merged = new Uint8Array(total);
                        let off = 0;
                        for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
                        hostFiles.set(name, new TextDecoder().decode(merged));
                      },
                      async abort() { chunks = []; },
                    };
                  },
                };
              }
              function makeDirHandle(dirName, prefix = '') {
                return {
                  kind: 'directory',
                  name: dirName,
                  async queryPermission() { return 'granted'; },
                  async requestPermission() { return 'granted'; },
                  async isSameEntry(other) { return other && other.name === dirName; },
                  async *entries() {
                    const seenDirs = new Set();
                    for (const key of hostFiles.keys()) {
                      if (!key.startsWith(prefix)) continue;
                      const rest = key.slice(prefix.length);
                      const slash = rest.indexOf('/');
                      if (slash === -1) {
                        yield [rest, makeFileHandle(key)];
                      } else {
                        const sub = rest.slice(0, slash);
                        if (!seenDirs.has(sub)) {
                          seenDirs.add(sub);
                          yield [sub, makeDirHandle(sub, prefix + sub + '/')];
                        }
                      }
                    }
                  },
                  async *values() {
                    for await (const [, h] of this.entries()) {
                      yield h;
                    }
                  },
                  async getDirectoryHandle(sub, opts) {
                    const subPrefix = prefix + sub + '/';
                    const exists = [...hostFiles.keys()].some((k) => k.startsWith(subPrefix));
                    if (!exists && !opts?.create) {
                      throw new DOMException('Not found', 'NotFoundError');
                    }
                    return makeDirHandle(sub, subPrefix);
                  },
                  async getFileHandle(name, opts) {
                    const key = prefix + name;
                    if (!hostFiles.has(key)) {
                      if (!opts?.create) throw new DOMException('Not found', 'NotFoundError');
                      hostFiles.set(key, '');
                    }
                    return makeFileHandle(key);
                  },
                };
              }
              window.__fakeVsCodeHostFiles = hostFiles;
              window.showDirectoryPicker = async () => makeDirHandle('vscode_study');
            })();"""
        )

        page.goto(f"{origin}/vscode.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskVscodeE2E)", timeout=30000)

        # 1. Cold load keeps LocalMounts and Display overlay unloaded (0 forbidden chunk requests).
        cold = page.evaluate(
            """() => ({
              mounts: window.__neurodeskVscodeE2E.localMountsLoaded(),
              display: window.__neurodeskVscodeE2E.displayHostLoaded(),
              avail: window.__neurodeskVscodeE2E.displayAvailable(),
            })"""
        )
        assert cold["mounts"] is False, f"Expected vscode LazyLocalMounts deferred on cold load: {cold}"
        assert cold["display"] is False, f"Expected vscode Display overlay deferred on cold load: {cold}"
        assert cold["avail"] is True
        eager_deferred = [
            u for u in requested_urls
            if "local-mounts-lazy-" not in u
            and "mount-handles-schema-" not in u
            and any(k in u for k in ("local-mounts-", "mount-handles-", "mount-transfer-", "display-overlay-", "display-tab-", "xserver-", "core-"))
        ]
        assert not eager_deferred, f"Unexpected eager deferred chunk requests on vscode.html: {eager_deferred}"

        # 2. Open shared Display overlay and exercise Fit/1:1, Stop/Restart, keyboard capture, and Close.
        page.evaluate("() => window.__neurodeskVscodeE2E.openMockDisplay()")
        overlay = page.locator('[data-testid="vscode-display-overlay"]')
        overlay.wait_for(state="visible", timeout=15000)
        page.wait_for_function(
            "() => (document.querySelector('[data-testid=\"display-status\"]')?.textContent || '').includes('24 MiB')",
            timeout=10000,
        )

        # Toggle Fit -> 1:1 -> Fit.
        scale_btn = overlay.locator('[data-testid="display-scale-toggle"]')
        assert scale_btn.inner_text() == "Fit"
        scale_btn.click()
        assert scale_btn.inner_text() == "1:1"
        scale_btn.click()
        assert scale_btn.inner_text() == "Fit"

        # Verify focused X11 canvas swallows Ctrl+P instead of letting VS Code Quick Open pop up.
        canvas = overlay.locator("canvas.display-screen")
        canvas.focus()
        page.keyboard.press("Control+p")
        page.wait_for_timeout(200)
        quick_open_visible = page.locator(".quick-input-widget").is_visible()
        assert quick_open_visible is False, "Ctrl+P typed into focused X11 canvas leaked to VS Code Quick Open"

        # Exercise Stop X11 -> idle -> Restart X11 -> running -> Close.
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
        overlay.locator('[data-testid="display-close"]').click()
        overlay.wait_for(state="hidden", timeout=10000)

        # 3. Verify Copy-to-Workspace & Export-to-Local-Folder transfer parity on vscode.html.
        transfer_res = page.evaluate(
            """async () => {
              const mounted = await window.__neurodeskVscodeE2E.mountLocalFolder('read');
              const copied = await window.__neurodeskVscodeE2E.copyFromMount(mounted.name);
              const copiedText = await window.__neurodeskVscodeE2E.readMemoryFile(copied.res.copiedFiles[0]);
              await window.__neurodeskVscodeE2E.writeMemoryFile('out/summary.txt', 'vscode export v1');
              const exported = await window.__neurodeskVscodeE2E.exportToMount('out', mounted.name, 'skip');
              const hostExportText = window.__fakeVsCodeHostFiles.get('out/summary.txt');
              const mountAfter = window.__neurodeskVscodeE2E.listLocalMounts().find((m) => m.name === mounted.name);
              return {
                mountName: mounted.name,
                copiedText,
                exportedWritten: exported.res.written,
                hostExportText,
                accessAfter: mountAfter?.access,
              };
            }"""
        )
        assert transfer_res["copiedText"] == "hello from vscode host folder"
        assert transfer_res["hostExportText"] == "vscode export v1"
        assert transfer_res["accessAfter"] == "read", "Export must keep local mount Read-Only"

        # 4. Verify ?gui=0 disables displayAvailable().
        page.goto(f"{origin}/vscode.html?noboot=1&gui=0&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskVscodeE2E)", timeout=30000)
        assert page.evaluate("() => window.__neurodeskVscodeE2E.displayAvailable()") is False

        print("  ✓ vscode.html lazy mounts, Copy/Export parity, shared Display overlay, key isolation, and ?gui=0 verified")
    finally:
        close_context_safely(ctx)
