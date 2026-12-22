import { isMountedTopLevel, normalizeRel } from "./opfs-slots.ts";
import {
  FLUSH_DEBOUNCE_MS,
  MAX_BACKOFF_MS,
  type FlushResult,
  type OpfsSession,
} from "./opfs-session.ts";
import { flushBatch, syncAllLocked } from "./opfs-sync.ts";

/**
 * Owns workspace mutation watchers, debounced/backoff flush scheduling, serialized
 * batch draining, full two-slot snapshot sync, and bounded `flushNow()` drains.
 */
export class OpfsDrainController {
  private readonly session: OpfsSession;
  private unsubscribe: (() => void) | undefined;
  private unhookHost: (() => void) | undefined;

  constructor(session: OpfsSession) {
    this.session = session;
  }

  markDirty(path: string, isMetaChange = false, wasRemoved = false): void {
    if (this.session.state !== "writing") return;
    const rel = normalizeRel(path);
    if (!rel || isMountedTopLevel(this.session.workspace, rel)) return;
    if (wasRemoved) this.session.removedPaths.add(rel);
    this.session.dirtyPaths.add(rel);
    if (isMetaChange) this.session.metaDirty = true;
    if (!this.session.stopRequested) {
      this.scheduleFlush(FLUSH_DEBOUNCE_MS);
    }
  }

  installWatchers(): void {
    this.unsubscribe ??= this.session.workspace.memory.onChange((change) => {
      if (this.session.state !== "writing") return;
      if (change.type === "setattr") return;
      const isRemove = change.type === "remove" || change.type === "rename";
      const metaHint = change.type === "symlink" || isRemove;
      this.markDirty(change.path, metaHint, isRemove);
      if (change.to) this.markDirty(change.to, true);
    });
    if (!this.unhookHost) {
      const mem = this.session.workspace.memory;
      const origWriteFile = mem.writeFile.bind(mem);
      const origMkdirp = mem.mkdirp.bind(mem);
      const origWriteLink = mem.writeLink.bind(mem);
      const origRm = mem.rm.bind(mem);
      const origMove = mem.move.bind(mem);

      mem.writeFile = ((path, content, opts) => {
        origWriteFile(path, content, opts);
        this.markDirty(path);
      }) as typeof mem.writeFile;

      mem.mkdirp = ((path, opts) => {
        origMkdirp(path, opts);
        this.markDirty(path);
      }) as typeof mem.mkdirp;

      mem.writeLink = ((path, target) => {
        origWriteLink(path, target);
        this.markDirty(path, true);
      }) as typeof mem.writeLink;

      mem.rm = ((path, opts) => {
        origRm(path, opts);
        this.markDirty(path, true, true);
      }) as typeof mem.rm;

      mem.move = ((from, to) => {
        origMove(from, to);
        this.markDirty(from, true, true);
        this.markDirty(to, true);
      }) as typeof mem.move;

      this.unhookHost = () => {
        mem.writeFile = origWriteFile;
        mem.mkdirp = origMkdirp;
        mem.writeLink = origWriteLink;
        mem.rm = origRm;
        mem.move = origMove;
      };
    }
  }

  clearFlushTimer(): void {
    if (this.session.flushTimer) {
      clearTimeout(this.session.flushTimer);
      this.session.flushTimer = undefined;
    }
  }

  teardownWatchers(): void {
    this.clearFlushTimer();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unhookHost?.();
    this.unhookHost = undefined;
  }

  scheduleFlush(delayMs: number): void {
    if (this.session.state !== "writing" || this.session.stopRequested) return;
    if (this.session.flushing) return;
    if (this.session.flushTimer) return;
    this.session.flushTimer = setTimeout(() => {
      this.session.flushTimer = undefined;
      void this.triggerDrain();
    }, delayMs);
  }

  syncAll(options: { tolerateBrokenExisting?: boolean } = {}): Promise<void> {
    return this.session.runSerialized(() =>
      syncAllLocked(this.session, options, () => this.scheduleFlush(0)),
    );
  }

  triggerDrain(): Promise<void> {
    if (this.session.state !== "writing" || this.session.stopRequested) return Promise.resolve();
    if (!this.session.hasPendingDirty()) return Promise.resolve();
    if (this.session.flushing) return this.session.opChain;
    this.session.flushing = true;
    return this.session.runSerialized(async () => {
      try {
        while (
          this.session.state === "writing"
          && !this.session.stopRequested
          && this.session.hasPendingDirty()
        ) {
          const batch = [...this.session.dirtyPaths];
          const removedBatch = [...this.session.removedPaths];
          const forceMeta = this.session.metaDirty;
          this.session.dirtyPaths.clear();
          this.session.removedPaths.clear();
          this.session.metaDirty = false;

          const ok = await flushBatch(this.session, batch, removedBatch, forceMeta, () =>
            syncAllLocked(this.session, {}, () => this.scheduleFlush(0)),
          );
          if (!ok) {
            this.session.retryAttempt++;
            const backoff = Math.min(MAX_BACKOFF_MS, 400 * 2 ** Math.min(this.session.retryAttempt, 5));
            if (
              this.session.state === "writing"
              && !this.session.stopRequested
              && this.session.hasPendingDirty()
            ) {
              if (!this.session.flushTimer) {
                this.session.flushTimer = setTimeout(() => {
                  this.session.flushTimer = undefined;
                  void this.triggerDrain();
                }, backoff);
              }
            }
            break;
          }
          this.session.retryAttempt = 0;
        }
      } finally {
        this.session.flushing = false;
        if (
          this.session.state === "writing"
          && !this.session.stopRequested
          && this.session.retryAttempt === 0
          && this.session.hasPendingDirty()
        ) {
          this.scheduleFlush(FLUSH_DEBOUNCE_MS);
        }
      }
    });
  }

  async flushNow(timeoutMs = 5000): Promise<FlushResult> {
    if (this.session.state !== "writing") return { ok: true, pending: 0 };

    const deadline = Date.now() + Math.max(100, timeoutMs);
    this.clearFlushTimer();

    const waitWithTimeout = async (promise: Promise<void>): Promise<boolean> => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise.then(() => true, () => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), remainingMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    for (let pass = 0; pass < 8; pass++) {
      if (this.session.state !== "writing") break;
      this.clearFlushTimer();
      if (this.session.hasPendingDirty()) {
        const done = await waitWithTimeout(this.triggerDrain());
        if (!done) break;
      }
      if (this.session.opInFlightCount > 0) {
        const done = await waitWithTimeout(this.session.opChain);
        if (!done) break;
      }
      if (!this.session.hasPendingDirty() && this.session.opInFlightCount === 0) {
        break;
      }
      if (this.session.retryAttempt > 0) break;
      if (Date.now() >= deadline) break;
    }

    const pending =
      this.session.dirtyPaths.size + this.session.removedPaths.size + (this.session.metaDirty ? 1 : 0);
    const ok = pending === 0 && this.session.opInFlightCount === 0 && !this.session.lastError;
    return {
      ok,
      pending,
      error: ok ? undefined : (this.session.lastError || "Timed out waiting for browser storage flush."),
    };
  }
}
