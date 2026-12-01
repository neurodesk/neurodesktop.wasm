import { CvmfsActivity } from "./cvmfs/activity.ts";

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${bytes.toFixed(index && bytes < 10 ? 1 : 0)} ${units[index]}`;
}

export function transferIndicator() {
  const control = document.querySelector<HTMLDetailsElement>("#transfers")!;
  const current = control.querySelector<HTMLElement>("#transfer-current")!;
  const rate = control.querySelector<HTMLElement>("#transfer-rate")!;
  const requests = control.querySelector<HTMLElement>("#transfer-requests")!;
  const list = control.querySelector<HTMLOListElement>("#transfer-history")!;
  let timer = 0;
  let shownVersion = -1;
  const activity = new CvmfsActivity(schedule);
  function schedule() {
    if (!timer) timer = window.setTimeout(render, 200);
  }
  function render() {
    window.clearTimeout(timer);
    timer = 0;
    const loading = Array.from(activity.active).at(-1)?.path;
    control.dataset.active = String(Boolean(loading));
    current.textContent = loading?.split("/").filter(Boolean).at(-1) ?? "idle";
    const speed = activity.rate();
    rate.textContent = `${formatBytes(speed)}/s`;
    const frequency = activity.requestRate();
    control.querySelector("#transfer-frequency")!.textContent = `${frequency.toFixed(1)} req/s`;
    requests.textContent = `${activity.active.size} active · ${activity.requests} requests`;
    if (control.open && shownVersion !== activity.historyVersion) {
      const rows = Array.from(activity.history).reverse().map(([path, bytes]) => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = path;
        const size = document.createElement("small");
        size.textContent = formatBytes(bytes);
        row.append(name, size);
        return row;
      });
      list.replaceChildren(...rows);
      shownVersion = activity.historyVersion;
    }
    if (speed || frequency) schedule();
  }
  control.addEventListener("toggle", render);
  return activity;
}
