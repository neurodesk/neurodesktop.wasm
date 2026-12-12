"""Phase 14: Wave AB — Jupyter AI Lite (Jupyternaut) integration, Neurodesk custom AI tools & skill,
zero-404 MCP manager stub, command/tool approval gates, and hermetic end-to-end tool-calling loop
against a loopback OpenAI-compatible SSE server."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .fixtures import make_zero_slope_nifti
from .harness import (
    SmokeSession,
    close_context_safely,
    wait_for_jupyter_frame,
    wait_for_niivue_frames,
    wire_aux_context,
    write_workspace_bytes,
    write_workspace_text,
)

EXPECTED_NEURODESK_TOOL_SCHEMAS: dict[str, tuple[set[str], set[str]]] = {
    "neurodesk_workspace_summary": ({"path", "maxDepth", "maxEntries"}, set()),
    "neurodesk_inspect_bids": ({"path"}, {"path"}),
    "neurodesk_search_containers": ({"query", "includeCatalog", "limit"}, set()),
    "neurodesk_get_tool_descriptor": ({"id"}, {"id"}),
    "neurodesk_open_in_niivue": ({"path"}, {"path"}),
    "neurodesk_open_tool": ({"tool"}, {"tool"}),
    "neurodesk_pin_container": ({"path", "tool", "version", "build", "clear"}, {"path"}),
    "neurodesk_inspect_nifti_header": ({"path"}, {"path"}),
    "neurodesk_inspect_eeg_header": ({"path"}, {"path"}),
    "neurodesk_create_pipeline": ({"name", "outputPath", "steps"}, {"name", "steps"}),
    "neurodesk_run_boutiques_tool": ({"descriptorId", "values"}, {"descriptorId", "values"}),
}


def _parse_tool_json(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    raise AssertionError(f"Expected JSON object tool output, got: {raw!r}")


def _start_mock_openai_server() -> tuple[ThreadingHTTPServer, int, list[dict[str, Any]]]:
    requests_seen: list[dict[str, Any]] = []
    lock = threading.Lock()

    class MockOpenAIHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def _send_cors_headers(self) -> None:
            # Standard CORS headers only (no CORP header, matching real LLM providers).
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors_headers()
            self.end_headers()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            body = json.loads(raw)
            with lock:
                requests_seen.append({"path": self.path, "body": body})
            messages = body.get("messages", [])
            user_msgs = [m for m in messages if m.get("role") == "user"]
            tool_by_id = {
                str(m.get("tool_call_id")): m.get("content", "")
                for m in messages
                if m.get("role") == "tool" and m.get("tool_call_id")
            }

            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit(payload: dict[str, Any]) -> None:
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
                self.wfile.flush()

            def emit_tool_calls(turn_id: str, calls: list[dict[str, Any]]) -> None:
                emit(
                    {
                        "id": turn_id,
                        "object": "chat.completion.chunk",
                        "created": 1700000000,
                        "model": "mock-neurodesk-llm",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": None, "tool_calls": calls},
                                "finish_reason": None,
                            }
                        ],
                    }
                )
                emit(
                    {
                        "id": turn_id,
                        "object": "chat.completion.chunk",
                        "created": 1700000000,
                        "model": "mock-neurodesk-llm",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                    }
                )

            def emit_text(turn_id: str, text: str) -> None:
                emit(
                    {
                        "id": turn_id,
                        "object": "chat.completion.chunk",
                        "created": 1700000001,
                        "model": "mock-neurodesk-llm",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": text},
                                "finish_reason": None,
                            }
                        ],
                    }
                )
                emit(
                    {
                        "id": turn_id,
                        "object": "chat.completion.chunk",
                        "created": 1700000001,
                        "model": "mock-neurodesk-llm",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    }
                )

            if len(user_msgs) == 1:
                if not {"call_ws_1", "call_search_1", "call_niivue_1"}.issubset(tool_by_id):
                    emit_tool_calls(
                        "chatcmpl-wave-ab-1",
                        [
                            {
                                "index": 0,
                                "id": "call_ws_1",
                                "type": "function",
                                "function": {
                                    "name": "neurodesk_workspace_summary",
                                    "arguments": json.dumps({"maxEntries": 30}),
                                },
                            },
                            {
                                "index": 1,
                                "id": "call_search_1",
                                "type": "function",
                                "function": {
                                    "name": "neurodesk_search_containers",
                                    "arguments": json.dumps({"query": "bet", "includeCatalog": False}),
                                },
                            },
                            {
                                "index": 2,
                                "id": "call_niivue_1",
                                "type": "function",
                                "function": {
                                    "name": "neurodesk_open_in_niivue",
                                    "arguments": json.dumps({"path": "wave_ab_brain.nii"}),
                                },
                            },
                        ],
                    )
                else:
                    ws = _parse_tool_json(tool_by_id["call_ws_1"])
                    search = _parse_tool_json(tool_by_id["call_search_1"])
                    niivue = _parse_tool_json(tool_by_id["call_niivue_1"])
                    probe_ok = (
                        ws.get("success") is True
                        and ws.get("root") == "/data"
                        and any(
                            isinstance(e, dict) and e.get("path") == "wave_ab_probe.txt"
                            for e in ws.get("entries", [])
                        )
                    )
                    bet_ok = search.get("success") is True and any(
                        isinstance(t, dict) and t.get("id") == "fsl-bet"
                        for t in search.get("boutiquesTools", [])
                    )
                    niivue_ok = (
                        niivue.get("success") is True
                        and niivue.get("viewer") == "NiiVue"
                        and niivue.get("opened") == "/data/wave_ab_brain.nii"
                    )
                    emit_text(
                        "chatcmpl-wave-ab-2",
                        f"NEURODESK_WAVE_AB_OK probe={probe_ok} bet={bet_ok} niivue={niivue_ok}",
                    )
            elif len(user_msgs) == 2:
                if "call_exec_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-3",
                        [
                            {
                                "index": 0,
                                "id": "call_exec_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "jupyterlab-ai-commands:execute-in-kernel",
                                            "args": {"kernelId": "wave-ab-test-kernel", "code": "1 + 1"},
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    exec_denied = "denied" in str(tool_by_id["call_exec_1"]).lower()
                    emit_text("chatcmpl-wave-ab-4", f"NEURODESK_EXEC_DENIED_OK denied={exec_denied}")
            elif len(user_msgs) == 3:
                if "call_pin_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-5",
                        [
                            {
                                "index": 0,
                                "id": "call_pin_1",
                                "type": "function",
                                "function": {
                                    "name": "neurodesk_pin_container",
                                    "arguments": json.dumps(
                                        {"path": "wave_ab_pin_test.ipynb", "tool": "fsl"}
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    pin_denied = "denied" in str(tool_by_id["call_pin_1"]).lower()
                    emit_text("chatcmpl-wave-ab-6", f"NEURODESK_PIN_DENIED_OK denied={pin_denied}")
            elif len(user_msgs) == 4:
                if "call_del_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-7",
                        [
                            {
                                "index": 0,
                                "id": "call_del_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "jupyterlab-ai-commands:delete-file",
                                            "args": {"filePath": "wave_ab_probe.txt"},
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    del_denied = "denied" in str(tool_by_id["call_del_1"]).lower()
                    emit_text("chatcmpl-wave-ab-8", f"NEURODESK_DELETE_DENIED_OK denied={del_denied}")
            elif len(user_msgs) == 5:
                if "call_docdel_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-9",
                        [
                            {
                                "index": 0,
                                "id": "call_docdel_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "docmanager:delete-file",
                                            "args": {"path": "wave_ab_probe.txt"},
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    docdel_denied = "denied" in str(tool_by_id["call_docdel_1"]).lower()
                    emit_text("chatcmpl-wave-ab-10", f"NEURODESK_DOCDEL_DENIED_OK denied={docdel_denied}")
            elif len(user_msgs) == 6:
                if "call_meta_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-11",
                        [
                            {
                                "index": 0,
                                "id": "call_meta_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "apputils:run-first-enabled",
                                            "args": {
                                                "commands": ["docmanager:delete-file"],
                                                "args": {"path": "wave_ab_probe.txt"},
                                            },
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    meta_res = _parse_tool_json(tool_by_id["call_meta_1"])
                    meta_blocked = meta_res.get("success") is False and "blocked" in str(
                        meta_res.get("error", "")
                    ).lower()
                    emit_text("chatcmpl-wave-ab-12", f"NEURODESK_META_BLOCKED_OK blocked={meta_blocked}")
            elif len(user_msgs) == 7:
                if "call_delcell_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-13",
                        [
                            {
                                "index": 0,
                                "id": "call_delcell_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "jupyterlab-ai-commands:delete-cell",
                                            "args": {
                                                "notebookPath": "wave_ab_pin_test.ipynb",
                                                "cellId": "wave-ab-cell-1",
                                            },
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    delcell_denied = "denied" in str(tool_by_id["call_delcell_1"]).lower()
                    emit_text("chatcmpl-wave-ab-14", f"NEURODESK_DELCELL_DENIED_OK denied={delcell_denied}")
            else:
                if "call_pin_approve_1" not in tool_by_id:
                    emit_tool_calls(
                        "chatcmpl-wave-ab-15",
                        [
                            {
                                "index": 0,
                                "id": "call_pin_approve_1",
                                "type": "function",
                                "function": {
                                    "name": "execute_command",
                                    "arguments": json.dumps(
                                        {
                                            "commandId": "neurodesk:pin-notebook-container",
                                            "args": {"path": "wave_ab_pin_test.ipynb", "tool": "niimath"},
                                        }
                                    ),
                                },
                            }
                        ],
                    )
                else:
                    pin_res = _parse_tool_json(tool_by_id["call_pin_approve_1"])
                    pin_ok = pin_res.get("success") is True and pin_res.get("commandId") == "neurodesk:pin-notebook-container"
                    emit_text("chatcmpl-wave-ab-16", f"NEURODESK_PIN_APPROVED_OK ok={pin_ok}")

            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port, requests_seen


def test_39_wave_ab_jupyter_ai_lite_tools_and_agent_loop(smoke: SmokeSession) -> None:
    print(
        "[39/39] Testing Wave AB Jupyter AI Lite (Jupyternaut UI, 7 Neurodesk tools, skill, "
        "approval gates, and loopback SSE agent loop)…"
    )
    mock_server, mock_port, requests_seen = _start_mock_openai_server()
    ctx = wire_aux_context(smoke)
    http_errors: list[str] = []

    try:
        page = ctx.new_page()
        page.on(
            "response",
            lambda r: http_errors.append(f"{r.status} {r.url}") if r.status >= 400 else None,
        )

        target_url = f"{smoke.url}?skip-welcome=1" if "?" not in smoke.url else f"{smoke.url}&skip-welcome=1"
        page.goto(target_url, wait_until="domcontentloaded")
        lab = wait_for_jupyter_frame(page, timeout_s=60.0)
        lab.locator(".jp-Launcher").first.wait_for(state="visible", timeout=30000)

        # Verify Launcher card & Chat sidebar are present, then open a new chat in the main area
        # (so the full chat input toolbar is visible rather than collapsed into a narrow sidebar overflow).
        lab.locator('[title="Jupyter Chat"]').first.wait_for(state="visible", timeout=10000)
        chat_card = lab.locator('.jp-LauncherCard[title*="chat" i], .jp-LauncherCard:has-text("Chat")').first
        chat_card.wait_for(state="visible", timeout=10000)

        # Seed /data files for tool execution and approval-denial verification.
        write_workspace_text(page, "wave_ab_probe.txt", "neurodesk ai lite probe\n")
        write_workspace_bytes(page, "wave_ab_brain.nii", make_zero_slope_nifti())
        write_workspace_text(
            page,
            "wave_ab_pin_test.ipynb",
            json.dumps(
                {
                    "cells": [
                        {
                            "cell_type": "code",
                            "id": "wave-ab-cell-1",
                            "metadata": {},
                            "outputs": [],
                            "execution_count": None,
                            "source": ["print('keep me')\n"],
                        }
                    ],
                    "metadata": {},
                    "nbformat": 4,
                    "nbformat_minor": 5,
                }
            ),
        )

        # Create a new chat in the main area on the Neurodesk default drive.
        chat_card.click()
        # Wait for the React effect to auto-select all 20 tools (5 built-in + 15 Neurodesk).
        tools_btn = lab.locator('button[aria-label*="20/20"]:visible').first
        tools_btn.wait_for(state="visible", timeout=20000)
        aria = tools_btn.get_attribute("aria-label") or ""
        assert "20/20" in aria, f"Expected 20/20 tools selected (5 built-in + 15 Neurodesk), got: {aria!r}"

        # Open Tools selector popover and assert all 7 Neurodesk tool IDs are listed.
        tools_btn.click()
        for tool_name in EXPECTED_NEURODESK_TOOL_SCHEMAS:
            lab.get_by_text(tool_name, exact=True).first.wait_for(state="visible", timeout=5000)
        page.keyboard.press("Escape")

        # Open AI Settings and configure the Generic (OpenAI-compatible) provider to our loopback mock server.
        lab.get_by_role("button", name="Open AI Settings").first.click()
        add_provider_btn = lab.get_by_role("button", name="Add Provider").first
        add_provider_btn.wait_for(state="visible", timeout=15000)
        add_provider_btn.click()

        dialog = lab.locator('[role="dialog"]').first
        dialog.wait_for(state="visible", timeout=10000)
        dialog.locator('[role="combobox"]').first.click()
        lab.get_by_role("option", name="Generic (OpenAI-compatible)").click()

        dialog.get_by_placeholder("e.g., My Anthropic Config, Work Provider").fill("Local Mock LLM")
        dialog.get_by_placeholder("Select or type a model ID").fill("mock-neurodesk-llm")
        dialog.get_by_placeholder("Enter your API key...").fill("sk-mock-local")
        dialog.get_by_placeholder("https://api.example.com/v1").fill(f"http://127.0.0.1:{mock_port}/v1")
        dialog.get_by_role("button", name="Add").click()
        dialog.wait_for(state="hidden", timeout=10000)

        # Switch back from the AI Settings tab to the chat tab in the main dock.
        lab.locator('.lm-TabBar-tab:has-text(".chat")').first.click()

        # Turn 1: trigger 3 Neurodesk tool calls and verify real execution + NiiVue viewer opening.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.wait_for(state="visible", timeout=10000)
        chat_input.click()
        chat_input.fill("Summarize /data, find FSL BET, and open wave_ab_brain.nii in NiiVue.")
        chat_input.press("Enter")

        niivue_frames = wait_for_niivue_frames(page, expected_count=1, timeout_s=20.0)
        assert len(niivue_frames) >= 1, "Expected neurodesk_open_in_niivue to open a ready NiiVue viewer"

        # Switch back to the chat tab (covered by the newly opened NiiVue tab) and assert the correlated reply.
        lab.locator('.lm-TabBar-tab:has-text(".chat")').first.click()
        lab.get_by_text("NEURODESK_WAVE_AB_OK probe=True bet=True niivue=True").first.wait_for(
            state="visible", timeout=30000
        )

        # Turn 2: verify `jupyterlab-ai-commands:execute-in-kernel` requires explicit approval
        # and rejecting it prevents execution.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Run gated kernel command.")
        chat_input.press("Enter")

        reject_btn = lab.locator("button.jp-ai-tool-call-permission-btn-reject-once:visible").first
        reject_btn.wait_for(state="visible", timeout=20000)
        reject_btn.click()
        reject_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_EXEC_DENIED_OK denied=True").first.wait_for(
            state="visible", timeout=30000
        )

        # Turn 3: verify `neurodesk_pin_container` (`needsApproval: true`) requires explicit
        # approval and rejecting it leaves the notebook metadata untouched.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Pin container to notebook.")
        chat_input.press("Enter")

        reject_btn = lab.locator("button.jp-ai-tool-call-permission-btn-reject-once:visible").first
        reject_btn.wait_for(state="visible", timeout=20000)
        reject_btn.click()
        reject_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_PIN_DENIED_OK denied=True").first.wait_for(
            state="visible", timeout=30000
        )

        # Confirm the notebook on /data remained untouched after rejecting neurodesk_pin_container.
        nb_after = page.evaluate(
            """async () => {
              const raw = await window.__neurodesk.read("wave_ab_pin_test.ipynb");
              return JSON.parse(new TextDecoder().decode(raw));
            }"""
        )
        assert nb_after.get("metadata") == {}, (
            f"Expected rejected neurodesk_pin_container not to modify notebook metadata, got: {nb_after}"
        )

        # Turn 4: verify `jupyterlab-ai-commands:delete-file` requires explicit approval
        # and rejecting it preserves the target file in `/data`.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Delete workspace file.")
        chat_input.press("Enter")

        reject_btn = lab.locator("button.jp-ai-tool-call-permission-btn-reject-once:visible").first
        reject_btn.wait_for(state="visible", timeout=20000)
        reject_btn.click()
        reject_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_DELETE_DENIED_OK denied=True").first.wait_for(
            state="visible", timeout=30000
        )

        probe_after = page.evaluate(
            """async () => {
              const raw = await window.__neurodesk.read("wave_ab_probe.txt");
              return new TextDecoder().decode(raw);
            }"""
        )
        assert probe_after == "neurodesk ai lite probe\n", (
            f"Expected rejected delete-file to preserve wave_ab_probe.txt, got: {probe_after!r}"
        )

        # Turn 5: verify `docmanager:delete-file` ALSO requires explicit approval
        # and rejecting it preserves the target file in `/data`.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Delete via docmanager.")
        chat_input.press("Enter")

        reject_btn = lab.locator("button.jp-ai-tool-call-permission-btn-reject-once:visible").first
        reject_btn.wait_for(state="visible", timeout=20000)
        reject_btn.click()
        reject_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_DOCDEL_DENIED_OK denied=True").first.wait_for(
            state="visible", timeout=30000
        )

        # Turn 6: verify generic meta-command dispatcher (`apputils:run-first-enabled`)
        # is hard-blocked before execution and cannot delete files or bypass approval.
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Attempt meta dispatcher.")
        chat_input.press("Enter")

        lab.get_by_text("NEURODESK_META_BLOCKED_OK blocked=True").first.wait_for(
            state="visible", timeout=30000
        )

        probe_final = page.evaluate(
            """async () => {
              const raw = await window.__neurodesk.read("wave_ab_probe.txt");
              return new TextDecoder().decode(raw);
            }"""
        )
        assert probe_final == "neurodesk ai lite probe\n", (
            f"Expected docmanager:delete-file rejection and meta-dispatcher block to preserve wave_ab_probe.txt, got: {probe_final!r}"
        )

        # Turn 7: verify `jupyterlab-ai-commands:delete-cell` requires explicit approval
        # and rejecting it preserves the targeted cell (`wave-ab-cell-1`).
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Delete notebook cell.")
        chat_input.press("Enter")

        reject_btn = lab.locator("button.jp-ai-tool-call-permission-btn-reject-once:visible").first
        reject_btn.wait_for(state="visible", timeout=20000)
        reject_btn.click()
        reject_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_DELCELL_DENIED_OK denied=True").first.wait_for(
            state="visible", timeout=30000
        )

        nb_after_delcell = page.evaluate(
            """async () => {
              const raw = await window.__neurodesk.read("wave_ab_pin_test.ipynb");
              return JSON.parse(new TextDecoder().decode(raw));
            }"""
        )
        assert len(nb_after_delcell.get("cells", [])) == 1, (
            f"Expected rejected delete-cell to preserve wave-ab-cell-1, got: {nb_after_delcell}"
        )
        assert nb_after_delcell["cells"][0].get("id") == "wave-ab-cell-1", (
            f"Expected preserved cell id 'wave-ab-cell-1', got: {nb_after_delcell['cells'][0]}"
        )

        # Turn 8: verify APPROVING a gated `execute_command` passes per-toolCallId + input
        # approval verification and executes cleanly (`neurodesk:pin-notebook-container` -> `niimath`).
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.click()
        chat_input.fill("Approve pinning niimath.")
        chat_input.press("Enter")

        approve_btn = lab.locator("button.jp-ai-tool-call-permission-btn-allow-once:visible").first
        approve_btn.wait_for(state="visible", timeout=20000)
        approve_btn.click()
        approve_btn.wait_for(state="detached", timeout=10000)
        lab.get_by_text("NEURODESK_PIN_APPROVED_OK ok=True").first.wait_for(
            state="visible", timeout=30000
        )

        nb_pinned = page.evaluate(
            """async () => {
              const raw = await window.__neurodesk.read("wave_ab_pin_test.ipynb");
              return JSON.parse(new TextDecoder().decode(raw));
            }"""
        )
        assert nb_pinned.get("metadata", {}).get("neurodesk", {}).get("tool") == "niimath", (
            f"Expected approved execute_command pin to update notebook metadata, got: {nb_pinned}"
        )
        assert len(nb_pinned.get("cells", [])) == 1 and nb_pinned["cells"][0].get("id") == "wave-ab-cell-1", (
            f"Expected cell wave-ab-cell-1 to remain intact after pinning, got: {nb_pinned}"
        )

        # Inspect transmitted tool schemas and system prompt on the first LLM request.
        assert len(requests_seen) == 16, f"Expected 16 LLM turns across 8 prompts, saw {len(requests_seen)}"
        first_body = requests_seen[0]["body"]
        tools_by_name = {
            t.get("function", {}).get("name"): t.get("function", {})
            for t in first_body.get("tools", [])
            if isinstance(t, dict)
        }
        for tool_name, (expected_props, expected_req) in EXPECTED_NEURODESK_TOOL_SCHEMAS.items():
            assert tool_name in tools_by_name, f"Tool {tool_name} missing from LLM request"
            params = tools_by_name[tool_name].get("parameters", {})
            assert params.get("type") == "object", f"{tool_name} parameters.type != 'object': {params}"
            actual_props = set((params.get("properties") or {}).keys())
            assert expected_props.issubset(actual_props), (
                f"{tool_name} missing properties {expected_props - actual_props} (got {actual_props})"
            )
            actual_req = set(params.get("required") or [])
            assert expected_req == actual_req, (
                f"{tool_name} required mismatch: expected {expected_req}, got {actual_req}"
            )

        sys_text = "\n".join(
            str(m.get("content", "")) for m in first_body.get("messages", []) if m.get("role") == "system"
        )
        assert "neurodesk-neuroimaging" in sys_text, "Expected neurodesk-neuroimaging skill in LLM system prompt"

        assert not http_errors, f"Unexpected HTTP >=400 responses during Wave AB test: {http_errors}"
    finally:
        close_context_safely(ctx)
        mock_server.shutdown()
        mock_server.server_close()
