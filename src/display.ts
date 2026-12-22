import { domButtonToLinux, domCodeToLinux, type WorkerKernel } from "unkernel/web";
import type { KernelHandle as LinuxEmuHandle } from "./linuxemu/types.ts";

export function desktopSize(element: HTMLElement) {
  const width = Math.max(1, element.clientWidth), height = Math.max(1, element.clientHeight);
  if (document.body.classList.contains("engine-linuxemu")) {
    return {
      width: Math.max(320, Math.min(2560, Math.round(width))),
      height: Math.max(200, Math.min(1600, Math.round(height))),
    };
  }
  const cap = Math.min(1440 / width, 900 / height);
  if (matchMedia("(pointer: coarse)").matches) {
    // Xorg needs at least 320x200. Scale both axes together when the keyboard
    // leaves a shorter viewport so the canvas can still use its full width.
    const density = document.body.hasAttribute("data-compact-keyboard") ? 1.25 : 1;
    const scale = Math.min(cap, Math.max(density, 320 / width, 200 / height));
    return { width: Math.max(320, Math.round(width * scale)), height: Math.max(200, Math.round(height * scale)) };
  }
  const scale = Math.min(1, cap);
  return { width: Math.max(640, Math.round(width * scale)), height: Math.max(480, Math.round(height * scale)) };
}

