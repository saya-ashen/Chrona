import { installTestModuleVersion } from "../../../packages/kernel/src/__testing__/module-release-test-fixture";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { isEntryModule, moduleManifestSchema } from "@chrona/contracts/steward";
import { OAUTH_CALLBACK_PATH } from "@chrona/kernel";
import { startBunHttp } from "./index.bun";
import { createServerApp } from "./app";
import { createStewardRuntime } from "./steward-runtime";
import { readEnv, resetEnvCacheForTests } from "./config/env";
import { createScriptSandbox } from "../../../packages/host/src/runtime/script-sandbox";
import { db, resetTestDb, seedWorkspace } from "./__tests__/bun-test-helpers";

const httpEnv = { API_KEY: "listen-test", HOST: "127.0.0.1", ALLOWED_ORIGINS: "https://allowed.example" };
const httpEnvKeys = Object.keys(httpEnv);
let saved: Record<string, string | undefined>, dataDir: string, stop: (() => Promise<void>) | undefined;
beforeEach(async () => {
  saved = Object.fromEntries(httpEnvKeys.map(key => [key, process.env[key]]));
  Object.assign(process.env, httpEnv);
  resetEnvCacheForTests();
  await resetTestDb();
  dataDir = await mkdtemp("/tmp/chrona-listen-");
});
afterEach(async () => {
  await stop?.(); stop = undefined;
  await db.$disconnect();
  await rm(dataDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCacheForTests();
});

test("[HTTP-010] an unavailable entry serves only a generic maintenance document and known API errors", async () => {
  const { workspaceId } = await seedWorkspace("Maintenance");
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "private-app", entry: "index.ts",
    tests: ["test.ts"], effects: [], keepAlive: true, listen: ["/", "/api/example"] });
  const module = await db.module.create({ data: { workspaceId, name: manifest.name, status: "paused", runtimeHold: "fault" } });
  await installTestModuleVersion({ db, dataDir }, module, manifest, "paused", "throw new Error('must not start')");
  const steward = createStewardRuntime(db, { dataDir });
  stop = () => steward.stop();
  const app = await createServerApp({ steward });
  const headers = { accept: "text/html", "accept-language": "zh-CN" };
  const response = await app.request("/", { headers });
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const html = await response.text();
  expect(html).toContain("服务暂时不可用");
  expect(html).not.toContain(manifest.name);
  expect(html).not.toContain(module.id);
  expect((await app.request("/", { method: "HEAD" })).status).toBe(503);
  const api = await app.request("/api/example/query", { headers });
  expect(api.status).toBe(503);
  expect(await api.json()).toEqual({ code: "MODULE_UNAVAILABLE" });
  for (const path of ["/unregistered", "/api/missing/query"]) expect((await app.request(path)).status).toBe(404);
  expect((await db.module.findUniqueOrThrow({ where: { id: module.id } })).status).toBe("paused");
});

test("listen needs keepAlive and a path Chrona does not reserve", () => {
  const base = { manifestVersion: 1, version: "0.1.0", name: "web-x", entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true };
  expect(moduleManifestSchema.safeParse({ ...base, listen: "/api/echo" }).success).toBe(true);
  expect(moduleManifestSchema.safeParse({ ...base, keepAlive: false, listen: "/api/echo" }).success).toBe(false);
  expect(moduleManifestSchema.safeParse({ ...base, listen: "/" }).success).toBe(true);
  for (const listen of ["/api/steward", "/api/steward-agent", "/api/workspaces", "/api/health", "/api/a/b", "/x"]) expect(moduleManifestSchema.safeParse({ ...base, listen }).success).toBe(false);
  // Several paths (v2-8): each checked; serving "/" makes it an entry module.
  expect(moduleManifestSchema.parse({ ...base, listen: ["/", "/api/web"] }).publicListen).toBeUndefined();
  expect(moduleManifestSchema.parse({ ...base, publicListen: [] }).publicListen).toEqual([]);
  expect(moduleManifestSchema.parse({ ...base, listen: ["/", "/api/web"], publicListen: ["/api/web"] }).publicListen).toEqual(["/api/web"]);
  for (const publicListen of [["/api/web", "/api/web"], ["/api/web-extra"], ["/api/web/callback"]]) {
    expect(moduleManifestSchema.safeParse({ ...base, listen: ["/", "/api/web"], publicListen }).success).toBe(false);
  }
  for (const listen of [["/", "/api/steward"], ["/api/web", "/api/web"], []]) expect(moduleManifestSchema.safeParse({ ...base, listen }).success).toBe(false);
  expect(isEntryModule({ listen: ["/api/x", "/"] })).toBe(true);
  expect(isEntryModule({ listen: ["/api/x"] })).toBe(true);
});

