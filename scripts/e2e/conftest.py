"""Shared pytest options, session-scoped Playwright browser/server fixture, and error-gate hooks."""

from __future__ import annotations

from collections.abc import Generator
from pathlib import Path

import pytest

from .harness import SmokeSession, create_smoke_session


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("neurodesk-e2e", "Neurodesk JupyterLite Playwright E2E options")
    group.addoption(
        "--url",
        action="store",
        default=None,
        help="Existing jupyter.html URL (default: serve dist/ locally with COOP/COEP headers)",
    )
    group.addoption(
        "--skip-vm",
        action="store_true",
        default=False,
        help="Skip live Linux VM / CVMFS container / live Pyodide tests and enforce hermetic localhost-only routing",
    )
    group.addoption(
        "--trace-dir",
        action="store",
        default=None,
        help="Optional directory to save Playwright trace.zip, failure.png, and errors.txt on failure",
    )


def _collect_new_browser_errors(session: SmokeSession) -> list[str]:
    new_ext = session.blocked_external[session.checked_ext:]
    new_console = session.console_errors[session.checked_console:]
    new_page = session.page_errors[session.checked_page:]
    session.checked_ext = len(session.blocked_external)
    session.checked_console = len(session.console_errors)
    session.checked_page = len(session.page_errors)
    problems: list[str] = []
    if new_ext:
        problems.append(f"--skip-vm attempted external request(s): {new_ext}")
    if new_console:
        problems.append(f"console.error detected: {new_console}")
    if new_page:
        problems.append(f"pageerror detected: {new_page}")
    return problems


def _format_failure_summary(rep: pytest.TestReport) -> str:
    reprcrash = getattr(getattr(rep, "longrepr", None), "reprcrash", None)
    if reprcrash is not None:
        path = getattr(reprcrash, "path", "")
        lineno = getattr(reprcrash, "lineno", "")
        message = getattr(reprcrash, "message", "")
        if message:
            loc = f"{Path(path).name}:{lineno}: " if path else ""
            return f"{loc}{message}"[:500]
    text = rep.longreprtext.strip()
    if len(text) <= 500:
        return text
    return text[-500:]


@pytest.fixture(scope="session")
def smoke(request: pytest.FixtureRequest) -> Generator[SmokeSession, None, None]:
    url = request.config.getoption("--url")
    skip_vm = bool(request.config.getoption("--skip-vm"))
    trace_raw = request.config.getoption("--trace-dir")
    trace_dir = Path(trace_raw) if trace_raw else None

    session = create_smoke_session(url=url, skip_vm=skip_vm, trace_dir=trace_dir)
    request.config._neurodesk_smoke_session = session  # type: ignore[attr-defined]
    try:
        # Fail immediately on boot-time errors before any test body executes.
        boot_problems = _collect_new_browser_errors(session)
        if boot_problems:
            msg = "; ".join(boot_problems)
            session.record_failure(f"session boot: {msg}", label="boot")
            pytest.fail("session boot: " + msg)
        yield session
    finally:
        session.close()
        teardown_problems = _collect_new_browser_errors(session)
        if teardown_problems:
            msg = "; ".join(teardown_problems)
            session.had_failure = True
            session._teardown_recorded = True  # type: ignore[attr-defined]
            session.failure_reasons.append(f"session teardown: {msg}")
            session.write_error_log()
            pytest.fail("session teardown: " + msg)


@pytest.hookimpl(tryfirst=True, hookwrapper=True)
def pytest_runtest_makereport(item: pytest.Item, call: pytest.CallInfo[object]) -> Generator[None, object, None]:
    outcome = yield
    rep = outcome.get_result()
    if rep.when in ("setup", "call", "teardown") and rep.failed:
        session: SmokeSession | None = getattr(item.config, "_neurodesk_smoke_session", None)
        if rep.when == "teardown" and (
            getattr(item, "_nd_gate_recorded", False)
            or getattr(session, "_teardown_recorded", False)
        ):
            return
        if session is not None:
            summary = _format_failure_summary(rep)
            if not any(summary in r for r in session.failure_reasons):
                session.record_failure(f"{item.nodeid} ({rep.when}): {summary}", label=item.name)
                session.write_error_log()


@pytest.fixture(autouse=True)
def assert_clean_browser(request: pytest.FixtureRequest, smoke: SmokeSession) -> Generator[None, None, None]:
    """Enforces 0 console errors, 0 page errors, and 0 blocked external requests after every phase."""
    yield
    problems = _collect_new_browser_errors(smoke)
    if problems:
        # Record screenshot BEFORE pytest.fail() because on the final test, pytest tears down the
        # session-scoped `smoke` fixture (closing the page) before pytest_runtest_makereport runs.
        msg = "; ".join(problems)
        request.node._nd_gate_recorded = True  # type: ignore[attr-defined]
        smoke.record_failure(f"{request.node.nodeid} (browser-gate): {msg}", label=f"{request.node.name}_gate")
        smoke.write_error_log()
        pytest.fail("\n".join(problems))
