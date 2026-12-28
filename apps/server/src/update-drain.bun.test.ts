import { expect, test } from "bun:test";
import { updateDrain } from "./update-drain";

test.each(["before", "reading", "cancel"])("[REL-017] subscription settles once on %s", async phase => {
  const drain = updateDrain(), abort = new AbortController();
  const request = new Request("http://localhost/events", { signal: abort.signal });
  let cancelled = 0;
  const body = new ReadableStream({ cancel() { cancelled++; } });
  if (phase === "before") abort.abort();
  const reader = drain.track(request, new Response(body, { headers: {
    "content-type": "text/event-stream", "x-chrona-reconnect": "update",
  } })).body!.getReader();
  const pending = reader.read();
  if (phase === "cancel") await reader.cancel();
  abort.abort();
  expect((await pending).done).toBe(true);
  expect(drain.idle(0)).toBe(true);
  expect(cancelled).toBe(1);
});

test("[REL-017] live SSE can reconnect but writes, downloads and ordinary streams block switching", async () => {
  const drain = updateDrain(), pending = Promise.withResolvers<void>();
  let released = false, stopping = false;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (stopping) return new Response(null, { status: 503 });
    const path = new URL(request.url).pathname;
    if (path === "/write") { await request.text(); await pending.promise; return new Response("saved"); }
    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ready\n\n")); },
      cancel() { if (path === "/events") released = true; } });
    return drain.track(request, new Response(body, { headers: {
      "content-type": path === "/file" ? "application/octet-stream" : "text/event-stream; charset=utf-8",
      ...(path !== "/ordinary" && { "x-chrona-reconnect": "update" }),
    } }));
  } });
  const idle = () => drain.idle(server.pendingRequests);
  try {
    const events = await fetch(new URL("events", server.url));
    expect(idle()).toBe(true);
    for (const path of ["file", "ordinary", "post"]) {
      const response = await fetch(new URL(path, server.url), { method: path === "post" ? "POST" : "GET" });
      expect(idle()).toBe(false);
      await response.body!.cancel();
      for (let i = 0; i < 100 && !idle(); i++) await Bun.sleep(5);
      expect(idle()).toBe(true);
    }
    const writing = fetch(new URL("write", server.url), { method: "POST", body: "upload" });
    for (let i = 0; i < 100 && idle(); i++) await Bun.sleep(5);
    expect(idle()).toBe(false);
    expect(released).toBe(false);
    pending.resolve();
    expect(await (await writing).text()).toBe("saved");
    expect(idle()).toBe(true);
    stopping = true;
    drain.close();
    expect((await fetch(new URL("events", server.url))).status).toBe(503);
    expect(await events.text()).toContain("event: chrona-maintenance");
    expect(released).toBe(true);
    await server.stop(false);
  } finally { pending.resolve(); await server.stop(true); }
});
