import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { HostCommandContext } from "unkernel";
import { Workspace } from "../../src/app/files.ts";
import {
  dataladWorkspaceCommand,
  fetchCommand,
  planDownload,
} from "../../src/container/fetchers.ts";
import { LocalMemoryFs } from "../../src/storage/memory-fs.ts";

function makeCtx(args: string[], cwd = "/data"): {
  ctx: HostCommandContext;
  stdoutChunks: Uint8Array[];
  stderrText: () => string;
} {
  const stdoutChunks: Uint8Array[] = [];
  const stderrParts: string[] = [];
  const stdout = new WritableStream<Uint8Array>({
    write(chunk) {
      stdoutChunks.push(chunk);
    },
  });
  const stderr = new WritableStream<string>({
    write(chunk) {
      stderrParts.push(chunk);
    },
  });
  const ctx = {
    args,
    cwd,
    stdout,
    stderr,
  } as unknown as HostCommandContext;
  return {
    ctx,
    stdoutChunks,
    stderrText: () => stderrParts.join(""),
  };
}

async function withMockFetch(
  handler: (url: string) => Response | Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(url);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

describe("src/container/fetchers — planDownload", () => {
  it("resolves curl output paths for stdout, -o/--output, -O, combined short flags, --output-dir, and -- separator", () => {
    assert.equal(
      planDownload("curl", ["https://example.org/data/T1w.nii.gz"]),
      "-\nhttps://example.org/data/T1w.nii.gz\n",
    );
    assert.equal(
      planDownload("curl", ["-fsSLo", "brain.nii.gz", "https://example.org/T1w.nii.gz"]),
      "brain.nii.gz\nhttps://example.org/T1w.nii.gz\n",
    );
    assert.equal(
      planDownload("curl", ["-O", "--output-dir=sub-01", "https://example.org/path/my%20scan.nii.gz"]),
      "sub-01/my scan.nii.gz\nhttps://example.org/path/my%20scan.nii.gz\n",
    );
    assert.equal(
      planDownload("curl", ["--output=-", "--output-dir", "ignored", "https://example.org/a.txt"]),
      "-\nhttps://example.org/a.txt\n",
    );
    assert.equal(
      planDownload("curl", ["-O", "--", "https://example.org/dir/"]),
      "index.html\nhttps://example.org/dir/\n",
    );
  });

  it("resolves wget output paths for default basename, -P prefix, and -O override", () => {
    assert.equal(
      planDownload("wget", ["https://example.org/files/sub-01_bold.nii.gz"]),
      "sub-01_bold.nii.gz\nhttps://example.org/files/sub-01_bold.nii.gz\n",
    );
    assert.equal(
      planDownload("wget", ["-q", "-P", "downloads", "https://example.org/files/mask.nii.gz"]),
      "downloads/mask.nii.gz\nhttps://example.org/files/mask.nii.gz\n",
    );
    // Explicit -O overrides -P directory prefix
    assert.equal(
      planDownload("wget", ["-P", "downloads", "-O", "custom.nii.gz", "https://example.org/files/mask.nii.gz"]),
      "custom.nii.gz\nhttps://example.org/files/mask.nii.gz\n",
    );
    assert.equal(
      planDownload("wget", ["-O-", "https://example.org/files/mask.nii.gz"]),
      "-\nhttps://example.org/files/mask.nii.gz\n",
    );
  });

  it("rejects missing URLs and newline injection in output path or URL", () => {
    assert.throws(() => planDownload("curl", ["-fsSL"]), /no URL given/);
    assert.throws(
      () => planDownload("curl", ["-o", "evil\nhttps://attacker.test", "https://example.org/ok"]),
      /unsupported file name/,
    );
    assert.throws(
      () => planDownload("wget", ["https://example.org/ok\ninjected"]),
      /unsupported file name/,
    );
  });
});

describe("src/container/fetchers — fetchCommand", () => {
  it("streams HTTP body to stdout without closing stdout and rejects non-http(s) protocols or HTTP errors", async () => {
    const payload = new TextEncoder().encode("nifti-header-bytes");
    await withMockFetch(
      (url) => {
        if (url === "https://example.org/ok.bin") return new Response(payload, { status: 200 });
        return new Response("missing", { status: 404, statusText: "Not Found" });
      },
      async () => {
        const ok = makeCtx(["fetch", "https://example.org/ok.bin"]);
        const code = await fetchCommand(ok.ctx);
        assert.equal(code, 0);
        const combined = new Uint8Array(ok.stdoutChunks.reduce((n, c) => n + c.byteLength, 0));
        let off = 0;
        for (const chunk of ok.stdoutChunks) {
          combined.set(chunk, off);
          off += chunk.byteLength;
        }
        assert.deepEqual(combined, payload);
        // stdout must remain open (preventClose: true) so callers can still write/close it
        assert.equal(ok.ctx.stdout.locked, false);

        await assert.rejects(
          () => fetchCommand(makeCtx(["fetch", "file:///etc/passwd"]).ctx),
          /Unsupported URL protocol/,
        );
        await assert.rejects(
          () => fetchCommand(makeCtx(["fetch", "https://example.org/missing"]).ctx),
          /404 Not Found/,
        );
        await assert.rejects(() => fetchCommand(makeCtx(["fetch"]).ctx), /no URL given/);
      },
    );
  });
});

describe("src/container/fetchers — dataladWorkspaceCommand", () => {
  it("install paginates OpenNeuro XML, filters traversal keys, fetches only text metadata, and get fetches requested binary files", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    const requestedUrls: string[] = [];

    const page1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok&amp;2</NextContinuationToken>
  <Contents><Key>ds000102/dataset_description.json</Key><Size>32</Size></Contents>
  <Contents><Key>ds000102/../escape.txt</Key><Size>10</Size></Contents>
  <Contents><Key>ds000102/sub-01/anat/sub-01_T1w.nii.gz</Key><Size>1024</Size></Contents>
</ListBucketResult>`;
    const page2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>ds000102/README</Key><Size>12</Size></Contents>
</ListBucketResult>`;

    await withMockFetch(
      (url) => {
        requestedUrls.push(url);
        if (url.startsWith("https://s3.amazonaws.com/openneuro.org?")) {
          const parsed = new URL(url);
          if (parsed.searchParams.get("continuation-token") === "tok&2") {
            return new Response(page2Xml, { status: 200 });
          }
          return new Response(page1Xml, { status: 200 });
        }
        if (url.endsWith("/ds000102/dataset_description.json")) {
          return new Response('{"Name":"Demo","BIDSVersion":"1.9.0"}', { status: 200 });
        }
        if (url.endsWith("/ds000102/README")) {
          return new Response("hello bids\n", { status: 200 });
        }
        if (url.endsWith("/ds000102/sub-01/anat/sub-01_T1w.nii.gz")) {
          return new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const installRun = makeCtx(
          ["datalad", "install", "https://github.com/OpenNeuroDatasets/ds000102.git"],
          "/data",
        );
        assert.equal(await dataladWorkspaceCommand(installRun.ctx, ws), 0);
        assert.match(installRun.stderrText(), /install\(ok\): ds000102/);

        // Text metadata fetched eagerly; binary imaging file deferred; traversal key excluded
        assert.equal(await ws.exists("ds000102/dataset_description.json"), true);
        assert.equal(await ws.exists("ds000102/README"), true);
        assert.equal(await ws.exists("ds000102/sub-01/anat/sub-01_T1w.nii.gz"), false);
        assert.equal(await ws.exists("escape.txt"), false);

        // Running `datalad get` from a nested subdirectory resolves the dataset root upward
        await ws.mkdir("ds000102/sub-01");
        const getRun = makeCtx(["datalad", "get", "anat/sub-01_T1w.nii.gz"], "/data/ds000102/sub-01");
        assert.equal(await dataladWorkspaceCommand(getRun.ctx, ws), 0);
        assert.match(getRun.stderrText(), /get\(ok\): 1 file/);
        assert.deepEqual(
          await ws.read("ds000102/sub-01/anat/sub-01_T1w.nii.gz"),
          new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
        );

        // Second get skips already-present file with 0 additional fetches
        const countBefore = requestedUrls.length;
        const repeatRun = makeCtx(["datalad", "get", "sub-01/anat/sub-01_T1w.nii.gz"], "/data/ds000102");
        assert.equal(await dataladWorkspaceCommand(repeatRun.ctx, ws), 0);
        assert.equal(requestedUrls.length, countBefore);
        assert.match(repeatRun.stderrText(), /1 already present/);
      },
    );
  });

  it("enforces /data cwd boundary and rejects tampered .nd-datalad.json URLs outside OpenNeuro dataset prefix", async () => {
    const ws = new Workspace(new LocalMemoryFs());
    await assert.rejects(
      () => dataladWorkspaceCommand(makeCtx(["datalad", "install", "https://openneuro.org/datasets/ds000102"], "/tmp").ctx, ws),
      /run it inside \/data/,
    );

    await ws.mkdir("ds000102");
    await ws.write(
      "ds000102/.nd-datalad.json",
      new TextEncoder().encode(
        JSON.stringify({
          source: "https://openneuro.org/datasets/ds000102",
          files: [
            {
              path: "sub-01/T1w.nii.gz",
              size: 10,
              url: "https://attacker.example/ds000102/sub-01/T1w.nii.gz",
            },
          ],
        }),
      ),
    );
    await assert.rejects(
      () => dataladWorkspaceCommand(makeCtx(["datalad", "get", "sub-01/T1w.nii.gz"], "/data/ds000102").ctx, ws),
      /Refusing unexpected dataset file URL/,
    );
  });
});
