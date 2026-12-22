import { isPersistEnabled } from "./opfs-slots.ts";
import {
  OPFS_LOCK_HINT_CHANNEL,
  WRITER_LOCK_NAME,
  type LockResult,
  type OpfsSession,
} from "./opfs-session.ts";

export interface OpfsWriterLockHooks {
  onFlushForHide: () => void;
}

/**
 * Coordinates the single-writer Web Lock (`neurodesk-opfs-writer`), cross-tab release
 * hints via `BroadcastChannel`, read-only availability polling, and pagehide/visibility
 * lifecycle listeners for `OpfsPersistence`.
 */
export class OpfsWriterLock {
  private readonly session: OpfsSession;
  private readonly hooks: OpfsWriterLockHooks;
  private releaseLock: (() => void) | undefined;
  private lifecycleAttached = false;
  private lockHintChannel: BroadcastChannel | undefined;
  private readonlyPollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(session: OpfsSession, hooks: OpfsWriterLockHooks) {
    this.session = session;
    this.hooks = hooks;
  }

  isHeld(): boolean {
    return Boolean(this.releaseLock);
  }

  /**
   * Probes whether the OPFS writer lock is currently unheld (read-only hint only;
   * NEVER promotes a read-only tab to writing in place — caller must reload to acquire).
   */
  async probeAvailable(): Promise<boolean> {
    if (this.session.state !== "readonly") {
      this.session.writerLockAvailable = false;
      return false;
    }
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.query !== "function") return this.session.writerLockAvailable;
    try {
      const snap = await locks.query();
      const held = (snap.held ?? []).some((l) => l.name === WRITER_LOCK_NAME);
      const next = !held;
      if (next !== this.session.writerLockAvailable) {
        this.session.writerLockAvailable = next;
        this.session.onStateChange?.(this.session.state);
      }
      return next;
    } catch {
      return this.session.writerLockAvailable;
    }
  }

  notifyReleased(): void {
    try {
      this.lockHintChannel?.postMessage({ type: "writer-released" });
    } catch {}
  }

  syncReadonlyWatcher(): void {
    if (this.session.state === "readonly") {
      if (!this.readonlyPollTimer && typeof setInterval === "function") {
        const timer = setInterval(() => {
          if (this.session.state === "readonly") void this.probeAvailable();
        }, 3000);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.readonlyPollTimer = timer;
      }
    } else {
      this.session.writerLockAvailable = false;
      if (this.readonlyPollTimer) {
        clearInterval(this.readonlyPollTimer);
        this.readonlyPollTimer = undefined;
      }
    }
  }

  attachLifecycleListeners(): void {
    if (this.lifecycleAttached || typeof window === "undefined") return;
    this.lifecycleAttached = true;

    if (typeof BroadcastChannel === "function" && !this.lockHintChannel) {
      try {
        const ch = new BroadcastChannel(OPFS_LOCK_HINT_CHANNEL);
        ch.addEventListener("message", (ev) => {
          if (ev.data && typeof ev.data === "object" && (ev.data as { type?: unknown }).type === "writer-released") {
            if (this.session.state === "readonly") {
              void this.probeAvailable();
            }
          }
        });
        (ch as unknown as { unref?: () => void }).unref?.();
        this.lockHintChannel = ch;
      } catch {}
    }

    window.addEventListener("pagehide", () => {
      if (this.session.state === "writing") {
        this.hooks.onFlushForHide();
        this.notifyReleased();
      }
    });

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden" && this.session.state === "writing") {
          this.hooks.onFlushForHide();
        } else if (document.visibilityState === "visible" && this.session.state === "readonly") {
          void this.probeAvailable();
        }
      });
    }

    // Reload on bfcache restore so Web Locks and latest OPFS contents are cleanly reacquired.
    window.addEventListener("pageshow", (event) => {
      if (event.persisted && (isPersistEnabled() || this.session.state === "writing" || this.session.state === "readonly")) {
        location.reload();
      }
    });
  }

  async acquire(waitMs = 0): Promise<LockResult> {
    if (this.releaseLock) return { acquired: true };
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== "function") {
      return {
        acquired: false,
        reason: "error",
        error: new Error("Web Locks API is required for single-writer OPFS persistence."),
      };
    }

    if (waitMs > 0) {
      return new Promise<LockResult>((resolve) => {
        const ac = new AbortController();
        let settled = false;
        const timer = setTimeout(() => ac.abort(), waitMs);
        void locks
          .request(WRITER_LOCK_NAME, { mode: "exclusive", signal: ac.signal }, (lock) => {
            clearTimeout(timer);
            if (!lock) {
              if (!settled) {
                settled = true;
                resolve({ acquired: false, reason: "busy" });
              }
              return;
            }
            return new Promise<void>((release) => {
              this.releaseLock = release;
              if (!settled) {
                settled = true;
                resolve({ acquired: true });
              }
            });
          })
          .catch((err) => {
            clearTimeout(timer);
            if (settled) return;
            settled = true;
            if (err instanceof DOMException && err.name === "AbortError") {
              resolve({ acquired: false, reason: "busy" });
            } else {
              resolve({ acquired: false, reason: "error", error: err });
            }
          });
      });
    }

    return new Promise<LockResult>((resolve) => {
      let settled = false;
      void locks
        .request(WRITER_LOCK_NAME, { mode: "exclusive", ifAvailable: true }, (lock) => {
          if (!lock) {
            if (!settled) {
              settled = true;
              resolve({ acquired: false, reason: "busy" });
            }
            return;
          }
          return new Promise<void>((release) => {
            this.releaseLock = release;
            if (!settled) {
              settled = true;
              resolve({ acquired: true });
            }
          });
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          resolve({ acquired: false, reason: "error", error: err });
        });
    });
  }

  release(): void {
    const release = this.releaseLock;
    this.releaseLock = undefined;
    release?.();
    if (release) this.notifyReleased();
  }
}
