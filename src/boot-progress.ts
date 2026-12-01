import type { BootProgress } from "unkernel/web";

const stages = {
  workers: "Preparing CPU workers…",
  kernel: "Downloading the Linux kernel…",
  vm: "Starting Linux…",
  guest: "Opening the desktop image…",
  repository: "Verifying the Neurodesk repository…",
  mount: "Mounting CVMFS…",
  catalog: "Preparing applications and modules…",
  desktop: "Starting the LXDE panel…",
};

export function bootProgress(bar: HTMLProgressElement, label: HTMLElement) {
  type Stage = keyof typeof stages;
  const order = Object.keys(stages) as Stage[];
  const done = new Set<Stage>();
  let downloaded = 0;
  let downloadLabel = stages.kernel;
  bar.max = order.length;
  function render() {
    const pending = order.find(stage => !done.has(stage));
    label.textContent = pending === "kernel" ? downloadLabel : pending ? stages[pending] : "Desktop ready";
    bar.value = done.size + (done.has("kernel") ? 0 : downloaded);
    bar.setAttribute("aria-valuetext", label.textContent);
  }
  function finish(...stages: Stage[]) {
    for (const stage of stages) done.add(stage);
    render();
  }
  function kernel(event: BootProgress) {
    if (event.stage === "download" && event.what === "kernel") {
      downloaded = event.total ? Math.min(event.loaded / event.total, 1) : 0;
      downloadLabel = `Downloading the Linux kernel · ${(event.loaded / 1048576).toFixed(1)} MiB`;
      if (event.done) done.add("kernel");
      render();
    } else if (event.stage === "compiled") finish("kernel");
    else if (event.stage === "start") finish("kernel", "vm");
  }
  render();
  return { finish, kernel };
}
