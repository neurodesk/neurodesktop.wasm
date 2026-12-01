import type { HostCommandContext, MemoryFs } from "unkernel/web";
import { siteUrl, type DataManifest, type DataladSource } from "./config.ts";
import { TarWriter } from "./tar.ts";

/** Where downloads go: the manifest's replacement for a URL, or the URL itself. */
export function resolveUrl(url: string, data: DataManifest | undefined): string {
  const urls = data?.urls ?? {};
  if (urls[url]) return siteUrl(urls[url]);
  for (const [from, to] of Object.entries(urls)) {
    if (from.endsWith("/") && url.startsWith(from)) return siteUrl(to + url.slice(from.length));
  }
  return url;
}

function basename(url: string): string {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return name || "index.html";
  } catch {
    return "index.html";
  }
}

// Options that take a value, so the next argument is not the URL.
const CURL_VALUES = new Set(["-o", "--output", "-H", "--header", "--retry", "--retry-delay", "--retry-max-time", "-X",
  "--request", "-d", "--data", "-u", "--user", "-A", "--user-agent", "--connect-timeout", "-m", "--max-time", "-w",
  "--write-out", "-e", "--referer", "-C", "--continue-at", "-r", "--range", "--output-dir", "-T", "--upload-file"]);
const CURL_SHORT_VALUES = new Set("oHXduAmweCrT");
const WGET_VALUES = new Set(["-O", "--output-document", "-P", "--directory-prefix", "-t", "--tries", "-T", "--timeout",
  "-U", "--user-agent", "--header", "-o", "--output-file", "-a", "--append-output", "-w", "--wait"]);
const WGET_SHORT_VALUES = new Set("OPtTUoaw");

/**
 * Works out where curl or wget would write, for the stand-in scripts:
 * the output file ("-" for stdout) and the URL, one per line.
 */
export function plan(program: string, args: readonly string[]): string {
  const curl = program === "curl";
  const values = curl ? CURL_VALUES : WGET_VALUES;
  const shortValues = curl ? CURL_SHORT_VALUES : WGET_SHORT_VALUES;
  const options = new Map<string, string>();
  const flags = new Set<string>();
  let url = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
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
  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch (error) {
    throw new Error(`Could not download ${url} in the browser. The server may not allow downloads from other web sites (CORS). (${error instanceof Error ? error.message : error})`);
  }
  if (!response.ok) throw new Error(`Could not download ${url}: the server answered ${response.status} ${response.statusText}`);
  return response;
}

/** `nd fetch URL`: the body on stdout. */
export async function fetchCommand(ctx: HostCommandContext, data: DataManifest | undefined): Promise<number> {
  const url = ctx.args[1];
  if (!url) throw new Error("fetch: no URL given");
  const response = await download(resolveUrl(url, data), ctx.signal);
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
// Files a DataLad clone has in git rather than in the annex: small text files.
const TEXT = /(\.(json|tsv|txt|md|rst|csv|bval|bvec|bidsignore|gitattributes|cff|yml|yaml)|(^|\/)(README|CHANGES|LICENSE|CITATION)[^/]*)$/i;
const TEXT_LIMIT = 2 << 20;

function openNeuroId(url: string): string | undefined {
  return /github\.com\/OpenNeuroDatasets\/(ds\d+)(\.git)?\/?$/.exec(url)?.[1]
    ?? /openneuro\.org\/datasets\/(ds\d+)/.exec(url)?.[1];
}

async function listOpenNeuro(dataset: string, signal: AbortSignal): Promise<IndexedFile[]> {
  const bucket = "https://s3.amazonaws.com/openneuro.org";
  const files: IndexedFile[] = [];
  let token = "";
  do {
    const query = new URLSearchParams({ "list-type": "2", prefix: `${dataset}/` });
    if (token) query.set("continuation-token", token);
    const xml = await (await download(`${bucket}?${query}`, signal)).text();
    for (const [, body] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = decode(/<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1] ?? "");
      const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0);
      const path = key.slice(dataset.length + 1);
      if (path && !path.endsWith("/")) files.push({ path, size, url: `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}` });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? decode(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "") : "";
  } while (token);
  return files;
}

