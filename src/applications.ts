import type { KernelHandle } from "unkernel/web";
import { arm64Build, type Cvmfs } from "./cvmfs/filesystem.ts";

export interface ApplicationBuild {
  id: string;
  name: string;
  version: string;
  date: string;
  architecture: "arm64" | "x86_64";
  launchers: { label: string; id: string }[];
}

export interface ApplicationCatalog {
  builds: ApplicationBuild[];
  commands(build: string): Promise<string[]>;
  launch(build: string, launcherId?: string): Promise<void>;
}

const installed = "/home/user/.local/share/neurodesk-arm64";
const runtimeDir = "/run/user/1000";

async function publishedCommands(fs: Cvmfs, build: string) {
  // commands.txt is Neurocommand's public list of transparent wrappers.
  // Older builds may only publish the raw inventory.
  for (const name of ["commands.txt", "commands_raw.txt"]) {
    const path = `/containers/${build}/${name}`;
    try {
      const attr = await fs.getattr(path);
      const file = await fs.open(path, { read: true, write: false, append: false, truncate: false });
      const text = new TextDecoder().decode(await file.read(0, attr.size ?? 0));
      return Array.from(new Set(text.split(/\r?\n/).map(line => line.trim()).filter(Boolean))).sort();
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  return [];
}

export async function launchDesktopEntry(vm: KernelHandle, entry: string) {
  // GUI children can outlive gio. Keep their inherited descriptors out of
  // the VM command channel, and return gio's startup errors to the library.
  const result = await vm.exec("/bin/sh", ["-ec", `
    export DBUS_SESSION_BUS_ADDRESS="$(cat "$XDG_RUNTIME_DIR/desktop-bus")"
    output=$(mktemp)
    trap 'rm -f "$output"' EXIT
    cd "$HOME"
    /usr/bin/gio launch "$1" </dev/null >"$output" 2>&1 || { cat "$output" >&2; exit 1; }
  `, "neurodesk-launch", entry], {
    user: "user", env: { DISPLAY: ":0", XAUTHORITY: runtimeDir + "/Xauthority", XDG_RUNTIME_DIR: runtimeDir },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "The desktop could not launch this application.");
}

export async function createApplicationCatalog(vm: KernelHandle, fs: Cvmfs): Promise<ApplicationCatalog> {
  const manifest = await vm.exec("/bin/cat", [installed + "/applications.json"], { user: "user" });
  if (manifest.exitCode !== 0) throw new Error(manifest.stderr || "The guest application list is unavailable.");
  const builds: ApplicationBuild[] = JSON.parse(manifest.stdout);
  // Older guest images published only native builds and omitted architecture.
  for (const build of builds) build.architecture ??= arm64Build.test(build.id) ? "arm64" : "x86_64";
  const byId = new Map(builds.map(build => [build.id, build]));
  function resolve(id: string) {
    const build = byId.get(id);
    if (!build || build.architecture !== "arm64" || !arm64Build.test(id)) throw new Error("Unknown arm64 build.");
    return build;
  }
  return {
    builds,
    commands(id) { return publishedCommands(fs, resolve(id).id); },
    async launch(id, launcherId) {
      const build = resolve(id);
      let entry = `${installed}/shells/${id}.desktop`;
      if (launcherId !== undefined) {
        if (launcherId.includes("/") || !build.launchers.some(row => row.id === launcherId)) {
          throw new Error("Unknown application launcher for this build.");
        }
        entry = `${installed}/applications/${launcherId}`;
      }
      await launchDesktopEntry(vm, entry);
    },
  };
}

// Native launchers open a build entry before Apptainer starts. Foreign menu
// entries open theirs to show the HTML dialog.
// Listing the menu or checking a file's attributes never opens a dialog.
export function availabilityFiles(builds: ApplicationBuild[], notify: (id: string) => void, prepareNative: (id: string) => Promise<string>): import("unkernel/web").Fs {
  const byId = new Map(builds.map(build => [build.id, build]));
  function resolve(path: string) {
    const id = path.slice(1);
    const build = byId.get(id);
    if (!build) throw Object.assign(new Error("Unknown build"), { code: "ENOENT" });
    return build;
  }
  return {
    getattr: async path => {
      if (path === "/") return { type: "dir", mode: 0o555 };
      resolve(path);
      return { type: "file", mode: 0o444, size: 1 };
    },
    readdir: async () => [...byId.keys()].map(name => ({ name, type: "file" })),
    open: async path => {
      const build = resolve(path);
      if (build.architecture === "arm64") await prepareNative(build.id);
      else notify(build.id);
      return { read: async (offset, length) => offset === 0 && length > 0 ? Uint8Array.of(10) : new Uint8Array() };
    },
  };
}
