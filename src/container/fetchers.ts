import type { HostCommandContext } from "unkernel";
import type { Workspace } from "../app/files.ts";

function basename(url: string): string {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return name || "index.html";
  } catch {
    return "index.html";
  }
}

const CURL_VALUES = new Set([
  "-o", "--output", "-H", "--header", "--retry", "--retry-delay", "--retry-max-time", "-X",
  "--request", "-d", "--data", "-u", "--user", "-A", "--user-agent", "--connect-timeout", "-m", "--max-time", "-w",
  "--write-out", "-e", "--referer", "-C", "--continue-at", "-r", "--range", "--output-dir", "-T", "--upload-file",
]);
const CURL_SHORT_VALUES = new Set("oHXduAmweCrT");
const WGET_VALUES = new Set([
  "-O", "--output-document", "-P", "--directory-prefix", "-t", "--tries", "-T", "--timeout",
  "-U", "--user-agent", "--header", "-o", "--output-file", "-a", "--append-output", "-w", "--wait",
]);
const WGET_SHORT_VALUES = new Set("OPtTUoaw");

/**
 * Works out where `curl` or `wget` would write: output file (`-` for stdout) and URL, one per line.
 */
export function planDownload(program: string, args: readonly string[]): string {
  const curl = program === "curl";
  const values = curl ? CURL_VALUES : WGET_VALUES;
  const shortValues = curl ? CURL_SHORT_VALUES : WGET_SHORT_VALUES;
  const options = new Map<string, string>();
  const flags = new Set<string>();
  let url = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      if (!url && i + 1 < args.length) url = args[i + 1];
      break;
    }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.split(/=(.*)/s, 2);
      if (values.has(name)) options.set(name, inline ?? args[++i] ?? "");
      else flags.add(name);
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j];
        if (shortValues.has(letter)) {
          options.set(`-${letter}`, arg.slice(j + 1) || args[++i] || "");
          break;
        }
        flags.add(`-${letter}`);
      }
    } else if (!url) {
      url = arg;
    }
  }
  if (!url) throw new Error(`${program}: no URL given`);
  let out: string;
  if (curl) {
    out = options.get("-o") ?? options.get("--output") ?? (flags.has("-O") || flags.has("--remote-name") ? basename(url) : "-");
    const dir = options.get("--output-dir");
    if (dir && out !== "-") out = `${dir}/${out}`;
  } else {
    out = options.get("-O") ?? options.get("--output-document") ?? basename(url);
    const dir = options.get("-P") ?? options.get("--directory-prefix");
    if (dir && out !== "-" && !options.has("-O")) out = `${dir}/${out}`;
  }
  if (out.includes("\n") || url.includes("\n")) throw new Error(`${program}: unsupported file name`);
  return `${out}\n${url}\n`;
}

async function download(url: string, signal?: AbortSignal): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  let response: Response;
  try {
    response = await fetch(parsed.href, { signal });
  } catch (error) {
    throw new Error(
      `Could not download ${url} in the browser. The server may not allow cross-origin downloads (CORS). (${error instanceof Error ? error.message : error})`,
    );
  }
  if (!response.ok) {
    throw new Error(`Could not download ${url}: the server answered ${response.status} ${response.statusText}`);
  }
  return response;
}

/** `nd fetch URL`: streams the HTTP response body to stdout. */
export async function fetchCommand(ctx: HostCommandContext): Promise<number> {
  const url = ctx.args[1];
  if (!url) throw new Error("fetch: no URL given");
  const response = await download(url, ctx.signal);
  await response.body?.pipeTo(ctx.stdout, { preventClose: true });
  return 0;
}

interface IndexedFile {
  path: string;
  size: number;
  url: string;
}

interface DatasetIndex {
  source: string;
  files: IndexedFile[];
}

const INDEX = ".nd-datalad.json";
const TEXT = /(\.(json|tsv|txt|md|rst|csv|bval|bvec|bidsignore|gitattributes|cff|yml|yaml)|(^|\/)(README|CHANGES|LICENSE|CITATION)[^/]*)$/i;
const TEXT_LIMIT = 2 << 20;

