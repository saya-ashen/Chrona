import { Hono } from "hono";
import { createStewardRuntime, type StewardRuntime } from "./steward-runtime";

import { completeOAuth, OAUTH_CALLBACK_PATH } from "@chrona/kernel";
import { createLogger } from "./logger";
import { loopbackHostGuard } from "./middleware/host";
import { matchesHostApiKey } from "./middleware/auth";
import { isLoopbackBindHost, isTrustedRequestOrigin, readEnv, resolveAllowedOrigins } from "./config/env";

import type { ServerBindings } from "./request-peer";

const log = createLogger("apps.server");
const MAX_HTTP_BODY_BYTES = 21 * 1024 * 1024;

function resolveOrigin(origin: string | undefined, allowed: string[]) {
  if (!origin) return null;
  if (allowed.includes("*")) return "*";
  return allowed.includes(origin) ? origin : null;
}

function unavailable(request: Request) {
  const headers = new Headers({ "Cache-Control": "no-store", "Retry-After": "30", Vary: "Accept, Accept-Language" });
  if (new URL(request.url).pathname !== "/" || !request.headers.get("accept")?.includes("text/html")) {
    return Response.json({ code: "MODULE_UNAVAILABLE" }, { status: 503, headers });
  }
  const zh = /^zh/i.test(request.headers.get("accept-language") ?? "");
  const heading = zh ? "服务暂时不可用" : "Service temporarily unavailable";
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  return new Response(`<!doctype html><html lang="${zh ? "zh" : "en"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${heading} | Chrona</title></head><body><main><h1>${heading}</h1>
<p>${zh ? "请稍后重试。如果问题持续，请联系管理员。" : "Try again shortly. If the problem persists, contact your administrator."}</p>
<a href="/">${zh ? "重试" : "Retry"}</a></main></body></html>`, { status: 503, headers });
}

/** The listener owner authenticates its browser sessions; the transport token authenticates this proxy. */
async function proxy(endpoint: { endpoint: string; token: string; publicAccess?: boolean }, request: Request, auth: HostAuth) {
  const url = new URL(request.url), headers = new Headers(request.headers);
  const hostCredential = matchesHostApiKey(headers.get("authorization"), auth.key);
  if (auth.required && !endpoint.publicAccess && !hostCredential) return unauthorized();
  if (hostCredential) headers.delete("authorization");
  headers.set("x-chrona-module-token", endpoint.token);
  const tooLarge = () => {
    log.warn("request.body_too_large", { method: request.method, path: url.pathname });
    return Response.json({ error: "Request body exceeds the 21 MiB limit." }, { status: 413 });
  };
  if (Number(headers.get("content-length")) > MAX_HTTP_BODY_BYTES) return tooLarge();
  let size = 0;
  const body = request.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
    size += chunk.byteLength;
    if (size > MAX_HTTP_BODY_BYTES) controller.error(new Error("Request body exceeds the 21 MiB limit"));
    else controller.enqueue(chunk);
  } }));
  try {
    const response = await fetch(`${endpoint.endpoint}${url.pathname}${url.search}`, { method: request.method, headers, body, redirect: "manual", signal: request.signal });
    const out = new Headers(response.headers);
    out.delete("x-chrona-module-token");
    return new Response(response.body, { status: response.status, headers: out });
  } catch (error) {
    if (size > MAX_HTTP_BODY_BYTES) return tooLarge();
    log.error("module proxy failed", { error: String(error) });
    return unavailable(request);
  }
}

type HostAuth = { required: boolean; key: string | undefined };
const unauthorized = () => Response.json({ error: "Unauthorized" }, { status: 401 });

function mountHealthRoutes(app: Hono<{ Bindings: ServerBindings }>, steward: StewardRuntime, auth: HostAuth) {
  const authorized = (request: Request) => !auth.required || matchesHostApiKey(request.headers.get("authorization"), auth.key);
  app.get("/health", async (c) => authorized(c.req.raw)
    ? c.json({ status: "ok", server: "chrona-hono", ...await steward.health() }) : unauthorized());
  app.get("/ready", async (c) => {
    if (!authorized(c.req.raw)) return unauthorized();
    try {
      await steward.ports.db.$queryRawUnsafe("SELECT 1");
      return c.json({ status: "ready" });
    } catch (error) {
      log.error("database readiness failed", { error: String(error) });
      return c.json({ status: "not_ready" }, 503);
    }
  });
}

