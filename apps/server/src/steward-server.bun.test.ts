import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as kernel from "@chrona/kernel";
import { createServerApp as createApp } from "./app";
import { createStewardRuntime } from "./steward-runtime";
const createServerApp = () => createApp({ steward: createStewardRuntime(db, {}) });
import { readEnv, resetEnvCacheForTests } from "./config/env";
import { startBunHttp } from "./index.bun";
import { db, resetTestDb } from "./__tests__/bun-test-helpers";

const keys = ["API_KEY", "ALLOWED_ORIGINS", "CHRONA_E2E_TEST_ROUTES", "CHRONA_STEWARD_AGENT"] as const;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { API_KEY: "steward-server-test", ALLOWED_ORIGINS: "https://trusted.example", CHRONA_E2E_TEST_ROUTES: "0", CHRONA_STEWARD_AGENT: "none" });
  resetEnvCacheForTests();
  await resetTestDb();
});
afterEach(async () => {
  await db.$disconnect();
  for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  resetEnvCacheForTests();
});
const owner = { authorization: "Bearer steward-server-test" };

test("health and database readiness do not require an execution engine", async () => {
  const app = await createServerApp();
  const health = await app.request("/health");
  expect(health.status).toBe(200);
  expect((await health.json()).provider).toEqual({ available: false, name: "registered", sandboxed: false });
  expect(await (await app.request("/ready")).json()).toEqual({ status: "ready" });
});

test("[HTTP-029] OAuth callback returns HTML with escaped messages and restrictive browser headers", async () => {
  const app = await createServerApp();
  const denied = await app.request(`${kernel.OAUTH_CALLBACK_PATH}?state=invalid`);
  expect(denied.status).toBe(400);
  expect(await denied.text()).toContain("授权链接无效或已过期");
  const callback = spyOn(kernel, "completeOAuth").mockResolvedValue({ ok: true, message: `Finished <tag> & "quote" 'single'` });
  try {
    const success = await app.request(`${kernel.OAUTH_CALLBACK_PATH}?state=fixture&code=fixture`);
    expect(success.status).toBe(200);
    expect(await success.text()).toContain("Finished &#60;tag&#62; &#38; &#34;quote&#34; &#39;single&#39;");
    for (const response of [success, denied]) {
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    }
  } finally { callback.mockRestore(); }
});

test("[HTTP-034] shutdown rejects new HTTP dispatches and closes the listener", async () => {
  const steward = createStewardRuntime(db, {});
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  await reservation.stop(true);
  const http = await startBunHttp(steward, { ...readEnv(), HOST: "127.0.0.1", PORT: String(port) });
  const url = new URL("/ready", http.server.url);
  try {
    expect((await fetch(url)).status).toBe(200);
  } finally { http.stop(); }
  const response = await http.server.fetch(new Request(url));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "Server is shutting down" });
  await expect(fetch(url)).rejects.toThrow();
});

test("the owner HTTP API and workspace discovery are gone (v2-9): modules serve the user", async () => {
  const app = await createServerApp();
  const missing = await app.request("/missing-page", { headers: { ...owner, "accept-language": "zh-CN" } });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Not found" });
  for (const path of ["/api/workspaces", "/api/steward/today?workspaceId=x", "/api/steward/settings?workspaceId=x"]) expect((await app.request(path, { headers: owner })).status).toBe(404);
});

test("origin policy and body limit apply to /api routes", async () => {
  const steward = createStewardRuntime(db, {});
  const listener = spyOn(steward, "listener").mockResolvedValue({ endpoint: "http://127.0.0.1:1", token: "fixture-transport", publicAccess: false });
  try {
    const app = await createApp({ steward });
    expect((await app.request("/api/fixture/today", { method: "OPTIONS", headers: { origin: "https://untrusted.example" } })).status).toBe(403);
    expect((await app.request("/api/fixture/today", { method: "OPTIONS", headers: { origin: "https://trusted.example" } })).status).toBe(204);
    const body = "x".repeat(21 * 1024 * 1024 + 1);
    expect((await app.request("/api/fixture/input", { method: "POST", headers: { ...owner, "content-length": String(body.length) }, body })).status).toBe(413);
    expect(listener).toHaveBeenCalledWith("/api/fixture");
  } finally { listener.mockRestore(); }
});

test("Provider tools use the SDK channel and have no HTTP endpoints", async () => {
  const app = await createServerApp();
  expect((await app.request("/api/steward-agent/catalog", { headers: owner })).status).toBe(404);
  expect((await app.request("/api/steward-agent/tools/m_modules_list", { method: "POST", headers: owner, body: "{}" })).status).toBe(404);
});

test("legacy routes and the disabled test seam are absent", async () => {
  const app = await createServerApp();
  for (const path of ["tasks", "pages", "goals", "runtime", "workspaces/default", "test/steward/delivery/sent"]) {
    expect((await app.request(`/api/${path}`, { headers: owner })).status).toBe(404);
  }
  expect((await app.request("/api/steward-e2e/local-test-items", { method: "POST", headers: owner, body: "{}" })).status).toBe(404);
});

