/**
 * Host-scoped opt-in crosshair synchronization across NiiVue viewers in the same
 * Neurodesk browser tab (never origin-wide BroadcastChannel).
 *
 * Exchanges world-space coordinates in millimetres `[x, y, z]` tagged with
 * `sourceId` and monotonic `seq` to suppress echo and out-of-order updates.
 */

export interface CrosshairSyncMessage {
  sourceId: string;
  seq: number;
  mm: [number, number, number];
}

export interface CrosshairSyncBus {
  subscribeCrosshair(listener: (msg: CrosshairSyncMessage) => void): () => void;
  broadcastCrosshair(msg: CrosshairSyncMessage): void;
}

export class CrosshairSyncController {
  private readonly sourceId: string;
  private readonly bus: CrosshairSyncBus | undefined;
  private readonly onRemoteMM: (mm: [number, number, number]) => void;
  private readonly lastSeq = new Map<string, number>();
  private enabled = false;
  private seq = 0;
  private applyingRemote = false;
  private unsubscribe: (() => void) | undefined;

  constructor(
    bus: CrosshairSyncBus | undefined,
    onRemoteMM: (mm: [number, number, number]) => void,
  ) {
    this.sourceId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `nv-${Math.random().toString(36).slice(2)}`;
    this.bus = bus;
    this.onRemoteMM = onRemoteMM;
  }

  isSupported(): boolean {
    return Boolean(this.bus);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled && this.bus);
    if (next === this.enabled) return;
    this.enabled = next;
    if (next) {
      this.unsubscribe = this.bus!.subscribeCrosshair((msg) => this.handleIncoming(msg));
    } else {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.lastSeq.clear();
    }
  }

  emitLocalMM(mm: readonly number[]): void {
    if (!this.enabled || !this.bus || this.applyingRemote) return;
    if (mm.length < 3 || !Number.isFinite(mm[0]) || !Number.isFinite(mm[1]) || !Number.isFinite(mm[2])) {
      return;
    }
    this.bus.broadcastCrosshair({
      sourceId: this.sourceId,
      seq: ++this.seq,
      mm: [mm[0], mm[1], mm[2]],
    });
  }

  private handleIncoming(msg: CrosshairSyncMessage): void {
    if (!this.enabled || msg.sourceId === this.sourceId) return;
    const prev = this.lastSeq.get(msg.sourceId) ?? 0;
    if (msg.seq <= prev) return;
    this.lastSeq.set(msg.sourceId, msg.seq);
    const [x, y, z] = msg.mm;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    this.applyingRemote = true;
    try {
      this.onRemoteMM([x, y, z]);
    } finally {
      this.applyingRemote = false;
    }
  }

  dispose(): void {
    this.setEnabled(false);
  }
}
