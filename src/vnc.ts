import type { GuestSocket, KernelHandle } from "unkernel";

export async function connectDesktop(vm: KernelHandle, signal: AbortSignal): Promise<GuestSocket> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await vm.connect(5900, { signal });
    } catch (error) {
      if ((error as { code?: string }).code !== "ECONNREFUSED") throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

// noVNC accepts an already-open WebSocket-like channel. Route it straight
// to the guest TCP stream that Unkernel exposes over vsock.
export class VncChannel {
  protocol = "";
  binaryType = "arraybuffer";
  readyState: "open" | "closed" = "open";
  onopen: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null = null;

  private readonly socket: GuestSocket;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private pendingBytes = 0;

  constructor(socket: GuestSocket) {
    this.socket = socket;
    this.writer = socket.writable.getWriter();
  }

  async receive() {
    try {
      for await (const bytes of this.socket.readable) {
        if (this.readyState === "closed") break;
        this.onmessage?.(new MessageEvent("message", { data: bytes.slice().buffer }));
      }
      this.close();
    } catch (error) {
      this.fail(error);
    }
  }

  send(bytes: Uint8Array): void {
    if (this.readyState !== "open") return;
    if (this.pendingBytes + bytes.length > 1024 * 1024) {
      this.fail(new Error("The desktop stopped reading browser input"));
      return;
    }
    const payload = bytes.slice();
    this.pendingBytes += payload.length;
    void this.writer.write(payload).catch((error) => this.fail(error)).finally(() => {
      this.pendingBytes -= payload.length;
    });
  }

  close(): void {
    this.finish(true);
  }

  private fail(error: unknown): void {
    if (this.readyState === "closed") return;
    this.onerror?.(new ErrorEvent("error", { error, message: String(error) }));
    this.finish(false);
  }

  private finish(clean: boolean): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.writer.releaseLock();
    void this.socket.close().catch(() => {});
    this.onclose?.(new CloseEvent("close", { code: clean ? 1000 : 1006, wasClean: clean }));
  }
}