export async function createServerApp(options: { steward?: StewardRuntime; env?: ReturnType<typeof readEnv> } = {}) {
  const app = new Hono<{ Bindings: ServerBindings }>();
  const env = options.env ?? readEnv(), allowedOrigins = resolveAllowedOrigins(env);
  const localBind = await isLoopbackBindHost(env.HOST);
  const publicUrl = process.env.CHRONA_PUBLIC_URL;
  const publicOrigin = publicUrl && URL.canParse(publicUrl) && !await isLoopbackBindHost(new URL(publicUrl).hostname);
  const auth: HostAuth = {
    required: !localBind || !!publicOrigin,
    key: env.API_KEY,
  };
  if (localBind) {
    const extra = [publicUrl, ...allowedOrigins.filter(o => o !== "*")]
      .flatMap(value => value && URL.canParse(value) ? [new URL(value).hostname] : []);
    app.use("*", loopbackHostGuard(extra));
  }
  const steward = options.steward ?? createStewardRuntime((await import("@chrona/db")).db);

  app.use("/api/*", async (c, next) => {
    const origin = c.req.header("origin");
    if (!isTrustedRequestOrigin(c.req.url, origin, allowedOrigins)) {
      return c.json({ error: "Cross-origin API requests are not allowed" }, 403);
    }

    const corsOrigin = resolveOrigin(origin, allowedOrigins);
    if (c.req.method !== "OPTIONS") await next();
    if (corsOrigin) {
      c.header("Access-Control-Allow-Origin", corsOrigin);
      if (!c.res.headers.get("Vary")?.split(",").some(value => value.trim().toLowerCase() === "origin")) {
        c.header("Vary", "Origin", { append: true });
      }
      c.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
      c.header("Access-Control-Allow-Methods", "GET,POST,PATCH,PUT,DELETE,OPTIONS");
    }

    if (c.req.method === "OPTIONS") return c.body(null, 204);
  });

  const healthAuth = { ...auth, required: auth.required && (Boolean(auth.key) || env.CHRONA_UNSAFE_PUBLIC_BIND !== "1") };
  mountHealthRoutes(app, steward, healthAuth);
  // The provider's browser redirect carries no API key: the one-time state from secrets.authorize identifies it (v2-30 §4).
  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    const { ok, message } = await completeOAuth(steward.ports, c.req.query());
    const escaped = message.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chrona</title><p style="font:16px system-ui;margin:3em auto;max-width:30em">${escaped}</p>`, ok ? 200 : 400);
  });

  // Paths no kernel route claimed go to the module declaring `listen` for them (v2-4).
  app.all("/api/:name/*", async (c) => {
    const path = `/api/${c.req.param("name")}`;
    const socket = await steward.listener(path);
    if (socket) return proxy(socket, c.req.raw, auth);
    return await steward.knownListener(path) ? unavailable(c.req.raw) : c.json({ code: "NOT_FOUND" }, 404);
  });
  // Static document requests use the application explicitly declaring the root listener.
  app.on(["GET", "HEAD"], "/*", async (c, next) => {
    if (c.req.path.startsWith("/api/")) return next();
    const socket = await steward.listener("/");
    if (socket) return proxy(socket, c.req.raw, auth);
    return c.req.path === "/" && await steward.knownListener("/") ? unavailable(c.req.raw) : next();
  });

  app.notFound((c) => {
    return c.json({ error: "Not found" }, 404);
  });

  app.onError((error, c) => {
    // A malformed JSON request body surfaces as a SyntaxError thrown by
    // `c.req.json()`. That is a client mistake (400), not a server fault
    // (500) — mapping it here keeps a bad payload from masquerading as an
    // outage and from polluting error logs at the `error` level.
    if (error instanceof SyntaxError) {
      log.warn("malformed request body", { error: error.message });
      return c.json({ error: "Malformed JSON request body" }, 400);
    }

    log.error("unhandled error", {
      error: error instanceof Error ? error.message : String(error),
    });

    return c.json(
      {
        error: "Internal server error",
      },
      500,
    );
  });

  return app;
}