test("[HTTP-006] [SDK-064] generic listener preserves application authentication and replaces the transport token", async () => {
  const selected = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
  const { workspaceId } = await seedWorkspace("Listen");
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "echo", entry: "index.ts", tests: ["test.ts"], effects: [], uses: ["modules.list"], keepAlive: true, listen: "/api/echo" });
  const module = await db.module.create({ data: { workspaceId, name: "echo", activeHash: "v1", status: "active" } });
  await installTestModuleVersion({ db, dataDir }, module, manifest, "listener", `import { chrona } from "chrona";
chrona.serve(async request => {
  const apps = await chrona.call("modules.list");
  return Response.json({ path: new URL(request.url).pathname, query: new URL(request.url).search, auth: request.headers.get("authorization"), cookie: request.headers.get("cookie"), transportToken: request.headers.get("x-chrona-module-token"), body: await request.text(), apps: Array.isArray(apps.items) }, { headers: { "set-cookie": "module=session" } });
});`);
  const steward = createStewardRuntime(db, { dataDir, sandbox: { ...selected.health, startModule: selected.startModule } });
  stop = () => steward.stop();
  const app = await createServerApp({ steward });
  expect((await app.request("/api/echo/x")).status).toBe(200);
  const response = await app.request("/api/echo/x?y=1", { method: "POST", headers: { authorization: "Bearer application-client", cookie: "s=1", "x-chrona-module-token": "untrusted-token" }, body: "hi" });
  expect(response.status).toBe(200);
  expect(response.headers.get("set-cookie")).toBe("module=session");
  expect(await response.json()).toEqual({ path: "/api/echo/x", query: "?y=1", auth: "Bearer application-client", cookie: "s=1", transportToken: null, body: "hi", apps: true });
  expect((await (await app.request("/api/echo", { headers: { authorization: "Bearer listen-test" } })).json()).path).toBe("/api/echo");
  expect((await app.request("/api/nothing/x", { headers: { authorization: "Bearer listen-test" } })).status).toBe(404);
}, 30_000);

async function openProxy(source: string) {
  const { workspaceId } = await seedWorkspace("HTTP proxy");
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0",
    name: "relay", entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, listen: ["/", "/api/relay"],
  });
  const module = await db.module.create({ data: { workspaceId, name: manifest.name, status: "active" } });
  await installTestModuleVersion({ db, dataDir }, module, manifest, "http-proxy", source);
  const sandbox = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
  const steward = createStewardRuntime(db, { dataDir, sandbox: { ...sandbox.health, startModule: sandbox.startModule } });
  stop = () => steward.stop();
  const app = await createServerApp({ steward });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  stop = async () => {
    try { await server.stop(true); }
    finally { await steward.stop(); }
  };
  return (path: string, init: RequestInit = {}) => fetch(new URL(path, server.url), {
    redirect: "manual", signal: AbortSignal.timeout(5_000), ...init,
  });
}

const sessionCookies = [
  "relay=session; Path=/; HttpOnly; SameSite=Lax",
  "legacy=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
];
const routingFixture = `import { chrona } from "chrona";
let visits = 0;
chrona.serve(async request => {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/relay/stats") return Response.json({ visits });
  visits++;
  if (pathname === "/api/relay/login") {
    const headers = new Headers({ location: "/signed-in", "x-chrona-module-token": "fixture-internal" });
    for (const cookie of ${JSON.stringify(sessionCookies)}) headers.append("set-cookie", cookie);
    return new Response(null, { status: 302, headers });
  }
  if (pathname === "/api/relay/session" && request.headers.get("cookie") !== "relay=session") {
    return Response.json({ code: "APP_UNAUTHORIZED" }, { status: 401 });
  }
  if (request.method === "POST") return Response.json({ bytes: (await request.arrayBuffer()).byteLength });
  if (pathname === "/api/relay/vary") return Response.json({ pathname }, { headers: { vary: "Accept" } });
  return Response.json({ pathname });
});`;

