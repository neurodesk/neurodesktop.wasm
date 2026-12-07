import type { Workspace } from "../app/files.ts";
import { TarWriter } from "../container/tar.ts";

export interface ExportResult {
  files: number;
  bytes: number;
  skippedMounted: string[];
}

async function walkMemory(
  workspace: Workspace,
  dir: string,
  out: string[],
  skippedMounted: string[],
): Promise<void> {
  const entries = await workspace.list(dir);
  for (const entry of entries) {
    if (!dir && (entry.name === ".neurodesk-niivue" || entry.name.startsWith(".neurodesk-stage-"))) {
      continue;
    }
    if (!dir && entry.mounted) {
      skippedMounted.push(entry.name);
      continue;
    }
    if (entry.dir) {
      await walkMemory(workspace, entry.path, out, skippedMounted);
    } else if (!entry.symlink) {
      out.push(entry.path);
    }
  }
}

/**
 * Packages the in-memory `/data` workspace (including hidden files such as `.git`)
 * into a gzipped tar archive (`neurodesk-workspace.tar.gz`) and triggers a browser download.
 * Mounted local folders are skipped because they already live on the user's disk.
 */
export async function exportWorkspaceArchive(
  workspace: Workspace,
  filename = "neurodesk-workspace.tar.gz",
): Promise<ExportResult> {
  const files: string[] = [];
  const skippedMounted: string[] = [];
  await walkMemory(workspace, "", files, skippedMounted);

  const chunks: Uint8Array[] = [];
  const collect = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(chunk);
    },
  });

  const encoder = new TextEncoder();
  const canGzip = typeof CompressionStream !== "undefined";
  let targetStream: WritableStream<Uint8Array | string>;
  let finishCompression: Promise<void>;

  if (canGzip) {
    const gzip = new CompressionStream("gzip");
    finishCompression = gzip.readable.pipeTo(collect);
    const writer = gzip.writable.getWriter();
    targetStream = new WritableStream<Uint8Array | string>({
      async write(chunk) {
        const raw = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
        const copy = new Uint8Array(raw.byteLength);
        copy.set(raw);
        await writer.write(copy);
      },
      async close() {
        await writer.close();
      },
    });
  } else {
    finishCompression = Promise.resolve();
    targetStream = new WritableStream<Uint8Array | string>({
      write(chunk) {
        chunks.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      },
    });
  }

  const tar = new TarWriter(targetStream);
  for (const path of files) {
    const data = await workspace.read(path);
    await tar.file(path, data);
  }
  await tar.close();
  await targetStream.close();
  await finishCompression;

  const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const blobParts: BlobPart[] = chunks.map((c) => {
    const copy = new Uint8Array(c.byteLength);
    copy.set(c);
    return copy;
  });
  const finalName = canGzip ? filename : filename.replace(/\.gz$/i, "");
  const blob = new Blob(blobParts, { type: canGzip ? "application/gzip" : "application/x-tar" });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = finalName;
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  return { files: files.length, bytes: totalBytes, skippedMounted };
}
