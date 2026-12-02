// Use the same HTTP disk as the browser. The SDK's read-ahead also needs to
// hit the startup stream, otherwise a few uncached blocks cause extra GETs.
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { createKernel } from "unkernel/node";
import { waitForDesktop } from "../src/desktop-session.ts";

export async function traceDesktop(image, size, blockSize) {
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
    vm = await createKernel({ cmdline: "console=hvc0 rdinit=/init", distro: { kind: "http", url: `http://127.0.0.1:${server.address().port}/desktop`,
      readOnly: true, chunkSize: blockSize }, display: true, gpu: true, cpus: 2, memoryMiB: 1536, worker: true });
    await waitForDesktop(vm, AbortSignal.timeout(210_000));
    return [...blocks];
  } finally {
    try { await vm?.stop(); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}
