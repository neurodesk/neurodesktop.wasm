// Unified Browser Bottom Bar & Centered Empty-State Ready Card for linuxemu (x86_64 + WebGPU WM).
//
// The pure-Ren WebGPU Window Manager (`wm.ren`) owns all window geometry, focus, stacking,
// minimize/restore, and compositing — with ZERO second canvas taskbar. This module integrates
// running window switchers, multi-instance popovers, and extra app pills directly into the
// single 48px Neurodesktop bottom bar.

import type { KernelHandle, WmWindowInfo } from "./types.ts";
import { icon } from "./windows.ts";
import "./desktop-ui.css";

interface ShellOptions {
  title?: string;
  containerRoot?: string;
  cmd?: string;
  args?: string[];
  directory?: string;
}

export interface LinuxEmuDesktopUi {
  openTerminal(opts?: ShellOptions): Promise<void>;
  openFiles(dir?: string): Promise<void>;
}

type AppGroup = "terminal" | "files" | "other";

function classifyWindow(w: WmWindowInfo): AppGroup {
  const t = w.title.toLowerCase();
  if (w.iconId === 1 || t === "files" || t.startsWith("files ")) return "files";
  if (t === "terminal" || t.startsWith("terminal ") || t.includes("neurodesk")) return "terminal";
  return "other";
}