test("routes application paths and preserves the app's redirect and distinct session cookies", async () => {
  const request = await openProxy(routingFixture);
  for (const pathname of ["/", "/signed-in", "/api/relay", "/api/relay/child"]) {
    expect(await (await request(pathname)).json()).toEqual({ pathname });
  }
  const head = await request("/signed-in", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  expect(await (await request("/health")).json()).toMatchObject({ status: "ok" });
  expect(await (await request("/api/relay-other/child")).json()).toEqual({ code: "NOT_FOUND" });
  expect((await request("/signed-in", { method: "POST" })).status).toBe(404);

  const login = await request("/api/relay/login");
  expect(login.status).toBe(302);
  expect(login.headers.get("location")).toBe("/signed-in");
  expect(login.headers.getSetCookie()).toEqual(sessionCookies);
  expect(login.headers.has("x-chrona-module-token")).toBe(false);
  const session = "/api/relay/session";
  for (const headers of [new Headers({ authorization: "Bearer listen-test" }), new Headers({ cookie: "relay=expired" })]) {
    const denied = await request(session, { headers });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual({ code: "APP_UNAUTHORIZED" });
  }
  const cookie = login.headers.getSetCookie()[0]!.split(";", 1)[0]!;
  expect(await (await request(session, { headers: { cookie } })).json()).toEqual({ pathname: session });
  expect(await (await request("/api/relay/stats")).json()).toEqual({ visits: 9 });
});

test("rejects disallowed origin and oversized API requests before invoking the listener", async () => {
  const request = await openProxy(routingFixture);
  const path = "/api/relay/upload";
  const rejectedHost = await request(path, { headers: { host: "unlisted.example" } });
  expect(rejectedHost.status).toBe(421);
  expect(await rejectedHost.json()).toEqual({ error: "Unknown Host" });
  const origin = "https://allowed.example";
  const preflight = await request(path, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
  expect(preflight.headers.get("vary")).toBe("Origin");
  const blocked = await request(path, { method: "POST", headers: { origin: "https://other.example" }, body: "x" });
  expect(blocked.status).toBe(403);
  expect(blocked.headers.has("access-control-allow-origin")).toBe(false);
  const limit = 21 * 1024 * 1024;
  const oversized = await request(path, { method: "POST", body: new Uint8Array(limit + 1) });
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toEqual({ error: "Request body exceeds the 21 MiB limit." });
  expect(await (await request("/api/relay/stats")).json()).toEqual({ visits: 0 });
  const accepted = await request(path, { method: "POST", headers: { origin }, body: new Uint8Array(limit) });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ bytes: limit });
  expect(await (await request("/api/relay/stats")).json()).toEqual({ visits: 1 });
});

