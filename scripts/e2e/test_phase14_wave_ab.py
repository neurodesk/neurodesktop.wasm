"""Phase 14: Wave AB — Jupyter AI Lite (Jupyternaut) integration, Neurodesk custom AI tools & skill,
zero-404 MCP manager stub, and hermetic end-to-end tool-calling loop against a loopback OpenAI-compatible SSE server."""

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

EXPECTED_NEURODESK_TOOLS = (
    "neurodesk_workspace_summary",
    "neurodesk_inspect_bids",
    "neurodesk_search_containers",
    "neurodesk_get_tool_descriptor",
    "neurodesk_open_in_niivue",
    "neurodesk_open_tool",
    "neurodesk_pin_container",
)


def _start_mock_openai_server() -> tuple[ThreadingHTTPServer, int, list[dict[str, Any]]]:
    requests_seen: list[dict[str, Any]] = []
    lock = threading.Lock()

    class MockOpenAIHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: object) -> None:
            pass

        def _send_cors_headers(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")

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
            tool_msgs = [m for m in messages if m.get("role") == "tool"]

            self.send_response(200)
            self._send_cors_headers()
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()

            def emit(payload: dict[str, Any]) -> None:
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode("utf-8"))
                self.wfile.flush()

            if len(tool_msgs) == 0:
                emit(
                    {
                        "id": "chatcmpl-wave-ab-1",
                        "object": "chat.completion.chunk",
                        "created": 1700000000,
                        "model": "mock-neurodesk-llm",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "content": None,
                                    "tool_calls": [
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
                                },
                                "finish_reason": None,
                            }
                        ],
                    }
                )
                emit(
                    {
                        "id": "chatcmpl-wave-ab-1",
                        "object": "chat.completion.chunk",
                        "created": 1700000000,
                        "model": "mock-neurodesk-llm",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                    }
                )
            else:
                combined = "\n".join(str(m.get("content", "")) for m in tool_msgs)
                has_probe = "wave_ab_probe.txt" in combined
                has_bet = "bet" in combined.lower()
                has_niivue = '"viewer":"NiiVue"' in combined.replace(" ", "") and '"success":true' in combined.replace(" ", "")
                reply = (
                    f"NEURODESK_WAVE_AB_OK tools={len(tool_msgs)} "
                    f"probe={has_probe} bet={has_bet} niivue={has_niivue}"
                )
                emit(
                    {
                        "id": "chatcmpl-wave-ab-2",
                        "object": "chat.completion.chunk",
                        "created": 1700000001,
                        "model": "mock-neurodesk-llm",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": reply},
                                "finish_reason": None,
                            }
                        ],
                    }
                )
                emit(
                    {
                        "id": "chatcmpl-wave-ab-2",
                        "object": "chat.completion.chunk",
                        "created": 1700000001,
                        "model": "mock-neurodesk-llm",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    }
                )

            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port, requests_seen


def test_39_wave_ab_jupyter_ai_lite_tools_and_agent_loop(smoke: SmokeSession) -> None:
    print("[39/39] Testing Wave AB Jupyter AI Lite (Jupyternaut UI, 7 Neurodesk tools, skill, and loopback SSE agent loop)…")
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

        # Seed /data files for tool execution verification.
        write_workspace_text(page, "wave_ab_probe.txt", "neurodesk ai lite probe\n")
        write_workspace_bytes(page, "wave_ab_brain.nii", make_zero_slope_nifti())

        # Create a new chat in the main area on the Neurodesk default drive.
        chat_card.click()
        tools_btn = lab.locator('button[aria-label*="Tools ("]:visible').first
        tools_btn.wait_for(state="visible", timeout=20000)
        aria = tools_btn.get_attribute("aria-label") or ""
        assert "12/12" in aria, f"Expected 12/12 tools selected (5 built-in + 7 Neurodesk), got: {aria!r}"

        # Open Tools selector popover and assert all 7 Neurodesk tool IDs are listed.
        tools_btn.click()
        for tool_name in EXPECTED_NEURODESK_TOOLS:
            lab.get_by_text(tool_name, exact=True).first.wait_for(state="visible", timeout=5000)
        # Close popover via Escape.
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

        # Send a real prompt in Jupyternaut Chat to trigger our 3 Neurodesk tool calls.
        # (Skip MUI's hidden autosize shadow textarea with aria-hidden="true".)
        chat_input = lab.locator('textarea:not([aria-hidden="true"]):visible').first
        chat_input.wait_for(state="visible", timeout=10000)
        chat_input.click()
        chat_input.fill("Summarize /data, find FSL BET, and open wave_ab_brain.nii in NiiVue.")
        chat_input.press("Enter")

        # First assert the neurodesk_open_in_niivue tool call opened a ready NiiVue tab in the main dock.
        niivue_frames = wait_for_niivue_frames(page, expected_count=1, timeout_s=20.0)
        assert len(niivue_frames) >= 1, "Expected neurodesk_open_in_niivue to open a ready NiiVue viewer"

        # Switch back to the chat tab (covered by the newly opened NiiVue tab) and assert the final reply.
        lab.locator('.lm-TabBar-tab:has-text(".chat")').first.click()
        expected_reply = "NEURODESK_WAVE_AB_OK tools=3 probe=True bet=True niivue=True"
        lab.get_by_text(expected_reply).first.wait_for(state="visible", timeout=30000)

        # Inspect the captured LLM requests to verify schemas and the Neurodesk skill.
        assert len(requests_seen) == 2, f"Expected 2 LLM turns (tool_calls + final), saw {len(requests_seen)}"
        first_body = requests_seen[0]["body"]
        sent_tools = {t.get("function", {}).get("name") for t in first_body.get("tools", [])}
        missing_tools = set(EXPECTED_NEURODESK_TOOLS) - sent_tools
        assert not missing_tools, f"Neurodesk tools missing from LLM request payload: {sorted(missing_tools)}"

        sys_text = "\n".join(
            str(m.get("content", "")) for m in first_body.get("messages", []) if m.get("role") == "system"
        )
        assert "neurodesk-neuroimaging" in sys_text, "Expected neurodesk-neuroimaging skill in LLM system prompt"

        assert not http_errors, f"Unexpected HTTP >=400 responses during Wave AB test: {http_errors}"
    finally:
        close_context_safely(ctx)
        mock_server.shutdown()
        mock_server.server_close()