function openNeuroId(url: string): string | undefined {
  return /github\.com\/OpenNeuroDatasets\/(ds\d+)(\.git)?\/?$/i.exec(url)?.[1]
    ?? /openneuro\.org\/datasets\/(ds\d+)/i.exec(url)?.[1];
}

function decodeXml(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

const OPENNEURO_BUCKET = "https://s3.amazonaws.com/openneuro.org";

function safeDatasetRelativePath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return undefined;
  const parts = raw.split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    clean.push(part);
  }
  if (!clean.length) return undefined;
  const joined = clean.join("/");
  if (joined === INDEX) return undefined;
  return joined;
}

function validateDatasetUrl(rawUrl: string, dataset: string): string {
  const parsed = new URL(rawUrl);
  const expectedPrefix = `${OPENNEURO_BUCKET}/${dataset}/`;
  if (!parsed.href.startsWith(expectedPrefix)) {
    throw new Error(`Refusing unexpected dataset file URL outside ${expectedPrefix}`);
  }
  return parsed.href;
}

async function listOpenNeuro(dataset: string, signal?: AbortSignal): Promise<IndexedFile[]> {
  const bucket = OPENNEURO_BUCKET;
  const files: IndexedFile[] = [];
  let token = "";
  do {
    const query = new URLSearchParams({ "list-type": "2", prefix: `${dataset}/` });
    if (token) query.set("continuation-token", token);
    const xml = await (await download(`${bucket}?${query}`, signal)).text();
    for (const [, body] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1] ?? "");
      const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0);
      const rawPath = key.slice(dataset.length + 1);
      if (!rawPath || rawPath.endsWith("/")) continue;
      const safePath = safeDatasetRelativePath(rawPath);
      if (!safePath) continue;
      files.push({ path: safePath, size, url: `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}` });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
      : "";
  } while (token);
  return files;
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function guestToWorkspace(guestPath: string): string | undefined {
  const clean = normalize(guestPath);
  if (clean === "data" || clean === "work") return "";
  if (clean.startsWith("data/")) return clean.slice(5);
  if (clean.startsWith("work/")) return clean.slice(5);
  return undefined;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

async function ensureDirs(workspace: Workspace, wsPath: string): Promise<void> {
  const parts = wsPath.split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) await workspace.mkdir(cur);
  }
}

async function downloadToWorkspace(
  workspace: Workspace,
  items: { wsPath: string; file: IndexedFile }[],
  signal?: AbortSignal,
): Promise<void> {
  let idx = 0;
  const concurrency = Math.min(6, items.length);
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < items.length) {
      const item = items[idx++];
      const resp = await download(item.file.url, signal);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      await ensureDirs(workspace, item.wsPath);
      await workspace.write(item.wsPath, bytes);
    }
  });
  await Promise.all(workers);
}

/**
 * `nd datalad install|clone|get ...` backed directly by `Workspace`
 * (works in both busybox Modules shell and container notebooks, including mounted folders).
 */
