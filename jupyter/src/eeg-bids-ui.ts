/**
 * List renderers for the lossless BIDS *_events.tsv and *_channels.tsv editor drawers
 * inside the Neurodesk EEG Viewer.
 */

import { errorMessage, type NeurodeskBridge } from "./bridge.ts";
import type { LosslessBidsChannelsModel, LosslessBidsEventsModel } from "./eeg-bids-models.ts";
import type { EegRecording } from "./eeg-parsers.ts";
import { EEG_BTN_CSS } from "./eeg-viewer-dom.ts";

export type BoundedSidecarReadResult =
  | { status: "loaded"; text: string; mtimeMs: number; byteTruncated: boolean }
  | { status: "absent" }
  | { status: "error"; message: string };

/**
 * Bounded UTF-8 reader for optional BIDS sidecar TSVs (`*_events.tsv`, `*_channels.tsv`).
 * Preserves UTF-8 BOM verbatim, uses fatal UTF-8 decoding for full editable files,
 * and allows non-fatal decoding only when truncated at `maxBytes` for read-only previews.
 */
export async function readBoundedBidsSidecar(
  bridge: Pick<NeurodeskBridge, "stat" | "readRange">,
  path: string,
  maxBytes: number,
): Promise<BoundedSidecarReadResult> {
  let st;
  try {
    st = await bridge.stat(path);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    const msg = errorMessage(err);
    if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg)) {
      return { status: "absent" };
    }
    return { status: "error", message: msg };
  }
  if (st.dir) {
    return { status: "error", message: `${path} is a directory.` };
  }
  try {
    const toRead = Math.min(st.size, maxBytes);
    const raw = toRead > 0 ? await bridge.readRange(path, 0, toRead) : new Uint8Array(0);
    const byteTruncated = st.size > maxBytes;
    const text = new TextDecoder("utf-8", { ignoreBOM: true, fatal: !byteTruncated }).decode(raw);
    return { status: "loaded", text, mtimeMs: st.mtimeMs, byteTruncated };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export type OptimisticSidecarWriteResult =
  | { status: "saved"; mtimeMs?: number; writtenContent: string; savedPath?: string; redirected?: boolean }
  | { status: "conflict"; message: string }
  | { status: "error"; message: string };

export type BidsSidecarWriteBridge = Pick<NeurodeskBridge, "stat" | "write" | "readRange"> &
  Partial<Pick<NeurodeskBridge, "mkdir" | "outputPathFor" | "writeIfAbsent">>;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const sidecarWriteLocks = new Map<string, Promise<unknown>>();

function serializeSidecarWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = sidecarWriteLocks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (sidecarWriteLocks.get(key) === tail) sidecarWriteLocks.delete(key);
    });
  sidecarWriteLocks.set(key, tail);
  return run;
}

/**
 * Optimistic-concurrency writer for BIDS sidecar TSVs: verifies on-disk absence or
 * unchanged `mtimeMs` (falling back to byte-for-byte verification against `expectedContent`
 * if a previous post-write `stat()` failed transiently) BEFORE serializing and writing,
 * so external edits are never silently clobbered and edits made during `stat()` are preserved.
 * Serialized per normalized destination path so concurrent first-time saves never race.
 */
