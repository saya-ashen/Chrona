/** Only explicitly reconnectable GET subscriptions may end at the update boundary. */
export function updateDrain() {
  const subscriptions = new Set<() => void>();
  function track(request: Request, response: Response) {
    if (request.method !== "GET" || response.status !== 200 || !response.body ||
      response.headers.get("x-chrona-reconnect") !== "update" ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "text/event-stream") return response;
    const reader = response.body.getReader();
    const headers = new Headers(response.headers);
    headers.delete("x-chrona-reconnect");
    headers.delete("content-length");
    let stream: ReadableStreamDefaultController<Uint8Array>;
    function remove() {
      if (!subscriptions.delete(maintenance)) return false;
      request.signal.removeEventListener("abort", abort);
      return true;
    }
    function cancelReader() {
      void reader.cancel().catch(error => {
        if (error?.name !== "AbortError") console.warn("Subscription cancellation failed", error);
      });
    }
    function abort() {
      if (!remove()) return;
      stream.close();
      cancelReader();
    }
    function maintenance() {
      stream.enqueue(new TextEncoder().encode('\n\nevent: chrona-maintenance\ndata: {}\n\n'));
      abort();
    }
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        subscriptions.add(maintenance);
        request.signal.addEventListener("abort", abort, { once: true });
        if (request.signal.aborted) abort();
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (!subscriptions.has(maintenance)) return;
          if (chunk.done) { remove(); controller.close(); }
          else controller.enqueue(chunk.value);
        } catch (error) { if (remove()) controller.error(error); }
      },
      cancel() { if (remove()) cancelReader(); },
    }), { headers });
  }
  return { track, idle: (pending: number) => pending === subscriptions.size,
    close() { for (const finish of subscriptions) finish(); } };
}
