import type { Fs, KernelHandle } from "unkernel/web";
import { arm64Build } from "../cvmfs/filesystem.ts";
import { activeImage, rawRoot } from "./overlay.ts";
import { systemPartition, type Archive } from "./image.ts";

const directory = "/mnt/neurodesk-archives";
const missing = () => Object.assign(new Error("Archive file unavailable"), { code: "ENOENT" });

export class GuestArchives {
  private readonly files = new Map<string, { source: Archive }>();
  private readonly mounted = new Map<string, string>();
  private ready?: Promise<void>;
  private readonly vm: KernelHandle;
  constructor(vm: KernelHandle) { this.vm = vm; }
  private fs(): Fs {
    const get = (path: string) => {
      const slot = this.files.get(path);
      if (!slot) throw missing();
      return slot;
    };
    return {
      getattr: async path => path === "/" ? { type: "dir", mode: 0o555 } : { type: "file", mode: 0o444, size: get(path).source.size },
      readdir: async path => {
        if (path !== "/") throw missing();
        return [...this.files.keys()].map(path => ({ type: "file", name: path.slice(1) }));
      },
      open: async path => {
        const slot = get(path);
        return { read: (offset, length) => slot.source.read(offset, length) };
      },
    };
  }

  private readonly prepared = new Map<string, Promise<void>>();
  prepare(build: string) {
    let ready = this.prepared.get(build);
    if (!ready) {
      ready = this.command(`mkdir -p -- "$(dirname "$1")"; ln -sfnT -- "$2" "$1"`,
        [activeImage(build), this.original(build)]).catch(error => { this.prepared.delete(build); throw error; });
      this.prepared.set(build, ready);
    }
    return ready;
  }
  private original(build: string) { return `${rawRoot}/containers/${build}/${build}.simg`; }
  private async command(command: string, args: string[]) {
    const r = await this.vm.exec("/bin/sh", ["-ec", command, "neurodesk-image", ...args], { user: "root", timeout: 120_000 });
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "Archive mount operation failed.");
  }
  async use(build: string, source: Archive) {
    if (!arm64Build.test(build)) throw new Error("Invalid build name.");
    await this.prepare(build);
    const { offset, size } = await systemPartition(source);
    const path = this.mounted.get(build);
    if (path) throw new Error("Switch this build to CVMFS before changing archives.");
    this.ready ??= this.vm.mount(directory, this.fs(), { readOnly: true }).then(() => {}).catch(error => { this.ready = undefined; throw error; });
    await this.ready;
    const name = "/" + crypto.randomUUID() + ".simg";
    this.files.set(name, { source });
    try {
      await this.command(`
        mkdir -p -- "$2"
        mount -t squashfs -o "$1" -- "$3" "$2"
        ln -sfnT -- "$2" "$4" || { umount "$2"; exit 1; }
      `, [`ro,nodev,nosuid,loop,offset=${offset},sizelimit=${size}`, this.target(build), directory + name, activeImage(build)]);
      this.mounted.set(build, name);
    } catch (error) { this.files.delete(name); throw error; }
  }

  // Only swap after the full response matches the streaming image's strong ETag and size.
  localize(build: string, source: Archive) { this.files.get(this.mounted.get(build)!)!.source = source; }

  async release(build: string) {
    const name = this.mounted.get(build);
    if (!name) return;
    await this.command(`
      ln -sfnT -- "$3" "$1"
      umount "$2" || { ln -sfnT -- "$2" "$1"; exit 1; }
    `, [activeImage(build), this.target(build), this.original(build)]);
    this.files.delete(name);
    this.mounted.delete(build);
  }

  private target(build: string) { return `/cvmfs/.neurodesk-mounted/${build}/${build}.simg`; }
}
