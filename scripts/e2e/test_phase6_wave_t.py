"""Phase 6: Wave T (Local Folder Mount read-only/sync + webkitdirectory fallback + VS Code smoke)."""

from __future__ import annotations

from .fixtures import make_synthetic_nifti2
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


def test_19_wave_t_local_folder_mount(smoke: SmokeSession) -> None:
    """Verify FSAA local folder mount (read-only default, EROFS guard, output redirect,
    Copy to /data, Export to Folder, OPFS exclusion, unmount) and webkitdirectory fallback."""
    print("[19/20] Testing Wave T Local Folder Mount (FSAA read-only/sync + webkitdirectory fallback)…")
    nifti_bytes = list(make_synthetic_nifti2((2.0, 0.0, 0.0, -8.0), fill=42.0))

    # 1. FSAA local mount flow backed by a real browser OPFS directory handle
    fsa_ctx = _wire_aux_context(smoke)
    try:
        fsa_ctx.add_init_script(
            """
            (() => {
              let rwGranted = false;
              async function ensureMockHostDir() {
                const opfsRoot = await navigator.storage.getDirectory();
                const dir = await opfsRoot.getDirectoryHandle('wave-t-mock-bids', { create: true });
                const writeFile = async (parent, name, data) => {
                  const fh = await parent.getFileHandle(name, { create: true });
                  const ws = await fh.createWritable();
                  await ws.write(data);
                  await ws.close();
                };
                await writeFile(
                  dir,
                  'dataset_description.json',
                  JSON.stringify({ Name: 'Wave T Mock BIDS', BIDSVersion: '1.9.0' }),
                );
                await writeFile(dir, 'untouched_host.txt', 'KEEP_HOST_INTACT');
                const sub = await dir.getDirectoryHandle('sub-01', { create: true });
                const anat = await sub.getDirectoryHandle('anat', { create: true });
                if (Array.isArray(window.__waveTNiftiBytes)) {
                  await writeFile(anat, 'sub-01_T1w.nii', new Uint8Array(window.__waveTNiftiBytes));
                }
                dir.queryPermission = async (desc) => {
                  if (desc && desc.mode === 'readwrite') return rwGranted ? 'granted' : 'prompt';
                  return 'granted';
                };
                dir.requestPermission = async (desc) => {
                  if (desc && desc.mode === 'readwrite') {
                    rwGranted = true;
                    return 'granted';
                  }
                  return 'granted';
                };
                return dir;
              }
              window.showDirectoryPicker = async () => await ensureMockHostDir();
            })();
            """
        )
        p = fsa_ctx.new_page()
        p.goto(smoke.url, wait_until="domcontentloaded", timeout=60000)
        p.evaluate("(bytes) => { window.__waveTNiftiBytes = bytes; }", nifti_bytes)
        lab = wait_for_jupyter_frame(p, timeout_s=60.0)
        ensure_tools_panel_open(lab)

        section = lab.locator("[data-testid='nd-local-mounts-section']").first
        section.wait_for(state="visible", timeout=15000)
        if not section.evaluate("el => el.open"):
            section.locator("summary").click()

        # Mount read-only via sidebar button
        lab.locator("[data-testid='nd-local-mount-ro']").click()
        card = lab.locator("[data-testid='nd-local-mount-card-wave-t-mock-bids']").first
        card.wait_for(state="visible", timeout=15000)
        badge_text = lab.locator("[data-testid='nd-local-mount-badge-wave-t-mock-bids']").inner_text()
        assert badge_text.strip() == "Read-Only", f"Expected Read-Only badge, got: {badge_text!r}"

        # Verify browsing, EROFS enforcement, outputPathFor redirect, and OPFS exclusion
        checks = p.evaluate(
            """async () => {
              const b = window.__neurodesk;
              const rootList = await b.list('wave-t-mock-bids');
              const anatList = await b.list('wave-t-mock-bids/sub-01/anat');
              let erofsCode = '';
              try {
                await b.write('wave-t-mock-bids/should-fail.txt', new TextEncoder().encode('nope'));
              } catch (err) {
                erofsCode = err?.code || String(err);
              }
              const redirected = b.outputPathFor('wave-t-mock-bids/sub-01/qc_ratings.tsv');
              const isRo = b.isReadOnly('wave-t-mock-bids/sub-01/anat/sub-01_T1w.nii');
              const blob = await b.blob('wave-t-mock-bids/dataset_description.json');
              const blobText = await blob.text();

              // Enable OPFS persistence, flush workspace, and verify the real OPFS container
              // (`neurodesk-opfs/slot-{a,b}/files`) mirrors workspace files WITHOUT mirroring the mount.
              await b.write('opfs_sentinel.txt', new TextEncoder().encode('OPFS_OK'));
              await b.setPersistData(true);
              await b.flushPersistData();
              let opfsHasMount = false;
              let opfsHasSentinel = false;
              try {
                const root = await navigator.storage.getDirectory();
                const opfsDir = await root.getDirectoryHandle('neurodesk-opfs');
                for (const slot of ['slot-a', 'slot-b']) {
                  try {
                    const slotDir = await opfsDir.getDirectoryHandle(slot);
                    const filesDir = await slotDir.getDirectoryHandle('files');
                    try {
                      await filesDir.getFileHandle('opfs_sentinel.txt');
                      opfsHasSentinel = true;
                    } catch {}
                    try {
                      await filesDir.getDirectoryHandle('wave-t-mock-bids');
                      opfsHasMount = true;
                    } catch {}
                  } catch {}
                }
              } catch {}
              await b.setPersistData(false);

              return {
                rootNames: rootList.map((e) => e.name).sort(),
                anatNames: anatList.map((e) => e.name).sort(),
                erofsCode,
                redirected,
                isRo,
                blobText,
                opfsHasMount,
                opfsHasSentinel,
              };
            }"""
        )
        assert "dataset_description.json" in checks["rootNames"], f"Missing BIDS root files: {checks}"
        assert "sub-01_T1w.nii" in checks["anatNames"], f"Missing nested NIfTI: {checks}"
        assert "EROFS" in checks["erofsCode"], f"Expected EROFS writing to read-only mount, got: {checks}"
        assert checks["isRo"] is True, f"Expected isReadOnly=true: {checks}"
        assert checks["redirected"]["redirected"] is True and checks["redirected"]["path"] == "derivatives/wave-t-mock-bids/sub-01/qc_ratings.tsv", (
            f"Unexpected outputPathFor redirect: {checks}"
        )
        assert "Wave T Mock BIDS" in checks["blobText"], f"Unexpected blob content: {checks}"
        assert checks["opfsHasSentinel"] is True, f"Expected OPFS sentinel to flush into neurodesk-opfs: {checks}"
        assert checks["opfsHasMount"] is False, "Mounted host folder must NEVER be mirrored into OPFS!"

        # Copy to /data and Export /data -> Folder via bridge transfer helpers
        transfer = p.evaluate(
            """async () => {
              const b = window.__neurodesk;
              const copyPlan = await b.planCopyFromMount('wave-t-mock-bids/sub-01');
              const copied = await b.commitCopyFromMount(copyPlan);
              const copiedBytes = await b.read(`${copied.destRoot}/anat/sub-01_T1w.nii`);

              // Create derivative output in /data and export back to mounted folder
              await b.mkdir('derivatives/wave-t-mock-bids');
              await b.write(
                'derivatives/wave-t-mock-bids/qc_summary.txt',
                new TextEncoder().encode('QC_PASS_WAVE_T'),
              );
              const expPlan = await b.planExportToMount(
                'derivatives/wave-t-mock-bids',
                'wave-t-mock-bids',
                'neurodesk_exports',
              );
              const expRes = await b.commitExportToMount(expPlan, 'overwrite');
              const exportedText = new TextDecoder().decode(
                await b.read('wave-t-mock-bids/neurodesk_exports/wave-t-mock-bids/qc_summary.txt'),
              );
              const untouchedText = new TextDecoder().decode(
                await b.read('wave-t-mock-bids/untouched_host.txt'),
              );
              const stillReadOnlyAfterExport = b.isReadOnly('wave-t-mock-bids/dataset_description.json');
              return {
                copiedCount: copied.copiedFiles.length,
                copiedLen: copiedBytes.byteLength,
                writtenCount: expRes.written.length,
                exportedText,
                untouchedText,
                stillReadOnlyAfterExport,
              };
            }"""
        )
        assert transfer["copiedCount"] == 1 and transfer["copiedLen"] == len(nifti_bytes), f"Copy failed: {transfer}"
        assert transfer["writtenCount"] == 1 and transfer["exportedText"] == "QC_PASS_WAVE_T", f"Export failed: {transfer}"
        assert transfer["untouchedText"] == "KEEP_HOST_INTACT", f"Host file altered: {transfer}"
        assert transfer["stillReadOnlyAfterExport"] is True, f"Export must NOT permanently unlock Read-Only mount: {transfer}"

        # Badge must still show Read-Only after export; now unmount cleanly via UI button
        badge_after = lab.locator("[data-testid='nd-local-mount-badge-wave-t-mock-bids']").inner_text()
        assert badge_after.strip() == "Read-Only", f"Expected Read-Only badge after export, got: {badge_after!r}"
        lab.locator("[data-testid='nd-local-mount-unmount-wave-t-mock-bids']").click()
        card.wait_for(state="detached", timeout=10000)
        remaining = p.evaluate("() => window.__neurodesk.listLocalMounts()")
        assert remaining == [], f"Expected 0 mounts after unmount, got: {remaining}"

        # Clean up our mock OPFS directory
        p.evaluate(
            """async () => {
              const root = await navigator.storage.getDirectory();
              await root.removeEntry('wave-t-mock-bids', { recursive: true }).catch(() => {});
            }"""
        )
        print("  ✓ FSAA local folder mount (read-only, EROFS, redirect, Copy, Export, OPFS exclusion, unmount) passed")
    finally:
        close_context_safely(fsa_ctx)

    # 2. webkitdirectory fallback (Firefox/Safari without window.showDirectoryPicker)
    fb_ctx = _wire_aux_context(smoke)
    try:
        fb_ctx.add_init_script(
            """
            try {
              delete window.showDirectoryPicker;
              Object.defineProperty(window, 'showDirectoryPicker', {
                value: undefined,
                configurable: true,
                writable: true,
              });
            } catch {}
            // Stub <input type="file" webkitdirectory>.click() to deliver a synthetic BIDS FileList
            const origClick = HTMLInputElement.prototype.click;
            HTMLInputElement.prototype.click = function (...args) {
              if (this.type === 'file' && this.webkitdirectory) {
                const f = new File([JSON.stringify({ Name: 'Fallback Snapshot', BIDSVersion: '1.9.0' })], 'dataset_description.json');
                Object.defineProperty(f, 'webkitRelativePath', { value: 'fallback-bids/dataset_description.json', configurable: true });
                Object.defineProperty(this, 'files', { value: [f], configurable: true });
                setTimeout(() => this.dispatchEvent(new Event('change')), 0);
                return;
              }
              return origClick.apply(this, args);
            };
            """
        )
        p2 = fb_ctx.new_page()
        p2.goto(smoke.url, wait_until="domcontentloaded", timeout=60000)
        lab2 = wait_for_jupyter_frame(p2, timeout_s=60.0)
        cap = p2.evaluate("() => window.__neurodesk.localMountCapability()")
        assert cap == "file-list", f"Expected file-list fallback capability without showDirectoryPicker, got: {cap!r}"
        ensure_tools_panel_open(lab2)
        sec2 = lab2.locator("[data-testid='nd-local-mounts-section']").first
        sec2.wait_for(state="visible", timeout=15000)
        if not sec2.evaluate("el => el.open"):
            sec2.locator("summary").click()
        lab2.locator("[data-testid='nd-local-mount-ro']").click()
        lab2.locator("[data-testid='nd-local-mount-card-fallback-bids']").first.wait_for(state="visible", timeout=15000)
        fb_res = p2.evaluate(
            """async () => {
              const b = window.__neurodesk;
              const txt = new TextDecoder().decode(await b.read('fallback-bids/dataset_description.json'));
              let erofs = '';
              try {
                await b.write('fallback-bids/nope.txt', new TextEncoder().encode('x'));
              } catch (err) {
                erofs = err?.code || String(err);
              }
              return { txt, erofs };
            }"""
        )
        assert "Fallback Snapshot" in fb_res["txt"], f"Fallback FileListFs read failed: {fb_res}"
        assert "EROFS" in fb_res["erofs"], f"Expected EROFS on FileListFs write: {fb_res}"
        print("  ✓ webkitdirectory fallback mount, read, and EROFS guard verified without showDirectoryPicker")
    finally:
        close_context_safely(fb_ctx)


def test_20_wave_t_vscode_smoke(smoke: SmokeSession) -> None:
    """Verify vscode.html?noboot=1 boots the VS Code workbench cleanly with 0 console/page/external errors."""
    print("[20/20] Testing Wave T VS Code workbench smoke (vscode.html?noboot=1)…")
    origin = smoke.url.rsplit("/", 1)[0]
    vs_ctx = _wire_aux_context(smoke)
    try:
        page = vs_ctx.new_page()
        page.goto(f"{origin}/vscode.html?noboot=1", wait_until="domcontentloaded", timeout=60000)
        page.locator(".monaco-workbench.vs-dark").first.wait_for(state="visible", timeout=45000)
        page.locator(".part.statusbar:has-text('VS Code')").first.wait_for(state="visible", timeout=20000)
        status_text = page.locator(".part.statusbar").first.inner_text(timeout=15000)
        assert "VS Code" in status_text, f"Expected Neurodesk VS Code status bar item, got: {status_text!r}"
        assert "Runtime paused" in status_text, f"Expected ?noboot=1 paused runtime status, got: {status_text!r}"
        print("  ✓ vscode.html?noboot=1 workbench mounted cleanly (0 console errors, 0 page errors)")
    finally:
        close_context_safely(vs_ctx)
