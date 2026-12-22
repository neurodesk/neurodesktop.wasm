import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { describe, it } from "node:test";
import type { KernelHandle } from "unkernel/web";
import {
  extractApplicationsFromMenuTarGz,
  extractFileFromTar,
  restoreApplicationMenu,
} from "../../src/menu-bundle.ts";

function makeTarBlock(name: string, payload: Uint8Array, typeFlag = 48, prefix = ""): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  const nameBytes = enc.encode(name);
  header.set(nameBytes.subarray(0, 100), 0);
  // mode
  header.set(enc.encode("0000644\0"), 100);
  // uid/gid
  header.set(enc.encode("0000000\0"), 108);
  header.set(enc.encode("0000000\0"), 116);
  // size in octal
  const sizeOctal = payload.byteLength.toString(8).padStart(11, "0") + "\0";
  header.set(enc.encode(sizeOctal), 124);
  // mtime
  header.set(enc.encode("00000000000\0"), 136);
  // typeflag
  header[156] = typeFlag;
  // ustar magic
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  if (prefix) header.set(enc.encode(prefix).subarray(0, 155), 345);

  const padded = Math.ceil(payload.byteLength / 512) * 512;
  const out = new Uint8Array(512 + padded);
  out.set(header, 0);
  out.set(payload, 512);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

describe("Wave AA Track 1 — Instant Desktop Applications catalog preview from menu bundle", () => {
  it("extracts applications.json from gzipped ustar tar and normalizes build architectures", async () => {
    const apps = [
      {
        id: "niimath_arm64_1.0_20250101",
        name: "niimath",
        version: "1.0",
        date: "20250101",
        categories: ["Image Processing"],
        launchers: [{ label: "niimath shell", id: "niimath.desktop" }],
      },
      {
        id: "afni_26.3.16_20261204",
        name: "afni",
        version: "26.3.16",
        date: "20261204",
        launchers: [],
      },
    ];
    const jsonBytes = new TextEncoder().encode(JSON.stringify(apps));
    const tar = concatBytes(
      makeTarBlock("neurodesk-arm64/readme.txt", new TextEncoder().encode("hello")),
      makeTarBlock("./neurodesk-arm64/applications.json", jsonBytes),
      new Uint8Array(1024),
    );
    const gz = new Uint8Array(gzipSync(tar));

    const parsed = await extractApplicationsFromMenuTarGz(gz);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]!.id, "niimath_arm64_1.0_20250101");
    assert.equal(parsed[0]!.architecture, "arm64");
    assert.deepEqual(parsed[0]!.launchers, [{ label: "niimath shell", id: "niimath.desktop" }]);
    assert.equal(parsed[1]!.id, "afni_26.3.16_20261204");
    assert.equal(parsed[1]!.architecture, "x86_64");
  });

  it("extractFileFromTar supports ustar prefix, GNU longname ('L'), and rejects truncated entries", () => {
    const payload = new TextEncoder().encode('[{"id":"ok"}]');
    const viaPrefix = concatBytes(
      makeTarBlock("applications.json", payload, 48, "neurodesk-arm64"),
      new Uint8Array(1024),
    );
    assert.deepEqual(extractFileFromTar(viaPrefix, "neurodesk-arm64/applications.json"), payload);

    const longName = new TextEncoder().encode("neurodesk-arm64/applications.json\0");
    const viaGnuLong = concatBytes(
      makeTarBlock("././@LongLink", longName, 76),
      makeTarBlock("truncated-name", payload, 48),
      new Uint8Array(1024),
    );
    assert.deepEqual(extractFileFromTar(viaGnuLong, "neurodesk-arm64/applications.json"), payload);

    // Truncated payload must throw rather than silently slicing short data.
    const brokenHeader = makeTarBlock("neurodesk-arm64/applications.json", new Uint8Array(600)).subarray(0, 700);
    assert.throws(() => extractFileFromTar(brokenHeader, "neurodesk-arm64/applications.json"), /Truncated tar/);
  });

  it("restoreApplicationMenu reuses prefetchedBytes without refetching and skips mismatched catalog", async () => {
    const sha = "a".repeat(64);
    const bundle = { catalog: "cat-1", guest: "guest-1", sha256: sha };
    const execCalls: Array<{ cmd: string; inputLen: number }> = [];
    const fakeVm = {
      async exec(cmd: string, _args: string[], opts?: { input?: Uint8Array }) {
        execCalls.push({ cmd, inputLen: opts?.input?.byteLength ?? 0 });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as KernelHandle;

    // Catalog mismatch returns false without exec or fetch.
    const skipped = await restoreApplicationMenu(fakeVm, "cat-2", bundle, undefined, new Uint8Array([1, 2, 3]));
    assert.equal(skipped, false);
    assert.equal(execCalls.length, 0);

    // Matching catalog with prefetchedBytes restores directly without calling fetch().
    const prevFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (() => {
      fetchCalled = true;
      throw new Error("should not fetch when prefetchedBytes provided");
    }) as unknown as typeof fetch;
    try {
      const ok = await restoreApplicationMenu(fakeVm, "cat-1", bundle, undefined, { status: "ok", bytes: new Uint8Array([9, 8, 7, 6]) });
      assert.equal(ok, true);
      assert.equal(fetchCalled, false);
      assert.equal(execCalls.length, 1);
      assert.equal(execCalls[0]!.inputLen, 4);

      // Failed prefetch must NOT trigger a duplicate 90s fetch — immediately returns false.
      const failedPrefetch = await restoreApplicationMenu(fakeVm, "cat-1", bundle, undefined, { status: "failed" });
      assert.equal(failedPrefetch, false);
      assert.equal(fetchCalled, false);
      assert.equal(execCalls.length, 1);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