test("[HTTP-031] an allowed cross-origin listener response retains the preflight CORS policy", async () => {
  const request = await openProxy(routingFixture);
  const headers = { origin: "https://allowed.example" };
  const preflight = await request("/api/relay", { method: "OPTIONS", headers });
  expect(preflight.headers.get("access-control-allow-origin")).toBe(headers.origin);
  const response = await request("/api/relay", { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe(headers.origin);
  for (const header of ["access-control-allow-headers", "access-control-allow-methods"]) {
    expect(response.headers.get(header)).toBe(preflight.headers.get(header));
  }
  expect(response.headers.get("vary")).toBe("Origin");
  const varied = await request("/api/relay/vary", { headers });
  expect(varied.headers.get("access-control-allow-origin")).toBe(headers.origin);
  expect(varied.headers.get("vary")?.split(",").map(value => value.trim()).sort()).toEqual(["Accept", "Origin"]);
});

const streamFixture = `import { chrona } from "chrona";
const streams = new Map();
const encoder = new TextEncoder();
const frame = (event, id) => encoder.encode("event: " + event + "\\ndata: " + id + "\\n\\n");
const counts = { opened: 0, cancelled: 0, finished: 0, failed: 0 };
const server = chrona.serve(request => {
  const [, , , action, id] = new URL(request.url).pathname.split("/");
  if (action === "stats") return Response.json({ ...counts, active: [...streams.keys()] });
  if (action === "disconnect") {
    void server.stop(true);
    return new Promise(() => {});
  }
  if (action === "stream") {
    const stream = new ReadableStream({
      start(controller) {
        counts.opened++;
        streams.set(id, controller);
        controller.enqueue(frame("open", id));
      },
      cancel() {
        counts.cancelled++;
        streams.delete(id);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }
  const controller = streams.get(id);
  if (!controller) return new Response(null, { status: 404 });
  streams.delete(id);
  if (action === "fail") {
    counts.failed++;
    controller.error(new Error("fixture stream failed"));
  } else {
    counts.finished++;
    controller.enqueue(frame("finish", id));
    controller.close();
  }
  return new Response(null, { status: 204 });
}, { idleTimeout: 0 });`;

async function readEvents(reader: ReadableStreamDefaultReader<string>, expected: string) {
  let received = "";
  while (received.length < expected.length) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value;
  }
  expect(received).toBe(expected);
}

test("SSE flushes first frames, cleans up one disconnected client, and allows a fresh connection", async () => {
  const request = await openProxy(streamFixture);
  const abort = new AbortController();
  try {
    const [first, second] = await Promise.all([
      request("/api/relay/stream/first", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]) }),
      request("/api/relay/stream/second"),
    ]);
    for (const response of [first, second]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
    const firstReader = first.body!.pipeThrough(new TextDecoderStream()).getReader();
    const secondReader = second.body!.pipeThrough(new TextDecoderStream()).getReader();
    await readEvents(firstReader, "event: open\ndata: first\n\n");
    await readEvents(secondReader, "event: open\ndata: second\n\n");
    const pending = firstReader.read();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const stats = async () => (await request("/api/relay/stats")).json();
    const deadline = performance.now() + 2_000;
    let afterAbort = await stats();
    while (afterAbort.cancelled === 0 && performance.now() < deadline) {
      await Bun.sleep(20);
      afterAbort = await stats();
    }
    expect(afterAbort).toEqual({ opened: 2, cancelled: 1, finished: 0, failed: 0, active: ["second"] });
    expect((await request("/api/relay/finish/first", { method: "POST" })).status).toBe(404);
    expect((await request("/api/relay/finish/second", { method: "POST" })).status).toBe(204);
    await readEvents(secondReader, "event: finish\ndata: second\n\n");
    expect((await secondReader.read()).done).toBe(true);

    const reconnect = await request("/api/relay/stream/first");
    const reader = reconnect.body!.pipeThrough(new TextDecoderStream()).getReader();
    await readEvents(reader, "event: open\ndata: first\n\n");
    expect((await request("/api/relay/finish/first", { method: "POST" })).status).toBe(204);
    await readEvents(reader, "event: finish\ndata: first\n\n");
    expect((await reader.read()).done).toBe(true);
    expect(await stats()).toEqual({ opened: 3, cancelled: 1, finished: 2, failed: 0, active: [] });
  } finally {
    abort.abort();
  }
});

test("a listener socket failure before headers returns MODULE_UNAVAILABLE", async () => {
  const request = await openProxy(streamFixture);
  const response = await request("/api/relay/disconnect", { method: "POST" });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: "MODULE_UNAVAILABLE" });
  expect(await (await request("/health")).json()).toMatchObject({ status: "ok" });
});

test("[REL-017] the live kernel proxy drains an opted-in subscription while the client remains connected", async () => {
  const { workspaceId } = await seedWorkspace("Update drain");
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "relay", entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, listen: "/api/relay" });
  const module = await db.module.create({ data: { workspaceId, name: manifest.name } });
  await installTestModuleVersion({ db, dataDir }, module, manifest, "drain", streamFixture.replace('"cache-control": "no-cache"', '"x-chrona-reconnect": "update"'));
  const sandbox = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
  const steward = createStewardRuntime(db, { dataDir, sandbox: { ...sandbox.health, startModule: sandbox.startModule } });
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(probe.port);
  await probe.stop(true);
  const http = await startBunHttp(steward, { ...readEnv(), PORT: port });
  stop = async () => { http.stop(); await steward.stop(); };
  const response = await fetch(new URL("/api/relay/stream/live", http.server.url), { signal: AbortSignal.timeout(5000) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await readEvents(reader, "event: open\ndata: live\n\n");
  expect(http.server.pendingRequests).toBe(1);
  expect(http.idle()).toBe(true);
  expect(steward.tryQuiesce()).toBe(true);
  const closed = http.drain();
  await readEvents(reader, "\n\nevent: chrona-maintenance\ndata: {}\n\n");
  expect((await reader.read()).done).toBe(true);
  await closed;
});

