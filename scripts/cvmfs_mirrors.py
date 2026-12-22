"""Shared CVMFS Stratum-1 mirror 5xx failover filter for live-VM smoke and E2E scripts.

Kept in 1:1 parity with `src/repository.ts` (enforced by `scripts/tests/wave-ag-all-tracks.test.ts`).
"""

from __future__ import annotations

import re
import urllib.parse

_HTTP_5XX_RE = re.compile(r"\bstatus of 5\d\d\b", re.IGNORECASE)

# Exact configured Neurodesk CVMFS Stratum-1 mirror hostnames (1:1 parity with `src/repository.ts`).
CVMFS_MIRROR_HOSTS: frozenset[str] = frozenset({
    "s1brisbane-cvmfs.openhtc.io",
    "s1perth-cvmfs.openhtc.io",
    "s1fnal-cvmfs.openhtc.io",
    "s1bnl-cvmfs.openhtc.io",
    "s1nikhef-cvmfs.openhtc.io",
    "s1ral-cvmfs.openhtc.io",
})

CVMFS_REPO_PATH_PREFIX = "/cvmfs/neurodesk.ardc.edu.au/"


def is_benign_cvmfs_mirror_5xx(text: str, url: str) -> bool:
    """Returns True only for transient HTTP 5xx responses (e.g. Cloudflare 521) from one of
    the configured HTTPS CVMFS Stratum-1 mirror origins under `/cvmfs/neurodesk.ardc.edu.au/`
    when live-VM multi-mirror failover succeeds.

    Never suppresses loopback, non-mirror, non-repository-path, explicit-port,
    non-HTTPS, JS exception, or HTTP 4xx errors.
    """
    if not _HTTP_5XX_RE.search(text) or not url:
        return False
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.port is not None:
        return False
    host = (parsed.hostname or "").lower()
    return host in CVMFS_MIRROR_HOSTS and parsed.path.startswith(CVMFS_REPO_PATH_PREFIX)
