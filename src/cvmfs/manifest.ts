import { type CvmfsActivity, trackDownload } from "./activity.ts";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  checkedHash,
  CvmfsTransportError,
  decodeObject,
  fetchBytes,
  isCvmfsAbortError,
  isCvmfsTransportError,
  MAX_OBJECT_BYTES,
} from "./objects.ts";

type ForgeModule = typeof import("node-forge");
let forgePromise: Promise<ForgeModule> | undefined;

/** Lazily loads `node-forge` on first CVMFS signature verification so initial page bundles stay small. */
function loadForge(): Promise<ForgeModule> {
  if (!forgePromise) {
    forgePromise = import("node-forge")
      .then((mod) => (mod.default ?? mod) as ForgeModule)
      .catch((error) => {
        forgePromise = undefined;
        // Classify chunk-load / network errors as transport failures rather than
        // mirror cryptographic integrity attacks so cached snapshots remain usable.
        throw new CvmfsTransportError(
          `Failed to load CVMFS signature verifier module: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      });
  }
  return forgePromise;
}

const ascii = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function signedLetter(bytes: Uint8Array<ArrayBuffer>) {
  const marker = bytes.findIndex((byte, i) => byte === 10 && bytes[i + 1] === 45 && bytes[i + 2] === 45 && bytes[i + 3] === 10);
  if (marker < 0) throw new Error("Unsigned CVMFS metadata");
  const hashEnd = bytes.indexOf(10, marker + 4);
  if (hashEnd < 0 || hashEnd === bytes.length - 1) throw new Error("Missing CVMFS metadata signature");
  const payload = bytes.subarray(0, marker + 1);
  const hash = checkedHash(ascii.decode(bytes.subarray(marker + 4, hashEnd)));
  if (bytesToHex(sha1(payload)) !== hash) throw new Error("Invalid CVMFS metadata hash");
  return { lines: ascii.decode(payload).trimEnd().split("\n"), hash, signature: bytes.subarray(hashEnd + 1) };
}

function expiryDate(line: string | undefined): number {
  const date = /^E(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(line ?? "");
  if (!date) throw new Error("Invalid CVMFS whitelist expiry");
  const [, year, month, day, hour, minute, second] = date;
  const isoDate = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const expiry = new Date(isoDate);
  if (!Number.isFinite(expiry.valueOf()) || expiry.toISOString() !== isoDate) throw new Error("Invalid CVMFS whitelist expiry");
  return expiry.valueOf();
}

function parseManifestFields(lines: string[]): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of lines) {
    const field = line[0];
    if (!field || fields.has(field)) throw new Error("Invalid CVMFS manifest field");
    fields.set(field, line.slice(1));
  }
  return fields;
}

export interface Snapshot {
  readonly rootCatalog: string;
  readonly revision: number;
}

/**
 * Raw signed CVMFS metadata bytes fetched from a mirror or restored from
 * IndexedDB. Never stores a pre-trusted boolean; `verifySnapshotBundle`
 * re-verifies every signature, hash, repository name, and expiry from scratch.
 */
export interface SnapshotBundle {
  readonly manifestBytes: Uint8Array<ArrayBuffer>;
  readonly whitelistBytes: Uint8Array<ArrayBuffer>;
  /** Raw deflate-compressed CVMFS `X` certificate object bytes (SHA-1 verified against manifest `X` field). */
  readonly certificateObjectBytes: Uint8Array<ArrayBuffer>;
}

async function verifyWhitelistBytes(
  whitelistBytes: Uint8Array<ArrayBuffer>,
  repository: string,
  masterKey: string,
  nowMs: number,
): Promise<string[]> {
  const forge = await loadForge();
  const whitelist = signedLetter(whitelistBytes);
  const key = forge.pki.publicKeyFromPem(masterKey) as import("node-forge").pki.rsa.PublicKey;
  // CVMFS's master key signs the printable hash with raw PKCS#1 v1.5 padding.
  if (!key.verify(whitelist.hash, forge.util.binary.raw.encode(whitelist.signature), "NONE")) {
    throw new Error("CVMFS whitelist signature did not verify");
  }
  const [issued, expiry, name, ...fingerprints] = whitelist.lines;
  if (!/^\d{14}$/.test(issued) || name !== `N${repository}` || expiryDate(expiry) <= nowMs) {
    throw new Error("CVMFS whitelist is expired or belongs to another repository");
  }
  if (fingerprints.some((entry) => entry === "Vpkcs7" || entry === "Wcachain")) {
    throw new Error("Unsupported CVMFS certificate or whitelist format");
  }
  return fingerprints;
}

function parseValidatedManifest(
  manifestBytes: Uint8Array<ArrayBuffer>,
  repository: string,
): { manifest: ReturnType<typeof signedLetter>; revision: number; rootCatalog: string; certificateHash: string } {
  const manifest = signedLetter(manifestBytes);
  const fields = parseManifestFields(manifest.lines);
  const revisionField = fields.get("S") ?? "";
  const revision = Number(revisionField);
  if (
    fields.get("N") !== repository
    || fields.get("R") !== "d41d8cd98f00b204e9800998ecf8427e"
    || !/^\d+$/.test(revisionField)
    || !Number.isSafeInteger(revision)
  ) {
    throw new Error("Invalid CVMFS repository manifest");
  }
  return {
    manifest,
    revision,
    rootCatalog: checkedHash(fields.get("C") ?? ""),
    certificateHash: checkedHash(fields.get("X") ?? ""),
  };
}

export async function fetchSnapshotBundle(
  base: string,
  fetcher: typeof fetch,
  activity?: CvmfsActivity,
  preVerify?: {
    repository: string;
    masterKey: string;
    nowMs?: number;
    onIntegrityError?: (error: Error) => void;
  },
  signal?: AbortSignal,
): Promise<SnapshotBundle> {
  signal?.throwIfAborted();
  // Fetch and validate each metadata file independently, latching ANY non-abort,
  // non-transport failure (including fetch-layer size/integrity rejections as well
  // as whitelist/manifest parse or signature failures) immediately via onIntegrityError
  // so a sibling transport error or grace-window abort can never discard it.
  const fetchAndPreVerify = async (
    label: string,
    url: string,
    verify?: (bytes: Uint8Array<ArrayBuffer>) => void | Promise<void>,
  ): Promise<Uint8Array<ArrayBuffer>> => {
    try {
      return await trackDownload(activity, label, async (receive) => {
        const bytes = await fetchBytes(url, fetcher, 64 * 1024, "no-cache", signal, receive);
        await verify?.(bytes);
        return bytes;
      });
    } catch (err) {
      if (!isCvmfsAbortError(err) && !isCvmfsTransportError(err)) {
        preVerify?.onIntegrityError?.(err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }
  };

  const [manifestRes, whitelistRes] = await Promise.allSettled([
    fetchAndPreVerify(
      "/.cvmfspublished",
      `${base}/.cvmfspublished`,
      preVerify ? (bytes) => { parseValidatedManifest(bytes, preVerify.repository); } : undefined,
    ),
    fetchAndPreVerify(
      "/.cvmfswhitelist",
      `${base}/.cvmfswhitelist`,
      preVerify
        ? async (bytes) => {
            await verifyWhitelistBytes(bytes, preVerify.repository, preVerify.masterKey, preVerify.nowMs ?? Date.now());
          }
        : undefined,
    ),
  ]);

  // Surface any non-abort, non-transport rejection BEFORE checking signal.aborted
  // (inspect the rejection error itself, because a grace abort may have fired after
  // an integrity/size-limit failure already settled).
  if (
    whitelistRes.status === "rejected"
    && !isCvmfsAbortError(whitelistRes.reason)
    && !isCvmfsTransportError(whitelistRes.reason)
  ) {
    throw whitelistRes.reason;
  }
  if (
    manifestRes.status === "rejected"
    && !isCvmfsAbortError(manifestRes.reason)
    && !isCvmfsTransportError(manifestRes.reason)
  ) {
    throw manifestRes.reason;
  }
  signal?.throwIfAborted();
  if (whitelistRes.status === "rejected") throw whitelistRes.reason;
  if (manifestRes.status === "rejected") throw manifestRes.reason;

  const manifestBytes = manifestRes.value;
  const whitelistBytes = whitelistRes.value;

  const certificateHash = preVerify
    ? parseValidatedManifest(manifestBytes, preVerify.repository).certificateHash
    : checkedHash(parseManifestFields(signedLetter(manifestBytes).lines).get("X") ?? "");
  signal?.throwIfAborted();
  const certUrl = `${base}/data/${certificateHash.slice(0, 2)}/${certificateHash.slice(2)}X`;
  const certificateObjectBytes = await trackDownload(activity, "Publisher certificate", (receive) =>
    fetchBytes(certUrl, fetcher, MAX_OBJECT_BYTES, "force-cache", signal, receive));
  return { manifestBytes, whitelistBytes, certificateObjectBytes };
}

export async function verifySnapshotBundle(
  bundle: SnapshotBundle,
  repository: string,
  masterKey: string,
  nowMs = Date.now(),
): Promise<Snapshot> {
  const [forge, fingerprints] = await Promise.all([
    loadForge(),
    verifyWhitelistBytes(bundle.whitelistBytes, repository, masterKey, nowMs),
  ]);
  const { manifest, revision, rootCatalog, certificateHash } = parseValidatedManifest(bundle.manifestBytes, repository);

  const certificateBytes = await decodeObject(bundle.certificateObjectBytes, certificateHash, 0);
  const pem = ascii.decode(certificateBytes);
  const der = forge.pem.decode(pem)[0];
  if (!der || der.type !== "CERTIFICATE") {
    throw new Error("Unsupported CVMFS certificate or whitelist format");
  }
  const fingerprint = bytesToHex(sha1(forge.util.binary.raw.decode(der.body)));
  const trusted = fingerprints.some((entry) => entry.split(/[\s#]/, 1)[0].replaceAll(":", "").toLowerCase() === fingerprint);
  if (!trusted) throw new Error("CVMFS publisher certificate is missing from the whitelist");

  const certificate = forge.pki.certificateFromPem(pem);
  const spki = forge.asn1.toDer(forge.pki.publicKeyToAsn1(certificate.publicKey)).getBytes();
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" };
  const publicKey = await crypto.subtle.importKey("spki", Uint8Array.from(spki, (byte) => byte.charCodeAt(0)), algorithm, false, ["verify"]);
  if (!await crypto.subtle.verify(algorithm, publicKey, manifest.signature, encoder.encode(manifest.hash))) {
    throw new Error("CVMFS manifest signature did not verify");
  }
  return { rootCatalog, revision };
}

export async function verifiedSnapshotWithBundle(
  base: string,
  repository: string,
  masterKey: string,
  fetcher: typeof fetch,
  activity?: CvmfsActivity,
  signal?: AbortSignal,
  nowMs?: number,
  onIntegrityError?: (error: Error) => void,
): Promise<{ snapshot: Snapshot; bundle: SnapshotBundle }> {
  const effectiveNow = nowMs ?? Date.now();
  const bundle = await fetchSnapshotBundle(
    base,
    fetcher,
    activity,
    { repository, masterKey, nowMs: effectiveNow, onIntegrityError },
    signal,
  );
  signal?.throwIfAborted();
  const snapshot = await verifySnapshotBundle(bundle, repository, masterKey, effectiveNow);
  return { snapshot, bundle };
}

export async function verifiedSnapshot(
  base: string,
  repository: string,
  masterKey: string,
  fetcher: typeof fetch,
  activity?: CvmfsActivity,
  signal?: AbortSignal,
  nowMs?: number,
): Promise<Snapshot> {
  const { snapshot } = await verifiedSnapshotWithBundle(base, repository, masterKey, fetcher, activity, signal, nowMs);
  return snapshot;
}
