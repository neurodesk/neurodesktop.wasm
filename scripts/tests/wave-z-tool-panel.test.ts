import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Build, ContainerRuntime } from "../../src/container/runtime.ts";
import type { Workspace } from "../../src/app/files.ts";
import { ToolPanelController, type FormModule } from "../../src/app/tool-panel.ts";
import { deferred } from "./helpers/deferred.ts";
import { installMiniDom } from "./helpers/mini-dom.ts";

function setupToolDom() {
  const dom = installMiniDom();
  const toolList = dom.register("ul", "tool-list");
  dom.register("input", "search");
  dom.register("select", "build");
  dom.register("button", "run");
  dom.register("pre", "console");
  dom.register("section", "tool");
  dom.register("h2", "tool-name");
  dom.register("p", "tool-description");
  dom.register("div", "tool-form");
  dom.register("div", "tool-apps");
  dom.register("div", "apps");
  dom.register("input", "app-args");
  const toolCommands = dom.register("div", "tool-commands");
  const commands = dom.register("div", "commands");
  const toastEl = dom.register("div", "toast");
  return { dom, toolList, toolCommands, commands, toastEl };
}

function makeFakeFormMod(toolsWithForm: string[]): FormModule {
  const toolForms = new Map<string, Array<{ name: string }>>();
  for (const t of toolsWithForm) toolForms.set(t, [{ name: `${t} form` }]);
  return {
    toolForms,
    toolForm: () => ({
      element: document.createElement("div"),
      setFiles() {},
      argv() {
        return ["cmd"];
      },
    }),
  } as unknown as FormModule;
}

describe("Wave Z Track 2 — ToolPanelController error and race handling", () => {
  it("fast runtime.commands() rejection while workspace.find() is pending emits zero unhandledRejection", async () => {
    const ui = setupToolDom();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const findDeferred = deferred<string[]>();
      const runtime = {
        hasDisplay: false,
        commands: async () => {
          throw new Error("catalog fetch 503");
        },
      } as unknown as ContainerRuntime;

      const controller = new ToolPanelController({
        workspace: { find: () => findDeferred.promise } as unknown as Workspace,
        getRuntime: () => runtime,
        refresh: async () => {},
        openFile: async () => {},
        updateSaveArchiveButton: () => {},
        launchApp: async () => {},
        startShellForBuild: () => {},
        typeInTerminal: () => {},
      });
      controller.setFormModule(makeFakeFormMod(["fsl"]));
      controller.catalogue.set("fsl", [{ id: "fsl_6_20250101", tool: "fsl", version: "6", date: "20250101" } as Build]);

      const selectPromise = controller.selectTool("fsl");
      // Let the fast commands() rejection settle across multiple macrotask turns while find() stays pending.
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(unhandled.length, 0, "must never emit unhandledRejection while find() is pending");

      findDeferred.resolve(["brain.nii.gz"]);
      await assert.rejects(() => selectPromise, /catalog fetch 503/);
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      ui.dom.restore();
    }
  });

  it("stale tool selection swallows late rejection from tool A and keeps tool B commands", async () => {
    const ui = setupToolDom();
    try {
      const cmdA = deferred<string[]>();
      const runtime = {
        hasDisplay: false,
        commands: (build: string) => {
          if (build.startsWith("toolA")) return cmdA.promise;
          return Promise.resolve(["cmdB1", "cmdB2"]);
        },
      } as unknown as ContainerRuntime;

      const controller = new ToolPanelController({
        workspace: { find: async () => [] } as unknown as Workspace,
        getRuntime: () => runtime,
        refresh: async () => {},
        openFile: async () => {},
        updateSaveArchiveButton: () => {},
        launchApp: async () => {},
        startShellForBuild: () => {},
        typeInTerminal: () => {},
      });
      controller.setFormModule(makeFakeFormMod([]));
      controller.catalogue.set("toolA", [{ id: "toolA_1_20250101", tool: "toolA", version: "1", date: "20250101" } as Build]);
      controller.catalogue.set("toolB", [{ id: "toolB_1_20250101", tool: "toolB", version: "1", date: "20250101" } as Build]);

      const pA = controller.selectTool("toolA");
      const pB = controller.selectTool("toolB");
      cmdA.reject(new Error("stale A failed"));

      // Neither promise should reject; tool B's commands should remain rendered.
      await Promise.all([pA, pB]);
      assert.equal(controller.selectedTool, "toolB");
      assert.equal(controller.selectedBuild, "toolB_1_20250101");
      assert.deepEqual(
        ui.commands.querySelectorAll("button").map((b) => b.textContent),
        ["cmdB1", "cmdB2"],
      );
    } finally {
      ui.dom.restore();
    }
  });

  it("surfaces tool-list click failures via toast without unhandled rejection", async () => {
    const ui = setupToolDom();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const runtime = {
        hasDisplay: false,
        commands: async () => {
          throw new Error("network offline");
        },
      } as unknown as ContainerRuntime;

      const controller = new ToolPanelController({
        workspace: { find: async () => [] } as unknown as Workspace,
        getRuntime: () => runtime,
        refresh: async () => {},
        openFile: async () => {},
        updateSaveArchiveButton: () => {},
        launchApp: async () => {},
        startShellForBuild: () => {},
        typeInTerminal: () => {},
      });
      controller.setFormModule(makeFakeFormMod([]));
      controller.catalogue.set("niimath", [
        { id: "niimath_1_20250101", tool: "niimath", version: "1", date: "20250101" } as Build,
      ]);
      controller.renderToolList();

      const pickBtn = ui.toolList.querySelector("button");
      assert.ok(pickBtn);
      pickBtn!.click();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(unhandled.length, 0);
      const renderedToast = ui.dom.root.querySelector(".toast");
      assert.ok(renderedToast?.textContent.includes("network offline"));
    } finally {
      process.off("unhandledRejection", onUnhandled);
      ui.dom.restore();
    }
  });
});
