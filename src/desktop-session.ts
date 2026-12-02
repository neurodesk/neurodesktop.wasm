import type { KernelHandle } from "unkernel";

const env = {
  DISPLAY: ":0",
  XAUTHORITY: "/run/user/1000/Xauthority",
  XDG_RUNTIME_DIR: "/run/user/1000",
  LANG: "C.UTF-8",
};

export async function waitForDesktop(vm: KernelHandle, signal?: AbortSignal) {
  const result = await vm.exec("/bin/sh", ["-ec", `
    for attempt in $(seq 400); do
      if test -s "$XDG_RUNTIME_DIR/desktop-bus" &&
          xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id # 0x[1-9a-f]'; then
        exit 0
      fi
      sleep .5
    done
    cat /tmp/neurodesktop-Xorg.log >&2
    exit 1
  `], { user: "user", env, signal, timeout: 210_000 });
  if (result.exitCode !== 0) throw new Error("The desktop window manager did not start. " + result.stderr.trim());
}

export async function watchDesktopWindows(vm: KernelHandle, signal: AbortSignal, update: (hasWindows: boolean) => void) {
  // Openbox updates this list when X11 clients open or close. Keep one
  // subscription so an idle desktop doesn't need to poll the guest.
  const watcher = await vm.spawn("/usr/bin/stdbuf", ["-oL", "/usr/bin/xprop", "-root", "-spy", "_NET_CLIENT_LIST"],
    { user: "user", env, signal, pty: false });
  const errors = new Response(watcher.stderr).text().catch(() => "");
  const decoder = new TextDecoder();
  let pending = "";
  try {
    await watcher.stdout.pipeTo(new WritableStream({
      write(bytes) {
        pending += decoder.decode(bytes, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const clients = /^_NET_CLIENT_LIST\(WINDOW\): window id #(.*)$/.exec(line);
          if (clients) update(/0x[\da-f]+/i.test(clients[1]));
        }
      },
    }), { signal });
    if (!signal.aborted) throw new Error((await errors).trim() || "The X11 window watcher stopped.");
  } finally {
    await watcher.close();
  }
}

export function enableDesktopReadyLauncher(vm: KernelHandle, canvas: HTMLCanvasElement, signal: AbortSignal,
  log: (message: string) => void) {
  const card = document.querySelector<HTMLElement>("#desktop-ready")!;
  const announcement = document.querySelector<HTMLElement>("#desktop-ready-announcement")!;
  for (const button of card.querySelectorAll<HTMLButtonElement>("[data-desktop-launch]")) {
    const launcher = document.getElementById(button.dataset.desktopLaunch!);
    button.addEventListener("click", () => launcher?.click(), { signal });
  }
  document.body.setAttribute("data-desktop-ready", "");
  announcement.textContent = "Desktop ready";
  void watchDesktopWindows(vm, signal, hasWindows => {
    if (hasWindows && card.contains(document.activeElement)) canvas.focus({ preventScroll: true });
    card.hidden = hasWindows;
  }).catch(error => {
    if (signal.aborted) return;
    card.hidden = true;
    log(`\nDesktop ready launcher: ${error}\n`);
  });
  signal.addEventListener("abort", () => {
    document.body.removeAttribute("data-desktop-ready");
    announcement.textContent = "";
    card.hidden = true;
  }, { once: true });
}

export async function launchDesktopEntry(vm: KernelHandle, entry: string, signal?: AbortSignal) {
  // GUI children can outlive gio. Keep their inherited descriptors out of
  // the VM command channel, and give GTK the same lightweight Mesa as Xorg.
  const result = await vm.exec("/bin/sh", ["-ec", `
    DBUS_SESSION_BUS_ADDRESS="$(cat "$XDG_RUNTIME_DIR/desktop-bus")"
    export DBUS_SESSION_BUS_ADDRESS
    output=$(mktemp)
    trap 'rm -f "$output"' EXIT
    cd "$HOME"
    /usr/bin/gio launch "$1" </dev/null >"$output" 2>&1 || { cat "$output" >&2; exit 1; }
  `, "neurodesk-launch", entry], {
    user: "user",
    env: { ...env, LD_LIBRARY_PATH: "/usr/local/lib/neurodesktop/mesa/lib", LIBGL_KOPPER_DISABLE: "1" },
    signal,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "The desktop could not launch this application.");
}

export function enableDesktopLaunchers(vm: KernelHandle, canvas: HTMLCanvasElement, signal: AbortSignal,
  log: (message: string) => void) {
  const status = document.querySelector<HTMLElement>("#guest-launch-status")!;
  const launchers = [
    { button: document.querySelector<HTMLButtonElement>("#guest-terminal")!, name: "Terminal", file: "lxterminal.desktop" },
    { button: document.querySelector<HTMLButtonElement>("#guest-files")!, name: "Files", file: "pcmanfm.desktop" },
  ];
  let latest = 0;
  function showStatus(message: string, error = false) {
    status.textContent = message;
    status.hidden = !message;
    if (error) status.dataset.tone = "error";
    else delete status.dataset.tone;
  }
  for (const { button, name, file } of launchers) {
    button.disabled = false;
    button.addEventListener("click", async () => {
      if (button.getAttribute("aria-busy") === "true") return;
      const request = ++latest;
      button.setAttribute("aria-busy", "true");
      showStatus(`Opening ${name}…`);
      try {
        await launchDesktopEntry(vm, "/usr/share/applications/" + file, signal);
        if (!signal.aborted && request === latest) {
          showStatus("");
          if (document.activeElement === button || document.activeElement === document.body) {
            canvas.focus({ preventScroll: true });
          }
        }
      } catch (error) {
        if (!signal.aborted) {
          log(`\nCould not open ${name}: ${error}\n`);
          if (request === latest) showStatus(`Could not open ${name}. See the Session log for details.`, true);
        }
      } finally {
        button.removeAttribute("aria-busy");
      }
    }, { signal });
  }
  signal.addEventListener("abort", () => {
    for (const { button } of launchers) button.disabled = true;
    showStatus("");
  }, { once: true });
}
