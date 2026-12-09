/**
 * Per-key asynchronous FIFO serialization queue.
 * Ensures operations on the same key run strictly one at a time while operations
 * on distinct keys execute concurrently, and suppresses unhandled rejections on
 * internal queue tails.
 */
export class KeyedSerialQueue {
  private readonly queues = new Map<string, Promise<unknown>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const execution = prev.catch(() => {}).then(fn);
    // Attach a rejection handler on the internal queue tail so a failed op
    // never triggers an unhandledrejection even when the caller handles `execution`.
    const tail = execution
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.queues.get(key) === tail) {
          this.queues.delete(key);
        }
      });
    this.queues.set(key, tail);
    return execution;
  }

  get activeKeyCount(): number {
    return this.queues.size;
  }
}
