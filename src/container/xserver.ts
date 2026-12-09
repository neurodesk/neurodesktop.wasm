import type { KernelHandle, Mount } from "unkernel";
import {
  DESKTOP_IMAGE_STAMP_LENGTH,
  DESKTOP_IMAGE_STAMP_OFFSET,
  desktopImageUrl,
  hasDesktopImageStamp,
  parseDesktopLayout,
} from "../desktop-layout.ts";
import {
  isHtmlContentType,
  isSameOriginUrl,
  isStrongEtag,
  parseContentRange,
  RangeFileFs,
  readBoundedBytes,
  X_IMAGE_FILENAME,
} from "./range-file.ts";
import { X_SHARE } from "./x-env.ts";

export { X_BINDS, X_ENV, X_SHARE, X_SHARE_SETUP, X_UNBINDS, xDisplayEnv } from "./x-env.ts";

const DEFAULT_START_TIMEOUT_MS = 120_000;
const STAMP_PROBE_END = DESKTOP_IMAGE_STAMP_OFFSET + DESKTOP_IMAGE_STAMP_LENGTH - 1; // 327 -> 328 bytes
export const MAX_X11_PASTE_BYTES = 8 * 1024;

export interface XServerOptions {
  /**
   * Candidate image directories (containing `desktop-boot.json` and/or
   * `neurodesktop.erofs`) or direct `.erofs` URLs, tried in order.
   */
  images?: string[];
  /** Fetch implementation for manifest probes and range reads (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch;
  log?: (message: string) => void;
  /** Let apps render through the virtio-gpu. Default false (software GL) because FSLeyes freezes on virtio-gpu. */
  appGpu?: boolean;
  /** Maximum time to wait for Xorg + Openbox readiness during `start()`. Defaults to 120s. */
  startTimeoutMs?: number;
}

export interface XWindow {
  id: string;
  title: string;
}

export interface ResolvedXImage {
  url: string;
  size: number;
  etag?: string;
  imageId?: string;
}

export type XServerState = "idle" | "starting" | "running" | "stopped";

function candidateBaseAndDirect(source: string): { baseDir: URL; directUrl: string } {
  const parsed = new URL(source, typeof document !== "undefined" ? document.baseURI : "http://localhost/");
  if (parsed.pathname.endsWith(".erofs")) {
    return { baseDir: new URL("./", parsed), directUrl: parsed.href };
  }
  const baseDir = parsed.pathname.endsWith("/")
    ? parsed
    : new URL(`${parsed.href}/`);
  return { baseDir, directUrl: new URL(X_IMAGE_FILENAME, baseDir).href };
}

/**
 * Probes an image URL for range support, exact total size, strong ETag, and
 * (when `expectedImageId` is provided) the `NDIMG1:` identity stamp at offset 256.
 */