function decode(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

async function listIndex(source: Extract<DataladSource, { index: string }>, signal: AbortSignal): Promise<IndexedFile[]> {
  const indexUrl = siteUrl(source.index);
  const index = await (await download(indexUrl, signal)).json() as { base?: string; files: { path: string; size: number }[] };
  const base = new URL(index.base ?? "./", indexUrl);
  return index.files.map((file) => ({ ...file, url: new URL(file.path.split("/").map(encodeURIComponent).join("/"), base).href }));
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

function workspacePath(guestPath: string): string | undefined {
  const path = normalize(guestPath);
  if (path === "data") return "";
  return path.startsWith("data/") ? path.slice(5) : undefined;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

async function writeFiles(tar: TarWriter, files: { name: string; file: IndexedFile }[], signal: AbortSignal): Promise<void> {
  // Download a few ahead of the one being written.
  const ahead = 6;
  const pending = files.map(() => undefined as Promise<Response> | undefined);
  const start = (i: number) => { if (i < files.length) pending[i] ??= download(files[i].file.url, signal); };
  for (let i = 0; i < files.length; i++) {
    for (let j = i; j < i + ahead; j++) start(j);
    const response = await pending[i]!;
    pending[i] = undefined;
    await tar.stream(files[i].name, files[i].file.size, response.body ?? new Response(new Uint8Array()).body!);
  }
}

/**
 * `nd datalad ...`: a stand-in for DataLad's install, clone and get. Writes
 * a tar archive (relative to the working directory) that the guest's
 * datalad script unpacks, and messages on stderr.
 */
export async function dataladCommand(ctx: HostCommandContext, data: DataManifest | undefined, workspace: MemoryFs): Promise<number> {
  const [, command, ...rest] = ctx.args;
  const stderr = ctx.stderr.getWriter();
  const say = (text: string) => stderr.write(`${text}\n`);
  const tar = new TarWriter(ctx.stdout);
  try {
    const positional: string[] = [];
    let source = "";
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "-s" || arg === "--source") source = rest[++i] ?? "";
      else if (["-d", "--dataset", "-J", "--jobs", "-D", "--description", "--reckless", "-n"].includes(arg)) {
        if (arg !== "-n") i++;
      } else if (!arg.startsWith("-")) positional.push(arg);
    }
    if (command === "install" || command === "clone") {
      if (!source) source = positional.shift() ?? "";
      if (!source) throw new Error(`datalad ${command}: no source given`);
      const name = positional[0] ?? source.replace(/\/+$/, "").split("/").pop()!.replace(/\.git$/, "");
      const configured = data?.datalad?.[source];
      const dataset = configured && "openneuro" in configured ? configured.openneuro : openNeuroId(source);
      let files: IndexedFile[];
      if (configured && "index" in configured) files = await listIndex(configured, ctx.signal);
      else if (dataset) files = await listOpenNeuro(dataset, ctx.signal);
      else throw new Error(`datalad ${command}: ${source} cannot be reached from the browser, and this page has no copy of it.`);
      if (!files.length) throw new Error(`datalad ${command}: ${source} has no files`);
      const index: DatasetIndex = { source, files };
      await tar.file(`${name}/${INDEX}`, new TextEncoder().encode(JSON.stringify(index)));
      const text = files.filter((file) => TEXT.test(file.path) && file.size <= TEXT_LIMIT);
      const textSet = new Set(text);
      for (const file of files) {
        if (!textSet.has(file)) await tar.symlink(`${name}/${file.path}`, `${"../".repeat(file.path.split("/").length - 1)}.git/annex/objects/${file.path}`);
      }
      await writeFiles(tar, text.map((file) => ({ name: `${name}/${file.path}`, file })), ctx.signal);
      await say(`install(ok): ${name} (dataset) — ${files.length} files, ${files.length - text.length} of them are not downloaded until you run datalad get`);
      return 0;
    }
    if (command === "get") {
      const cwd = workspacePath(ctx.cwd);
      if (cwd === undefined) throw new Error("datalad get: run it inside /data");
      let root = cwd;
      while (!workspace.exists(`/${root ? `${root}/` : ""}${INDEX}`)) {
        if (!root) throw new Error("datalad get: not inside a dataset installed on this page");
        root = root.includes("/") ? root.slice(0, root.lastIndexOf("/")) : "";
      }
      const index = JSON.parse(workspace.readText(`/${root ? `${root}/` : ""}${INDEX}`)) as DatasetIndex;
      const below = cwd === root ? "" : cwd.slice(root.length + (root ? 1 : 0));
      const wanted = (positional.length ? positional : ["."]).map((path) => normalize(below ? `${below}/${path}` : path));
      const matches = index.files.filter((file) => wanted.some((path) => !path || file.path === path || file.path.startsWith(`${path}/`)));
      if (!matches.length) throw new Error(`datalad get: no files match ${positional.join(" ")}`);
      const limit = (data?.maxFileMB ?? Infinity) * 1e6;
      const present = (file: IndexedFile) => workspace.stat(`/${root ? `${root}/` : ""}${file.path}`)?.type === "file";
      const todo = matches.filter((file) => file.size <= limit && !present(file));
      const skipped = matches.filter((file) => file.size > limit);
      const prefix = below ? `${"../".repeat(below.split("/").length)}` : "";
      const bytes = todo.reduce((total, file) => total + file.size, 0);
      if (todo.length) await say(`Downloading ${todo.length} file${todo.length === 1 ? "" : "s"} (${megabytes(bytes)})…`);
      await writeFiles(tar, todo.map((file) => ({ name: `${prefix}${file.path}`, file })), ctx.signal);
      await say(`get(ok): ${todo.length} file${todo.length === 1 ? "" : "s"} (${megabytes(bytes)})${matches.length - todo.length - skipped.length ? `, ${matches.length - todo.length - skipped.length} already present` : ""}`);
      if (skipped.length) {
        const size = skipped.reduce((total, file) => total + file.size, 0);
        await say(`Skipped ${skipped.length} file${skipped.length === 1 ? "" : "s"} over ${data?.maxFileMB} MB (${megabytes(size)} in all) to save browser memory. This tutorial does not read them; they stay as placeholders.`);
      }
      return 0;
    }
    if (command === "status" || command === "update" || command === "siblings") {
      await say(`datalad ${command}: not available in the browser; skipped.`);
      return 0;
    }
    throw new Error(`datalad ${command ?? ""}: not available in the browser. Only install, clone and get work here.`);
  } catch (error) {
    await say(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    await tar.close().catch(() => {});
    stderr.releaseLock();
  }
}
