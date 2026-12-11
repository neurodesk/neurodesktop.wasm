import {
  deriveMotionSidecarCandidates,
  inspectMotionSidecarText,
  MAX_MOTION_SIDECAR_BYTES,
  type PowerFdResult,
} from "./analysis.ts";
import { parseLabelAtlasNifti, type LoadedLabelAtlas } from "./atlas.ts";
import {
  deriveDwiSidecarPaths,
  inspectDwiSidecars,
  MAX_DWI_SIDECAR_BYTES,
  type DwiInspectionResult,
} from "./dwi.ts";
import { isMeshFile, isVolumeFile } from "./formats.ts";
import { normalizeWorkspacePath } from "./layer-source.ts";
import type { NiivueHostIO } from "./host-io.ts";

/** Checks whether a workspace path exists using `statFile` (or fallback `listFiles`). */
export async function workspacePathExists(io: NiivueHostIO, path: string): Promise<boolean> {
  if (io.statFile) {
    try {
      await io.statFile(path);
      return true;
    } catch {
      return false;
    }
  }
  if (io.listFiles) {
    const slash = path.lastIndexOf("/");
    const dir = slash >= 0 ? path.slice(0, slash) : "";
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    try {
      const entries = await io.listFiles(dir);
      return entries.some((e) => e.name === name);
    } catch {
      return false;
    }
  }
  return false;
}

/** Gzip-compresses uncompressed bytes using `CompressionStream("gzip")` (no-op if already gzipped). */
export async function gzipNiftiBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Recursively collects up to 60 workspace volume and mesh paths (up to depth 3) for the overlay picker. */
export async function collectWorkspaceVolumes(
  io: NiivueHostIO,
  dir: string,
  out: string[],
  depth = 0,
): Promise<void> {
  if (!io.listFiles || depth > 3 || out.length >= 60) return;
  const entries = await io.listFiles(dir);
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.dir) {
      await collectWorkspaceVolumes(io, entry.path, out, depth + 1);
    } else if (isVolumeFile(entry.name) || isMeshFile(entry.name)) {
      out.push(entry.path);
    }
    if (out.length >= 60) break;
  }
}

/** Detects and inspects sibling `.bval`/`.bvec` DWI sidecars for a background volume path. */
export async function inspectWorkspaceDwiSidecars(options: {
  io: NiivueHostIO;
  bgPath: string;
  bgFrames: number;
  isStale: () => boolean;
}): Promise<DwiInspectionResult | undefined> {
  const { io, bgPath, bgFrames, isStale } = options;
  const sidecars = deriveDwiSidecarPaths(bgPath);
  if (!sidecars) return undefined;

  let bvalSize: number | undefined;
  if (io.statFile) {
    try {
      const st = await io.statFile(sidecars.bvalPath);
      if (isStale()) return undefined;
      bvalSize = st.size;
    } catch {
      return undefined;
    }
  }

  let bvalText = "";
  let bvalByteLen = bvalSize ?? 0;
  if (bvalSize !== undefined && bvalSize > MAX_DWI_SIDECAR_BYTES) {
    bvalByteLen = bvalSize;
  } else {
    let bvalBytes: Uint8Array;
    try {
      bvalBytes = await io.readFile(sidecars.bvalPath);
    } catch {
      return undefined;
    }
    if (isStale()) return undefined;
    bvalByteLen = bvalBytes.byteLength;
    if (bvalByteLen <= MAX_DWI_SIDECAR_BYTES) {
      bvalText = new TextDecoder("utf-8").decode(bvalBytes);
    }
  }

  let bvecText: string | undefined;
  let bvecByteLen: number | undefined;
  let bvecStatFailed = false;
  if (io.statFile) {
    try {
      const vst = await io.statFile(sidecars.bvecPath);
      if (isStale()) return undefined;
      bvecByteLen = vst.size;
      if (vst.size > MAX_DWI_SIDECAR_BYTES) {
        bvecText = "";
      }
    } catch {
      bvecStatFailed = true;
    }
  }
  if (!bvecStatFailed && bvecText === undefined) {
    try {
      const bvecBytes = await io.readFile(sidecars.bvecPath);
      if (isStale()) return undefined;
      bvecByteLen = bvecBytes.byteLength;
      bvecText = bvecByteLen <= MAX_DWI_SIDECAR_BYTES ? new TextDecoder("utf-8").decode(bvecBytes) : "";
    } catch {
      bvecText = undefined;
      bvecByteLen = undefined;
    }
  }
  if (isStale()) return undefined;

  return inspectDwiSidecars({
    bvalText,
    bvecText,
    bvalBytes: bvalByteLen,
    bvecBytes: bvecByteLen,
    niftiFrames: bgFrames,
  });
}

