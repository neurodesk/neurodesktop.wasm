import type { Fs, FsAttr, FsFile, KernelHandle } from "unkernel";

/**
 * Guest directory shared by the X server and every container: the X socket
 * (`X11-unix`, bound at the container's /tmp/.X11-unix) and the cookie
 * (`auth`, bound at /tmp/.neurodesk-x).
 */
export const X_SHARE = "/run/neurodesk-x";

/** What a container program needs to reach the X server. */
export const X_ENV: Readonly<Record<string, string>> = Object.freeze({
  DISPLAY: ":0",
  XAUTHORITY: "/tmp/.neurodesk-x/Xauthority",
  // As on the desktop: the X server's shared memory segments are visible, but Qt's checks fail in a chroot.
  QT_X11_NO_MITSHM: "1",
});

/**
 * Lines for the container set-up script that bind the X socket and cookie
 * into "$root", and /sys, where Mesa's loader finds which driver the GPU
 * (/dev/dri) needs; without it, apps render on the CPU.
 */
export const X_BINDS = `
  mkdir -p "$root/sys" "$root/tmp/.X11-unix" "$root/tmp/.neurodesk-x"
  mount --rbind /sys "$root/sys"
  mount --bind ${X_SHARE}/X11-unix "$root/tmp/.X11-unix"
  mount --bind ${X_SHARE}/auth "$root/tmp/.neurodesk-x"
`;

/** Shell lines that make the shared directory, before any container is prepared. */
export const X_SHARE_SETUP = `
  mkdir -p ${X_SHARE}
  mount -t tmpfs -o mode=755 tmpfs ${X_SHARE}
  mkdir -p -m 1777 ${X_SHARE}/X11-unix
  mkdir -p ${X_SHARE}/auth
`;

const IMAGE = "neurodesktop.erofs";
const CHUNK = 1 << 20;
const CACHED_CHUNKS = 48;

/**
 * One read-only file read with HTTP range requests, as a file system that
 * the guest mounts over 9p and then loop-mounts. Unlike a disk, it can be
 * added to a running kernel.
 */
class RangeFileFs implements Fs {
  private readonly chunks = new Map<number, Promise<Uint8Array>>();
  /** Bytes fetched so far. */
  bytes = 0;
  private readonly url: string;
  private readonly size: number;
  private readonly fetch: typeof globalThis.fetch;

  constructor(url: string, size: number, fetch: typeof globalThis.fetch) {
    this.url = url;
    this.size = size;
    this.fetch = fetch;
  }