export function attachDesktop(vm: WorkerKernel | LinuxEmuHandle, canvas: HTMLCanvasElement, signal: AbortSignal) {
  const isWebGpuDirect = typeof (vm as LinuxEmuHandle).attachCanvas === "function";
  const ctx = isWebGpuDirect ? null : canvas.getContext("2d", { alpha: false })!;
  if (isWebGpuDirect && vm.display?.mode) {
    canvas.style.setProperty("--screen-aspect", String(vm.display.mode.width / vm.display.mode.height));
  }
  const gpu = (vm as WorkerKernel).gl?.gpu;
  if (gpu) gpu.batchScanout = true;
  const input = vm.evdev!;
  const host = canvas.parentElement!;
  let frameId = 0;
  let lastFrame = -1;
  let pixels: ImageData | undefined;
  const draw = () => {
    if (isWebGpuDirect) return;
    const mode = vm.display?.mode;
    if (mode && ctx) {
      const changed = canvas.width !== mode.width || canvas.height !== mode.height;
      if (changed) {
        canvas.style.setProperty("--screen-aspect", String(mode.width / mode.height));
        canvas.width = mode.width;
        canvas.height = mode.height;
      }
      const gpuFrame = gpu?.drawFrame(ctx, changed);
      if (gpuFrame == null) {
        const wvm = vm as WorkerKernel;
        if (changed || wvm.frameSeq !== lastFrame) {
          if (!pixels || changed) pixels = ctx.createImageData(mode.width, mode.height);
          if (wvm.frame(pixels.data)) {
            ctx.putImageData(pixels, 0, 0);
            lastFrame = wvm.frameSeq;
          }
        } else wvm.requestFrame();
      }
    }
    frameId = requestAnimationFrame(draw);
  };
  if (!isWebGpuDirect) draw();

  let resizeTimer = 0;
  const resize = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(async () => {
      const size = desktopSize(host);
      if (size.width === vm.display?.mode?.width && size.height === vm.display.mode.height) return;
      vm.updateDisplaySize(size);
      if (isWebGpuDirect) {
        canvas.style.setProperty("--screen-aspect", String(size.width / size.height));
      } else {
        // This guest has no udev daemon to tell Xorg about the KMS hotplug.
        await (vm as WorkerKernel).exec("/bin/sh", ["-c", "xrandr >/dev/null && xrandr --output Virtual-1 --auto"], {
          user: "user", env: { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" }, signal,
        }).catch(() => {});
      }
    }, 200);
  });
  resize.observe(host);
  type Point = { clientX: number; clientY: number };
  function position(point: Point) {
    const bounds = canvas.getBoundingClientRect();
    input.moveTo((point.clientX - bounds.left) / bounds.width, (point.clientY - bounds.top) / bounds.height);
  }
  const keys = new Set<number>();
  const buttons = new Set<number>();
  function button(code: number | undefined, pressed: boolean) {
    if (code === undefined || buttons.has(code) === pressed) return;
    if (pressed) buttons.add(code); else buttons.delete(code);
    input.tabletButton(code, pressed);
  }
  const leftButton = domButtonToLinux(0);
  const fingers = new Map<number, Point>();
  let touchStart: Point | undefined;
  let scrollY = 0;
  let scrolling = false;
  let motion = 0;
  let latestPointer: Point | undefined;
  function flushPointer() {
    cancelAnimationFrame(motion);
    motion = 0;
    if (latestPointer) position(latestPointer);
    latestPointer = undefined;
  }
  const release = () => {
    flushPointer();
    for (const key of keys) input.key(key, false);
    for (const code of buttons) button(code, false);
    keys.clear();
    fingers.clear();
    touchStart = undefined;
    scrolling = false;
  };
  function midpoint() {
    const [a, b] = fingers.values();
    return { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 };
  }
  canvas.addEventListener("pointerdown", event => {
    event.preventDefault();
    if (document.activeElement?.id !== "guest-input") canvas.focus();
    canvas.setPointerCapture(event.pointerId);
    flushPointer();
    if (event.pointerType !== "touch") {
      position(event);
      button(domButtonToLinux(event.button), true);
      return;
    }
    fingers.set(event.pointerId, event);
    if (fingers.size === 1) {
      // Wait for a drag or a completed tap before clicking. A second finger
      // can then start a scroll without activating the item underneath it.
      touchStart = event;
    } else if (fingers.size === 2) {
      button(leftButton, false);
      scrolling = true;
      const center = midpoint();
      position(center);
      scrollY = center.clientY;
    }
  }, { signal });
  canvas.addEventListener("pointermove", event => {
    if (event.pointerType === "touch") {
      if (!fingers.has(event.pointerId)) return;
      fingers.set(event.pointerId, event);
      if (scrolling) {
        if (fingers.size === 2) {
          const y = midpoint().clientY;
          const steps = Math.trunc((y - scrollY) / 18);
          if (steps) { input.tabletWheel(steps); scrollY += steps * 18; }
        }
        return;
      }
      if (touchStart) {
        if (Math.hypot(event.clientX - touchStart.clientX, event.clientY - touchStart.clientY) < 6) return;
        position(touchStart);
        button(leftButton, true);
        touchStart = undefined;
      }
    }
    latestPointer = event;
    if (!motion) motion = requestAnimationFrame(flushPointer);
  }, { signal });
  function endTouch(event: PointerEvent, cancelled: boolean) {
    if (!fingers.delete(event.pointerId)) return;
    if (!scrolling) {
      flushPointer();
      if (!cancelled) {
        position(event);
        if (touchStart) button(leftButton, true);
      }
      button(leftButton, false);
    } else if (fingers.size === 2) {
      scrollY = midpoint().clientY;
    }
    touchStart = undefined;
    if (!fingers.size) scrolling = false;
  }
  canvas.addEventListener("pointerup", event => {
    if (event.pointerType === "touch") { endTouch(event, false); return; }
    flushPointer();
    position(event);
    button(domButtonToLinux(event.button), false);
  }, { signal });
  canvas.addEventListener("pointercancel", event => {
    if (event.pointerType === "touch") endTouch(event, true); else release();
  }, { signal });
  canvas.addEventListener("lostpointercapture", event => {
    if (event.pointerType === "touch") endTouch(event, true);
  }, { signal });
  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    if (event.deltaY) input.tabletWheel(-Math.sign(event.deltaY));
  }, { passive: false, signal });
  canvas.addEventListener("contextmenu", event => event.preventDefault(), { signal });
  for (const type of ["keydown", "keyup"] as const) {
    canvas.addEventListener(type, event => {
      const code = domCodeToLinux(event.code);
      if (!code) return;
      event.preventDefault();
      if (event.repeat && !(isWebGpuDirect && type === "keydown")) return;
      if (type === "keydown") keys.add(code); else keys.delete(code);
      input.key(code, type === "keydown");
    }, { signal });
  }
  canvas.addEventListener("blur", release, { signal });
  window.addEventListener("blur", release, { signal });
  signal.addEventListener("abort", () => {
    cancelAnimationFrame(frameId);
    cancelAnimationFrame(motion);
    clearTimeout(resizeTimer);
    resize.disconnect();
    release();
  }, { once: true });
}
