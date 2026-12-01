// Local tailnet test transport for object stores pending their read-only CORS update.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { archiveHosts } from "../src/archives/mirrors.ts";

const server = createServer(async (req, res) => {
  const match = /^\/(?:__neurodesk_archives\/)?(Nectar|S3)\/([a-z0-9][a-z0-9_.+-]{0,200}_\d{8}\.simg)$/i.exec(req.url || "");
  const range = req.headers.range;
  if (!match || !Object.hasOwn(archiveHosts, match[1]) || !["GET", "HEAD"].includes(req.method) ||
      (range && !/^bytes=\d+-\d*$/.test(range))) { res.writeHead(400).end(); return; }
  const abort = new AbortController();
  res.once("close", () => abort.abort());
  try {
    for (const subdir of ["", "temporary-builds-new/"]) {
      const r = await fetch(archiveHosts[match[1]] + subdir + match[2], { method: req.method, redirect: "error",
        signal: abort.signal, headers: { "Accept-Encoding": "identity", ...(range ? { Range: range } : {}) } });
      if (!subdir && [403, 404].includes(r.status)) { await r.body?.cancel(); continue; }
      res.statusCode = r.status;
      for (const k of ["Accept-Ranges", "ETag", "Content-Length", "Content-Range", "Content-Type"]) {
        const v = r.headers.get(k); if (v) res.setHeader(k, v);
      }
      if (r.body) await pipeline(Readable.fromWeb(r.body), res);
      else res.end();
      return;
    }
  } catch {
    if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
    else res.destroy();
  }
});
server.listen(Number(process.argv[2] || 4198), "127.0.0.1");