export async function writeOptimisticBidsSidecar(
  bridge: BidsSidecarWriteBridge,
  opts: {
    path: string;
    label: string;
    content?: string;
    getContent?: () => string;
    existedOnDisk: boolean;
    expectedMtimeMs?: number;
    expectedContent?: string;
    mtimeToleranceMs?: number;
  },
): Promise<OptimisticSidecarWriteResult> {
  // Always hold the lock for the EXACT resolved destination path. If the mount's read/write
  // mode changed while waiting for the lock (shifting outputPathFor), re-acquire on the new target.
  let lockKey = (bridge.outputPathFor ? bridge.outputPathFor(opts.path).path : opts.path).replace(/^\/+|\/+$/g, "");
  for (let attempt = 0; attempt < 4; attempt++) {
    const outcome = await serializeSidecarWrite(
      lockKey,
      async (): Promise<{ retryKey?: string; result?: OptimisticSidecarWriteResult }> => {
        const { path, label, existedOnDisk, expectedMtimeMs, expectedContent, mtimeToleranceMs = 1 } = opts;
        const latestMapped = bridge.outputPathFor ? bridge.outputPathFor(path) : { path, redirected: false };
        const targetPath = latestMapped.path;
        const latestKey = targetPath.replace(/^\/+|\/+$/g, "");
        if (latestKey !== lockKey) {
          return { retryKey: latestKey };
        }

        if (latestMapped.redirected) {
          // Redirecting a save from a read-only local mount to `/data/derivatives/<mount>/...`.
          // Verify the derivative destination does NOT already exist on disk so a reopened or
          // concurrent session can never silently clobber previously saved annotations.
          let targetExisting: Awaited<ReturnType<typeof bridge.stat>> | undefined;
          try {
            targetExisting = await bridge.stat(targetPath);
          } catch (err) {
            const code = (err as { code?: string })?.code;
            const msg = errorMessage(err);
            if (!(code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg))) {
              return { result: { status: "error", message: `could not verify ${targetPath} on disk (${msg}).` } };
            }
          }
          if (targetExisting) {
            return {
              result: {
                status: "conflict",
                message: `Conflict: saved derivative /data/${targetPath} already exists. Reload the recording to edit the existing derivative without overwriting it.`,
              },
            };
          }
        } else {
          let existing: Awaited<ReturnType<typeof bridge.stat>> | undefined;
          let confirmedAbsent = false;
          try {
            existing = await bridge.stat(path);
          } catch (err) {
            const code = (err as { code?: string })?.code;
            const msg = errorMessage(err);
            if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(msg)) {
              confirmedAbsent = true;
            } else {
              return { result: { status: "error", message: `could not verify ${path} on disk (${msg}).` } };
            }
          }

          if (!existedOnDisk) {
            if (!confirmedAbsent || existing) {
              return {
                result: {
                  status: "conflict",
                  message: `Conflict: ${label} already exists on disk. Reload before saving to avoid overwriting it.`,
                },
              };
            }
          } else {
            if (!existing || existing.dir) {
              return {
                result: {
                  status: "conflict",
                  message: `Conflict: ${label} was deleted or replaced on disk since opened. Reload before saving.`,
                },
              };
            }
            if (expectedMtimeMs !== undefined) {
              if (Math.abs(existing.mtimeMs - expectedMtimeMs) > mtimeToleranceMs) {
                return {
                  result: {
                    status: "conflict",
                    message: `Conflict: ${label} changed on disk since opened. Reload before saving to avoid overwriting external edits.`,
                  },
                };
              }
            } else if (expectedContent !== undefined) {
              // Recover safely after a transient post-write stat() failure by verifying on-disk bytes
              // still match our last saved payload verbatim before allowing the next write.
              const expectedBytes = new TextEncoder().encode(expectedContent);
              if (existing.size !== expectedBytes.byteLength) {
                return {
                  result: {
                    status: "conflict",
                    message: `Conflict: ${label} changed on disk since opened. Reload before saving to avoid overwriting external edits.`,
                  },
                };
              }
              try {
                const diskBytes =
                  existing.size > 0 ? await bridge.readRange(path, 0, existing.size) : new Uint8Array(0);
                if (!bytesEqual(diskBytes, expectedBytes)) {
                  return {
                    result: {
                      status: "conflict",
                      message: `Conflict: ${label} changed on disk since opened. Reload before saving to avoid overwriting external edits.`,
                    },
                  };
                }
              } catch (err) {
                return {
                  result: {
                    status: "error",
                    message: `could not verify ${path} contents on disk (${errorMessage(err)}).`,
                  },
                };
              }
            } else {
              return {
                result: {
                  status: "conflict",
                  message: `Conflict: ${label} changed on disk since opened. Reload before saving to avoid overwriting external edits.`,
                },
              };
            }
          }
        }

        const serialized = opts.getContent ? opts.getContent() : (opts.content ?? "");
        const encoded = new TextEncoder().encode(serialized);
        try {
          if (latestMapped.redirected && bridge.writeIfAbsent) {
            // Atomic single-tick absence check + write in workspace memory prevents any
            // independent workspace write between stat() and write() from being clobbered.
            const created = await bridge.writeIfAbsent(targetPath, encoded);
            if (!created) {
              return {
                result: {
                  status: "conflict",
                  message: `Conflict: saved derivative /data/${targetPath} already exists. Reload the recording to edit the existing derivative without overwriting it.`,
                },
              };
            }
          } else {
            if (latestMapped.redirected && bridge.mkdir) {
              const slash = targetPath.lastIndexOf("/");
              if (slash > 0) await bridge.mkdir(targetPath.slice(0, slash));
            }
            await bridge.write(targetPath, encoded);
          }
          const updated = await bridge.stat(targetPath).catch(() => undefined);
          return {
            result: {
              status: "saved",
              mtimeMs: updated?.mtimeMs,
              writtenContent: serialized,
              savedPath: targetPath,
              redirected: latestMapped.redirected || undefined,
            },
          };
        } catch (err) {
          return { result: { status: "error", message: errorMessage(err) } };
        }
      },
    );
    if (outcome.retryKey) {
      lockKey = outcome.retryKey;
      continue;
    }
    return outcome.result!;
  }
  return { status: "conflict", message: "Conflict: destination mount state changed repeatedly during save; please retry." };
}

