// Multi-vCPU WebAssembly Threads Worker for `linuxemu-smp.wasm`.
// Works identically as a Browser Web Worker (module) and a Node.js `worker_threads` Worker.
// Pre-instantiates the shared `WebAssembly.Module` onto the shared `WebAssembly.Memory`
// (`SharedArrayBuffer`), signals "ready", and sleeps on a per-worker `SharedArrayBuffer`
// control mailbox (`Atomics.wait`) so synchronous `SMP_OP_SPAWN_WORKER` calls from WASM
// wake the OS thread in microseconds via `Atomics.notify` (zero event-loop/IPC dependency).

async function initAndWait(msg, postReply) {
  const { wasmModule, memory, ctrlBuf } = msg;
  const imports = {
    ros: { memory },
    r2: {
      exit: (code) => { throw { __r2Exit: Number(code) }; },
      read: () => 0n,
      write: (fdBig, ptrBig, lenBig) => {
        const fd = Number(fdBig), ptr = Number(ptrBig), len = Number(lenBig);
        if (fd === 26) {
          const wantEnd = ptr;
          const cur = memory.buffer.byteLength;
          if (wantEnd > cur) {
            const delta = Math.ceil((wantEnd - cur) / 65536);
            try { memory.grow(delta); } catch {}
          }
          return BigInt(memory.buffer.byteLength);
        }
        if (fd === 27) {
          const dv = new DataView(memory.buffer, ptr, len);
          const op = dv.getUint32(0, true);
          if ((op === 2 || op === 5) && len >= 16) {
            const count = dv.getUint32(4, true);
            const addr = Number(dv.getBigUint64(8, true));
            return BigInt(Atomics.notify(new Int32Array(memory.buffer), addr >>> 2, count));
          }
          if ((op === 3 || op === 4) && len >= 24) {
            const expected = dv.getInt32(4, true);
            const addr = Number(dv.getBigUint64(8, true));
            const timeoutMs = Number(dv.getBigUint64(16, true)) / 1e6;
            try {
              const r = Atomics.wait(new Int32Array(memory.buffer), addr >>> 2, expected, timeoutMs > 0 ? timeoutMs : undefined);
              return r === "timed-out" ? -110n : 0n;
            } catch { return 0n; }
          }
        }
        return BigInt(len);
      },
    },
  };
  const instance = await WebAssembly.instantiate(wasmModule, imports);
  const ctrl = new Int32Array(ctrlBuf);
  const ctrl64 = new BigInt64Array(ctrlBuf);
  postReply({ type: "ready" });

  // Sleep on OS kernel futex until main thread writes [fnIdx, slotPtr, arenaPtr, arenaBytes]
  // and notifies ctrl[0] = 1 (or 2 = shutdown).
  while (true) {
    Atomics.wait(ctrl, 0, 0);
    const cmd = Atomics.load(ctrl, 0);
    if (cmd === 2) break;
    if (cmd === 1) {
      const fnIdx = ctrl64[1];
      const slotPtr = ctrl64[2];
      const arenaPtr = ctrl64[3];
      const arenaBytes = ctrl64[4];
      Atomics.store(ctrl, 0, 0);
      try {
        instance.exports._thread(fnIdx, slotPtr, arenaPtr, arenaBytes);
      } catch (e) {
        if (!e || e.__r2Exit === undefined) throw e;
      }
    }
  }
}

if (typeof self !== "undefined" && typeof self.onmessage !== "undefined") {
  self.onmessage = (ev) => {
    initAndWait(ev.data, (r) => self.postMessage(r)).catch((err) => {
      console.error("[linuxemu-vcpu-worker]", err);
    });
  };
} else {
  const { parentPort } = await import("node:worker_threads");
  if (parentPort) {
    parentPort.on("message", (data) => {
      initAndWait(data, (r) => parentPort.postMessage(r)).catch((err) => {
        console.error("[linuxemu-vcpu-worker]", err);
      });
    });
  }
}
