#!/usr/bin/env python3
"""Verify scripts/e2e/shards.json partitions every Playwright E2E test with zero drops,
zero overlaps, zero empty shards, and 1:1 parity with CI/Pages workflow matrices."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
E2E_DIR = ROOT / "scripts" / "e2e"
SHARDS_PATH = E2E_DIR / "shards.json"
WORKFLOW_FILES = [
    ROOT / ".github" / "workflows" / "ci.yml",
    ROOT / ".github" / "workflows" / "pages.yml",
]


class _NodeCollector:
    def __init__(self) -> None:
        self.nodeids: list[str] = []

    def pytest_collection_finish(self, session: object) -> None:
        items = getattr(session, "items", [])
        self.nodeids = [str(getattr(item, "nodeid")) for item in items]


def _collect_nodeids(keyword: str | None = None) -> list[str]:
    import pytest

    args = [str(E2E_DIR), "--collect-only", "-q", "-o", "addopts="]
    if keyword:
        args.extend(["-k", keyword])
    collector = _NodeCollector()
    rc = int(pytest.main(args, plugins=[collector]))
    if rc not in (0, 5):  # 5 = no tests collected (handled below)
        hint = ""
        try:
            import playwright  # noqa: F401
        except ImportError:
            hint = " (Hint: install playwright or run via `uv run --with playwright --with pytest python scripts/check-e2e-shards.py`)"
        raise RuntimeError(f"pytest collection failed (rc={rc}) for -k {keyword!r}{hint}")
    return collector.nodeids


def _extract_workflow_shards(workflow_path: Path) -> tuple[list[str], set[str]]:
    text = workflow_path.read_text(encoding="utf-8")
    if re.search(r"""(?:^|[{,\s])['"]?(?:include|exclude)['"]?\s*:""", text, flags=re.MULTILINE):
        raise RuntimeError(
            f"Workflow {workflow_path.relative_to(ROOT)} uses matrix include/exclude, which is unsupported by shard guard."
        )
    # Matches YAML inline list: `shard: [shard-a, shard-b, shard-c]`
    matches = re.findall(r"^\s*shard:\s*\[([^\]]+)\]", text, flags=re.MULTILINE)
    if len(matches) != 1:
        raise RuntimeError(
            f"Expected exactly 1 `shard: [...]` matrix in {workflow_path.relative_to(ROOT)}, found {len(matches)}"
        )
    found: list[str] = []
    for item in matches[0].split(","):
        name = item.strip().strip("'\"")
        if name:
            found.append(name)
    iso_shards = set(
        re.findall(
            r"if:\s*matrix\.shard\s*==\s*['\"]([^'\"]+)['\"]\s*\n\s*run:\s*python scripts/smoke-isolation\.py",
            text,
        )
    )
    return found, iso_shards


def main() -> int:
    data = json.loads(SHARDS_PATH.read_text(encoding="utf-8"))
    shards = data.get("shards")
    if not isinstance(shards, dict) or not shards:
        print("ERROR: scripts/e2e/shards.json must define a non-empty 'shards' object.", file=sys.stderr)
        return 1

    all_nodes = _collect_nodeids(None)
    if not all_nodes:
        print("ERROR: No E2E tests were collected from scripts/e2e/.", file=sys.stderr)
        return 1
    all_set = set(all_nodes)

    seen: dict[str, str] = {}
    overlaps: list[str] = []
    empty_shards: list[str] = []

    print(f"Collected {len(all_nodes)} total E2E tests in scripts/e2e/. Checking {len(shards)} shard(s)…")
    for name, cfg in shards.items():
        expr = cfg.get("k") if isinstance(cfg, dict) else None
        if not isinstance(expr, str) or not expr.strip():
            print(f"ERROR: Shard {name!r} is missing a non-empty 'k' filter expression.", file=sys.stderr)
            return 1
        nodes = _collect_nodeids(expr)
        print(f"  - {name}: {len(nodes)} test(s) (-k {expr!r})")
        if not nodes:
            empty_shards.append(name)
        for nid in nodes:
            if nid in seen:
                overlaps.append(f"{nid} (in both {seen[nid]} and {name})")
            else:
                seen[nid] = name

    missing = sorted(all_set - set(seen.keys()))
    extra = sorted(set(seen.keys()) - all_set)

    errors: list[str] = []
    if empty_shards:
        errors.append(f"Empty shard(s): {', '.join(empty_shards)}")
    if overlaps:
        errors.append("Overlapping test(s):\n  " + "\n  ".join(overlaps))
    if missing:
        errors.append("Dropped/uncovered test(s):\n  " + "\n  ".join(missing))
    if extra:
        errors.append("Unexpected extra test(s):\n  " + "\n  ".join(extra))

    shard_names = set(shards.keys())
    expected_iso_shards = {
        name for name, cfg in shards.items() if isinstance(cfg, dict) and cfg.get("run_isolation") is True
    }
    for wf in WORKFLOW_FILES:
        if wf.exists():
            wf_shards_list, wf_iso_shards = _extract_workflow_shards(wf)
            if len(wf_shards_list) != len(set(wf_shards_list)):
                errors.append(f"Workflow {wf.relative_to(ROOT)} has duplicate shard entries: {wf_shards_list}")
            if set(wf_shards_list) != shard_names:
                errors.append(
                    f"Workflow {wf.relative_to(ROOT)} shards {sorted(set(wf_shards_list))} != shards.json {sorted(shard_names)}"
                )
            if wf_iso_shards != expected_iso_shards:
                errors.append(
                    f"Workflow {wf.relative_to(ROOT)} isolation shards {sorted(wf_iso_shards)} != shards.json run_isolation {sorted(expected_iso_shards)}"
                )

    if errors:
        print("E2E SHARD PARTITION CHECK FAILED:\n" + "\n".join(errors), file=sys.stderr)
        return 1

    print(f"OK: {len(shards)} shards form an exact disjoint partition of all {len(all_nodes)} E2E tests (0 dropped, 0 overlapping).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
