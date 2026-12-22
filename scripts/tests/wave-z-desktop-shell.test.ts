import assert from "node:assert/strict";
import test from "node:test";
import {
  createSessionLog,
  latchEarlyClicks,
  showRuntimeLoadFailure,
} from "../../src/desktop-shell.ts";
import { installMiniDom } from "./helpers/mini-dom.ts";

test("Wave Z Track 1A: latchEarlyClicks replays only the last clicked trigger once and clears aria-busy", () => {
  const dom = installMiniDom();
  try {
    const appsBtn = dom.register("button", "apps-open");
    const cacheBtn = dom.register("button", "cache-open");
    const latch = latchEarlyClicks(["#apps-open", "#cache-open"]);

    // Early clicks while runtime is still loading are captured and latched.
    appsBtn.click();
    assert.equal(appsBtn.getAttribute("aria-busy"), "true");
    cacheBtn.click();
    assert.equal(cacheBtn.getAttribute("aria-busy"), "true");

    // Runtime attaches real click listeners before replay().
    const opened: string[] = [];
    appsBtn.addEventListener("click", () => opened.push("apps"));
    cacheBtn.addEventListener("click", () => opened.push("cache"));

    latch.replay();
    assert.deepEqual(opened, ["cache"], "only the most recent early click should replay");
    assert.equal(appsBtn.getAttribute("aria-busy"), null);
    assert.equal(cacheBtn.getAttribute("aria-busy"), null);

    // Second replay is a no-op; subsequent direct clicks work normally.
    latch.replay();
    assert.deepEqual(opened, ["cache"]);
    appsBtn.click();
    assert.deepEqual(opened, ["cache", "apps"]);
  } finally {
    dom.restore();
  }
});

test("Wave Z Track 1A: latchEarlyClicks replay with no clicks is a no-op and dispose clears busy", () => {
  const dom = installMiniDom();
  try {
    const appsBtn = dom.register("button", "apps-open");
    const latch1 = latchEarlyClicks(["#apps-open"]);
    let count = 0;
    appsBtn.addEventListener("click", () => count++);
    latch1.replay();
    assert.equal(count, 0);

    const latch2 = latchEarlyClicks(["#apps-open"]);
    appsBtn.click();
    assert.equal(appsBtn.getAttribute("aria-busy"), "true");
    latch2.dispose();
    assert.equal(appsBtn.getAttribute("aria-busy"), null);
    assert.equal(count, 0);
  } finally {
    dom.restore();
  }
});

test("Wave Z Track 1A: showRuntimeLoadFailure surfaces error, hides progress, and enables retry once", () => {
  const dom = installMiniDom();
  try {
    const overlay = dom.register("section", "boot", (el) => {
      el.hidden = true;
    });
    const status = dom.register("p", "status");
    const retry = dom.register("button", "retry", (el) => {
      el.hidden = true;
    });
    const progressBar = dom.register("progress", "boot-progress");
    const streamLabel = dom.register("label", "desktop-transfer");
    const streamBar = dom.register("progress", "desktop-progress");
    const diagnostics = dom.register("details", "diagnostics", (el) => {
      el.open = true;
    });
    const logEl = dom.register("pre", "log");
    const sessionLog = createSessionLog(
      diagnostics as unknown as HTMLDetailsElement,
      logEl as unknown as HTMLElement,
    );

    let retried = 0;
    showRuntimeLoadFailure(new Error("chunk 503"), {
      status: status as unknown as HTMLElement,
      retry: retry as unknown as HTMLButtonElement,
      overlay: overlay as unknown as HTMLElement,
      progressBar: progressBar as unknown as HTMLProgressElement,
      streamLabel: streamLabel as unknown as HTMLElement,
      streamBar: streamBar as unknown as HTMLProgressElement,
      appendLog: sessionLog.append,
      onRetry: () => retried++,
    });

    assert.match(status.textContent, /Could not load desktop runtime: chunk 503/);
    assert.equal(overlay.hidden, false);
    assert.equal(retry.hidden, false);
    assert.equal(progressBar.hidden, true);
    assert.equal(streamLabel.hidden, true);
    assert.equal(streamBar.hidden, true);
    assert.match(sessionLog.getTranscript(), /chunk 503/);

    retry.click();
    retry.click();
    assert.equal(retried, 1, "retry listener must fire once");
    sessionLog.dispose();
  } finally {
    dom.restore();
  }
});
