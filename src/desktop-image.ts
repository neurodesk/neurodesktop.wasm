// The image manifest and immutable bundle are produced together by the guest build.
import { desktopImageUrl, parseDesktopLayout } from "./desktop-layout.ts";
import type { MenuBundle } from "./menu-bundle.ts";

export async function desktopImage(label: HTMLElement, bar: HTMLProgressElement, signal: AbortSignal, activity: () => void) {
  const images = new URL("./images/", document.baseURI);
  const raw = new URL("neurodesktop.erofs", images).href;
  let menu: MenuBundle | undefined;
  let url = raw, port: MessagePort | undefined;
  const fallback = () => {
    label.hidden = bar.hidden = false;
    label.textContent = "Streaming desktop files on demand…";
    bar.removeAttribute("value");
  };
  const close = () => {
    port?.postMessage("release");
    port?.close();
    port = undefined;
    window.removeEventListener("pagehide", close);
    signal.removeEventListener("abort", close);
    bar.hidden = label.hidden = true;
  };
  fallback();
  try {
    const response = await fetch(new URL("desktop-boot.json", images), { cache: "no-cache", signal });
    if (!response.ok) return { url, close, menu };
    const rawLayout: unknown = await response.json();
    const layout = parseDesktopLayout(rawLayout);
    if (!layout) return { url, close, menu };
    url = desktopImageUrl(images, layout);
    menu = layout.menu;
    if (!("serviceWorker" in navigator) || !layout.bytes) return { url, close, menu };
    const packBytes = layout.bytes;
    await navigator.serviceWorker.register(new URL("isolation.js", document.baseURI), { scope: "./" });
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); navigator.serviceWorker.removeEventListener("controllerchange", done); resolve(); };
        const timer = setTimeout(done, 1500);
        navigator.serviceWorker.addEventListener("controllerchange", done);
      });
    }
    const worker = navigator.serviceWorker.controller;
    if (!worker) return { url, close, menu };
    const session = crypto.randomUUID(), channel = new MessageChannel();
    port = channel.port1;
    const ready = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 2000);
      port!.onmessage = ({ data }) => {
        if (data.ready) {
          clearTimeout(timer);
          // Earlier workers only route version 1 URLs.
          resolve(layout.version === 1 || data.version === layout.version);
        }
        if (data.fallback) fallback();
        if (data.ready || typeof data.loaded === "number") {
          activity();
          const done = data.loaded ?? 0;
          label.hidden = bar.hidden = false;
          bar.max = packBytes; bar.value = done;
          const total = (packBytes / 1048576).toFixed(1);
          bar.hidden = done === packBytes;
          label.textContent = bar.hidden ? `Desktop stream loaded · ${total} MiB`
            : `Desktop stream · ${(done / 1048576).toFixed(1)} / ${total} MiB`;
        }
      };
      worker.postMessage({ ...(rawLayout as Record<string, unknown>), type: "desktop-stream", session }, [channel.port2]);
    });
    if (ready) {
      const stream = new URL(url);
      stream.searchParams.set("desktop", session);
      url = stream.href;
    } else { close(); fallback(); }
  } catch { close(); fallback(); }
  window.addEventListener("pagehide", close, { once: true });
  signal.addEventListener("abort", close, { once: true });
  return { url, close, menu };
}
