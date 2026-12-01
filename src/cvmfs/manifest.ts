import { type CvmfsActivity, trackDownload } from "./activity.ts";
import { sha1 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import forge from "node-forge";
import { checkedHash, fetchBytes, fetchObject } from "./objects.ts";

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

export interface Snapshot {
  readonly rootCatalog: string;
  readonly revision: number;
}

export async function verifiedSnapshot(base: string, repository: string, masterKey: string, fetcher: typeof fetch, activity?: CvmfsActivity): Promise<Snapshot> {
  const [manifestBytes, whitelistBytes] = await Promise.all([
    trackDownload(activity, "/.cvmfspublished", receive => fetchBytes(`${base}/.cvmfspublished`, fetcher, 64 * 1024, "no-cache", undefined, receive)),
    trackDownload(activity, "/.cvmfswhitelist", receive => fetchBytes(`${base}/.cvmfswhitelist`, fetcher, 64 * 1024, "no-cache", undefined, receive)),
  ]);
  const whitelist = signedLetter(whitelistBytes);
  const key = forge.pki.publicKeyFromPem(masterKey) as forge.pki.rsa.PublicKey;
  // CVMFS's master key signs the printable hash with raw PKCS#1 v1.5 padding.
  if (!key.verify(whitelist.hash, forge.util.binary.raw.encode(whitelist.signature), "NONE")) {
    throw new Error("CVMFS whitelist signature did not verify");
  }
  const [issued, expiry, name, ...fingerprints] = whitelist.lines;
  if (!/^\d{14}$/.test(issued) || name !== `N${repository}` || expiryDate(expiry) <= Date.now()) {
    throw new Error("CVMFS whitelist is expired or belongs to another repository");
  }

  const manifest = signedLetter(manifestBytes);
  const fields = new Map<string, string>();
  for (const line of manifest.lines) {
    const field = line[0];
    if (!field || fields.has(field)) throw new Error("Invalid CVMFS manifest field");
    fields.set(field, line.slice(1));
  }
  const revisionField = fields.get("S") ?? "";
  const revision = Number(revisionField);
  if (fields.get("N") !== repository || fields.get("R") !== "d41d8cd98f00b204e9800998ecf8427e" ||
    !/^\d+$/.test(revisionField) || !Number.isSafeInteger(revision)) {
    throw new Error("Invalid CVMFS repository manifest");
  }
  const certificateHash = checkedHash(fields.get("X") ?? "");
  const certificateBytes = await trackDownload(activity, "Publisher certificate", receive =>
    fetchObject(base, fetcher, certificateHash, "X", 0, undefined, receive));
  const pem = ascii.decode(certificateBytes);
  const der = forge.pem.decode(pem)[0];
  if (!der || der.type !== "CERTIFICATE" || fingerprints.some((entry) => entry === "Vpkcs7" || entry === "Wcachain")) {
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
  return { rootCatalog: checkedHash(fields.get("C") ?? ""), revision };
}
