export interface TrafficStats {
  /** Requests started. */
  requests: number;
  /** Requests still downloading. */
  active: number;
  /** Bytes received so far. */
  bytes: number;
}

/** Wraps `fetch` to count requests and bytes, calling `onChange` as they move. */
export function countingFetch(onChange: (stats: TrafficStats) => void, inner: typeof fetch = globalThis.fetch.bind(globalThis)): typeof fetch {
  const stats: TrafficStats = { requests: 0, active: 0, bytes: 0 };
  const report = () => onChange({ ...stats });
  return async (input, init) => {
    stats.requests++;
    stats.active++;
    report();
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      stats.active--;
      report();
      throw error;
    }
    if (!response.body) {
      stats.active--;
      report();
      return response;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stats.active--;
      report();
    };
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        stats.bytes += chunk.length;
        report();
        controller.enqueue(chunk);
      },
      flush: finish,
      cancel: finish,
    } as Transformer<Uint8Array, Uint8Array>));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}