export function renderBidsEventsDrawer(opts: {
  listEl: HTMLDivElement;
  statusEl: HTMLSpanElement;
  addBtn: HTMLButtonElement;
  saveBtn: HTMLButtonElement;
  loadState: "loading" | "loaded" | "absent" | "error" | "non-bids";
  loadError?: string;
  saving?: boolean;
  bidsEventsPath?: string;
  model?: LosslessBidsEventsModel;
  onJump: (onsetSec: number) => void;
  onDelete: (eventId: number) => void;
}): void {
  const { listEl, statusEl, addBtn, saveBtn, loadState, loadError, saving, bidsEventsPath, model } = opts;
  listEl.replaceChildren();
  if (loadState === "loading") {
    addBtn.disabled = true;
    saveBtn.disabled = true;
    statusEl.textContent = "Loading sibling *_events.tsv…";
    return;
  }
  if (loadState === "error") {
    addBtn.disabled = true;
    saveBtn.disabled = true;
    statusEl.textContent = `Read-only (load error): ${loadError ?? "Could not read *_events.tsv"}`;
    return;
  }
  if (!bidsEventsPath || !model) {
    addBtn.disabled = true;
    saveBtn.disabled = true;
    statusEl.textContent = "BIDS event editing requires a BIDS *_eeg.<ext> filename.";
    return;
  }
  const canSave = model.canSave;
  addBtn.disabled = !canSave;
  saveBtn.disabled = !canSave || Boolean(saving) || !model.dirty;
  statusEl.textContent = !canSave
    ? `Read-only: ${model.readOnlyReason}`
    : model.dirty
      ? `Unsaved changes to /data/${bidsEventsPath} (click waveform to pick onset)`
      : `/data/${bidsEventsPath} · click waveform to pick onset`;

  const events = model.events();
  if (!events.length) {
    const empty = document.createElement("div");
    empty.style.color = "#8a92a0";
    empty.textContent = "No events yet. Click the waveform or enter onset + label above to add one.";
    listEl.append(empty);
    return;
  }
  for (const ev of events.slice(0, 200)) {
    const row = document.createElement("div");
    row.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 6px;border-radius:3px;background:#1a1d24;";
    const txt = document.createElement("span");
    txt.style.cssText = "font-family:ui-monospace,Menlo,monospace;";
    txt.textContent = `${ev.onsetSec.toFixed(3)}s (+${ev.durationSec.toFixed(2)}s) · ${ev.label}`;
    const btns = document.createElement("span");
    btns.style.cssText = "display:flex;gap:4px;";

    const jumpBtn = document.createElement("button");
    jumpBtn.type = "button";
    jumpBtn.textContent = "Go";
    jumpBtn.style.cssText = EEG_BTN_CSS;
    jumpBtn.addEventListener("click", () => opts.onJump(ev.onsetSec));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.textContent = "Delete";
    delBtn.style.cssText = EEG_BTN_CSS;
    delBtn.disabled = !canSave;
    delBtn.addEventListener("click", () => opts.onDelete(ev.id));

    btns.append(jumpBtn, delBtn);
    row.append(txt, btns);
    listEl.append(row);
  }
}

