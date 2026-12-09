import type { Build, ContainerRuntime, LaunchOptions } from "../container/runtime.ts";
import type { LocalMountsLike } from "../storage/local-mount-types.ts";
import { errorText } from "./dom.ts";
import type { Entry, Workspace } from "./files.ts";
import {
  discoverGuiApps,
  guiApps,
  orderGuiAppCandidates,
  type AppInfo,
  type GuiAppEntry,
} from "./gui-apps.ts";
import { captureGuiFileBinding } from "./gui-file-prebind.ts";
import { pick, toast, type PickDialogOptions } from "./ui.ts";

export interface GuiAppCandidate extends GuiAppEntry {
  build?: string;
  tool?: string;
}

export interface MockGuiAppsOverride {
  apps: GuiAppCandidate[];
  onLaunch: (app: GuiAppCandidate, args: string[]) => void;
}

export interface GuiOpenHost {
  workspace: Workspace;
  localMounts: LocalMountsLike;
  getRuntime: () => ContainerRuntime | undefined;
  getCatalogue: () => Map<string, Build[]>;
  getApps: () => Record<string, AppInfo>;
  getSelectedTool: () => string | undefined;
  getSelectedBuild: () => string | undefined;
  refreshSoon: (delay?: number) => void;
  launchApp: (
    build: string,
    label: string,
    exec: string,
    args: string[],
    launchOptions?: LaunchOptions,
    expectedEpoch?: number,
  ) => Promise<void>;
  /** Optional override for modal selection (used in unit tests). */
  pickCandidate?: (options: PickDialogOptions<GuiAppCandidate>) => Promise<GuiAppCandidate | undefined>;
  /** Optional override for notifications (used in unit tests). */
  notify?: (message: string, kind?: "error" | "info") => void;
}

/**
 * Handles `containers.html` Explorer "Open in GUI App…" discovery, click-time file
 * identity prebinding, multi-app picker dialog, and lazy launch-guard validation.
 */
export class GuiOpenController {
  private readonly host: GuiOpenHost;
  private mockOverride: MockGuiAppsOverride | undefined;

  constructor(host: GuiOpenHost) {
    this.host = host;
  }

  setMockOverride(override: MockGuiAppsOverride | undefined): void {
    this.mockOverride = override && override.apps.length > 0 ? override : undefined;
  }

  private collectCatalogCandidates(): Array<GuiAppCandidate & { build: string; tool: string }> {
    const catalogue = this.host.getCatalogue();
    const apps = this.host.getApps();
    const discovered = discoverGuiApps(apps, catalogue);
    const seen = new Set(discovered.map((c) => `${c.build}\0${c.exec}\0${c.label}`));
    const selectedTool = this.host.getSelectedTool();
    const selectedBuild = this.host.getSelectedBuild();
    if (selectedTool && selectedBuild) {
      for (const entry of guiApps(apps, selectedTool, selectedBuild)) {
        const key = `${selectedBuild}\0${entry.exec}\0${entry.label}`;
        if (!seen.has(key)) {
          seen.add(key);
          discovered.push({ build: selectedBuild, tool: selectedTool, label: entry.label, exec: entry.exec });
        }
      }
    }
    return discovered;
  }

  canOpenInGuiApp(): boolean {
    if (this.mockOverride?.apps.length) return true;
    const runtime = this.host.getRuntime();
    if (!runtime?.hasDisplay) return false;
    return this.collectCatalogCandidates().length > 0;
  }

  async openFileInGuiApp(path: string, clickedEntry?: Entry): Promise<void> {
    const notify = this.host.notify ?? toast;
    const pickCandidate = this.host.pickCandidate ?? pick;
    const mockOverride = this.mockOverride?.apps.length ? this.mockOverride : undefined;
    const currentRuntime = mockOverride ? undefined : this.host.getRuntime();
    const initialDisplayEpoch = currentRuntime?.displayEpoch;

    if (!mockOverride && !currentRuntime?.hasDisplay) {
      notify("Wait for the container runtime with Display support to open files in a GUI app.", "info");
      return;
    }

    const candidates: GuiAppCandidate[] = mockOverride
      ? mockOverride.apps.map((c) => ({ ...c }))
      : this.collectCatalogCandidates();

    if (!candidates.length) {
      notify("No graphical apps were found in the CVMFS catalog.", "info");
      return;
    }

    // Capture mount / in-memory file identity at click time BEFORE showing any picker
    // dialog or dynamically importing `gui-file-binding.ts`.
    let initialBinding;
    try {
      initialBinding = await captureGuiFileBinding(this.host.workspace, path, this.host.localMounts);
    } catch (error) {
      notify(errorText(error));
      return;
    }

    if (
      initialBinding.mountId !== undefined &&
      clickedEntry &&
      (clickedEntry.size !== initialBinding.fileSize || clickedEntry.mtimeMs !== initialBinding.fileMtimeMs)
    ) {
      this.host.refreshSoon(0);
    }

    const ordered = orderGuiAppCandidates(candidates, initialBinding.wsPath, this.host.getSelectedBuild());
    let chosen: GuiAppCandidate | undefined = ordered[0];
    if (ordered.length > 1) {
      chosen = await pickCandidate({
        title: `Open /data/${initialBinding.wsPath} in GUI App`,
        subtitle: "Select a graphical container application",
        testId: "containers-gui-app-picker",
        options: ordered.map((candidate, index) => ({
          label: candidate.label,
          meta:
            candidate.tool && candidate.build
              ? `${candidate.tool} · ${candidate.build}`
              : (candidate.build ?? candidate.tool),
          detail: candidate.exec,
          value: candidate,
          preferred: index === 0,
        })),
      });
      if (!chosen) return;
    }
    if (!chosen) return;

    try {
      const { buildGuiFileLaunchGuards, resolveGuiFileBinding } = await import("./gui-file-binding.ts");
      const fresh = await resolveGuiFileBinding(this.host.workspace, path, this.host.localMounts);
      const guards = buildGuiFileLaunchGuards({
        workspace: this.host.workspace,
        localMounts: this.host.localMounts,
        rawPath: path,
        fresh,
        binding: initialBinding,
      });
      await guards.revalidateFile();

      if (mockOverride) {
        mockOverride.onLaunch(chosen, [guards.guestPath]);
        return;
      }
      if (!currentRuntime || this.host.getRuntime() !== currentRuntime || !currentRuntime.hasDisplay) {
        notify("Container runtime changed; please retry opening in GUI app.", "info");
        return;
      }
      if (currentRuntime.displayEpoch !== initialDisplayEpoch) {
        notify("Display was stopped or restarted during app selection; please retry.", "info");
        return;
      }
      const targetBuild = chosen.build ?? this.host.getSelectedBuild();
      if (!targetBuild) {
        notify("Select a container build to launch this graphical app.", "info");
        return;
      }
      await this.host.launchApp(
        targetBuild,
        chosen.label,
        chosen.exec,
        [guards.guestPath],
        guards.launchOptions,
        initialDisplayEpoch,
      );
    } catch (error) {
      notify(errorText(error));
    }
  }
}
