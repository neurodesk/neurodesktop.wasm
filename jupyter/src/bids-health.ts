/**
 * Pure, zero-VM BIDS Header & Sidecar Integrity Health Probe (Wave O1).
 *
 * ZERO runtime relative imports so Node 24 tests AND lazy JupyterLab extension chunks
 * (`nd-bids`, `nd-cohort`) share the exact same bounded verification logic without
 * adding a single byte to `jupyter.html`.
 *
 * Checks performed under strict file-count and byte budgets (never reading full 4D
 * NIfTI volumes or full EEG recordings):
 *  - NIfTI-1 / NIfTI-2 header readability, uncompressed size or `.nii.gz` ISIZE trailer
 *    (header/size integrity — full CRC is explicitly not checked on bounded prefix reads),
 *    invalid pixdim/qfac, and qform vs sform discrepancy (`selectNiftiAffine`).
 *  - DWI `.bval`/`.bvec` gradient counts vs NIfTI `nt`.
 *  - BOLD exact-run sibling motion sidecar (`*.par`, `*_desc-confounds_timeseries.tsv`,
 *    `rp_*.txt`) frame count vs NIfTI `nt`.
 *  - BIDS EEG binary header & truncation (`probeEegHeaderSummary`) plus `*_channels.tsv`
 *    and `*_events.tsv` schema validation (allowing legal negative BIDS event onsets).
 */

import type {
  BridgeBidsFinding,
  BridgeBidsInspection,
} from "./bridge.ts";
import type { DwiInspectionResult } from "./dwi-core.ts";
import type { EegHeaderProbeFs, EegHeaderSummary } from "./eeg-parsers.ts";
import type {
  MotionSidecarCandidate,
  MotionSidecarFormat,
  PowerFdResult,
} from "./motion-core.ts";
import type { ParsedNiftiHeader } from "./nifti-slices.ts";

export const MAX_BIDS_HEALTH_PROBES = 200;
export const MAX_BIDS_HEALTH_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_NIFTI_GZ_PREFIX_BYTES = 64 * 1024;
export const MAX_DWI_SIDECAR_PROBE_BYTES = 2 * 1024 * 1024;
export const MAX_MOTION_SIDECAR_PROBE_BYTES = 32 * 1024 * 1024;
export const MAX_EEG_TSV_PROBE_BYTES = 8 * 1024 * 1024;

export interface BidsHealthFs extends EegHeaderProbeFs {
  read(path: string): Promise<Uint8Array>;
}

export interface BidsHealthDeps {
  parseNiftiHeader: (bytes: Uint8Array) => ParsedNiftiHeader;
  inspectDwiSidecars?: (input: {
    bvalText: string;
    bvecText?: string;
    bvalBytes?: number;
    bvecBytes?: number;
    niftiFrames?: number;
  }) => DwiInspectionResult;
  deriveMotionSidecarCandidates?: (niftiPath: string) => MotionSidecarCandidate[];
  inspectMotionSidecarText?: (
    text: string,
    opts?: {
      path?: string;
      format?: MotionSidecarFormat;
      byteLength?: number;
      niftiFrames?: number;
    },
  ) => PowerFdResult;
  probeEegHeaderSummary?: (
    fs: EegHeaderProbeFs,
    path: string,
    fileSize?: number,
  ) => Promise<EegHeaderSummary>;
}

export interface BidsHealthSummary {
  findings: BridgeBidsFinding[];
  probedImaging: number;
  probedEeg: number;
  skippedCap: number;
  bytesRead: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

const UNSUPPORTED_NIFTI_RE = /(RGB\/RGBA|Complex NIfTI|CIFTI-2|Dual-file|memory cap)/i;

/**
 * Inflates at most `targetBytes` (540 B for NIfTI-2 / 348 B for NIfTI-1) from a
 * bounded gzip prefix by feeding small 4 KiB slices so a highly compressible prefix
 * cannot expand eagerly into tens of MiB before `cancel()` takes effect.
 */
async function inflateGzipPrefix(prefix: Uint8Array, targetBytes = 544): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream is unavailable in this runtime.");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const SLICE_BYTES = 4096;
  let stopped = false;

