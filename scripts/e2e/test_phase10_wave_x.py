"""Phase 10: Wave X (UI-driven GUI picker & transfer E2E across JupyterLab, VS Code, and Containers)."""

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


_FAKE_FSAA_INIT_SCRIPT = """((folderName, initialFiles) => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const tree = new Map();
  const mtimes = new Map();
  let clock = 1700000000000;
  for (const [k, v] of Object.entries(initialFiles)) {
    tree.set(k, enc.encode(v));
    mtimes.set(k, ++clock);
  }
  window.__fakeHostRead = (rel) => {
    const b = tree.get(rel);
    return b ? dec.decode(b) : null;
  };
  window.__fakeHostList = () => [...tree.keys()].sort();
  const makeFile = (fullPath) => {
    const leaf = fullPath.split('/').pop();
    return {
      kind: 'file',
      name: leaf,
      async getFile() {
        const bytes = tree.get(fullPath) || new Uint8Array(0);
        return new File([bytes.slice()], leaf, { lastModified: mtimes.get(fullPath) || clock });
      },
      async createWritable() {
        const chunks = [];
        return {
          async write(data) {
            if (typeof data === 'string') chunks.push(enc.encode(data));
            else if (data instanceof Blob) chunks.push(new Uint8Array(await data.arrayBuffer()));
            else if (ArrayBuffer.isView(data)) chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
            else chunks.push(new Uint8Array(data).slice());
          },
          async close() {
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            tree.set(fullPath, merged);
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
      name: prefix ? prefix.split('/').pop() : folderName,
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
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
  const rootDir = makeDir('');
  window.showDirectoryPicker = async () => rootDir;
})"""


