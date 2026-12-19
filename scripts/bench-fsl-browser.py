#!/usr/bin/env python3
"""Phase 1 real-browser FSL measurement spike (Chromium & Firefox).

Serves the built `dist/` bundle over loopback with COOP/COEP headers, opens
`containers.html?container=fsl&gui=0` in Chromium and/or Firefox via Playwright,
and benchmarks FSL tools (`bet`, `flirt`, `fast`, `mcflirt`) end-to-end inside
the real browser Unkernel VM while recording:
  - Browser capabilities (JSPI, SharedArrayBuffer, crossOriginIsolated, guest vCPUs/RAM)
  - First-use download bytes (CVMFS vs S3 .simg vs local)
  - Cold and warm wall-clock latency
  - Peak browser process-tree RSS (from /proc) and Chromium JS heap (when available)
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import os
import re
import socketserver
import sys
import threading
import time
from pathlib import Path
from typing import Any

from playwright.sync_api import Page, sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = REPO_ROOT / "dist"


class CoiStaticHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".mjs": "application/javascript",
        ".js": "application/javascript",
    }

    def end_headers(self) -> None:
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, format: str, *args: object) -> None:
        return


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_coi_server(directory: Path) -> tuple[ThreadedHTTPServer, str]:
    handler = functools.partial(CoiStaticHandler, directory=str(directory))
    server = ThreadedHTTPServer(("127.0.0.1", 0), handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}"


def process_tree_rss_mib(root_pids: set[int]) -> float:
    """Sums VmRSS (MiB) across root_pids and all their descendants via /proc."""
    if not root_pids:
        return 0.0
    children: dict[int, list[int]] = {}
    rss_kib: dict[int, int] = {}
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="ignore") as f:
                ppid = 0
                vm_rss = 0
                for line in f:
                    if line.startswith("PPid:"):
                        ppid = int(line.split()[1])
                    elif line.startswith("VmRSS:"):
                        vm_rss = int(line.split()[1])
                children.setdefault(ppid, []).append(pid)
                rss_kib[pid] = vm_rss
        except OSError:
            continue
    seen: set[int] = set()
    stack = list(root_pids)
    total_kib = 0
    while stack:
        p = stack.pop()
        if p in seen:
            continue
        seen.add(p)
        total_kib += rss_kib.get(p, 0)
        stack.extend(children.get(p, []))
    return round(total_kib / 1024.0, 2)


def find_browser_pids(browser_name: str, before_pids: set[int]) -> set[int]:
    """Finds browser processes spawned after launch."""
    needle = "firefox" if browser_name == "firefox" else "chrom"
    found: set[int] = set()
    for entry in os.listdir("/proc"):
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid in before_pids:
            continue
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                cmd = f.read().decode("utf-8", errors="ignore").lower()
            if needle in cmd:
                found.add(pid)
        except OSError:
            continue
    return found


def snapshot_pids() -> set[int]:
    return {int(e) for e in os.listdir("/proc") if e.isdigit()}


def read_xterm_text(page: Page) -> str:
    return page.evaluate(
        """() => {
          const rows = document.querySelectorAll('#terminal .xterm-rows > div');
          return Array.from(rows, r => r.textContent || '').join('\\n');
        }"""
    )


def send_command(page: Page, cmd: str) -> None:
    ta = page.locator("#terminal .xterm-helper-textarea").first
    ta.focus()
    page.keyboard.insert_text(cmd)
    page.keyboard.press("Enter")


def wait_for_marker(
    page: Page,
    pattern: re.Pattern[str],
    timeout_s: float,
    on_poll: Any | None = None,
) -> re.Match[str]:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if on_poll is not None:
            on_poll()
        text = read_xterm_text(page)
        m = pattern.search(text)
        if m:
            return m
        time.sleep(0.5)
    tail = read_xterm_text(page)[-1200:]
    raise TimeoutError(f"Timed out after {timeout_s}s waiting for {pattern.pattern!r}. Terminal tail:\n{tail}")


def run_browser_bench(
    browser_name: str,
    base_url: str,
    source: str,
    tools: list[str],
    timeout_s: float,
) -> dict[str, Any]:
    print(f"[browser-bench] Launching {browser_name} (source={source}, tools={tools})...", file=sys.stderr, flush=True)
    net = {
        "requests": 0,
        "cvmfsRequests": 0,
        "simgRequests": 0,
        "totalBytes": 0,
        "cvmfsBytes": 0,
        "simgBytes": 0,
    }
    console_errors: list[str] = []
    peak_rss_mib = 0.0
    browser_pids: set[int] = set()

    def sample_rss() -> None:
        nonlocal peak_rss_mib
        cur = process_tree_rss_mib(browser_pids)
        if cur > peak_rss_mib:
            peak_rss_mib = cur

    def net_snapshot() -> dict[str, int]:
        return dict(net)

    def net_delta(before: dict[str, int]) -> dict[str, int]:
        return {k: net[k] - before[k] for k in net}

    before_pids = snapshot_pids()
    with sync_playwright() as p:
        launcher = p.firefox if browser_name == "firefox" else p.chromium
        browser = launcher.launch(headless=True)
        browser_pids = find_browser_pids(browser_name, before_pids)
        try:
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            context.add_init_script(
                f"try {{ localStorage.setItem('neurodesk.container.source', {json.dumps(source)}); }} catch {{}}"
            )
            page = context.new_page()

            def on_response(resp: Any) -> None:
                url = resp.url
                net["requests"] += 1
                is_cvmfs = "/cvmfs/" in url
                is_simg = "neurocontainers.s3." in url
                if is_cvmfs:
                    net["cvmfsRequests"] += 1
                elif is_simg:
                    net["simgRequests"] += 1
                cl = resp.headers.get("content-length")
                size = int(cl) if cl and cl.isdigit() else 0
                if size == 0:
                    try:
                        size = len(resp.body())
                    except Exception:
                        size = 0
                net["totalBytes"] += size
                if is_cvmfs:
                    net["cvmfsBytes"] += size
                elif is_simg:
                    net["simgBytes"] += size

            page.on("response", on_response)
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            boot_t0 = time.monotonic()
            net_before_boot = net_snapshot()
            target_url = f"{base_url}/containers.html?container=fsl&gui=0"
            page.goto(target_url, wait_until="domcontentloaded", timeout=60_000)

            caps = page.evaluate(
                """() => ({
                  userAgent: navigator.userAgent,
                  crossOriginIsolated: Boolean(self.crossOriginIsolated),
                  hasSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
                  hasWasmJSPI: typeof WebAssembly !== 'undefined' && typeof WebAssembly.Suspending === 'function',
                  hardwareConcurrency: navigator.hardwareConcurrency || 0,
                })"""
            )
            print(f"[browser-bench] {browser_name} caps: {json.dumps(caps)}", file=sys.stderr, flush=True)

            if not caps["hasWasmJSPI"]:
                return {
                    "browser": browser_name,
                    "supported": False,
                    "reason": "WebAssembly JSPI (WebAssembly.Suspending) unavailable",
                    "capabilities": caps,
                    "consoleErrors": console_errors[:20],
                }

            page.locator("#terminal .xterm-helper-textarea").first.wait_for(state="attached", timeout=180_000)
            # Wait for live FSL container shell readiness
            ready_re = re.compile(r"ND_FSL_READY\s+CPUS=(\d+)\s+MEMKB=(\d+)\s+FSLDIR=(\S+)")
            ready_deadline = time.monotonic() + 240.0
            ready_match = None
            while time.monotonic() < ready_deadline:
                sample_rss()
                send_command(
                    page,
                    'printf "ND_FSL_%s CPUS=%s MEMKB=%s FSLDIR=%s\\n" READY "$(getconf _NPROCESSORS_ONLN)" "$(awk \'/MemTotal/{print $2}\' /proc/meminfo)" "$FSLDIR"',
                )
                try:
                    ready_match = wait_for_marker(page, ready_re, 15.0, on_poll=sample_rss)
                    break
                except TimeoutError:
                    pass
            if ready_match is None:
                raise TimeoutError(f"{browser_name}: FSL shell never became ready")

            boot_s = round(time.monotonic() - boot_t0, 2)
            boot_net = net_delta(net_before_boot)
            guest_cpus = int(ready_match.group(1))
            guest_mem_mib = round(int(ready_match.group(2)) / 1024.0, 1)
            fsl_dir = ready_match.group(3)
            print(
                f"[browser-bench] {browser_name} ready in {boot_s}s: guestCPUs={guest_cpus}, guestMem={guest_mem_mib} MiB, dl={round(boot_net['totalBytes']/1048576, 2)} MiB",
                file=sys.stderr,
                flush=True,
            )

            # Prepare inputs in /data without Python: copy MNI152_T1_2mm templates and create 10-vol BOLD via fslmerge
            prep_net_before = net_snapshot()
            prep_t0 = time.monotonic()
            send_command(
                page,
                'cp "$FSLDIR/data/standard/MNI152_T1_2mm.nii.gz" /data/t1.nii.gz '
                '&& cp "$FSLDIR/data/standard/MNI152_T1_2mm_brain.nii.gz" /data/t1_brain.nii.gz '
                '&& echo "ND_PREP_DONE"',
            )
            wait_for_marker(page, re.compile(r"ND_PREP_DONE"), 120.0, on_poll=sample_rss)
            prep_s = round(time.monotonic() - prep_t0, 2)
            prep_net = net_delta(prep_net_before)
            print(
                f"[browser-bench] {browser_name} prep done in {prep_s}s (+{round(prep_net['totalBytes']/1048576, 2)} MiB)",
                file=sys.stderr,
                flush=True,
            )

            # For mcflirt, build a compact 10-volume downsampled 4D EPI using fslmaths + fslmerge (pure C++)
            if "mcflirt" in tools:
                send_command(
                    page,
                    'fslmaths /data/t1_brain.nii.gz -subsamp2 /data/epi.nii.gz '
                    '&& fslmerge -t /data/bold10.nii.gz /data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz '
                    '/data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz /data/epi.nii.gz '
                    '&& echo "ND_BOLD_READY"',
                )
                wait_for_marker(page, re.compile(r"ND_BOLD_READY"), 180.0, on_poll=sample_rss)

            cmds = {
                "bet": lambda s: f"bet /data/t1.nii.gz /data/bet_{s}.nii.gz -f 0.5 -m",
                "flirt": lambda s: f"flirt -in /data/t1_brain.nii.gz -ref /data/t1_brain.nii.gz -out /data/flirt_{s}.nii.gz -omat /data/flirt_{s}.mat -dof 12",
                "fast": lambda s: f"fast -t 1 -n 3 -o /data/fast_{s} /data/t1_brain.nii.gz",
                "mcflirt": lambda s: f"mcflirt -in /data/bold10.nii.gz -out /data/mcf_{s} -plots",
            }

            tool_results: list[dict[str, Any]] = []
            for tool in tools:
                if tool not in cmds:
                    continue
                row: dict[str, Any] = {"tool": tool}
                for phase in ("cold", "warm"):
                    tag = f"ND_DONE_{tool.upper()}_{phase.upper()}"
                    net_b = net_snapshot()
                    t0 = time.monotonic()
                    send_command(
                        page,
                        f'FSLOUTPUTTYPE=NIFTI_GZ {cmds[tool](phase)}; rc=$?; printf "{tag} RC=%s\\n" "$rc"',
                    )
                    m = wait_for_marker(page, re.compile(rf"{tag} RC=(\d+)"), timeout_s, on_poll=sample_rss)
                    elapsed_s = round(time.monotonic() - t0, 2)
                    dl = net_delta(net_b)
                    rc = int(m.group(1))
                    row[f"{phase}Seconds"] = elapsed_s
                    row[f"{phase}ExitCode"] = rc
                    row[f"{phase}DownloadMiB"] = round(dl["totalBytes"] / 1048576.0, 2)
                    row[f"{phase}CvmfsMiB"] = round(dl["cvmfsBytes"] / 1048576.0, 2)
                    row[f"{phase}SimgMiB"] = round(dl["simgBytes"] / 1048576.0, 2)
                    row[f"{phase}Requests"] = dl["requests"]
                    sample_rss()
                    print(
                        f"[browser-bench] {browser_name} {tool} {phase}: {elapsed_s}s rc={rc} dl={row[f'{phase}DownloadMiB']} MiB peakRSS={peak_rss_mib} MiB",
                        file=sys.stderr,
                        flush=True,
                    )
                tool_results.append(row)

            js_heap = page.evaluate(
                """() => {
                  const m = performance.memory;
                  return m ? {
                    usedJSHeapMiB: Math.round(m.usedJSHeapSize / 1048576 * 100) / 100,
                    totalJSHeapMiB: Math.round(m.totalJSHeapSize / 1048576 * 100) / 100,
                    jsHeapLimitMiB: Math.round(m.jsHeapSizeLimit / 1048576 * 100) / 100,
                  } : null;
                }"""
            )

            return {
                "browser": browser_name,
                "supported": True,
                "capabilities": caps,
                "guest": {
                    "vcpusOnline": guest_cpus,
                    "memTotalMiB": guest_mem_mib,
                    "fslDir": fsl_dir,
                    "containerSource": source,
                },
                "boot": {
                    "bootSeconds": boot_s,
                    "bootDownloadMiB": round(boot_net["totalBytes"] / 1048576.0, 2),
                    "prepSeconds": prep_s,
                    "prepDownloadMiB": round(prep_net["totalBytes"] / 1048576.0, 2),
                },
                "memory": {
                    "peakProcessTreeRssMiB": peak_rss_mib,
                    "jsHeap": js_heap,
                },
                "totals": {
                    "totalDownloadMiB": round(net["totalBytes"] / 1048576.0, 2),
                    "totalCvmfsMiB": round(net["cvmfsBytes"] / 1048576.0, 2),
                    "totalSimgMiB": round(net["simgBytes"] / 1048576.0, 2),
                    "totalRequests": net["requests"],
                },
                "results": tool_results,
                "consoleErrors": console_errors[:20],
            }
        finally:
            browser.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--browsers", default="chromium,firefox")
    parser.add_argument("--source", default="cvmfs", choices=["cvmfs", "auto"])
    parser.add_argument("--tools", default="bet,flirt,mcflirt,fast")
    parser.add_argument("--timeout", type=float, default=600.0)
    parser.add_argument("--out", default="")
    args = parser.parse_args()

    if not (DIST_DIR / "containers.html").exists():
        print(f"ERROR: {DIST_DIR / 'containers.html'} missing; run `npx vite build` first.", file=sys.stderr)
        return 2

    browsers = [b.strip() for b in args.browsers.split(",") if b.strip()]
    tools = [t.strip() for t in args.tools.split(",") if t.strip()]

    server, base_url = start_coi_server(DIST_DIR)
    try:
        reports = []
        for b in browsers:
            try:
                reports.append(run_browser_bench(b, base_url, args.source, tools, args.timeout))
            except Exception as exc:
                reports.append({"browser": b, "supported": False, "error": str(exc)})
                print(f"[browser-bench] {b} FAILED: {exc}", file=sys.stderr, flush=True)
        payload = {"timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "reports": reports}
        text = json.dumps(payload, indent=2) + "\n"
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8")
        print(text)
    finally:
        server.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
