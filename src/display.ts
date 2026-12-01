import { domButtonToLinux, domCodeToLinux, type KernelHandle } from "unkernel/web";

export function desktopSize(element: HTMLElement) {
  const scale = Math.min(1, 1920 / element.clientWidth, 1200 / element.clientHeight);
  return { width: Math.max(640, Math.round(element.clientWidth * scale)),
    height: Math.max(480, Math.round(element.clientHeight * scale)) };
}

export function attachDesktop(vm: KernelHandle, canvas: HTMLCanvasElement, signal: AbortSignal) {
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const input = vm.evdev!;
  const host = canvas.parentElement!;
  let frameId = 0;
  let pixels: ImageData | undefined;
  const draw = () => {
    const mode = vm.display?.mode;
    if (mode) {
      const changed = canvas.width !== mode.width || canvas.height !== mode.height;
      if (changed) {
        canvas.width = mode.width;
        canvas.height = mode.height;
      }
      const gpuFrame = vm.gl?.gpu?.drawFrame(ctx, changed);
      if (gpuFrame == null) {
        if (!pixels || changed) pixels = ctx.createImageData(mode.width, mode.height);
        if (vm.frame(pixels.data)) ctx.putImageData(pixels, 0, 0);
      }
    }
    frameId = requestAnimationFrame(draw);
  };
  draw();

  let resizeTimer = 0;
  const resize = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(async () => {
      const size = desktopSize(host);
      if (size.width === vm.display?.mode?.width && size.height === vm.display.mode.height) return;
      vm.updateDisplaySize(size);
      // This guest has no udev daemon to tell Xorg about the KMS hotplug.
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
  canvas.addEventListener("pointermove", position, { signal });
  canvas.addEventListener("pointerdown", event => {
    event.preventDefault();
    canvas.focus();
    canvas.setPointerCapture(event.pointerId);
    position(event);
    const button = domButtonToLinux(event.button);
    if (button !== undefined) { buttons.add(button); input.tabletButton(button, true); }
  }, { signal });
  canvas.addEventListener("pointerup", event => {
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
    clearTimeout(resizeTimer);
    resize.disconnect();
    release();
  }, { once: true });
}