/** Detects and parses sibling FSL/SPM/fMRIPrep 6-DOF motion sidecars for a 4D background volume. */
export async function inspectWorkspaceMotionSidecars(options: {
  io: NiivueHostIO;
  bgPath: string;
  bgFrames: number;
  isStale: () => boolean;
}): Promise<PowerFdResult | undefined> {
  const { io, bgPath, bgFrames, isStale } = options;
  if (bgFrames <= 1) return undefined;
  const candidates = deriveMotionSidecarCandidates(bgPath);
  if (!candidates.length) return undefined;

  const found: { candidate: (typeof candidates)[number]; size?: number; bytes?: Uint8Array }[] = [];
  for (const candidate of candidates) {
    if (isStale()) return undefined;
    if (io.statFile) {
      try {
        const st = await io.statFile(candidate.path);
        if (isStale()) return undefined;
        found.push({ candidate, size: st.size });
      } catch {
        // Candidate does not exist.
      }
    } else {
      try {
        const bytes = await io.readFile(candidate.path);
        if (isStale()) return undefined;
        found.push({ candidate, size: bytes.byteLength, bytes });
        break;
      } catch {
        // Candidate does not exist.
      }
    }
  }
  if (!found.length || isStale()) return undefined;

  const winner = found[0];
  let text = "";
  let byteLength = winner.size ?? 0;
  if (winner.size !== undefined && winner.size > MAX_MOTION_SIDECAR_BYTES) {
    byteLength = winner.size;
  } else if (winner.bytes) {
    byteLength = winner.bytes.byteLength;
    if (byteLength <= MAX_MOTION_SIDECAR_BYTES) {
      text = new TextDecoder("utf-8").decode(winner.bytes);
    }
  } else {
    try {
      const bytes = await io.readFile(winner.candidate.path);
      if (isStale()) return undefined;
      byteLength = bytes.byteLength;
      if (byteLength <= MAX_MOTION_SIDECAR_BYTES) {
        text = new TextDecoder("utf-8").decode(bytes);
      }
    } catch {
      return undefined;
    }
  }
  if (isStale()) return undefined;

  const res = inspectMotionSidecarText(text, {
    path: winner.candidate.path,
    format: winner.candidate.format,
    byteLength,
    niftiFrames: bgFrames,
  });
  if (found.length > 1) {
    const others = found.slice(1).map((f) => f.candidate.path).join(", ");
    res.warnings.push(`Multiple motion sidecars matched; using ${winner.candidate.path} (ignored: ${others}).`);
  }
  return res;
}

/** Loads a workspace label atlas NIfTI and auto-discovers any sibling `.tsv`/`.lut`/`.txt` LUT. */
export async function loadWorkspaceLabelAtlas(
  io: NiivueHostIO,
  atlasPath: string,
  lutPath?: string,
): Promise<{ cleanAtlas: string; parsed: LoadedLabelAtlas }> {
  const cleanAtlas = normalizeWorkspacePath(atlasPath);
  const bytes = await io.readFile(cleanAtlas);
  let cleanLut: string | undefined;
  let lutText: string | undefined;
  if (lutPath) {
    cleanLut = normalizeWorkspacePath(lutPath);
    lutText = new TextDecoder("utf-8").decode(await io.readFile(cleanLut));
  } else {
    const stem = cleanAtlas.replace(/\.nii(\.gz)?$/i, "");
    for (const ext of [".tsv", "_dseg.tsv", ".lut", ".txt"]) {
      const candidate = ext.startsWith("_")
        ? `${stem.replace(/_(?:dseg|labels?|atlas)$/i, "")}${ext}`
        : `${stem}${ext}`;
      try {
        lutText = new TextDecoder("utf-8").decode(await io.readFile(candidate));
        cleanLut = candidate;
        break;
      } catch {}
    }
  }
  const parsed = await parseLabelAtlasNifti(cleanAtlas, bytes, lutText, cleanLut);
  return { cleanAtlas, parsed };
}
