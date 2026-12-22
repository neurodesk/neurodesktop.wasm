import { createTwoFilesPatch } from "diff";
import { isBinary } from "./context.ts";


export const MAX_RAW_DIFF_BYTES = 512 * 1024;
const MAX_RAW_DIFF_EDIT_LENGTH = 1000;
const MAX_RAW_DIFF_TIMEOUT_MS = 400;
const MAX_RAW_DIFF_CHARS = 256 * 1024;

export function formatPatch(filepath: string, oldBytes: Uint8Array | undefined, newBytes: Uint8Array | undefined): string {
  if (!oldBytes && !newBytes) return "";
  const oldLen = oldBytes?.length ?? 0;
  const newLen = newBytes?.length ?? 0;
  if (oldLen > MAX_RAW_DIFF_BYTES || newLen > MAX_RAW_DIFF_BYTES) {
    const fmtKb = (n: number) => `${Math.round(n / 1024)} KiB`;
    return (
      `diff --git a/${filepath} b/${filepath}\n`
      + `(raw diff skipped: file exceeds ${Math.round(MAX_RAW_DIFF_BYTES / 1024)} KiB browser diff limit — `
      + `old: ${fmtKb(oldLen)}, new: ${fmtKb(newLen)})\n`
    );
  }
  if (oldBytes && newBytes && oldLen === newLen) {
    let same = true;
    for (let i = 0; i < oldLen; i++) {
      if (oldBytes[i] !== newBytes[i]) { same = false; break; }
    }
    if (same) return "";
  }
  if ((oldBytes && isBinary(oldBytes)) || (newBytes && isBinary(newBytes))) {
    const a = oldBytes ? `a/${filepath}` : "/dev/null";
    const b = newBytes ? `b/${filepath}` : "/dev/null";
    return `diff --git a/${filepath} b/${filepath}\nBinary files ${a} and ${b} differ\n`;
  }
  const decoder = new TextDecoder();
  const oldStr = oldBytes ? decoder.decode(oldBytes) : "";
  const newStr = newBytes ? decoder.decode(newBytes) : "";
  const patch = createTwoFilesPatch(
    oldBytes ? `a/${filepath}` : "/dev/null",
    newBytes ? `b/${filepath}` : "/dev/null",
    oldStr,
    newStr,
    "",
    "",
    { context: 3, maxEditLength: MAX_RAW_DIFF_EDIT_LENGTH, timeout: MAX_RAW_DIFF_TIMEOUT_MS },
  );
  if (!patch) {
    return (
      `diff --git a/${filepath} b/${filepath}\n`
      + `(raw diff skipped: changes exceed browser edit-distance budget for ${filepath})\n`
    );
  }
  // Strip diff's leading "===..." separator line for standard git format.
  let out = `diff --git a/${filepath} b/${filepath}\n${patch.replace(/^=+\n/, "")}`;
  if (out.length > MAX_RAW_DIFF_CHARS) {
    out = `${out.slice(0, MAX_RAW_DIFF_CHARS)}\n… (raw diff truncated at ${Math.round(MAX_RAW_DIFF_CHARS / 1024)} KiB)\n`;
  }
  return out;
}