async function probeManifestImage(
  url: string,
  expectedImageId: string,
  expectedSize: number | undefined,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<ResolvedXImage | undefined> {
  const response = await fetchFn(url, {
    headers: { range: `bytes=0-${STAMP_PROBE_END}` },
    signal,
  });
  const contentType = response.headers.get("content-type");
  if (response.status !== 206 || isHtmlContentType(contentType)) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const rawRange = response.headers.get("content-range");
  let total = expectedSize;
  if (rawRange !== null) {
    const parsed = parseContentRange(rawRange);
    if (!parsed || parsed.start !== 0 || parsed.end !== STAMP_PROBE_END) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    if (expectedSize !== undefined && parsed.total !== expectedSize) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    total = parsed.total;
  } else if (isSameOriginUrl(url)) {
    // Match RangeFileFs: same-origin 206 responses must expose Content-Range.
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!total || !Number.isSafeInteger(total) || total <= STAMP_PROBE_END) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const head = await readBoundedBytes(response, STAMP_PROBE_END + 1, signal);
  if (!hasDesktopImageStamp(head, expectedImageId)) {
    return undefined;
  }
  const rawEtag = response.headers.get("etag");
  return {
    url,
    size: total,
    etag: isStrongEtag(rawEtag) ? rawEtag.trim() : undefined,
    imageId: expectedImageId,
  };
}

/** Local development fallback when `desktop-boot.json` is absent. Requires HTTP 206 Range support. */
async function probeDirectImage(
  url: string,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<ResolvedXImage | undefined> {
  // Always require a genuine HTTP 206 Partial Content response so servers that
  // ignore Range (returning 200) are rejected and cannot block later fallbacks.
  let got206WithoutContentRange = false;
  let rangeEtag: string | undefined;
  try {
    const response = await fetchFn(url, { headers: { range: "bytes=0-0" }, signal });
    const contentType = response.headers.get("content-type");
    const status = response.status;
    const rawRange = response.headers.get("content-range");
    const rawEtag = response.headers.get("etag");
    await response.body?.cancel().catch(() => {});
    if (status !== 206 || isHtmlContentType(contentType)) {
      return undefined;
    }
    rangeEtag = isStrongEtag(rawEtag) ? rawEtag.trim() : undefined;
    if (rawRange !== null) {
      const parsed = parseContentRange(rawRange);
      if (parsed && parsed.start === 0 && parsed.end === 0 && parsed.total > 0) {
        return { url, size: parsed.total, etag: rangeEtag };
      }
      return undefined;
    }
    if (isSameOriginUrl(url)) {
      // Match RangeFileFs: same-origin 206 responses must expose Content-Range so we
      // never accept a source that RangeFileFs would reject on its first read.
      return undefined;
    }
    got206WithoutContentRange = true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }

  if (!got206WithoutContentRange) return undefined;

  // Only when GET already proved 206 support but Content-Range was hidden, probe HEAD for size.
  try {
    const response = await fetchFn(url, { method: "HEAD", signal });
    const ok = response.ok;
    const contentType = response.headers.get("content-type");
    const acceptRanges = response.headers.get("accept-ranges");
    const size = Number(response.headers.get("content-length"));
    const rawEtag = response.headers.get("etag");
    await response.body?.cancel().catch(() => {});
    if (!ok || isHtmlContentType(contentType)) return undefined;
    if (acceptRanges?.toLowerCase() === "none") return undefined;
    if (!Number.isSafeInteger(size) || size <= 0) return undefined;
    return {
      url,
      size,
      etag: rangeEtag ?? (isStrongEtag(rawEtag) ? rawEtag.trim() : undefined),
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

/**
 * Resolves the desktop EROFS image URL and exact byte length.
 * Reads `desktop-boot.json` first (handling both published v2 `neurodesktop-<imageId>.erofs`
 * and local v1 `neurodesktop.erofs?image=<imageId>`), and falls back to probing
 * `neurodesktop.erofs` directly only when `desktop-boot.json` is absent.
 */
export async function resolveXImage(
  sources: readonly string[],
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<ResolvedXImage> {
  const failures: string[] = [];

  for (const source of sources) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    const { baseDir, directUrl } = candidateBaseAndDirect(source);
    const manifestUrl = new URL("desktop-boot.json", baseDir).href;
    let manifestFound = false;

    try {
      const response = await fetchFn(manifestUrl, { cache: "no-cache", signal });
      if (response.ok) {
        const raw: unknown = await response.json();
        const layout = parseDesktopLayout(raw);
        if (layout) {
          manifestFound = true;
          const imgUrl = desktopImageUrl(baseDir, layout);
          const probed = await probeManifestImage(imgUrl, layout.imageId, layout.size, fetchFn, signal);
          if (probed) return probed;
          failures.push(`${imgUrl} (manifest image probe or stamp check failed)`);
        } else {
          failures.push(`${manifestUrl} (invalid desktop-boot.json schema)`);
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push(`${manifestUrl} (${error instanceof Error ? error.message : String(error)})`);
    }

    if (manifestFound) continue;

    try {
      const direct = await probeDirectImage(directUrl, fetchFn, signal);
      if (direct) return direct;
      failures.push(`${directUrl} (not reachable with HTTP Range support)`);
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push(`${directUrl} (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  const detail = failures.length ? ` Checked: ${failures.join("; ")}.` : "";
  throw new Error(
    `The X server image (${X_IMAGE_FILENAME}) could not be reached.${detail} Ensure images/desktop-boot.json and the desktop EROFS image are deployed on this origin.`,
  );
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => Boolean(s));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

/**
 * Runs Xorg and Openbox inside the container runtime's kernel, reading them on
 * demand from the desktop's EROFS image so the container page downloads none
 * of it until a graphical app starts. Containers talk to it over the X socket
 * and cookie bound into every container from `X_SHARE`.
 */
export class XServer {
  private readonly vm: KernelHandle;
  private readonly options: XServerOptions;
  private readonly lifetime = new AbortController();
  private readonly stateListeners = new Set<(state: XServerState) => void>();
  private bootController: AbortController | undefined;
  private _state: XServerState = "idle";
  private stopSeq = 0;
  private startPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private restartPromise: Promise<void> | undefined;
  private restartStopSeq = -1;
  private image: RangeFileFs | undefined;
  private mountedImage: Mount | undefined;
  private readonly root = `${X_SHARE}/root`;

  constructor(vm: KernelHandle, options: XServerOptions = {}) {
    this.vm = vm;
    this.options = options;
  }

  get state(): XServerState {
    return this._state;
  }

  get running(): boolean {
    return this._state === "running";
  }

  onStateChange(listener: (state: XServerState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: XServerState): void {
    if (this._state === next) return;
    this._state = next;
    for (const listener of [...this.stateListeners]) {
      try {
        listener(next);
      } catch {}
    }
  }

  /**
   * Starts Xorg and Openbox once. Safe to call concurrently; waits for any
   * in-flight `stop()` before booting, and cleans up completely on failure
   * so subsequent retries start cleanly.
   */
  start(): Promise<void> {
    if (this._state === "stopped") {
      return Promise.reject(new Error("The X server has been stopped."));
    }
    if (this._state === "running" && !this.stopPromise) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const pendingStop = this.stopPromise;
    const bootCtrl = new AbortController();
    this.bootController = bootCtrl;
    const promise = (async () => {
      if (pendingStop) {
        await pendingStop.catch(() => {});
      }
      if (this._state === "stopped" || this.lifetime.signal.aborted || bootCtrl.signal.aborted) {
        throw bootCtrl.signal.reason ?? new DOMException("X server start cancelled", "AbortError");
      }
      if (this._state === "running") return;
      this.setState("starting");
      await this.boot(bootCtrl);
    })().finally(() => {
      if (this.bootController === bootCtrl) this.bootController = undefined;
      if (this.startPromise === promise) this.startPromise = undefined;
    });
    this.startPromise = promise;
    return promise;
  }

  private async boot(bootCtrl: AbortController): Promise<void> {
    const startTimeoutMs = this.options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(startTimeoutMs);
    const bootSignal = AbortSignal.any([this.lifetime.signal, bootCtrl.signal, timeoutSignal]);
    const fetchFn = this.options.fetch ?? globalThis.fetch.bind(globalThis);
    const sources = this.options.images ?? [
      typeof document !== "undefined" ? new URL("./images/", document.baseURI).href : "./images/",
    ];

    try {
      // Ensure any prior failed attempt left zero mounts, loop devices, or processes behind.
      await this.teardown();
      if (bootSignal.aborted) {
        throw bootSignal.reason ?? new DOMException("X server boot aborted", "AbortError");
      }
      const staleMount = this.mountedImage ?? this.vm.mounts?.get(`${X_SHARE}/image`);
      if (staleMount?.mounted) {
        throw new Error(`Previous X server image mount at ${X_SHARE}/image is still busy.`);
      }

      const found = await resolveXImage(sources, fetchFn, bootSignal);
      if (bootSignal.aborted) {
        throw bootSignal.reason ?? new DOMException("X server boot aborted", "AbortError");
      }

      this.options.log?.(
        `X server image: ${found.url} (${Math.round(found.size / 2 ** 20)} MiB, read on demand)\n`,
      );
      const started = performance.now();
      this.image = new RangeFileFs({
        url: found.url,
        size: found.size,
        etag: found.etag,
        expectedImageId: found.imageId,
        fetch: fetchFn,
        signal: AbortSignal.any([this.lifetime.signal, bootCtrl.signal]),
      });

      this.mountedImage = await this.vm.mount(`${X_SHARE}/image`, this.image, {
        readOnly: true,
        timeout: Math.min(60_000, startTimeoutMs),
      });
      if (bootSignal.aborted) {
        throw bootSignal.reason ?? new DOMException("X server boot aborted", "AbortError");
      }

      const cookie = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      const maxPollIters = Math.max(5, Math.ceil(startTimeoutMs / 200));

      const result = await this.vm.exec(
        "/bin/sh",
        [
          "-ec",
          `
            share=${X_SHARE} cookie=$1 max_iters=$2
            root=$share/root state=$share/state
            mkdir -p "$share/lower" "$state" "$root"
            mount -t erofs -o ro,loop "$share/image/${X_IMAGE_FILENAME}" "$share/lower"
            mount -t tmpfs tmpfs "$state"
            mkdir -p "$state/upper" "$state/work"
            # unkernel's layer (/kw/layer) carries its KMS and input configuration, as when the image boots.
            mount -t overlay overlay -o "lowerdir=/kw/layer:$share/lower,upperdir=$state/upper,workdir=$state/work" "$root"
            mount --rbind /dev "$root/dev"
            mount -t proc proc "$root/proc"
            mount --rbind /sys "$root/sys"
            mount -t tmpfs -o mode=1777 tmpfs "$root/tmp"
            mount -t tmpfs tmpfs "$root/run"
            mkdir -p "$root/tmp/.X11-unix"
            mount --bind "$share/X11-unix" "$root/tmp/.X11-unix"
            # As the desktop's init does: GTK tells a mouse from a touchscreen by the device's name and type.
            chroot "$root" sed -i -e 's/Identifier "kwinput tablet"/Identifier "kwinput absolute mouse"/' \
              -e '/Identifier "kwinput absolute mouse"/a\\    Option "TypeName" "MOUSE"' /etc/X11/xorg.conf.d/20-kw-input.conf
            # unkernel's KMS configuration without page flips: a window covering the
            # screen (a maximized splash) made Present flip, and the scanout froze.
            chroot "$root" sed '/AccelMethod/a\\\tOption "PageFlip" "false"' /etc/X11/kw-kms.conf >"$root/etc/X11/neurodesk-kms.conf"
            # One desktop, and app windows maximized to fill the Display tab.
            chroot "$root" sed -e 's|<number>4</number>|<number>1</number>|' \
              -e 's|<applications>|<applications><application type="normal"><maximized>yes</maximized></application>|' \
              /etc/xdg/openbox/rc.xml >"$root/etc/neurodesk-openbox.xml"
            : >"$share/auth/Xauthority"
            chroot "$root" xauth -q -f /run/Xauthority add :0 MIT-MAGIC-COOKIE-1 "$cookie"
            cp "$root/run/Xauthority" "$share/auth/Xauthority"
            chmod 644 "$share/auth/Xauthority"
            chroot "$root" /usr/bin/env LIBGL_KOPPER_DISABLE=1 setsid /usr/lib/xorg/Xorg :0 -config neurodesk-kms.conf \
              -nolisten tcp -nocursor -noreset -auth /run/Xauthority </dev/null >"$share/Xorg.log" 2>&1 &
            xorg_pid=$!
            printf '%s\n' "$xorg_pid" >"$share/xorg.pid"
            export DISPLAY=:0 XAUTHORITY=/run/Xauthority
            i=0
            until chroot "$root" xdpyinfo >/dev/null 2>&1; do
              i=$((i + 1))
              if [ "$i" -gt "$max_iters" ] || ! kill -0 "$xorg_pid" 2>/dev/null; then
                tail -40 "$share/Xorg.log" >&2 || true
                exit 1
              fi
              sleep 0.2
            done
            chroot "$root" xsetroot -solid '#2b2f36' || true
            chroot "$root" /usr/bin/env HOME=/root setsid openbox --config-file /etc/neurodesk-openbox.xml </dev/null >"$share/openbox.log" 2>&1 &
            openbox_pid=$!
            printf '%s\n' "$openbox_pid" >"$share/openbox.pid"
            # Wait for Openbox to finish startup and publish _NET_CLIENT_LIST (written after
            # theme/desktop init and SubstructureRedirect setup) so the first launched GUI
            # client can never map unmanaged before Openbox enters its event loop.
            # Reuses i from the Xorg readiness loop so both waits share max_iters.
            until chroot "$root" xprop -root _NET_CLIENT_LIST 2>/dev/null | grep -q 'window id #'; do
              i=$((i + 1))
              if [ "$i" -gt "$max_iters" ] || ! kill -0 "$xorg_pid" 2>/dev/null || ! kill -0 "$openbox_pid" 2>/dev/null; then
                tail -40 "$share/openbox.log" "$share/Xorg.log" >&2 || true
                exit 1
              fi
              sleep 0.2
            done
          `,
          "sh",
          cookie,
          String(maxPollIters),
        ],
        { timeout: startTimeoutMs, signal: bootSignal },
      );

      if (result.exitCode !== 0) {
        throw new Error(`The X server did not start: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
      }
      if (this._state === "stopped" || this.lifetime.signal.aborted || bootCtrl.signal.aborted) {
        throw bootCtrl.signal.reason ?? new DOMException("X server stopped during startup", "AbortError");
      }

      this.setState("running");
      this.options.log?.(
        `X server ready in ${((performance.now() - started) / 1000).toFixed(1)} s (${this.imageMiB()} MiB of the image read)\n`,
      );
    } catch (error) {
      if (this._state !== "stopped") this.setState("idle");
      await this.teardown().catch(() => {});
      if (timeoutSignal.aborted && !this.lifetime.signal.aborted && !bootCtrl.signal.aborted) {
        throw new Error(`The X server timed out after ${Math.round(startTimeoutMs / 1000)} s.`);
      }
      throw error;
    }
  }

  /**
   * Cancels in-flight image reads, stops Xorg/Openbox by pidfile (waiting for
   * exit so loop devices and mounts release cleanly), removes stale X socket
   * and cookie files, unmounts nested mounts in reverse order, and retries
   * SDK `mount.unmount()` without discarding a busy handle.
   * Keeps `${X_SHARE}` tmpfs intact so already-prepared container binds remain valid.
   */
  private async teardown(): Promise<void> {
    // Abort any pending HTTP range reads first so guest 9p reads unblock immediately.
    this.image?.close();
    this.image = undefined;

    const cleanupGuest = async () => {
      await this.vm
        .exec(
          "/bin/sh",
          [
            "-c",
            `
              share=${X_SHARE}
              root=$share/root state=$share/state
              pids=""
              for pf in "$share/openbox.pid" "$share/xorg.pid"; do
                if [ -f "$pf" ]; then
                  pid=$(cat "$pf" 2>/dev/null || true)
                  if [ -n "$pid" ]; then
                    pids="$pids $pid"
                    kill -TERM -- -"$pid" "$pid" 2>/dev/null || true
                  fi
                  rm -f "$pf"
                fi
              done
              if [ -n "$pids" ]; then
                for _ in 1 2 3 4 5; do
                  alive=0
                  for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
                  [ "$alive" -eq 0 ] && break
                  sleep 0.1
                done
                for pid in $pids; do
                  kill -KILL -- -"$pid" "$pid" 2>/dev/null || true
                done
                for _ in 1 2 3 4 5 6 7 8 9 10; do
                  alive=0
                  for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
                  [ "$alive" -eq 0 ] && break
                  sleep 0.1
                done
              fi
              # Catch any detached child still chrooted into $root.
              for proc_root in /proc/[0-9]*/root; do
                target=$(readlink "$proc_root" 2>/dev/null || true)
                case "$target" in
                  "$root"|"$root"/*)
                    cpid=\${proc_root#/proc/}
                    cpid=\${cpid%/root}
                    kill -KILL "$cpid" 2>/dev/null || true
                    ;;
                esac
              done
              rm -f "$share/X11-unix/X0" "$share/auth/Xauthority"
              for m in "$root/tmp/.X11-unix" "$root/run" "$root/tmp" "$root/sys" "$root/proc" "$root/dev" "$root" "$state" "$share/lower"; do
                umount "$m" 2>/dev/null || umount -l "$m" 2>/dev/null || true
              done
              if command -v losetup >/dev/null 2>&1; then
                losetup -a 2>/dev/null | while IFS=: read -r dev rest; do
                  case "$rest" in
                    *"$share/image"*) losetup -d "$dev" 2>/dev/null || true ;;
                  esac
                done
              fi
            `,
          ],
          { timeout: 10_000 },
        )
        .catch(() => {});
    };

    await cleanupGuest();

    const mount = this.mountedImage ?? this.vm.mounts?.get(`${X_SHARE}/image`);
    if (mount) {
      this.mountedImage = mount;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (!mount.mounted) break;
        try {
          await mount.unmount({ timeout: 10_000 });
          if (!mount.mounted) break;
        } catch {
          // Loop autoclear or exiting child may briefly return EBUSY; retry after cleanup.
        }
        if (attempt < 5) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          await cleanupGuest();
        }
      }
      if (mount.mounted) {
        // Last resort: lazily detach in guest, then re-invoke SDK unmount() so Unkernel
        // sees "not mounted" and releases its internal mount registration cleanly.
        await this.vm
          .exec("/bin/sh", ["-c", `umount -l "${X_SHARE}/image" 2>/dev/null || true`], { timeout: 5_000 })
          .catch(() => {});
        await mount.unmount({ timeout: 10_000 }).catch(() => {});
      }
      if (!mount.mounted) {
        this.mountedImage = undefined;
      }
    } else {
      await this.vm
        .exec("/bin/sh", ["-c", `umount "${X_SHARE}/image" 2>/dev/null || true`], { timeout: 5_000 })
        .catch(() => {});
    }
  }

  /**
   * Stops Xorg/Openbox and releases mounts/range handles cleanly, returning to
   * `"idle"` so `start()` or `restart()` can bring the X server back up later.
   * Unlike `dispose()`, `stop()` is non-terminal. Transitions state to `"idle"`
   * as soon as guest Xorg/Openbox teardown completes, and throws if the desktop
   * image mount remains busy so callers never report false stop success.
   */
  stop(): Promise<void> {
    this.stopSeq++;
    return this.stopInternal();
  }

  private stopInternal(): Promise<void> {
    // Always abort any queued/in-flight bootController immediately (even when joining
    // an existing stopPromise) so stop -> start -> stop never lets the queued start boot X.
    this.bootController?.abort(new DOMException("X server stopped", "AbortError"));
    if (this._state === "stopped") return Promise.resolve();
    if (this.stopPromise) return this.stopPromise;
    const run = (async () => {
      this.bootController?.abort(new DOMException("X server stopped", "AbortError"));
      if (this.startPromise) {
        await this.startPromise.catch(() => {});
      }
      await this.teardown();
      // Guest Xorg & Openbox are already terminated by teardown(); never leave state === "running"
      // even if the image unmount remained busy and throws below.
      if (this._state !== "stopped") {
        this.setState("idle");
      }
      const staleMount = this.mountedImage ?? this.vm.mounts?.get(`${X_SHARE}/image`);
      if (staleMount?.mounted) {
        throw new Error(`X server image mount at ${X_SHARE}/image is still busy after stop attempts.`);
      }
    })().finally(() => {
      if (this.stopPromise === run) this.stopPromise = undefined;
    });
    this.stopPromise = run;
    return run;
  }

  /** True when the desktop image mount is still attached (e.g. after a busy unmount failure). */
  get hasActiveMount(): boolean {
    const mount = this.mountedImage ?? this.vm.mounts?.get(`${X_SHARE}/image`);
    return Boolean(mount?.mounted);
  }

  /** Cleanly stops the X server (if running or starting) and starts a fresh session. */
  restart(): Promise<void> {
    if (this._state === "stopped" || this.lifetime.signal.aborted) {
      return Promise.reject(new Error("The X server has been stopped."));
    }
    if (this.restartPromise && this.restartStopSeq === this.stopSeq) {
      return this.restartPromise;
    }
    const myStopSeq = this.stopSeq;
    const run = (async () => {
      await this.stopInternal();
      if (this.lifetime.signal.aborted || this.state === "stopped") {
        throw new Error("The X server has been stopped.");
      }
      if (this.stopSeq !== myStopSeq) {
        throw new DOMException("X server restart cancelled by stop", "AbortError");
      }
      await this.start();
    })().finally(() => {
      if (this.restartPromise === run) this.restartPromise = undefined;
    });
    this.restartStopSeq = myStopSeq;
    this.restartPromise = run;
    return run;
  }

  /** Stops the X server permanently, aborting any in-flight startup and releasing all resources. */
  async dispose(): Promise<void> {
    if (this._state === "stopped") return;
    this.stopSeq++;
    this.setState("stopped");
    this.bootController?.abort(new DOMException("X server disposed", "AbortError"));
    this.lifetime.abort(new DOMException("X server disposed", "AbortError"));
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    if (this.stopPromise) {
      await this.stopPromise.catch(() => {});
    }
    await this.teardown().catch(() => {});
    this.stateListeners.clear();
  }

  /**
   * Types text into the currently focused X11 window via `xdotool type --file -`
   * using base64 argv transport (zero shell interpolation, bounded at 8 KiB).
   */
  async pasteText(text: string, signal?: AbortSignal): Promise<void> {
    if (!this.running) throw new Error("The X server is not running.");
    if (!text) return;
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_X11_PASTE_BYTES) {
      throw new Error(`Paste payload (${bytes.byteLength} bytes) exceeds the ${MAX_X11_PASTE_BYTES} byte limit.`);
    }
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    const b64 = btoa(binary);
    const result = await this.x(
      [
        "/bin/sh",
        "-c",
        'if ! command -v xdotool >/dev/null 2>&1; then echo "xdotool is not installed in the desktop image" >&2; exit 127; fi; printf "%s" "$1" | base64 -d | xdotool type --clearmodifiers --delay 1 --file -',
        "sh",
        b64,
      ],
      signal,
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || `Paste failed (exit ${result.exitCode})`);
    }
  }

  /** How much of the guest image has been downloaded, in MiB. */
  imageMiB(): number {
    return Math.round((this.image?.bytes ?? 0) / 2 ** 20);
  }

  private x(argv: string[], signal?: AbortSignal) {
    const combined = combineSignals(this.lifetime.signal, signal);
    return this.vm.exec("chroot", [this.root, ...argv], {
      env: { DISPLAY: ":0", XAUTHORITY: "/run/Xauthority" },
      signal: combined,
    });
  }

  /** After the kernel's display changed size: X takes the new mode. */
  async resized(signal?: AbortSignal): Promise<void> {
    if (!this.running) return;
    await this.x(["/bin/sh", "-c", "xrandr >/dev/null && xrandr --output Virtual-1 --auto"], signal).catch(() => {});
  }

  /** The app windows Openbox manages, oldest first. */
  async windows(signal?: AbortSignal): Promise<XWindow[]> {
    if (!this.running) return [];
    const result = await this.x(
      [
        "/bin/sh",
        "-c",
        `
          for id in $(xprop -root _NET_CLIENT_LIST | sed -n 's/.*# //p' | tr -d ,); do
            props=$(xprop -id "$id" _NET_WM_NAME WM_NAME 2>/dev/null) || continue
            title=$(printf '%s\\n' "$props" | sed -n 's/^[A-Z_]*([A-Z0-9_]*) = "\\(.*\\)"$/\\1/p' | head -1)
            printf '%s\\t%s\\n' "$id" "$title"
          done
        `,
      ],
      signal,
    );
    return result.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id, title = ""] = line.split("\t");
        return { id, title };
      });
  }
}