function tileIcon(name: "apps" | "terminal" | "files"): string {
  if (name === "apps") {
    return `<svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/></svg>`;
  }
  if (name === "terminal") {
    return `<svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="m7 9.5 3.5 3L7 15.5M12.5 15.5h4.5"/></svg>`;
  }
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.4H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>`;
}

export function attachLinuxEmuDesktopUi(
  vm: KernelHandle,
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  log: (msg: string) => void,
): LinuxEmuDesktopUi {
  let currentWindows: WmWindowInfo[] = [];

  async function openTerminal(opts?: ShellOptions) {
    const argv: string[] = [];
    if (opts?.title) argv.push("--title", opts.title);
    if (opts?.directory) argv.push("--dir", opts.directory);
    if (opts?.cmd) {
      argv.push("--", opts.cmd, ...(opts.args ?? []));
    }
    const sub = await vm.spawn("/run/ren-apps/neuro-term", argv, {
      pty: false,
      containerRoot: opts?.containerRoot,
      signal,
    });
    if (document.activeElement?.id !== "guest-input") canvas.focus({ preventScroll: true });
    void sub.ended.catch(() => {});
  }

  async function openFiles(dir?: string) {
    const argv = dir ? [dir] : [];
    const sub = await vm.spawn("/run/ren-apps/neuro-files", argv, {
      pty: false,
      signal,
    });
    if (document.activeElement?.id !== "guest-input") canvas.focus({ preventScroll: true });
    void sub.ended.catch(() => {});
  }

  // --- 1. Upgrade #desktop-ready card to centered Astra spec (Applications · Terminal · Files) ---
  const readyCard = document.getElementById("desktop-ready");
  if (readyCard) {
    let subtitle = readyCard.querySelector<HTMLParagraphElement>(".ready-subtitle");
    if (!subtitle) {
      subtitle = document.createElement("p");
      subtitle.className = "ready-subtitle";
      subtitle.textContent = "Open an application to get started.";
      readyCard.querySelector("#desktop-ready-heading")?.insertAdjacentElement("afterend", subtitle);
    }
    const actions = readyCard.querySelector<HTMLElement>(".desktop-ready-actions");
    if (actions) {
      actions.innerHTML = "";
      const tiles: Array<{ id: string; label: string; ico: "apps" | "terminal" | "files"; primary?: boolean }> = [
        { id: "apps-open", label: "Applications", ico: "apps", primary: true },
        { id: "guest-terminal", label: "Terminal", ico: "terminal" },
        { id: "guest-files", label: "Files", ico: "files" },
      ];
      for (const t of tiles) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.desktopLaunch = t.id;
        if (t.primary) b.className = "ready-tile-primary";
        b.innerHTML = tileIcon(t.ico) + `<span>${t.label}</span>`;
        actions.append(b);
      }
    }
  }

  // --- 2. Unified Bottom Bar: integrated launchers + running window state + extra window pills ---
  const launchers = document.querySelector<HTMLElement>(".launchers")!;
  const termBtn = document.getElementById("guest-terminal") as HTMLButtonElement;
  const filesBtn = document.getElementById("guest-files") as HTMLButtonElement;
  termBtn.disabled = false;
  filesBtn.disabled = false;

  // Subtle vertical divider + extra app pills container (e.g. SPM12 / container shells)
  const extraDivider = document.createElement("span");
  extraDivider.className = "dock-divider";
  extraDivider.hidden = true;
  extraDivider.setAttribute("aria-hidden", "true");
  const extraPills = document.createElement("div");
  extraPills.className = "dock-extra";
  extraPills.setAttribute("role", "group");
  extraPills.setAttribute("aria-label", "Other open windows");
  launchers.append(extraDivider, extraPills);

  // Shared multi-window popover (248px wide, anchored cleanly above the clicked launcher)
  const popover = document.createElement("div");
  popover.className = "dock-popover";
  popover.hidden = true;
  popover.setAttribute("role", "menu");
  document.body.append(popover);

  let openPopoverGroup: AppGroup | null = null;
  function closePopover() {
    popover.hidden = true;
    openPopoverGroup = null;
  }

  function openGroupPopover(anchor: HTMLElement, group: AppGroup, wins: WmWindowInfo[], newAction?: () => void) {
    if (!popover.hidden && openPopoverGroup === group) {
      closePopover();
      return;
    }
    openPopoverGroup = group;
    popover.innerHTML = "";
    const hdr = document.createElement("div");
    hdr.className = "dock-pop-header";
    hdr.textContent = group === "terminal" ? "Terminal windows" : group === "files" ? "Files windows" : "Open windows";
    popover.append(hdr);

    for (const w of wins) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "dock-pop-item";
      row.dataset.active = String(w.active);
      row.dataset.minimized = String(w.minimized);
      const dot = document.createElement("span");
      dot.className = "dock-pop-dot";
      const lbl = document.createElement("span");
      lbl.className = "dock-pop-title";
      lbl.textContent = w.title || "Window";
      const st = document.createElement("span");
      st.className = "dock-pop-state";
      st.textContent = w.active ? "Active" : w.minimized ? "Minimized" : "";
      row.append(dot, lbl, st);
      row.onclick = () => {
        closePopover();
        void vm.wmAction?.(w.active ? "minimize" : "focus", w.id);
        canvas.focus({ preventScroll: true });
      };
      popover.append(row);
    }

    if (newAction) {
      const sep = document.createElement("div");
      sep.className = "dock-pop-sep";
      const add = document.createElement("button");
      add.type = "button";
      add.className = "dock-pop-new";
      add.textContent = "+ New window";
      add.onclick = () => {
        closePopover();
        newAction();
      };
      popover.append(sep, add);
    }

    const r = anchor.getBoundingClientRect();
    popover.hidden = false;
    const pw = 248;
    const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.left + r.width / 2 - pw / 2));
    popover.style.left = `${left}px`;
    popover.style.bottom = `${window.innerHeight - r.top + 8}px`;
  }

  document.addEventListener("pointerdown", (ev) => {
    if (popover.hidden) return;
    const t = ev.target as Node | null;
    if (t && (popover.contains(t) || launchers.contains(t))) return;
    closePopover();
  }, { signal });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !popover.hidden) closePopover();
  }, { signal });

  function setBadge(btn: HTMLButtonElement, count: number) {
    let b = btn.querySelector<HTMLSpanElement>(".dock-badge");
    if (count <= 1) {
      b?.remove();
      return;
    }
    if (!b) {
      b = document.createElement("span");
      b.className = "dock-badge";
      btn.append(b);
    }
    b.textContent = String(count);
  }

  function applyLauncherState(btn: HTMLButtonElement, wins: WmWindowInfo[]) {
    const running = wins.length > 0;
    const focused = wins.some(w => w.active && !w.minimized);
    const allMin = running && wins.every(w => w.minimized);
    btn.dataset.running = String(running);
    btn.dataset.active = String(focused);
    btn.dataset.minimized = String(allMin);
    setBadge(btn, wins.length);
  }

  function handleGroupClick(
    ev: MouseEvent,
    btn: HTMLButtonElement,
    group: AppGroup,
    launchFn: () => Promise<void>,
    allowMulti: boolean,
  ) {
    const wins = currentWindows.filter(w => classifyWindow(w) === group);
    if (ev.shiftKey && allowMulti) {
      closePopover();
      void launchFn().catch(error => log(String(error)));
      return;
    }
    if (wins.length === 0) {
      closePopover();
      void launchFn().catch(error => log(String(error)));
      return;
    }
    if (wins.length === 1) {
      closePopover();
      const w = wins[0];
      void vm.wmAction?.(w.active && !w.minimized ? "minimize" : "focus", w.id);
      canvas.focus({ preventScroll: true });
      return;
    }
    openGroupPopover(btn, group, wins, allowMulti ? () => { void launchFn().catch(e => log(String(e))); } : undefined);
  }

  termBtn.addEventListener("click", (ev) => handleGroupClick(ev, termBtn, "terminal", () => openTerminal(), true), { signal });
  filesBtn.addEventListener("click", (ev) => handleGroupClick(ev, filesBtn, "files", () => openFiles(), true), { signal });

  function syncDock(windows: WmWindowInfo[]) {
    currentWindows = windows;
    applyLauncherState(termBtn, windows.filter(w => classifyWindow(w) === "terminal"));
    applyLauncherState(filesBtn, windows.filter(w => classifyWindow(w) === "files"));

    const others = windows.filter(w => classifyWindow(w) === "other");
    extraDivider.hidden = others.length === 0;
    extraPills.innerHTML = "";
    for (const w of others) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "launcher dock-window-pill";
      pill.title = w.title;
      pill.dataset.running = "true";
      pill.dataset.active = String(w.active && !w.minimized);
      pill.dataset.minimized = String(w.minimized);
      const icoName = w.iconId === 1 ? "folder" : w.iconId === 2 ? "cube" : "terminal";
      pill.innerHTML = icon(icoName, 16);
      const lbl = document.createElement("span");
      lbl.className = "dock-pill-label";
      lbl.textContent = w.title || "Window";
      pill.append(lbl);
      pill.onclick = () => {
        closePopover();
        void vm.wmAction?.(w.active && !w.minimized ? "minimize" : "focus", w.id);
        canvas.focus({ preventScroll: true });
      };
      extraPills.append(pill);
    }
  }

  const unsubWin = vm.onWindows?.((windows) => syncDock(windows));
  signal.addEventListener("abort", () => {
    unsubWin?.();
    extraDivider.remove();
    extraPills.remove();
    popover.remove();
  }, { once: true });

  return { openTerminal, openFiles };
}
