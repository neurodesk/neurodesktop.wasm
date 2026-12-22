const paths = {
  minimize: "M4 15h12", maximize: "M4 4h12v12H4z", restore: "M4 7h9v9H4z M7 7V4h9v9h-3",
  close: "m5 5 10 10M15 5 5 15", copy: "M7 7h9v10H7z M4 13H3V3h9v1",
  clear: "M3 5h14M5 5l1 12h8l1-12M8 5V3h4v2M9 8v6m2-6v6",
  add: "M4 10h12M10 4v12", up: "M10 17V3m-6 6 6-6 6 6",
  refresh: "M16 8a6.5 6.5 0 1 0 0 5M16 3v5h-5",
  folder: "M2 16V4h6l2 2h8v10zM2 8h16", file: "M4 2h8l4 4v12H4zM11 2v5h5",
  link: "M8 7h7v7m0-7L5 17M4 10V3h7",
  terminal: "M2 4h16v12H2zM5 8l3 2-3 2m5 1h5",
  cube: "M10 1.7 18 6v8l-8 4.3L2 14V6zM2 6l8 4.3L18 6M10 10.3v8M6 4l8 4",
};

export function icon(name: keyof typeof paths, size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

export function action(parent: HTMLElement, name: keyof typeof paths, label: string, run: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = icon(name);
  button.onclick = run;
  parent.append(button);
  return button;
}

export function createWindows(canvas: HTMLCanvasElement, signal: AbortSignal, visibility: (open: boolean) => void) {
  const workspace = document.querySelector<HTMLElement>("#workspace")!;
  const stack = new Map<HTMLElement, () => void>();
  const observer = new ResizeObserver(() => stack.forEach(layout => layout()));
  observer.observe(workspace);
  signal.addEventListener("abort", () => {
    observer.disconnect();
    stack.forEach((_, panel) => panel.remove());
    stack.clear();
  }, { once: true });

  function update() {
    const all = [...stack.keys()];
    const visible = all.filter(panel => !panel.hidden);
    const top = visible.at(-1);
    visible.forEach((panel, i) => {
      panel.style.zIndex = String(Math.min(48, 10 + i));
      panel.dataset.active = String(panel === top);
    });
    for (const kind of ["terminal", "files"]) {
      const btn = document.getElementById("guest-" + kind);
      if (!btn) continue;
      const hasOpen = visible.some(panel => panel.dataset.kind === kind);
      const hasAny = all.some(panel => panel.dataset.kind === kind && (kind === "terminal" || panel.dataset.opened === "true"));
      btn.setAttribute("aria-expanded", String(hasOpen));
      btn.dataset.active = String(top?.dataset.kind === kind);
      btn.dataset.running = String(hasAny);
    }
    visibility(visible.length > 0);
    return top;
  }

  return function createPanel(kind: "terminal" | "files", title: string, focus: () => void) {
    const panel = document.createElement("section");
    panel.className = "le-panel";
    panel.dataset.kind = kind;
    panel.hidden = true;
    panel.setAttribute("aria-label", title);
    const header = document.createElement("header");
    header.innerHTML = icon(kind === "files" ? "folder" : "terminal") + "<strong></strong><div></div>";
    header.querySelector("strong")!.textContent = title;
    const actions = header.querySelector("div")!;
    panel.append(header);
    workspace.append(panel);

    let maximized = false;
    let rect: { x: number; y: number; w: number; h: number } | undefined;
    const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
    function layout() {
      if (panel.hidden) return;
      const W = workspace.clientWidth, H = workspace.clientHeight;
      if (!rect) {
        const offset = ([...stack.keys()].filter(p => !p.hidden && p !== panel).length % 5) * 30;
        const w = Math.min(kind === "files" ? 780 : 860, Math.max(440, W - 48));
        const h = Math.min(530, Math.max(280, H - 64));
        rect = { x: Math.round((W-w)/2) + offset, y: Math.round((H-h)/2) + offset, w, h };
      }
      const w = maximized ? W : Math.min(W, rect.w);
      const h = maximized ? H : Math.min(H, rect.h);
      const x = maximized ? 0 : clamp(rect.x, 0, W-w);
      const y = maximized ? 0 : clamp(rect.y, 0, H-h);
      Object.assign(panel.style, { left: x+"px", top: y+"px", width: w+"px", height: h+"px" });
    }
    stack.set(panel, layout);
    function raise() {
      if ([...stack.keys()].at(-1) === panel) return;
      stack.delete(panel);
      stack.set(panel, layout);
      update();
    }
    panel.addEventListener("focusin", raise);
    panel.addEventListener("pointerdown", raise, true);
    function hide() {
      panel.hidden = true;
      const next = update();
      if (next) next.querySelector<HTMLElement>("textarea, input")?.focus();
      else canvas.focus({ preventScroll: true });
    }
    function toggle() {
      maximized = !maximized;
      panel.classList.toggle("le-max", maximized);
      maximize.innerHTML = icon(maximized ? "restore" : "maximize");
      maximize.title = maximized ? "Restore" : "Maximize";
      maximize.setAttribute("aria-label", maximize.title);
      layout();
      focus();
    }
    action(header, "minimize", "Minimize", hide);
    const maximize = action(header, "maximize", "Maximize", toggle);
    header.ondblclick = e => { if (!(e.target as Element).closest("button")) toggle(); };

    function drag(handle: HTMLElement, edge: string) {
      handle.onpointerdown = e => {
        if (maximized || e.button !== 0 || (e.target as Element).closest("button")) return;
        e.preventDefault();
        focus();
        handle.setPointerCapture(e.pointerId);
        const x = panel.offsetLeft, y = panel.offsetTop, w = panel.offsetWidth, h = panel.offsetHeight;
        handle.onpointermove = event => {
          if (event.pointerId !== e.pointerId) return;
          const dx = event.clientX - e.clientX, dy = event.clientY - e.clientY;
          const W = workspace.clientWidth, H = workspace.clientHeight;
          const left = edge.includes("w") ? clamp(x+dx, 0, x+w-Math.min(w,360)) : x;
          const top = edge.includes("n") ? clamp(y+dy, 0, y+h-Math.min(h,220)) : y;
          const right = edge.includes("e") ? clamp(x+w+dx, x+360, W) : x+w;
          const bottom = edge.includes("s") ? clamp(y+h+dy, y+220, H) : y+h;
          rect = edge ? { x: left, y: top, w: right-left, h: bottom-top }
            : { x: clamp(x+dx,0,W-w), y: clamp(y+dy,0,H-h), w, h };
          layout();
        };
        handle.onlostpointercapture = () => { handle.onpointermove = null; };
      };
    }
    drag(header, "");
    for (const edge of ["n","s","e","w","ne","nw","se","sw"]) {
      const handle = document.createElement("i");
      handle.dataset.edge = edge;
      handle.style.cursor = edge+"-resize";
      panel.append(handle);
      drag(handle, edge);
    }
    return {
      panel, header, actions,
      hide,
      isTop() { return [...stack.keys()].filter(p => !p.hidden).at(-1) === panel; },
      show() { panel.dataset.opened = "true"; panel.hidden = false; layout(); raise(); update(); focus(); },
      remove() { if (!panel.hidden) hide(); stack.delete(panel); update(); panel.remove(); },
    };
  };
}