  private chunk(index: number): Promise<Uint8Array> {
    let chunk = this.chunks.get(index);
    if (chunk) {
      // Most recently used last.
      this.chunks.delete(index);
      this.chunks.set(index, chunk);
      return chunk;
    }
    const start = index * CHUNK;
    const end = Math.min(this.size, start + CHUNK) - 1;
    chunk = (async () => {
      const response = await this.fetch(this.url, { headers: { range: `bytes=${start}-${end}` } });
      if (response.status !== 206 && !(response.status === 200 && start === 0 && end === this.size - 1)) {
        throw new Error(`HTTP ${response.status} for a range of ${this.url}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== end - start + 1) throw new Error(`Short range read of ${this.url}`);
      this.bytes += bytes.length;
      return bytes;
    })();
    chunk.catch(() => this.chunks.delete(index));
    this.chunks.set(index, chunk);
    while (this.chunks.size > CACHED_CHUNKS) this.chunks.delete(this.chunks.keys().next().value!);
    return chunk;
  }

  private async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(this.size, offset + length);
    if (end <= offset) return new Uint8Array(0);
    const out = new Uint8Array(end - offset);
    const first = Math.floor(offset / CHUNK);
    const last = Math.floor((end - 1) / CHUNK);
    const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this.chunk(first + i)));
    parts.forEach((part, i) => {
      const base = (first + i) * CHUNK;
      const from = Math.max(offset, base) - base;
      const to = Math.min(end, base + part.length) - base;
      out.set(part.subarray(from, to), base + from - offset);
    });
    return out;
  }

  getattr(path: string): FsAttr {
    if (path === "/" || path === "") return { type: "dir", mode: 0o555 };
    if (path === `/${IMAGE}`) return { type: "file", mode: 0o444, size: this.size };
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }

  readdir(): { name: string; type: "file" }[] {
    return [{ name: IMAGE, type: "file" }];
  }

  open(path: string): FsFile {
    const attr = this.getattr(path);
    if (attr.type !== "file") throw Object.assign(new Error(`EISDIR: ${path}`), { code: "EISDIR" });
    return { read: (offset, length) => this.read(offset, length), getattr: () => attr };
  }
}

/** The image's size, or undefined when `url` does not serve it. */
async function imageSize(url: string, fetch: typeof globalThis.fetch): Promise<number | undefined> {
  try {
    const response = await fetch(url, { method: "HEAD" });
    const size = Number(response.headers.get("content-length"));
    // A dev server answers a missing file with its HTML page.
    if (!response.ok || /text\/html/.test(response.headers.get("content-type") ?? "") || !(size > 4096)) return undefined;
    return size;
  } catch {
    return undefined;
  }
}

export interface XServerOptions {
  /** Where to read the Neurodesktop guest image, which provides Xorg and Openbox; the first that answers. */
  images: string[];
  fetch?: typeof globalThis.fetch;
  log?: (message: string) => void;
  /**
   * Let container apps render on the GPU too. Off by default: the X server
   * always does, but FSLeyes (Ubuntu 24.04's Mesa) on the virtio-gpu stopped
   * the screen updating (2026-12-01), while older Mesa (mne's) ran fine.
   */
  appGpu?: boolean;
}

export interface XWindow { id: string; title: string }

/**
 * An X server for container apps, on the kernel's display and GPU.
 *
 * The kernel keeps booting unkernel's busybox base. The first graphical app
 * mounts the Neurodesktop guest image (the desktop page's Debian, read
 * lazily over HTTP) and runs its Xorg, on the virtio-gpu through KMS and
 * glamor, and Openbox from it in a chroot, as containers run. Containers
 * reach it through a shared socket directory and cookie.
 */
export class XServer {
  private readonly vm: KernelHandle;
  private readonly options: XServerOptions;
  private starting: Promise<void> | undefined;
  private image: RangeFileFs | undefined;
  /** The X chroot. */
  readonly root = `${X_SHARE}/root`;
  running = false;

  /** Whether container apps may use the GPU (XServerOptions.appGpu). */
  get appGpu(): boolean {
    return this.options.appGpu ?? false;
  }

  constructor(vm: KernelHandle, options: XServerOptions) {
    this.vm = vm;
    this.options = options;
  }

  /** Starts the X server once; later calls wait for the same start. */
  start(): Promise<void> {
    if (!this.starting) {
      this.starting = this.boot();
      this.starting.catch(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  private async boot(): Promise<void> {
    const fetch = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    let found: { url: string; size: number } | undefined;
    for (const url of this.options.images) {
      const size = await imageSize(url, fetch);
      if (size) { found = { url, size }; break; }
    }
    if (!found) throw new Error("The X server image (neurodesktop.erofs) could not be reached.");
    this.options.log?.(`X server image: ${found.url} (${Math.round(found.size / 2 ** 20)} MiB, read on demand)\n`);
    const started = performance.now();
    this.image = new RangeFileFs(found.url, found.size, fetch);
    await this.vm.mount(`${X_SHARE}/image`, this.image, { readOnly: true, timeout: 60_000 });
    const cookie = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const result = await this.vm.exec("/bin/sh", ["-ec", `
      share=${X_SHARE} cookie=$1
      root=$share/root state=$share/state
      mkdir -p $share/lower $share/state
      mount -t erofs -o ro,loop $share/image/${IMAGE} $share/lower
      mount -t tmpfs tmpfs $state
      mkdir -p $state/upper $state/work $root
      # unkernel's layer (/kw/layer) carries its KMS and input configuration, as when the image boots.
      mount -t overlay overlay -o lowerdir=/kw/layer:$share/lower,upperdir=$state/upper,workdir=$state/work $root
      mount --rbind /dev $root/dev
      mount -t proc proc $root/proc
      mount --rbind /sys $root/sys
      mount -t tmpfs -o mode=1777 tmpfs $root/tmp
      mount -t tmpfs tmpfs $root/run
      mkdir -p $root/tmp/.X11-unix
      mount --bind $share/X11-unix $root/tmp/.X11-unix
      # As the desktop's init does: GTK tells a mouse from a touchscreen by the device's name and type.
      chroot $root sed -i -e 's/Identifier "kwinput tablet"/Identifier "kwinput absolute mouse"/' \
        -e '/Identifier "kwinput absolute mouse"/a\\    Option "TypeName" "MOUSE"' /etc/X11/xorg.conf.d/20-kw-input.conf
      # unkernel's KMS configuration without page flips: a window covering the
      # screen (a maximized splash) made Present flip, and the scanout froze.
      chroot $root sed '/AccelMethod/a\\	Option "PageFlip" "false"' /etc/X11/kw-kms.conf >$root/etc/X11/neurodesk-kms.conf
      # One desktop, and app windows maximized to fill the Display tab.
      chroot $root sed -e 's|<number>4</number>|<number>1</number>|' \
        -e 's|<applications>|<applications><application type="normal"><maximized>yes</maximized></application>|' \
        /etc/xdg/openbox/rc.xml >$root/etc/neurodesk-openbox.xml
      : >$share/auth/Xauthority
      chroot $root xauth -q -f /run/Xauthority add :0 MIT-MAGIC-COOKIE-1 "$cookie"
      cp $root/run/Xauthority $share/auth/Xauthority
      chmod 644 $share/auth/Xauthority
      chroot $root /usr/bin/env LIBGL_KOPPER_DISABLE=1 setsid /usr/lib/xorg/Xorg :0 -config neurodesk-kms.conf \
        -nolisten tcp -nocursor -noreset -auth /run/Xauthority </dev/null >$share/Xorg.log 2>&1 &
      export DISPLAY=:0 XAUTHORITY=/run/Xauthority
      i=0
      until chroot $root xdpyinfo >/dev/null 2>&1; do
        i=$((i + 1))
        if [ $i -gt 900 ] || ! kill -0 $! 2>/dev/null; then tail -40 $share/Xorg.log >&2; exit 1; fi
        sleep 0.2
      done
      chroot $root xsetroot -solid '#2b2f36' || true
      chroot $root /usr/bin/env HOME=/root setsid openbox --config-file /etc/neurodesk-openbox.xml </dev/null >$share/openbox.log 2>&1 &
    `, "sh", cookie], { timeout: 60_000 });
    if (result.exitCode !== 0) throw new Error(`The X server did not start: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
    this.running = true;
    this.options.log?.(`X server ready in ${((performance.now() - started) / 1000).toFixed(1)} s (${this.imageMiB()} MiB of the image read)\n`);
  }

  /** How much of the guest image has been downloaded, in MiB. */
  imageMiB(): number {
    return Math.round((this.image?.bytes ?? 0) / 2 ** 20);
  }

  private x(argv: string[], signal?: AbortSignal) {
    return this.vm.exec("chroot", [this.root, ...argv], { env: { DISPLAY: ":0", XAUTHORITY: "/run/Xauthority" }, signal });
  }

  /** After the kernel's display changed size: X takes the new mode. */
  async resized(signal?: AbortSignal): Promise<void> {
    if (!this.running) return;
    await this.x(["/bin/sh", "-c", "xrandr >/dev/null && xrandr --output Virtual-1 --auto"], signal).catch(() => {});
  }

  /** The app windows Openbox manages, oldest first. */
  async windows(): Promise<XWindow[]> {
    if (!this.running) return [];
    const result = await this.x(["/bin/sh", "-c", `
      for id in $(xprop -root _NET_CLIENT_LIST | sed -n 's/.*# //p' | tr -d ,); do
        printf '%s\\t%s\\n' "$id" "$(xprop -id "$id" _NET_WM_NAME WM_NAME 2>/dev/null | sed -n 's/^[A-Z_]*([A-Z0-9_]*) = "\\(.*\\)"$/\\1/p' | head -1)"
      done
    `]);
    return result.stdout.split("\n").filter(Boolean).map((line) => {
      const [id, title = ""] = line.split("\t");
      return { id, title };
    });
  }
}
