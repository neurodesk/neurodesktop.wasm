/**
 * Pure TypeScript FIPS-180-4 incremental SHA-1 for streaming Git blob OID computation
 * (`"blob <size>\0"` + file chunks) without loading multi-hundred-MB files into RAM.
 */
export class StreamingSha1 {
  private h0 = 0x67452301;
  private h1 = 0xefcdab89;
  private h2 = 0x98badcfe;
  private h3 = 0x10325476;
  private h4 = 0xc3d2e1f0;
  private readonly block = new Uint8Array(64);
  private readonly w = new Int32Array(80);
  private blockLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): void {
    let offset = 0;
    const len = chunk.byteLength;
    this.totalBytes += len;

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      const take = Math.min(need, len);
      this.block.set(chunk.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= len) {
      this.compress(chunk, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(chunk.subarray(offset), 0);
      this.blockLen = len - offset;
    }
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLenLo = (this.totalBytes << 3) >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    const dv = new DataView(this.block.buffer, this.block.byteOffset, 64);
    dv.setUint32(56, bitLenHi >>> 0, false);
    dv.setUint32(60, bitLenLo >>> 0, false);
    this.compress(this.block, 0);
    this.blockLen = 0;

    return [this.h0, this.h1, this.h2, this.h3, this.h4]
      .map((n) => (n >>> 0).toString(16).padStart(8, "0"))
      .join("");
  }

  private compress(buf: Uint8Array, off: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const p = off + i * 4;
      w[i] = (buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    }
    for (let i = 16; i < 80; i++) {
      const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (v << 1) | (v >>> 31);
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;

    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }

    this.h0 = (this.h0 + a) | 0;
    this.h1 = (this.h1 + b) | 0;
    this.h2 = (this.h2 + c) | 0;
    this.h3 = (this.h3 + d) | 0;
    this.h4 = (this.h4 + e) | 0;
  }
}

const enc = new TextEncoder();

/** Computes the exact Git blob SHA-1 OID for an in-memory buffer. */
export function hashGitBlobBytes(bytes: Uint8Array): string {
  const sha = new StreamingSha1();
  sha.update(enc.encode(`blob ${bytes.byteLength}\0`));
  sha.update(bytes);
  return sha.digestHex();
}

/**
 * Computes the exact Git blob SHA-1 OID incrementally over bounded chunks of size `chunkBytes`
 * (default 4 MiB), yielding to the microtask queue between chunks and aborting cleanly on short
 * reads or cancellation. Returns `undefined` if aborted or if the file shrank/grew during read.
 */
export async function hashGitBlobStream(
  expectedSize: number,
  readChunk: (offset: number, length: number) => Promise<Uint8Array>,
  opts?: { chunkBytes?: number; signal?: AbortSignal },
): Promise<string | undefined> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) return undefined;
  const chunkSize = Math.max(64 * 1024, opts?.chunkBytes ?? 4 * 1024 * 1024);
  const sha = new StreamingSha1();
  sha.update(enc.encode(`blob ${expectedSize}\0`));

  let offset = 0;
  while (offset < expectedSize) {
    if (opts?.signal?.aborted) return undefined;
    const want = Math.min(chunkSize, expectedSize - offset);
    const slice = await readChunk(offset, want);
    if (slice.byteLength !== want) return undefined;
    sha.update(slice);
    offset += want;
    if (offset < expectedSize) {
      // Yield between multi-MB chunks to avoid freezing the main thread on huge files.
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  }
  if (opts?.signal?.aborted) return undefined;
  const trailing = await readChunk(expectedSize, 1);
  if (trailing.byteLength !== 0) return undefined;
  return sha.digestHex();
}
