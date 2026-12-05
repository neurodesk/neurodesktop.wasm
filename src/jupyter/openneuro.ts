import type { Workspace } from "../app/files.ts";

const OPENNEURO_GRAPHQL = "https://openneuro.org/crn/graphql";
const OPENNEURO_S3 = "https://s3.amazonaws.com/openneuro.org";

export interface OpenNeuroDatasetSummary {
  id: string;
  name: string;
  modalities: string[];
  subjects?: number;
}

export interface OpenNeuroFileEntry {
  path: string;
  /** Exact decoded S3 key suffix under `<dsId>/` used when fetching from OpenNeuro S3. */
  s3Key: string;
  size: number;
  subject?: string;
  modality?: string;
}

export interface OpenNeuroDatasetListing {
  id: string;
  files: OpenNeuroFileEntry[];
  subjects: string[];
  modalities: string[];
  truncated: boolean;
}

const CURATED_DATASETS: OpenNeuroDatasetSummary[] = [
  { id: "ds000001", name: "Balloon Analog Risk-taking Task (BART)", modalities: ["MRI"], subjects: 16 },
  { id: "ds000102", name: "Flanker task (event-related fMRI)", modalities: ["MRI"], subjects: 26 },
  { id: "ds000224", name: "Midnight Scan Club (MSC) dataset", modalities: ["MRI"], subjects: 10 },
  { id: "ds000228", name: "Pixar movie-watching developmental fMRI", modalities: ["MRI"], subjects: 155 },
  { id: "ds001486", name: "Reading & Math longitudinal neuroimaging", modalities: ["MRI"], subjects: 132 },
  { id: "ds002785", name: "AOMIC-PIOP1 multimodal MRI", modalities: ["MRI"], subjects: 216 },
];

function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function safeDatasetPath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return undefined;
  const clean: string[] = [];
  for (const part of raw.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return undefined;
    clean.push(part);
  }
  return clean.length ? clean.join("/") : undefined;
}

function validateDatasetId(raw: string): string {
  const id = raw.trim();
  if (!/^ds\d{6}$/i.test(id)) {
    throw new Error(`Invalid OpenNeuro dataset ID "${raw}" (expected e.g. ds000001).`);
  }
  return id.toLowerCase();
}

/**
 * Searches public OpenNeuro BIDS datasets via GraphQL (with curated fallback if offline/rate-limited).
 */
export async function searchOpenNeuro(query: string): Promise<OpenNeuroDatasetSummary[]> {
  const trimmed = query.trim();
  if (/^ds\d{6}$/i.test(trimmed)) {
    const exactId = trimmed.toLowerCase();
    const curatedMatch = CURATED_DATASETS.find((d) => d.id === exactId);
    if (curatedMatch) return [curatedMatch];
    return [{ id: exactId, name: `OpenNeuro dataset ${exactId}`, modalities: ["BIDS"] }];
  }
  if (!trimmed) return CURATED_DATASETS;

  try {
    const gql = `query ($q: String!) {
      datasets(first: 20, query: { match: { name: $q } }) {
        edges {
          node {
            id
            latestSnapshot {
              description { Name }
              summary { modalities subjects }
            }
          }
        }
      }
    }`;
    const resp = await fetch(OPENNEURO_GRAPHQL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: gql, variables: { q: trimmed } }),
    });
    if (resp.ok) {
      const json = await resp.json() as {
        data?: {
          datasets?: {
            edges?: {
              node?: {
                id?: string;
                latestSnapshot?: {
                  description?: { Name?: string };
                  summary?: { modalities?: string[]; subjects?: string[] };
                };
              };
            }[];
          };
        };
      };
      const results: OpenNeuroDatasetSummary[] = [];
      for (const edge of json.data?.datasets?.edges ?? []) {
        const node = edge?.node;
        if (!node?.id) continue;
        results.push({
          id: node.id,
          name: node.latestSnapshot?.description?.Name || node.id,
          modalities: node.latestSnapshot?.summary?.modalities ?? [],
          subjects: node.latestSnapshot?.summary?.subjects?.length,
        });
      }
      if (results.length) return results;
    }
  } catch {}

  const lower = trimmed.toLowerCase();
  const filtered = CURATED_DATASETS.filter((d) =>
    d.id.toLowerCase().includes(lower) || d.name.toLowerCase().includes(lower),
  );
  return filtered.length ? filtered : CURATED_DATASETS;
}

/**
 * Lists files in a public OpenNeuro BIDS dataset directly from OpenNeuro's CORS-enabled S3 bucket.
 */
export async function listOpenNeuroDataset(datasetId: string, maxFiles = 1500): Promise<OpenNeuroDatasetListing> {
  const id = validateDatasetId(datasetId);
  const files: OpenNeuroFileEntry[] = [];
  const subjects = new Set<string>();
  const modalities = new Set<string>();
  let token = "";
  let truncated = false;

  const prefix = `${id}/`;
  do {
    const params = new URLSearchParams({ "list-type": "2", prefix });
    if (token) params.set("continuation-token", token);
    const resp = await fetch(`${OPENNEURO_S3}?${params}`);
    if (!resp.ok) throw new Error(`OpenNeuro S3 returned HTTP ${resp.status} for ${id}`);
    const xml = await resp.text();
    for (const [, body] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = decodeXml(/<Key>([\s\S]*?)<\/Key>/.exec(body)?.[1] ?? "");
      if (!key.startsWith(prefix)) continue;
      const size = Number(/<Size>(\d+)<\/Size>/.exec(body)?.[1] ?? 0);
      const rawPath = key.slice(prefix.length);
      if (!rawPath || rawPath.endsWith("/")) continue;
      const safePath = safeDatasetPath(rawPath);
      if (!safePath) continue;
      const subMatch = /^(sub-[^/]+)\//.exec(safePath);
      const modMatch = /(?:^|\/)(anat|func|dwi|fmap|perf|eeg|meg|ieeg|pet|beh)\//.exec(safePath);
      if (subMatch) subjects.add(subMatch[1]);
      if (modMatch) modalities.add(modMatch[1]);
      files.push({
        path: safePath,
        s3Key: rawPath,
        size,
        subject: subMatch?.[1],
        modality: modMatch?.[1],
      });
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? decodeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
      : "";
  } while (token);

  return {
    id,
    files,
    subjects: [...subjects].sort(),
    modalities: [...modalities].sort(),
    truncated,
  };
}

/**
 * Downloads a single file from an OpenNeuro BIDS dataset into `/data/<datasetId>/<relPath>`.
 */
export async function downloadOpenNeuroFile(
  workspace: Workspace,
  datasetId: string,
  relPath: string,
  s3Key?: string,
): Promise<string> {
  const id = validateDatasetId(datasetId);
  const safePath = safeDatasetPath(relPath);
  if (!safePath) throw new Error(`Invalid dataset file path: ${relPath}`);
  const fetchSuffix = s3Key && !s3Key.includes("\0") && !s3Key.startsWith("/") ? s3Key : safePath;
  const encodedKey = `${id}/${fetchSuffix}`.split("/").map(encodeURIComponent).join("/");
  const url = `${OPENNEURO_S3}/${encodedKey}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Could not download ${id}/${safePath}: HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const dest = `${id}/${safePath}`;
  const parts = dest.split("/").slice(0, -1);
  let cur = "";
  for (const part of parts) {
    cur = cur ? `${cur}/${part}` : part;
    if (!(await workspace.exists(cur))) await workspace.mkdir(cur);
  }
  await workspace.write(dest, bytes);
  return dest;
}
