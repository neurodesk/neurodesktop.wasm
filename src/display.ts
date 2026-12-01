import { domButtonToLinux, domCodeToLinux, type WorkerKernel } from "unkernel/web";

export function desktopSize(element: HTMLElement) {
  const scale = Math.min(1, 1440 / element.clientWidth, 900 / element.clientHeight);
  return { width: Math.max(640, Math.round(element.clientWidth * scale)),
    height: Math.max(480, Math.round(element.clientHeight * scale)) };
}

export interface DesktopOptions {
  /** After the display changed size, tells the guest's X server. Default: xrandr in the desktop guest. */
  resized?: (signal: AbortSignal) => Promise<void>;
}

export function attachDesktop(vm: WorkerKernel, canvas: HTMLCanvasElement, signal: AbortSignal, options: DesktopOptions = {}) {
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const gpu = vm.gl?.gpu;
  if (gpu) gpu.batchScanout = true;
  const input = vm.evdev!;
  const host = canvas.parentElement!;
  let frameId = 0;
  let lastFrame = -1;
  let pixels: ImageData | undefined;
  const draw = () => {
    const mode = vm.display?.mode;
    if (mode) {
      const changed = canvas.width !== mode.width || canvas.height !== mode.height;
      if (changed) {
        canvas.style.setProperty("--screen-aspect", String(mode.width / mode.height));
        canvas.width = mode.width;
        canvas.height = mode.height;
      }
      const gpuFrame = gpu?.drawFrame(ctx, changed);
      if (gpuFrame == null) {
        if (changed || vm.frameSeq !== lastFrame) {
          if (!pixels || changed) pixels = ctx.createImageData(mode.width, mode.height);
          if (vm.frame(pixels.data)) {
            ctx.putImageData(pixels, 0, 0);
            lastFrame = vm.frameSeq;
          }
        } else vm.requestFrame();
      }
    }
    frameId = requestAnimationFrame(draw);
  };
  draw();

  let resizeTimer = 0;
  const resize = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(async () => {
      // A hidden host (another tab in front) keeps the current size.
      if (!host.clientWidth || !host.clientHeight) return;
      const size = desktopSize(host);
      if (size.width === vm.display?.mode?.width && size.height === vm.display.mode.height) return;
      vm.updateDisplaySize(size);
      // This guest has no udev daemon to tell Xorg about the KMS hotplug.
      if (options.resized) return options.resized(signal);
      await vm.exec("/bin/sh", ["-c", "xrandr >/dev/null && xrandr --output Virtual-1 --auto"], {
        user: "user", env: { DISPLAY: ":0", XAUTHORITY: "/run/user/1000/Xauthority" }, signal,
      }).catch(() => {});
    }, 200);
  });
  resize.observe(host);
  function position(event: PointerEvent) {
    const bounds = canvas.getBoundingClientRect();
    input.moveTo((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
  }
  const keys = new Set<number>();
  const buttons = new Set<number>();
  const release = () => {
    for (const key of keys) input.key(key, false);
    for (const button of buttons) input.tabletButton(button, false);
    keys.clear();
    buttons.clear();
  };
  let motion = 0;
  let latestPointer: PointerEvent | undefined;
  function flushPointer() {
    cancelAnimationFrame(motion);
    motion = 0;
    if (latestPointer) position(latestPointer);
    latestPointer = undefined;
  }
  canvas.addEventListener("pointermove", event => {
    latestPointer = event;
    if (!motion) motion = requestAnimationFrame(flushPointer);
  }, { signal });
  canvas.addEventListener("pointerdown", event => {
    event.preventDefault();
    flushPointer();
    canvas.focus();
    canvas.setPointerCapture(event.pointerId);
    position(event);
    const button = domButtonToLinux(event.button);
    if (button !== undefined) { buttons.add(button); input.tabletButton(button, true); }
  }, { signal });
  canvas.addEventListener("pointerup", event => {
    flushPointer();
    position(event);
    const button = domButtonToLinux(event.button);
    if (button !== undefined) { buttons.delete(button); input.tabletButton(button, false); }
  }, { signal });
  canvas.addEventListener("pointercancel", release, { signal });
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
      if (event.repeat) return;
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