def test_27_wave_x_jupyter_ui_gui_picker_and_race(smoke: SmokeSession) -> None:
    """Verify jupyter.html real File Browser context menu -> Open in GUI App… -> picker dialog
    selection, mid-dialog file replacement rejection, and cancel handling."""
    print("[27/29] Testing Wave X jupyter.html UI-driven GUI picker & mid-dialog race…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        page = ctx.new_page()
        page.goto(f"{origin}/jupyter.html?e2e=1", wait_until="domcontentloaded", timeout=60000)
        frame = wait_for_jupyter_frame(page, timeout_s=60)
        page.wait_for_function("() => Boolean(window.__neurodeskJupyterE2E)", timeout=20000)

        # Seed two mock GUI apps and write a volumetric file in /data.
        page.evaluate(
            """async () => {
              window.__neurodeskJupyterE2E.seedMockGuiApps([
                { build: 'itksnap_arm64_4.2_20260101', tool: 'itksnap', label: 'ITK-SNAP', exec: 'itksnap' },
                { build: 'fsl_arm64_6.0.7_20260101', tool: 'fsl', label: 'FSLeyes', exec: 'fsleyes' },
              ]);
              await window.__neurodesk.write('brain_scan.nii.gz', new Uint8Array([1, 2, 3, 4]));
            }"""
        )

        # Trigger File Browser refresh and wait for the real item to appear.
        refresh_btn = frame.locator('button[data-command="filebrowser:refresh"]').first
        if refresh_btn.count() > 0:
            refresh_btn.click()
        file_row = frame.locator('.jp-DirListing-item[data-isdir="false"]', has_text="brain_scan.nii.gz").first
        file_row.wait_for(state="visible", timeout=20000)

        # 1. Right-click -> Open in GUI App… -> pick non-default ITK-SNAP -> Launch.
        file_row.click(button="right")
        menu_item = frame.locator(".lm-Menu-itemLabel", has_text="Open in GUI App…").first
        menu_item.wait_for(state="visible", timeout=10000)
        menu_item.click()

        dialog = frame.locator(".jp-Dialog").first
        dialog.wait_for(state="visible", timeout=15000)
        select = dialog.locator("select").first
        select.wait_for(state="visible", timeout=10000)
        # Default should prefer FSLeyes (index 1).
        assert select.input_value() == "1", f"Expected FSLeyes default index 1, got {select.input_value()}"
        # Choose ITK-SNAP (index 0) and click Launch.
        select.select_option("0")
        dialog.locator("button.jp-mod-accept").click()
        dialog.wait_for(state="hidden", timeout=10000)
        page.wait_for_function("() => window.__neurodeskJupyterE2E.getMockGuiLaunches().length === 1", timeout=10000)

        launches = page.evaluate("() => window.__neurodeskJupyterE2E.getMockGuiLaunches()")
        assert launches == [
            {
                "build": "itksnap_arm64_4.2_20260101",
                "exec": "itksnap",
                "args": ["/data/brain_scan.nii.gz"],
            }
        ], f"Unexpected UI-driven Jupyter GUI launches: {launches}"

        # 2. Open picker again, replace brain_scan.nii.gz mid-dialog -> Launch must reject with error dialog!
        file_row.click(button="right")
        menu_item = frame.locator(".lm-Menu-itemLabel", has_text="Open in GUI App…").first
        menu_item.wait_for(state="visible", timeout=10000)
        menu_item.click()

        dialog = frame.locator(".jp-Dialog").first
        dialog.wait_for(state="visible", timeout=15000)
        page.evaluate(
            """async () => {
              await window.__neurodesk.remove('brain_scan.nii.gz');
              await window.__neurodesk.write('brain_scan.nii.gz', new Uint8Array([9, 8, 7, 6, 5, 4]));
            }"""
        )
        dialog.locator("button.jp-mod-accept").click()

        # Error dialog must report replacement during app selection, with zero additional launches!
        err_dialog = frame.locator(".jp-Dialog", has_text="changed or was replaced during app selection").first
        err_dialog.wait_for(state="visible", timeout=15000)
        err_dialog.locator("button.jp-Dialog-button").first.click()
        err_dialog.wait_for(state="hidden", timeout=10000)

        launches_after_race = page.evaluate("() => window.__neurodeskJupyterE2E.getMockGuiLaunches()")
        assert len(launches_after_race) == 1, f"Expected race launch to be rejected, got {launches_after_race}"

        # 3. Cancel in picker records zero launches.
        file_row.click(button="right")
        menu_item = frame.locator(".lm-Menu-itemLabel", has_text="Open in GUI App…").first
        menu_item.wait_for(state="visible", timeout=10000)
        menu_item.click()
        dialog = frame.locator(".jp-Dialog").first
        dialog.wait_for(state="visible", timeout=15000)
        dialog.locator("button.jp-mod-reject").click()
        dialog.wait_for(state="hidden", timeout=10000)
        assert len(page.evaluate("() => window.__neurodeskJupyterE2E.getMockGuiLaunches()")) == 1

        print("  ✓ jupyter.html real UI GUI picker, mid-dialog replacement rejection, and cancel verified")
    finally:
        close_context_safely(ctx)


def test_28_wave_x_vscode_ui_gui_picker_and_transfer_commands(smoke: SmokeSession) -> None:
    """Verify vscode.html real command QuickPicks & modals for Mount, Copy-to-Workspace,
    Export-to-Local-Folder, GUI App QuickPick launch, and mid-picker file replacement rejection."""
    print("[28/29] Testing Wave X vscode.html UI-driven transfer commands & GUI picker…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        page = ctx.new_page()
        page.add_init_script(
            f"{_FAKE_FSAA_INIT_SCRIPT}('bids_ui', {{'sub-01/T1w.nii': 'vsc-ui-host-payload'}});"
        )
        page.goto(f"{origin}/vscode.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskVscodeE2E)", timeout=30000)

        assert page.evaluate("() => window.__neurodeskVscodeE2E.localMountsLoaded()") is False

        # 1. Invoke real VS Code command `neurodesk.mountFolder` -> choose Mount Read-Only -> lazy loads & mounts!
        page.evaluate("() => { window.__lastCmd = window.__neurodeskVscodeE2E.executeCommand('neurodesk.mountFolder'); }")
        ro_pick = page.locator(".quick-input-widget .quick-input-list-row", has_text="Mount Read-Only").first
        ro_pick.wait_for(state="visible", timeout=15000)
        ro_pick.click()
        page.evaluate("() => window.__lastCmd")
        page.wait_for_function(
            "() => window.__neurodeskVscodeE2E.listLocalMounts().some((m) => m.name === 'bids_ui' && m.access === 'read')",
            timeout=15000,
        )
        assert page.evaluate("() => window.__neurodeskVscodeE2E.localMountsLoaded()") is True

        # 2. Invoke `neurodesk.copyLocalToWorkspace` without args -> click QuickPick row -> confirm modal!
        page.evaluate("() => { window.__lastCmd = window.__neurodeskVscodeE2E.executeCommand('neurodesk.copyLocalToWorkspace'); }")
        qp_row = page.locator(".quick-input-widget .quick-input-list-row", has_text="/data/bids_ui").first
        qp_row.wait_for(state="visible", timeout=15000)
        qp_row.click()

        copy_modal_btn = page.locator(".monaco-dialog-box .monaco-button", has_text="Copy to /data").first
        copy_modal_btn.wait_for(state="visible", timeout=15000)
        copy_modal_btn.click()
        page.evaluate("() => window.__lastCmd")

        page.wait_for_function(
            """async () => {
              try {
                const txt = await window.__neurodeskVscodeE2E.readMemoryFile('imported/bids_ui/sub-01/T1w.nii');
                return txt === 'vsc-ui-host-payload';
              } catch {
                return false;
              }
            }""",
            timeout=15000,
        )

        # 3. Write an in-memory file and invoke `neurodesk.exportToLocalFolder` with its URI -> confirm modal!
        page.evaluate("() => window.__neurodeskVscodeE2E.writeMemoryFile('derivatives/result.txt', 'vsc-ui-export-ok')")
        page.evaluate(
            "() => { window.__lastCmd = window.__neurodeskVscodeE2E.executeCommand('neurodesk.exportToLocalFolder', 'derivatives/result.txt'); }"
        )
        export_modal_btn = page.locator(".monaco-dialog-box .monaco-button", has_text="Export").first
        export_modal_btn.wait_for(state="visible", timeout=15000)
        export_modal_btn.click()
        page.evaluate("() => window.__lastCmd")

        page.wait_for_function(
            "() => window.__fakeHostRead('result.txt') === 'vsc-ui-export-ok'",
            timeout=15000,
        )
        # Mount must remain read-only after explicit export.
        mounts_after = page.evaluate("() => window.__neurodeskVscodeE2E.listLocalMounts()")
        assert mounts_after[0]["access"] == "read", f"Expected read-only mount after export: {mounts_after}"

        # 4. Seed mock GUI apps and run real `neurodesk.openInGuiApp` QuickPick flow.
        page.evaluate(
            """() => window.__neurodeskVscodeE2E.seedMockGuiApps([
              { build: 'itksnap_arm64_4.2_20260101', tool: 'itksnap', label: 'ITK-SNAP', exec: 'itksnap' },
              { build: 'fsl_arm64_6.0.7_20260101', tool: 'fsl', label: 'FSLeyes', exec: 'fsleyes' },
            ])"""
        )
        page.evaluate(
            "() => { window.__lastCmd = window.__neurodeskVscodeE2E.executeCommand('neurodesk.openInGuiApp', 'derivatives/result.txt'); }"
        )
        itk_row = page.locator(".quick-input-widget .quick-input-list-row", has_text="ITK-SNAP").first
        itk_row.wait_for(state="visible", timeout=15000)
        itk_row.click()
        page.evaluate("() => window.__lastCmd")

        page.wait_for_function("() => window.__neurodeskVscodeE2E.getMockGuiLaunches().length === 1", timeout=10000)
        vsc_launches = page.evaluate("() => window.__neurodeskVscodeE2E.getMockGuiLaunches()")
        assert vsc_launches == [
            {
                "build": "itksnap_arm64_4.2_20260101",
                "tool": "itksnap",
                "label": "ITK-SNAP",
                "exec": "itksnap",
                "args": ["/data/derivatives/result.txt"],
            }
        ], f"Unexpected VS Code GUI launches: {vsc_launches}"

        # 5. Mid-QuickPick file replacement must be rejected cleanly with zero extra launches!
        # Clear the 3 earlier info toasts (mount/copy/export) first so VS Code's 3-toast cap
        # never queues this error toast in the hidden Notification Center.
        page.evaluate("() => window.__neurodeskVscodeE2E.executeCommand('notifications.clearAll')")
        page.evaluate(
            "() => { window.__lastCmd = window.__neurodeskVscodeE2E.executeCommand('neurodesk.openInGuiApp', 'derivatives/result.txt'); }"
        )
        fsl_row = page.locator(".quick-input-widget .quick-input-list-row", has_text="FSLeyes").first
        fsl_row.wait_for(state="visible", timeout=15000)
        page.evaluate(
            """async () => {
              await window.__neurodeskVscodeE2E.removeMemoryFile('derivatives/result.txt');
              await window.__neurodeskVscodeE2E.writeMemoryFile('derivatives/result.txt', 'replaced-mid-picker-payload');
            }"""
        )
        fsl_row.click()
        page.evaluate("() => window.__lastCmd")

        page.locator(".notification-list-item", has_text="changed or was replaced during app selection").first.wait_for(
            state="visible", timeout=15000
        )
        assert len(page.evaluate("() => window.__neurodeskVscodeE2E.getMockGuiLaunches()")) == 1
        # Monaco VS Code Web mirrors `showErrorMessage` notifications to `console.error`;
        # remove ONLY this intentional race-rejection error while keeping teardown strict for all others.
        smoke.console_errors[:] = [
            e
            for e in smoke.console_errors
            if 'File "/data/derivatives/result.txt" changed or was replaced during app selection' not in e
        ]
        # Clear open VS Code notification toasts before page unload so Monaco's NotificationService
        # does not emit an unload-time `Canceled` rejection on `beforeunload`.
        page.evaluate("() => window.__neurodeskVscodeE2E.executeCommand('notifications.clearAll')")

        print("  ✓ vscode.html real command QuickPicks/modals for Mount, Copy, Export, and GUI launch verified")
    finally:
        close_context_safely(ctx)


def test_29_wave_x_containers_lazy_mounts_ui_transfer_and_gui_launch(smoke: SmokeSession) -> None:
    """Verify containers.html defers LocalMounts on cold startup, loads lazily on real #mount
    click, completes card Copy/Export via real dialogs, suppresses Explorer GUI launch on symlinks,
    and rejects stale Explorer rows."""
    print("[29/29] Testing Wave X containers.html lazy LocalMounts, real #mount/transfer UI & Explorer GUI launch…")
    origin = smoke.url.rsplit("/", 1)[0]
    ctx = _wire_aux_context(smoke)
    try:
        requested_urls: list[str] = []
        page = ctx.new_page()
        page.on("request", lambda req: requested_urls.append(req.url))
        page.add_init_script(
            f"{_FAKE_FSAA_INIT_SCRIPT}('ui_study', {{'sub-01/scan.nii.gz': 'containers-ui-host-bytes'}});"
        )

        page.goto(f"{origin}/containers.html?noboot=1&e2e=1", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => Boolean(window.__neurodeskContainersE2E)", timeout=20000)

        # 1. Cold startup must NOT load LocalMounts, FolderFs, FileListFs, mount-transfer, Display, or XServer.
        assert page.evaluate("() => window.__neurodeskContainersE2E.localMountsLoaded()") is False
        eager_forbidden = [
            u
            for u in requested_urls
            for base in (u.split("?", 1)[0].rsplit("/", 1)[-1],)
            if not base.startswith("local-mounts-lazy-")
            and not base.startswith("mount-handles-schema-")
            and base.startswith(
                (
                    "local-mounts-",
                    "mount-handles-",
                    "folder-",
                    "file-list-fs-",
                    "mount-transfer-",
                    "display-tab-",
                    "xserver-",
                )
            )
        ]
        assert not eager_forbidden, f"Unexpected eager deferred chunk requests on containers.html: {eager_forbidden}"

        # 2. Click real #mount button -> lazy loads LocalMounts and renders card.
        mount_btn = page.locator("#mount")
        page.wait_for_function("() => !document.querySelector('#mount')?.disabled", timeout=10000)
        mount_btn.click()

        card = page.locator('[data-testid="containers-local-folder-ui_study"]')
        card.wait_for(state="visible", timeout=15000)
        assert page.evaluate("() => window.__neurodeskContainersE2E.localMountsLoaded()") is True
        assert "Read-Only" in page.locator('[data-testid="containers-local-folder-badge-ui_study"]').inner_text()

        # 3. Real card Copy to /data… dialog flow.
        page.locator('[data-testid="containers-local-folder-copy-ui_study"]').click()
        page.locator("dialog.ask button", has_text="Copy to /data").click()
        page.wait_for_function(
            """async () => {
              try {
                const txt = await window.__neurodeskContainersE2E.readWorkspaceText('imported/ui_study/sub-01/scan.nii.gz');
                return txt === 'containers-ui-host-bytes';
              } catch {
                return false;
              }
            }""",
            timeout=15000,
        )

        # 4. Real card Export /data -> Folder… dialog flow.
        page.evaluate(
            "() => window.__neurodeskContainersE2E.writeWorkspaceFile('outputs/summary.txt', 'containers-export-ok')"
        )
        page.locator('[data-testid="containers-local-folder-export-ui_study"]').click()
        prompt_input = page.locator('[data-testid="containers-local-folder-prompt-input"]')
        prompt_input.wait_for(state="visible", timeout=10000)
        prompt_input.fill("outputs/summary.txt")
        page.locator('[data-testid="containers-local-folder-prompt-ok"]').click()
        page.locator("dialog.ask button", has_text="Export to Disk").click()
        page.wait_for_function(
            "() => window.__fakeHostRead('neurodesk_exports/summary.txt') === 'containers-export-ok'",
            timeout=15000,
        )

        # 5. Explorer right-click GUI launch: regular file succeeds, symlink suppresses menu item, stale row rejects!
        page.evaluate(
            """async () => {
              window.__neurodeskContainersE2E.seedMockGuiApps([{ label: 'FSLeyes', exec: 'fsleyes' }]);
              await window.__neurodeskContainersE2E.writeWorkspaceFile('view_me.nii.gz', 'vol');
              await window.__neurodeskContainersE2E.writeWorkspaceFile('vanish.nii.gz', 'bye');
              window.__neurodeskContainersE2E.symlinkMemoryPath('alias.nii.gz', '/view_me.nii.gz');
            }"""
        )
        # Refresh explorer to show the symlink row too.
        page.locator("#refresh").click()
        page.locator('#tree .row[data-path="alias.nii.gz"]').wait_for(state="visible", timeout=10000)

        # Symlink context menu must NOT offer "Open in GUI App…".
        page.locator('#tree .row[data-path="alias.nii.gz"]').click(button="right")
        ctx_menu = page.locator(".context-menu")
        ctx_menu.wait_for(state="visible", timeout=5000)
        assert ctx_menu.locator("button", has_text="Open in GUI App…").count() == 0, (
            "Symlink row must not offer Open in GUI App…"
        )
        page.keyboard.press("Escape")

        # Regular file launches cleanly via real context menu.
        page.locator('#tree .row[data-path="view_me.nii.gz"]').click(button="right")
        ctx_menu.locator("button", has_text="Open in GUI App…").click()
        page.wait_for_function("() => window.__neurodeskContainersE2E.getGuiLaunches().length === 1", timeout=10000)
        assert page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches()") == [
            {"label": "FSLeyes", "exec": "fsleyes", "args": ["/data/view_me.nii.gz"]}
        ]

        # Open context menu on vanish.nii.gz FIRST, then delete the file without refreshing Explorer
        # so the debounced refresh cannot detach the row during Playwright's right-click; clicking
        # the stale menu item must reject with a toast and record 0 new launches!
        page.locator('#tree .row[data-path="vanish.nii.gz"]').click(button="right")
        ctx_menu.locator("button", has_text="Open in GUI App…").wait_for(state="visible", timeout=5000)
        page.evaluate("() => window.__neurodeskContainersE2E.removeWorkspacePath('vanish.nii.gz', false)")
        ctx_menu.locator("button", has_text="Open in GUI App…").click()
        page.locator(".toast", has_text="was not found").first.wait_for(state="visible", timeout=10000)
        assert len(page.evaluate("() => window.__neurodeskContainersE2E.getGuiLaunches()")) == 1

        print("  ✓ containers.html lazy LocalMounts, real #mount/transfer UI & Explorer GUI launch parity verified")
    finally:
        close_context_safely(ctx)