export function renderBidsChannelsDrawer(opts: {
  listEl: HTMLDivElement;
  statusEl: HTMLSpanElement;
  saveBtn: HTMLButtonElement;
  recording?: EegRecording;
  loadState: "loading" | "loaded" | "absent" | "error" | "non-bids";
  loadError?: string;
  saving: boolean;
  bidsChannelsPath?: string;
  model?: LosslessBidsChannelsModel;
  badChannelNames: ReadonlySet<string>;
  onToggleBad: (channelKey: string) => void;
}): void {
  const { listEl, statusEl, saveBtn, recording, loadState, loadError, saving, bidsChannelsPath, model, badChannelNames } = opts;
  listEl.replaceChildren();
  if (!recording) {
    statusEl.textContent = "Loading recording…";
    saveBtn.disabled = true;
    return;
  }
  const isLoading = loadState === "loading";
  const canPersist = Boolean(!isLoading && !saving && bidsChannelsPath && model?.canSave);
  saveBtn.disabled = !canPersist;
  if (isLoading) {
    statusEl.textContent = "Loading *_channels.tsv…";
  } else if (!bidsChannelsPath) {
    statusEl.textContent = "Non-BIDS filename: bad flags apply to this session only (rename *_eeg.<ext> to save *_channels.tsv).";
  } else if (loadState === "error") {
    statusEl.textContent = `Read-only: ${loadError ?? "could not read *_channels.tsv"}`;
  } else if (model && !model.canSave) {
    statusEl.textContent = `Read-only: ${model.readOnlyReason}`;
  } else {
    const dirtyStr = model?.dirty ? " · unsaved edits" : "";
    statusEl.textContent = `${bidsChannelsPath} · ${badChannelNames.size} bad / ${recording.channels.length} ch${dirtyStr}`;
  }

  for (const ch of recording.channels) {
    const key = ch.label.trim();
    const isBad = badChannelNames.has(key);
    const row = document.createElement("div");
    row.style.cssText =
      "display:flex;align-items:center;gap:8px;padding:2px 4px;border-bottom:1px solid rgba(255,255,255,0.05);";
    const nameSpan = document.createElement("span");
    nameSpan.style.cssText = `min-width:90px;font-family:ui-monospace,Menlo,monospace;color:${isBad ? "#f87171" : "#cfd5e0"};`;
    nameSpan.textContent = ch.label;
    const metaSpan = document.createElement("span");
    metaSpan.style.cssText = "min-width:85px;color:#8a92a0;";
    metaSpan.textContent = `${Math.round(ch.sampleRate)} Hz · ${ch.unit || "n/a"}`;
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.disabled = isLoading;
    toggleBtn.setAttribute("data-channel-name", key);
    toggleBtn.setAttribute("data-channel-status", isBad ? "bad" : "good");
    toggleBtn.textContent = isBad ? "BAD (click → good)" : "good (click → bad)";
    toggleBtn.style.cssText = isBad
      ? `${EEG_BTN_CSS}border-color:#f87171;color:#fca5a5;`
      : EEG_BTN_CSS;
    toggleBtn.addEventListener("click", () => opts.onToggleBad(key));
    row.append(nameSpan, metaSpan, toggleBtn);
    const desc = model?.getStatus(key).description;
    if (desc) {
      const descEl = document.createElement("span");
      descEl.style.cssText = "color:#9aa1ad;font-style:italic;";
      descEl.textContent = desc;
      row.append(descEl);
    }
    listEl.append(row);
  }
}