  const writePromise = (async () => {
    try {
      for (let off = 0; off < prefix.byteLength && !stopped; off += SLICE_BYTES) {
        const end = Math.min(prefix.byteLength, off + SLICE_BYTES);
        const slice = new Uint8Array(end - off);
        slice.set(prefix.subarray(off, end));
        await writer.write(slice);
      }
      if (!stopped) await writer.close();
    } catch {
      // Expected if reader cancels early once header bytes are collected.
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < targetBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const take = Math.min(value.byteLength, targetBytes - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
    }
  } catch (err) {
    if (total < 348) throw err;
  } finally {
    stopped = true;
    try {
      await reader.cancel();
    } catch {}
    await writePromise;
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function validateBidsEventsTsvSchema(text: string): { ok: true; rowCount: number } | { ok: false; reason: string } {
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { ok: false, reason: "events.tsv is empty." };
  const headers = lines[0].split("\t").map((h) => h.trim());
  const onsetIdx = headers.indexOf("onset");
  const durIdx = headers.indexOf("duration");
  if (onsetIdx < 0 || durIdx < 0) {
    return { ok: false, reason: 'events.tsv must include required "onset" and "duration" columns.' };
  }
  let badOnsets = 0;
  let badDurs = 0;
  const maxCheck = Math.min(lines.length, 5001);
  for (let i = 1; i < maxCheck; i++) {
    const cols = lines[i].split("\t");
    const rawOnset = (cols[onsetIdx] ?? "").trim();
    const rawDur = (cols[durIdx] ?? "").trim();
    // Per BIDS events spec: negative onsets are legal (e.g. pre-trigger events); "n/a" is also legal.
    if (rawOnset && rawOnset.toLowerCase() !== "n/a") {
      const n = Number(rawOnset);
      if (!Number.isFinite(n)) badOnsets++;
    }
    if (rawDur && rawDur.toLowerCase() !== "n/a") {
      const d = Number(rawDur);
      if (!Number.isFinite(d) || d < 0) badDurs++;
    }
  }
  if (badOnsets > 0 || badDurs > 0) {
    return {
      ok: false,
      reason: `events.tsv contains malformed numeric values (${badOnsets} invalid onset(s), ${badDurs} negative/invalid duration(s)).`,
    };
  }
  return { ok: true, rowCount: lines.length - 1 };
}

function validateBidsChannelsTsvSchema(text: string): { ok: true; rowCount: number } | { ok: false; reason: string } {
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { ok: false, reason: "channels.tsv is empty." };
  const headers = lines[0].split("\t").map((h) => h.trim());
  if (!headers.includes("name") || !headers.includes("type")) {
    return { ok: false, reason: 'channels.tsv must include required "name" and "type" columns.' };
  }
  return { ok: true, rowCount: lines.length - 1 };
}

/**
 * Runs bounded zero-VM header & sidecar integrity probes over the candidate files
 * reported by `inspectLocalBids()` and merges the resulting findings with the
 * structural BIDS findings.
 */
export async function runBidsHealthProbes(
  inspection: BridgeBidsInspection,
  fs: BidsHealthFs,
  deps: BidsHealthDeps,
  opts: {
    maxProbes?: number;
    maxTotalBytes?: number;
    isCancelled?: () => boolean;
    onProgress?: (done: number, total: number, relPath: string) => void;
  } = {},
): Promise<BidsHealthSummary> {
  const maxProbes = Math.max(1, Math.min(MAX_BIDS_HEALTH_PROBES, opts.maxProbes ?? MAX_BIDS_HEALTH_PROBES));
  const maxTotalBytes = Math.max(1024, opts.maxTotalBytes ?? MAX_BIDS_HEALTH_TOTAL_BYTES);
  const findings: BridgeBidsFinding[] = [...inspection.findings];
  const imaging = inspection.candidates?.imaging ?? [];
  const eeg = inspection.candidates?.eeg ?? [];
  const totalCandidates = imaging.length + eeg.length;
  const decoder = new TextDecoder("utf-8");

  let probedImaging = 0;
  let probedEeg = 0;
  let skippedCap = 0;
  let bytesRead = 0;
  let budgetNoted = false;

  const canSpend = (n: number): boolean => bytesRead + n <= maxTotalBytes;
  const noteBudgetCap = (relPath: string, wsPath: string) => {
    if (budgetNoted) return;
    budgetNoted = true;
    const budgetDesc = maxTotalBytes >= 1024 * 1024
      ? `${Math.round(maxTotalBytes / (1024 * 1024))} MiB`
      : `${maxTotalBytes} B`;
    findings.push({
      severity: "info",
      code: "HEALTH_PROBE_BUDGET_REACHED",
      path: relPath,
      openPath: wsPath,
      message: `Bounded health probe byte budget (${budgetDesc}) reached; remaining files were not probed.`,
    });
  };

  /**
   * Reads a sidecar file with a strict point-of-use byte cap via `readRange`
   * so concurrent file replacement after `stat()` can never bypass per-file or total budgets.
   */
  const readCappedSidecar = async (
    wsPath: string,
    maxFileBytes: number,
  ): Promise<{ kind: "ok"; bytes: Uint8Array } | { kind: "too_large" } | { kind: "budget_exceeded" } | { kind: "error" }> => {
    const remaining = maxTotalBytes - bytesRead;
    if (remaining <= 0) return { kind: "budget_exceeded" };
    const probeLen = Math.min(maxFileBytes + 1, remaining + 1);
    try {
      const chunk = await fs.readRange(wsPath, 0, probeLen);
      bytesRead += chunk.byteLength;
      if (chunk.byteLength > maxFileBytes) return { kind: "too_large" };
      if (bytesRead > maxTotalBytes) return { kind: "budget_exceeded" };
      return { kind: "ok", bytes: chunk };
    } catch {
      return { kind: "error" };
    }
  };

  /** Budgeted FS proxy passed to `probeEegHeaderSummary` so EEG reads count against `maxTotalBytes`. */
  const budgetedEegFs: EegHeaderProbeFs = {
    stat: (path) => fs.stat(path),
    read: async (path) => {
      const remaining = maxTotalBytes - bytesRead;
      if (remaining <= 0) throw new Error("BIDS health read budget exceeded.");
      const chunk = await fs.readRange(path, 0, remaining + 1);
      bytesRead += chunk.byteLength;
      if (chunk.byteLength > remaining) throw new Error("BIDS health read budget exceeded.");
      return chunk;
    },
    readRange: async (path, offset, length) => {
      const remaining = maxTotalBytes - bytesRead;
      if (remaining <= 0 || length > remaining) throw new Error("BIDS health read budget exceeded.");
      const chunk = await fs.readRange(path, offset, length);
      bytesRead += chunk.byteLength;
      return chunk;
    },
  };

  if (inspection.candidates?.truncated) {
    findings.push({
      severity: "info",
      code: "HEALTH_PROBE_FILE_CAP",
      path: inspection.root || ".",
      message: `Header/integrity probes were capped at ${maxProbes} files; remaining dataset files were not probed.`,
    });
  }

  let done = 0;

  // 1. NIfTI header/size, qform/sform, DWI gradient parity, and BOLD motion parity
  for (const cand of imaging) {
    if (opts.isCancelled?.()) break;
    if (probedImaging + probedEeg >= maxProbes) {
      skippedCap++;
      continue;
    }
    opts.onProgress?.(++done, totalCandidates, cand.relPath);
    let size = 0;
    try {
      const st = await fs.stat(cand.wsPath);
      size = st.size;
    } catch {
      continue;
    }
    if (size === 0) {
      probedImaging++;
      findings.push({
        severity: "error",
        code: "EMPTY_FILE",
        path: cand.relPath,
        openPath: cand.wsPath,
        message: "NIfTI file is 0 bytes (empty or incomplete download).",
      });
      continue;
    }

    const isGz = cand.wsPath.toLowerCase().endsWith(".gz");
    const prefixLen = isGz ? Math.min(size, MAX_NIFTI_GZ_PREFIX_BYTES) : Math.min(size, 544);
    if (!canSpend(prefixLen)) {
      skippedCap++;
      noteBudgetCap(cand.relPath, cand.wsPath);
      continue;
    }

    let hdr: ParsedNiftiHeader | undefined;
    try {
      const rawPrefix = await fs.readRange(cand.wsPath, 0, prefixLen);
      bytesRead += rawPrefix.byteLength;
      let headerBytes = rawPrefix;
      if (isGz) {
        if (rawPrefix.byteLength < 2 || rawPrefix[0] !== 0x1f || rawPrefix[1] !== 0x8b) {
          throw new Error("Invalid gzip magic header (expected 0x1f 0x8b).");
        }
        headerBytes = await inflateGzipPrefix(rawPrefix, 544);
      }
      hdr = deps.parseNiftiHeader(headerBytes);
    } catch (err) {
      probedImaging++;
      const msg = err instanceof Error ? err.message : String(err);
      if (UNSUPPORTED_NIFTI_RE.test(msg)) {
        findings.push({
          severity: "info",
          code: "UNSUPPORTED_NIFTI_FORMAT",
          path: cand.relPath,
          openPath: cand.wsPath,
          message: msg,
        });
      } else {
        findings.push({
          severity: "error",
          code: "INVALID_NIFTI_HEADER",
          path: cand.relPath,
          openPath: cand.wsPath,
          message: `Could not parse NIfTI header: ${msg}`,
        });
      }
      continue;
    }

    probedImaging++;
    const totalVoxels = hdr.totalVoxels ?? (BigInt(hdr.nx) * BigInt(hdr.ny) * BigInt(hdr.nz) * BigInt(hdr.nt));
    const expectedUncompressed = BigInt(hdr.voxOffset) + totalVoxels * BigInt(hdr.bytesPerVoxel);

    if (!isGz) {
      if (BigInt(size) < expectedUncompressed) {
        findings.push({
          severity: "error",
          code: "TRUNCATED_NIFTI_BINARY",
          path: cand.relPath,
          openPath: cand.wsPath,
          message: `Uncompressed .nii is truncated (${size} B < expected ${expectedUncompressed.toString()} B for ${hdr.nx}×${hdr.ny}×${hdr.nz}×${hdr.nt}).`,
        });
      }
    } else if (size >= 18 && canSpend(4)) {
      // Bounded header/size integrity check: compare gzip ISIZE trailer (mod 2^32) against expected uncompressed size.
      // Full CRC verification is intentionally not performed on bounded prefix reads; multi-member gzip can also differ.
      try {
        const tail = await fs.readRange(cand.wsPath, size - 4, 4);
        bytesRead += tail.byteLength;
        if (tail.byteLength === 4) {
          const isize = new DataView(tail.buffer, tail.byteOffset, 4).getUint32(0, true);
          const expectedMod32 = Number(expectedUncompressed & 0xffffffffn);
          if (isize !== expectedMod32) {
            findings.push({
              severity: "warning",
              code: "NIFTI_GZ_SIZE_MISMATCH",
              path: cand.relPath,
              openPath: cand.wsPath,
              message: `Header/size integrity mismatch: gzip ISIZE trailer (${isize} B) disagrees with expected NIfTI payload size (${expectedMod32} B mod 2^32). May indicate truncation or multi-member gzip (full CRC unchecked).`,
            });
          }
        }
      } catch {
        // Ignore trailer read error; header itself parsed cleanly.
      }
    }

    if (hdr.pixdimInvalid) {
      findings.push({
        severity: "warning",
        code: "NIFTI_PIXDIM_INVALID",
        path: cand.relPath,
        openPath: cand.wsPath,
        message: "NIfTI header contains non-positive or non-finite spatial pixdim[1..3] values.",
      });
    }
    if (hdr.qfacInvalid) {
      findings.push({
        severity: "warning",
        code: "NIFTI_QFAC_INVALID",
        path: cand.relPath,
        openPath: cand.wsPath,
        message: "NIfTI header has an active qform with pixdim[0] (qfac) outside {-1, 0, 1}.",
      });
    }
    if (hdr.qformSformDiscrepancy) {
      findings.push({
        severity: hdr.qformSformDiscrepancy.severity,
        code: hdr.qformSformDiscrepancy.handednessFlip ? "QFORM_SFORM_HANDEDNESS" : "QFORM_SFORM_MISMATCH",
        path: cand.relPath,
        openPath: cand.wsPath,
        message: hdr.qformSformDiscrepancy.message,
      });
    }

    // DWI .bval/.bvec gradient count vs NIfTI nt (capped range reads at point of use; check both caps independently)
    if (cand.modality === "dwi" && cand.suffix === "dwi" && deps.inspectDwiSidecars && (cand.bvalWsPath || cand.bvecWsPath)) {
      let bvalBytes: Uint8Array | undefined;
      let bvecBytes: Uint8Array | undefined;
      let sidecarBlocked = false;

      if (cand.bvalWsPath) {
        const bvalRes = await readCappedSidecar(cand.bvalWsPath, MAX_DWI_SIDECAR_PROBE_BYTES);
        if (bvalRes.kind === "budget_exceeded") {
          noteBudgetCap(cand.relPath, cand.bvalWsPath);
          sidecarBlocked = true;
        } else if (bvalRes.kind === "too_large") {
          findings.push({
            severity: "info",
            code: "DWI_SIDECAR_SIZE_CAP",
            path: cand.relPath,
            openPath: cand.bvalWsPath,
            message: `DWI gradient table ${cand.bvalWsPath} exceeds ${Math.round(MAX_DWI_SIDECAR_PROBE_BYTES / (1024 * 1024))} MiB cap; gradient validation skipped.`,
          });
          sidecarBlocked = true;
        } else if (bvalRes.kind === "ok") {
          bvalBytes = bvalRes.bytes;
        }
      }

      if (cand.bvecWsPath) {
        const bvecRes = await readCappedSidecar(cand.bvecWsPath, MAX_DWI_SIDECAR_PROBE_BYTES);
        if (bvecRes.kind === "budget_exceeded") {
          noteBudgetCap(cand.relPath, cand.bvecWsPath);
          sidecarBlocked = true;
        } else if (bvecRes.kind === "too_large") {
          findings.push({
            severity: "info",
            code: "DWI_SIDECAR_SIZE_CAP",
            path: cand.relPath,
            openPath: cand.bvecWsPath,
            message: `DWI gradient table ${cand.bvecWsPath} exceeds ${Math.round(MAX_DWI_SIDECAR_PROBE_BYTES / (1024 * 1024))} MiB cap; gradient validation skipped.`,
          });
          sidecarBlocked = true;
        } else if (bvecRes.kind === "ok") {
          bvecBytes = bvecRes.bytes;
        }
      }

      if (!sidecarBlocked && bvalBytes && cand.bvalWsPath) {
        const dwi = deps.inspectDwiSidecars({
          bvalText: decoder.decode(bvalBytes),
          bvecText: bvecBytes ? decoder.decode(bvecBytes) : undefined,
          bvalBytes: bvalBytes.byteLength,
          bvecBytes: bvecBytes?.byteLength,
          niftiFrames: hdr.nt,
        });
        if (!dwi.ok || dwi.errors.length > 0) {
          const isMismatch = dwi.errors.some((e) => /frame|volume|mismatch|count/i.test(e));
          findings.push({
            severity: "error",
            code: isMismatch ? "DWI_GRADIENT_MISMATCH" : "DWI_GRADIENT_INVALID",
            path: cand.relPath,
            openPath: cand.bvalWsPath,
            message: dwi.errors[0] ?? "DWI gradient table failed validation.",
          });
        } else if (dwi.warnings.length > 0) {
          findings.push({
            severity: "warning",
            code: "DWI_GRADIENT_WARNING",
            path: cand.relPath,
            openPath: cand.bvalWsPath,
            message: dwi.warnings[0],
          });
        }
      }
    }

    // BOLD exact-run sibling motion sidecar frame-count parity (capped range read at point of use)
    if (
      cand.modality === "func"
      && cand.suffix === "bold"
      && hdr.nt > 1
      && deps.deriveMotionSidecarCandidates
      && deps.inspectMotionSidecarText
    ) {
      const motionCands = deps.deriveMotionSidecarCandidates(cand.wsPath);
      for (const mc of motionCands) {
        let mSt: { size: number } | undefined;
        try {
          mSt = await fs.stat(mc.path);
        } catch {
          continue;
        }
        if (mSt.size > MAX_MOTION_SIDECAR_PROBE_BYTES) {
          findings.push({
            severity: "info",
            code: "MOTION_SIDECAR_SIZE_CAP",
            path: cand.relPath,
            openPath: mc.path,
            message: `Motion sidecar ${mc.path} exceeds ${Math.round(MAX_MOTION_SIDECAR_PROBE_BYTES / (1024 * 1024))} MiB cap; skipped.`,
          });
          break;
        }
        const mRead = await readCappedSidecar(mc.path, MAX_MOTION_SIDECAR_PROBE_BYTES);
        if (mRead.kind === "budget_exceeded") {
          noteBudgetCap(cand.relPath, mc.path);
          break;
        }
        if (mRead.kind === "too_large") {
          findings.push({
            severity: "info",
            code: "MOTION_SIDECAR_SIZE_CAP",
            path: cand.relPath,
            openPath: mc.path,
            message: `Motion sidecar ${mc.path} exceeds ${Math.round(MAX_MOTION_SIDECAR_PROBE_BYTES / (1024 * 1024))} MiB cap; skipped.`,
          });
          break;
        }
        if (mRead.kind === "ok") {
          const mRes = deps.inspectMotionSidecarText(decoder.decode(mRead.bytes), {
            path: mc.path,
            format: mc.format,
            byteLength: mRead.bytes.byteLength,
            niftiFrames: hdr.nt,
          });
          if (!mRes.ok && mRes.errors.length > 0) {
            findings.push({
              severity: "warning",
              code: "INVALID_MOTION_SIDECAR",
              path: cand.relPath,
              openPath: mc.path,
              message: `Motion sidecar (${mc.path}): ${mRes.errors[0]}`,
            });
          } else if (mRes.frameCountMismatch) {
            findings.push({
              severity: "warning",
              code: "MOTION_FRAME_MISMATCH",
              path: cand.relPath,
              openPath: mc.path,
              message: `Motion sidecar (${mc.path}) has ${mRes.frames} row(s), disagreeing with BOLD volume (${hdr.nt} frames).`,
            });
          }
        }
        break;
      }
    }
  }

  // 2. BIDS EEG binary header/truncation & *_channels.tsv / *_events.tsv schema
  for (const cand of eeg) {
    if (opts.isCancelled?.()) break;
    if (probedImaging + probedEeg >= maxProbes) {
      skippedCap++;
      continue;
    }
    opts.onProgress?.(++done, totalCandidates, cand.relPath);
    let size = 0;
    try {
      const st = await fs.stat(cand.wsPath);
      size = st.size;
    } catch {
      continue;
    }
    if (size === 0) {
      probedEeg++;
      findings.push({
        severity: "error",
        code: "EMPTY_FILE",
        path: cand.relPath,
        openPath: cand.wsPath,
        message: "EEG recording file is 0 bytes.",
      });
      continue;
    }

    if (deps.probeEegHeaderSummary) {
      if (bytesRead >= maxTotalBytes) {
        noteBudgetCap(cand.relPath, cand.wsPath);
        skippedCap++;
        continue;
      }
      try {
        const summary = await deps.probeEegHeaderSummary(budgetedEegFs, cand.wsPath, size);
        probedEeg++;
        if (summary.warnings.length > 0) {
          const hasTruncWarn = summary.warnings.some((w) => /truncat/i.test(w));
          findings.push({
            severity: hasTruncWarn ? "error" : "warning",
            code: hasTruncWarn ? "TRUNCATED_EEG_BINARY" : "EEG_HEADER_WARNING",
            path: cand.relPath,
            openPath: cand.wsPath,
            message: summary.warnings[0],
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/BIDS health read budget exceeded/i.test(msg)) {
          noteBudgetCap(cand.relPath, cand.wsPath);
          skippedCap++;
          continue;
        }
        probedEeg++;
        const isTrunc = /truncat/i.test(msg);
        findings.push({
          severity: "error",
          code: isTrunc ? "TRUNCATED_EEG_BINARY" : "INVALID_EEG_HEADER",
          path: cand.relPath,
          openPath: cand.wsPath,
          message: `EEG header probe error: ${msg}`,
        });
      }
    }

    if (cand.channelsWsPath) {
      const chRes = await readCappedSidecar(cand.channelsWsPath, MAX_EEG_TSV_PROBE_BYTES);
      if (chRes.kind === "budget_exceeded") {
        noteBudgetCap(cand.channelsWsPath, cand.channelsWsPath);
      } else if (chRes.kind === "too_large") {
        findings.push({
          severity: "info",
          code: "EEG_SIDECAR_SIZE_CAP",
          path: cand.channelsWsPath,
          openPath: cand.channelsWsPath,
          message: `EEG channels sidecar ${cand.channelsWsPath} exceeds ${Math.round(MAX_EEG_TSV_PROBE_BYTES / (1024 * 1024))} MiB cap; schema check skipped.`,
        });
      } else if (chRes.kind === "ok") {
        const res = validateBidsChannelsTsvSchema(decoder.decode(chRes.bytes));
        if (!res.ok) {
          findings.push({
            severity: "warning",
            code: "INVALID_CHANNELS_TSV",
            path: cand.channelsWsPath,
            openPath: cand.channelsWsPath,
            message: res.reason,
          });
        }
      }
    }

    if (cand.eventsWsPath) {
      const evRes = await readCappedSidecar(cand.eventsWsPath, MAX_EEG_TSV_PROBE_BYTES);
      if (evRes.kind === "budget_exceeded") {
        noteBudgetCap(cand.eventsWsPath, cand.eventsWsPath);
      } else if (evRes.kind === "too_large") {
        findings.push({
          severity: "info",
          code: "EEG_SIDECAR_SIZE_CAP",
          path: cand.eventsWsPath,
          openPath: cand.eventsWsPath,
          message: `EEG events sidecar ${cand.eventsWsPath} exceeds ${Math.round(MAX_EEG_TSV_PROBE_BYTES / (1024 * 1024))} MiB cap; schema check skipped.`,
        });
      } else if (evRes.kind === "ok") {
        const res = validateBidsEventsTsvSchema(decoder.decode(evRes.bytes));
        if (!res.ok) {
          findings.push({
            severity: "warning",
            code: "INVALID_EVENTS_TSV",
            path: cand.eventsWsPath,
            openPath: cand.eventsWsPath,
            message: res.reason,
          });
        }
      }
    }
  }

  let errorCount = 0;
  let warningCount = 0;
  let infoCount = 0;
  for (const f of findings) {
    if (f.severity === "error") errorCount++;
    else if (f.severity === "warning") warningCount++;
    else infoCount++;
  }

  return {
    findings,
    probedImaging,
    probedEeg,
    skippedCap,
    bytesRead,
    errorCount,
    warningCount,
    infoCount,
  };
}
