import assert from "node:assert/strict";
import { describe, it } from "node:test";
import xtermPkg from "@xterm/xterm";
import type { Pty } from "unkernel";
import { ShellSession } from "../../src/app/terminal-session.ts";
import { deferred } from "./helpers/deferred.ts";

const TerminalCtor =
  (xtermPkg as unknown as { Terminal?: typeof import("@xterm/xterm").Terminal; default?: { Terminal?: typeof import("@xterm/xterm").Terminal } }).Terminal ??
  (xtermPkg as unknown as { default: { Terminal: typeof import("@xterm/xterm").Terminal } }).default.Terminal;

interface FakePty {
  pty: Pty;
  written: string[];
  kills: string[];
  pushOutput: (text: string) => void;
  closeOutput: () => void;
}

function makeFakePty(): FakePty {
  const written: string[] = [];
  const kills: string[] = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const output = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const encoder = new TextEncoder();
  const ended = deferred<void>();
  let closed = false;
  const closeOutput = () => {
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {}
    ended.resolve();
  };
  const pty = {
    output,
    ended: ended.promise,
    exitCode: 0,
    async write(data: string) {
      written.push(data);
    },
    resize() {},
    kill(sig = "HUP") {
      kills.push(sig);
      closeOutput();
    },
  } as unknown as Pty;
  return {
    pty,
    written,
    kills,
    pushOutput(text: string) {
      if (!closed) controller.enqueue(encoder.encode(text));
    },
    closeOutput,
  };
}

function flushXterm(term: import("@xterm/xterm").Terminal): Promise<void> {
  return new Promise((resolve) => term.write("", resolve));
}

describe("Wave Z Track 2 — ShellSession with real @xterm/xterm Terminal", () => {
  it("queues reset behind pending old output so the new banner survives on buffer line 0", async () => {
    const term = new TerminalCtor({ cols: 80, rows: 24 });
    const sawOutput = deferred<void>();
    const session = new ShellSession(term, () => sawOutput.resolve());
    try {
      const p1 = makeFakePty();
      const run1 = session.start("old-build", async () => p1.pty);
      await new Promise((r) => setTimeout(r, 10));
      p1.pushOutput("OLD_MODULES_LEAK_LINE_1\r\nOLD_MODULES_LEAK_LINE_2\r\n");
      // Wait until ShellSession has actually handed the chunk to term.write() so xterm
      // buffers it in its internal write queue BEFORE detachForSwitch queues reset().
      await sawOutput.promise;
      session.detachForSwitch("Switching to new container…", true);
      await flushXterm(term);

      const line0 = term.buffer.active.getLine(0)?.translateToString(true) ?? "";
      const allLines: string[] = [];
      for (let i = 0; i < 10; i++) {
        allLines.push(term.buffer.active.getLine(i)?.translateToString(true) ?? "");
      }
      assert.equal(line0, "Switching to new container…");
      assert.ok(!allLines.join("\n").includes("OLD_MODULES_LEAK"), "old output must not survive after queued reset");
      assert.deepEqual(p1.kills, ["HUP"]);
      await run1;
    } finally {
      session.dispose();
    }
  });

  it("rapid start() cancels an in-flight open(), sends HUP to the stale PTY, and drops stale output", async () => {
    const term = new TerminalCtor({ cols: 80, rows: 24 });
    const session = new ShellSession(term);
    try {
      const open1 = deferred<Pty>();
      const p1 = makeFakePty();
      const p2 = makeFakePty();

      const run1 = session.start("build-A", () => open1.promise);
      const run2 = session.start("build-B", async () => p2.pty);

      // Now resolve the stale first open AFTER build-B started.
      open1.resolve(p1.pty);
      await run1;

      assert.deepEqual(p1.kills, ["HUP"], "stale PTY must be killed immediately");
      assert.equal(session.running, true);

      p2.pushOutput("HELLO_FROM_B\r\n");
      await new Promise((r) => setTimeout(r, 10));
      await flushXterm(term);

      let text = "";
      for (let i = 0; i < 6; i++) {
        text += (term.buffer.active.getLine(i)?.translateToString(true) ?? "") + "\n";
      }
      assert.ok(text.includes("HELLO_FROM_B"));
      assert.ok(!text.includes("build-A"));

      p2.closeOutput();
      await run2;
    } finally {
      session.dispose();
    }
  });

  it("buffers type() while starting, flushes once PTY opens, and failStart() clears queued input", async () => {
    const term = new TerminalCtor({ cols: 80, rows: 24 });
    const session = new ShellSession(term);
    try {
      const open1 = deferred<Pty>();
      const p1 = makeFakePty();
      const run1 = session.start("build-A", () => open1.promise);
      session.type("ls -la\r");
      session.type("pwd\r");
      open1.resolve(p1.pty);
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(p1.written, ["ls -la\r", "pwd\r"]);
      p1.closeOutput();
      await run1;

      // Now detach + queue input + failStart -> must not deliver to a later shell.
      session.detachForSwitch("Loading…", true);
      session.type("should-be-cleared\r");
      session.failStart("boom");
      const p2 = makeFakePty();
      const run2 = session.start("build-B", async () => p2.pty);
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(p2.written, []);
      p2.closeOutput();
      await run2;
    } finally {
      session.dispose();
    }
  });

  it("dispose() before a queued reset callback fires does not throw", async () => {
    const term = new TerminalCtor({ cols: 80, rows: 24 });
    const session = new ShellSession(term);
    session.detachForSwitch("Closing…", false);
    assert.doesNotThrow(() => session.dispose());
    await new Promise((r) => setTimeout(r, 20));
  });
});
