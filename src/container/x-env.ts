/**
 * Lightweight static constants for wiring X11 access into containers.
 * Kept separate from `xserver.ts` and `range-file.ts` so `ContainerRuntime`
 * does not pull X server boot or range-streaming code into initial bundles.
 */

/**
 * Guest directory shared by the X server and every container: the X socket
 * (`X11-unix`, bound at the container's `/tmp/.X11-unix`) and the cookie
 * (`auth`, bound at `/tmp/.neurodesk-x`).
 */
export const X_SHARE = "/run/neurodesk-x";

/** Environment variables a container process needs to reach the X server. */
export const X_ENV: Readonly<Record<string, string>> = Object.freeze({
  DISPLAY: ":0",
  XAUTHORITY: "/tmp/.neurodesk-x/Xauthority",
  // As on the desktop: the X server's shared memory segments are visible, but Qt's checks fail in a chroot.
  QT_X11_NO_MITSHM: "1",
});

/** Returns the X11 environment variables for a container or Modules shell. */
export function xDisplayEnv(appGpu = false): Record<string, string> {
  return appGpu ? { ...X_ENV } : { ...X_ENV, LIBGL_ALWAYS_SOFTWARE: "1" };
}

/**
 * Shell snippet run once at runtime startup (when display is enabled) to
 * create the shared tmpfs directory before any container is prepared.
 */
export const X_SHARE_SETUP = `
  mkdir -p ${X_SHARE}
  mount -t tmpfs -o mode=755 tmpfs ${X_SHARE}
  mkdir -p -m 1777 ${X_SHARE}/X11-unix
  mkdir -p ${X_SHARE}/auth
`;

/**
 * Shell snippet for container overlay preparation that binds the X socket,
 * cookie, and `/sys` (for Mesa `/dev/dri` driver discovery) into `"$root"`.
 */
export const X_BINDS = `
  mkdir -p "$root/sys" "$root/tmp/.X11-unix" "$root/tmp/.neurodesk-x"
  mount --rbind /sys "$root/sys"
  mount --bind ${X_SHARE}/X11-unix "$root/tmp/.X11-unix"
  mount --bind ${X_SHARE}/auth "$root/tmp/.neurodesk-x"
`;

/**
 * Shell snippet to undo `X_BINDS` during container overlay cleanup before
 * `"$root/tmp"` is unmounted.
 */
export const X_UNBINDS = `
  umount -l "$root/tmp/.neurodesk-x" 2>/dev/null || true
  umount -l "$root/tmp/.X11-unix" 2>/dev/null || true
  umount -l "$root/sys" 2>/dev/null || true
`;

/**
 * Parses a shell-like command or argument string into an argv array without
 * performing any shell expansion. Supports single quotes, double quotes, and
 * backslash escapes. Throws on an unterminated quote.
 */
export function parseArgv(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1];
        // Match Python's shlex.split(posix=True) used by guest/neurodesk-menu.py:
        // inside double quotes, backslash escapes only `"` and `\`.
        if (next === '"' || next === "\\") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      inToken = true;
      if (i + 1 < input.length) {
        current += input[++i];
      } else {
        current += "\\";
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote) {
    throw new Error(`Unterminated ${quote === "'" ? "single" : "double"} quote in arguments.`);
  }
  if (inToken) {
    args.push(current);
  }
  return args;
}
