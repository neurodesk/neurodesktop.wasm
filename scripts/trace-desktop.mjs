// Use the same HTTP disk as the browser. The SDK's read-ahead also needs to
// hit the startup stream, otherwise a few uncached blocks cause extra GETs.
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createKernel } from "unkernel/node";

export async function traceDesktop(image, size, blockSize, menu) {
  const blocks = new Set();
  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (!range) { res.writeHead(400).end(); return; }
    const start = Number(range[1]), end = Math.min(Number(range[2]), size - 1);
    for (let id = Math.floor(start / blockSize); id <= Math.floor(end / blockSize); id++) blocks.add(id);
    res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1, ETag: '"trace"' });
    const file = createReadStream(image, { start, end });
    res.on("close", () => file.destroy());
    file.pipe(res);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  let vm;
  try {
    vm = await createKernel({ cmdline: "console=hvc0 rdinit=/init neurodesktop.catalog=wait", distro: { kind: "http", url: `http://127.0.0.1:${server.address().port}/desktop`,
      readOnly: true, chunkSize: blockSize }, display: true, gpu: true, cpus: 2, memoryMiB: 1536, worker: true });
    async function run(program, args, input) {
      const r = await vm.exec(program, args, { user: "user", input, timeout: 150000, signal: AbortSignal.timeout(180000) });
      if (r.exitCode) throw Error(r.stderr || "Desktop trace command failed");
    }
    if (menu) {
      await run("/bin/sh", ["-ec", 'mkdir -p "$HOME/.local/share"; tar -xzf - -C "$HOME/.local/share"'], await readFile(menu));
      await run("/usr/local/libexec/neurodesk-menu", []);
      await run("/bin/cat", ["/home/user/.local/share/neurodesk-arm64/applications.json"]);
    } else {
      await run("/usr/bin/python3", ["-c", "import configparser, ctypes, json, pathlib, shutil, tempfile, xml.etree.ElementTree"]);
    }
    await run("/bin/bash", ["-ec", `
      touch /run/user/1000/catalog-finished
      export DISPLAY=:0 XAUTHORITY=/run/user/1000/Xauthority
      until xwininfo -name panel 2>/dev/null | grep -q 'Map State: IsViewable'; do sleep .2; done
      if [[ "$1" == catalog ]]; then
        for ((i = 0; i < 120; i++)); do
          grep -Fqx '+Neurodesk' "$HOME"/.cache/menus/* 2>/dev/null && break
          sleep .25
        done
      fi
    `, "trace-panel", menu ? "catalog" : "offline"]);
    return [...blocks];
  } finally {
    try { await vm?.stop(); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}