export async function dataladWorkspaceCommand(ctx: HostCommandContext, workspace: Workspace): Promise<number> {
  const [, command, ...rest] = ctx.args;
  const stderr = ctx.stderr.getWriter();
  const say = (text: string) => stderr.write(`${text}\n`);
  try {
    const cwd = guestToWorkspace(ctx.cwd);
    if (cwd === undefined) throw new Error(`datalad ${command ?? ""}: run it inside /data`);

    const positional: string[] = [];
    let source = "";
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-s" || arg === "--source") source = rest[++i] ?? "";
      else if (["-d", "--dataset", "-J", "--jobs", "-D", "--description", "--reckless"].includes(arg)) {
        i++;
      } else if (arg === "-n" || arg === "--no-data" || arg === "-r" || arg === "--recursive") {
        // accepted flags
      } else if (!arg.startsWith("-")) {
        positional.push(arg);
      }
    }

    if (command === "install" || command === "clone") {
      if (!source) source = positional.shift() ?? "";
      if (!source) throw new Error(`datalad ${command}: no source given`);
      const name = normalize(positional[0] ?? source.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, ""));
      if (!name) throw new Error(`datalad ${command}: invalid target directory`);
      const dataset = openNeuroId(source);
      if (!dataset) {
        throw new Error(`datalad ${command}: ${source} is not an OpenNeuro dataset reachable over browser CORS.`);
      }
      const files = await listOpenNeuro(dataset, ctx.signal);
      if (!files.length) throw new Error(`datalad ${command}: ${source} has no files`);

      const targetRoot = cwd ? `${cwd}/${name}` : name;
      if (!(await workspace.exists(targetRoot))) {
        await ensureDirs(workspace, targetRoot);
        await workspace.mkdir(targetRoot);
      }
      const index: DatasetIndex = { source, files };
      await workspace.write(`${targetRoot}/${INDEX}`, new TextEncoder().encode(JSON.stringify(index)));

      const textFiles = files.filter((file) => TEXT.test(file.path) && file.size <= TEXT_LIMIT);
      await downloadToWorkspace(
        workspace,
        textFiles.map((file) => ({ wsPath: `${targetRoot}/${file.path}`, file })),
        ctx.signal,
      );
      await say(`install(ok): ${name} (dataset) — ${files.length} files (${textFiles.length} metadata/text files fetched; run \`datalad get <path>\` to fetch imaging data)`);
      return 0;
    }

    if (command === "get") {
      let root = cwd;
      while (!(await workspace.exists(root ? `${root}/${INDEX}` : INDEX))) {
        if (!root) throw new Error("datalad get: not inside a dataset installed on this page");
        root = root.includes("/") ? root.slice(0, root.lastIndexOf("/")) : "";
      }
      const indexBytes = await workspace.read(root ? `${root}/${INDEX}` : INDEX);
      const rawIndex = JSON.parse(new TextDecoder().decode(indexBytes)) as unknown;
      if (!rawIndex || typeof rawIndex !== "object" || typeof (rawIndex as { source?: unknown }).source !== "string" || !Array.isArray((rawIndex as { files?: unknown }).files)) {
        throw new Error(`datalad get: invalid ${INDEX} metadata`);
      }
      const source = (rawIndex as { source: string }).source;
      const dataset = openNeuroId(source);
      if (!dataset) {
        throw new Error(`datalad get: unsupported dataset source ${source}`);
      }
      const validatedFiles: IndexedFile[] = [];
      for (const entry of (rawIndex as { files: unknown[] }).files) {
        if (!entry || typeof entry !== "object") continue;
        const item = entry as { path?: unknown; size?: unknown; url?: unknown };
        if (typeof item.path !== "string" || typeof item.url !== "string") continue;
        const safePath = safeDatasetRelativePath(item.path);
        if (!safePath) continue;
        const safeUrl = validateDatasetUrl(item.url, dataset);
        const size = typeof item.size === "number" && Number.isFinite(item.size) && item.size >= 0 ? item.size : 0;
        validatedFiles.push({ path: safePath, size, url: safeUrl });
      }
      const below = cwd === root ? "" : cwd.slice(root.length + (root ? 1 : 0));
      const wanted = (positional.length ? positional : ["."]).map((p) => normalize(below ? `${below}/${p}` : p));
      const matches = validatedFiles.filter((file) =>
        wanted.some((p) => !p || file.path === p || file.path.startsWith(`${p}/`)),
      );
      if (!matches.length) throw new Error(`datalad get: no files match ${positional.join(" ")}`);

      const todo: { wsPath: string; file: IndexedFile }[] = [];
      for (const file of matches) {
        const wsPath = root ? `${root}/${file.path}` : file.path;
        let present = false;
        try {
          const st = await workspace.stat(wsPath);
          present = st.type === "file" && (st.size ?? 0) > 0;
        } catch {}
        if (!present) todo.push({ wsPath, file });
      }
      const totalBytes = todo.reduce((sum, item) => sum + item.file.size, 0);
      if (todo.length) {
        await say(`Downloading ${todo.length} file${todo.length === 1 ? "" : "s"} (${megabytes(totalBytes)})…`);
        await downloadToWorkspace(workspace, todo, ctx.signal);
      }
      const already = matches.length - todo.length;
      await say(`get(ok): ${todo.length} file${todo.length === 1 ? "" : "s"} (${megabytes(totalBytes)})${already ? `, ${already} already present` : ""}`);
      return 0;
    }

    throw new Error(`datalad: subcommand '${command ?? ""}' is not supported in the browser (supported: install, clone, get).`);
  } finally {
    stderr.releaseLock();
  }
}