test("an upstream SSE error after the first frame ends the stream without a replacement response", async () => {
  const request = await openProxy(streamFixture);
  const response = await request("/api/relay/stream/failed");
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await readEvents(reader, "event: open\ndata: failed\n\n");
  const pending = reader.read().then(result => ({ result }), error => ({ error }));
  expect((await request("/api/relay/fail/failed", { method: "POST" })).status).toBe(204);
  // A transport may surface an errored upstream as premature EOF or a read error.
  // Either outcome must arrive before the test client's deadline and carry no SSE data.
  const terminal = await pending;
  if ("error" in terminal) expect(terminal.error).not.toMatchObject({ name: "TimeoutError" });
  else expect(terminal.result).toEqual({ done: true, value: undefined });
  expect(await (await request("/api/relay/stats")).json()).toEqual({ opened: 1, cancelled: 0, finished: 0, failed: 1, active: [] });
});

test("[HTTP-006] [HTTP-017] public binding protects ordinary entries and delegates only approved listener paths", async () => {
  const { workspaceId } = await seedWorkspace("Public listener");
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "multi", entry: "index.ts", keepAlive: true,
    listen: ["/", "/api/callbacks", "/api/callbacks-private"], publicListen: ["/api/callbacks"] });
  const module = await db.module.create({ data: { workspaceId, name: manifest.name } });
  await installTestModuleVersion({ db, dataDir }, module, manifest, "public-listener", `import { chrona } from "chrona";
chrona.serve(request => {
  const path = new URL(request.url).pathname, auth = request.headers.get("authorization");
  if (path === "/api/callbacks/client" && auth !== "Bearer application-client") {
    return Response.json({ code: "APP_UNAUTHORIZED" }, { status: 401 });
  }
  return Response.json({ path, auth, cookie: request.headers.get("cookie"), internal: request.headers.get("x-chrona-module-token") });
});`);
  const sandbox = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
  const steward = createStewardRuntime(db, { dataDir, sandbox: { ...sandbox.health, startModule: sandbox.startModule } });
  stop = () => steward.stop();
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(probe.port);
  await probe.stop(true);
  const env = { ...readEnv(), HOST: "0.0.0.0", PORT: port, CHRONA_UNSAFE_PUBLIC_BIND: undefined };
  await expect(startBunHttp(steward, { ...env, API_KEY: undefined })).rejects.toThrow("Refusing to start");
  const http = await startBunHttp(steward, env);
  stop = async () => { http.stop(); await steward.stop(); };
  const request = (path: string, headers?: HeadersInit) => fetch(`http://127.0.0.1:${port}${path}`, { headers, signal: AbortSignal.timeout(5000) });
  const owner = { authorization: "Bearer listen-test", "x-chrona-module-token": "client-spoof" };
  for (const path of ["/", "/api/callbacks-private/child", "/health", "/ready"]) {
    expect((await request(path)).status).toBe(401);
    expect((await request(path, { authorization: "Bearer application-client" })).status).toBe(401);
    expect((await request(path, owner)).status).toBe(200);
  }
  expect(await (await request("/api/callbacks-private/child", owner)).json()).toEqual({ path: "/api/callbacks-private/child", auth: null, cookie: null, internal: null });
  const approved = "/api/callbacks/hook";
  expect((await request(approved)).status).toBe(200);
  expect(await (await request(approved, { ...owner, authorization: "Bearer application-client", cookie: "app=session" })).json())
    .toEqual({ path: approved, auth: "Bearer application-client", cookie: "app=session", internal: null });
  expect(await (await request(approved, owner)).json()).toEqual({ path: approved, auth: null, cookie: null, internal: null });
  expect((await request(`${OAUTH_CALLBACK_PATH}?state=invalid`)).status).toBe(400);

  http.stop();
  const withoutKey = await startBunHttp(steward, { ...env, API_KEY: undefined, CHRONA_UNSAFE_PUBLIC_BIND: "1" });
  stop = async () => { withoutKey.stop(); await steward.stop(); };
  for (const path of ["/", "/api/callbacks-private/child"]) {
    expect((await request(path)).status).toBe(401);
    expect((await request(path, owner)).status).toBe(401);
  }
  expect((await request("/health")).status).toBe(200);
  expect((await request("/ready")).status).toBe(200);
  expect((await request(approved)).status).toBe(200);
  const appProtected = "/api/callbacks/client";
  const appDenied = await request(appProtected);
  expect(appDenied.status).toBe(401);
  expect(await appDenied.json()).toEqual({ code: "APP_UNAUTHORIZED" });
  expect((await request(appProtected, { authorization: "Bearer application-client" })).status).toBe(200);
}, 15_000);
