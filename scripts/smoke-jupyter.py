#!/usr/bin/env python3
"""CLI entrypoint for the modular Playwright E2E smoke suite (`scripts/e2e/`).

Backwards-compatible with CI/Pages invocations:
    python scripts/smoke-jupyter.py --skip-vm --trace-dir test-artifacts/smoke-fast

Supports targeted wave filtering via `-k` (forwarded to pytest):
    uv run --with playwright --with pytest python scripts/smoke-jupyter.py --skip-vm -k wave_q
    uv run --with playwright --with pytest pytest scripts/e2e --skip-vm -k "wave_o or wave_q"
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

E2E_DIR = Path(__file__).resolve().parent / "e2e"
SHARDS_PATH = E2E_DIR / "shards.json"


class _CallTracker:
    """Tracks whether at least one pytest test body actually executed."""

    def __init__(self) -> None:
        self.executed_calls = 0

    def pytest_runtest_logreport(self, report: object) -> None:
        if getattr(report, "when", None) == "call":
            self.executed_calls += 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Playwright E2E smoke suite for Neurodesk JupyterLite (pytest runner)",
        allow_abbrev=False,
    )
    parser.add_argument("--url", help="Existing jupyter.html URL (default: serve dist/ locally)")
    parser.add_argument(
        "--skip-vm",
        action="store_true",
        help="Skip live Linux VM / CVMFS container / live Pyodide tests and enforce hermetic routing",
    )
    parser.add_argument(
        "--trace-dir",
        help="Optional directory to save Playwright trace.zip, failure.png, and errors.txt on failure",
    )
    parser.add_argument(
        "-k",
        dest="keyword",
        help="Optional pytest -k expression to run a subset of wave tests (e.g. 'wave_q' or 'wave_o or wave_q')",
    )
    parser.add_argument(
        "--shard",
        help="Optional named E2E shard from scripts/e2e/shards.json (e.g. shard-a, shard-b, shard-c)",
    )
    args, extra = parser.parse_known_args(argv)

    if args.shard and args.keyword:
        print("ERROR: --shard and -k cannot be combined.", file=sys.stderr)
        return 2

    effective_keyword = args.keyword
    if args.shard:
        shards = json.loads(SHARDS_PATH.read_text(encoding="utf-8")).get("shards", {})
        if args.shard not in shards:
            print(
                f"ERROR: Unknown shard {args.shard!r}. Available shards: {', '.join(sorted(shards.keys()))}",
                file=sys.stderr,
            )
            return 2
        effective_keyword = str(shards[args.shard]["k"])

    try:
        import pytest
    except ImportError:
        print(
            "ERROR: pytest is required to run scripts/smoke-jupyter.py.\n"
            "Run with: uv run --with playwright --with pytest python scripts/smoke-jupyter.py ...\n"
            "Or install: pip install pytest",
            file=sys.stderr,
        )
        return 2

    pytest_args: list[str] = [str(E2E_DIR), "-s", "-v"]
    if args.url:
        pytest_args.extend(["--url", args.url])
    if args.skip_vm:
        pytest_args.append("--skip-vm")
    if args.trace_dir:
        pytest_args.extend(["--trace-dir", args.trace_dir])
    if effective_keyword:
        pytest_args.extend(["-k", effective_keyword])
    pytest_args.extend(extra)

    tracker = _CallTracker()
    rc = int(pytest.main(pytest_args, plugins=[tracker]))
    if rc == 0 and tracker.executed_calls > 0:
        if args.shard:
            print(f"\nSHARD {args.shard!r} JUPYTER SMOKE CHECKS PASSED (-k {effective_keyword!r}, 0 console errors, 0 page errors).")
        elif effective_keyword:
            print(f"\nSELECTED JUPYTER SMOKE CHECKS PASSED (-k {effective_keyword!r}, 0 console errors, 0 page errors).")
        else:
            print("\nALL JUPYTER SMOKE CHECKS PASSED (0 console errors, 0 page errors).")
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
