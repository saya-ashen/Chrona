import { describe, expect, it } from "bun:test";

async function runLoggerSnippet(code: string, env: Record<string, string> = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv["CHRONA_LOG_LEVEL"];
  delete cleanEnv["NODE_ENV"];
  const proc = Bun.spawn(["bun", "--eval", code], {
    cwd: process.cwd(),
    env: { ...cleanEnv, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

it("[HTTP-002] readiness returns 503 and logs the database failure reason", async () => {
  const output = await runLoggerSnippet(`
    const { createServerApp } = await import("./apps/server/src/app.ts");
    const db = { async $queryRawUnsafe() { throw new Error("fixture database disconnected"); } };
    const app = await createServerApp({ steward: { ports: { db } } });
    const response = await app.request("/ready");
    console.log(JSON.stringify({ status: response.status, body: await response.json() }));
  `, { CHRONA_LOG_LEVEL: "info", HOST: "127.0.0.1" });
  expect(output).toContainEqual({ status: 503, body: { status: "not_ready" } });
  expect(output).toContainEqual(expect.objectContaining({
    level: "error", event: "database readiness failed", data: { error: "Error: fixture database disconnected" },
  }));
});

it("[HTTP-030] route errors preserve diagnostic reasons and return only the public message", async () => {
  const output = await runLoggerSnippet(`
    const { createServerApp } = await import("./apps/server/src/app.ts");
    const app = await createServerApp({ steward: { async listener(path) {
      if (path === "/api/syntax") JSON.parse("{");
      throw new Error("fixture listener failure");
    } } });
    for (const path of ["/api/syntax/parse", "/api/other/fail"]) {
      const response = await app.request(path);
      console.log(JSON.stringify({ status: response.status, body: await response.json() }));
    }
  `, { CHRONA_LOG_LEVEL: "info", HOST: "127.0.0.1" });
  expect(output).toContainEqual({ status: 400, body: { error: "Malformed JSON request body" } });
  expect(output).toContainEqual({ status: 500, body: { error: "Internal server error" } });
  expect(output).toContainEqual(expect.objectContaining({
    level: "warn", event: "malformed request body", data: { error: expect.stringMatching(/\S/u) },
  }));
  expect(output).toContainEqual(expect.objectContaining({
    level: "error", event: "unhandled error", data: { error: "fixture listener failure" },
  }));
});

describe("createLogger", () => {
  it("emits pino json logs with Chrona scope and event", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.scope").child({ requestId: "req-1" });
      logger.info("event.ok", { taskId: "task-1" });
    `);

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "info",
      scope: "test.scope",
      event: "event.ok",
      requestId: "req-1",
      data: { taskId: "task-1" },
    });
    expect(typeof logs[0]?.ts).toBe("string");
  });

  it("filters by CHRONA_LOG_LEVEL and redacts sensitive fields", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.redact");
      logger.info("hidden", { token: "secret-token" });
      logger.error("shown", { token: "secret-token", nested: { apiKey: "secret-key" } });
    `, { CHRONA_LOG_LEVEL: "error" });

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      level: "error",
      scope: "test.redact",
      event: "shown",
      data: {
        token: "[Redacted]",
        nested: { apiKey: "[Redacted]" },
      },
    });
  });

  it("keeps development at info unless CHRONA_LOG_LEVEL enables debug", async () => {
    const defaultLogs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.dev.default");
      logger.debug("debug.hidden", { value: 1 });
      logger.info("info.visible", { value: 2 });
    `, { NODE_ENV: "development" });

    expect(defaultLogs).toHaveLength(1);
    expect(defaultLogs[0]).toMatchObject({ level: "info", event: "info.visible" });

    const debugLogs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.dev.debug");
      logger.debug("debug.visible", { value: 1 });
    `, { NODE_ENV: "development", CHRONA_LOG_LEVEL: "debug" });

    expect(debugLogs).toHaveLength(1);
    expect(debugLogs[0]).toMatchObject({
      level: "debug",
      scope: "test.dev.debug",
      event: "debug.visible",
      data: { value: 1 },
    });
  });

  it("[INV-001] redacts nested errors, provider wire bodies, URLs, and bearer credentials from stdout", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const secret = "sk-" + "live-" + "example-" + "secret-" + "value";
      const error = new Error("Bearer " + secret + " at https://user:pass@example.test/api?token=" + secret);
      error.code = "provider_error";
      error.cause = { response: { body: { apiKey: secret } }, nested: [{ password: secret }] };
      createLogger("test.adversarial").error("provider.cleanup.failed", {
        error,
        request: { headers: { authorization: "Bearer " + secret } },
        nested: [{ token: secret, endpoint: "https://user:pass@example.test/?api_key=" + secret }],
      });
    `, { CHRONA_LOG_LEVEL: "error" });
    const rendered = JSON.stringify(logs);
    expect(rendered).not.toContain("sk-" + "live-" + "example-" + "secret-" + "value");
    expect(rendered).not.toContain("user:pass");
    expect(rendered).toContain("provider_error");
    expect(rendered).toContain("[Redacted]");
  });

  it("redacts JSON-style client_secret values and response excerpts", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const { redactSensitiveText } = await import("@chrona/logging/redaction");
      const secret = "response-client-secret-value";
      console.log(JSON.stringify({ text: redactSensitiveText(JSON.stringify({ client_secret: secret })) }));
      createLogger("test.response-excerpt").error("provider.response.failed", {
        bodyExcerpt: JSON.stringify({ client_secret: secret }),
      });
    `, { CHRONA_LOG_LEVEL: "error" });
    const rendered = JSON.stringify(logs);
    expect(rendered).not.toContain("response-client-secret-value");
    expect(rendered).toContain("[Redacted]");
  });

  it("defaults to silent during tests", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.silent");
      logger.error("hidden.in.tests");
    `, { NODE_ENV: "test" });

    expect(logs).toEqual([]);
  });

  it("exposes level checks for provider debug wiring", async () => {
    const logs = await runLoggerSnippet(`
      const { createLogger } = await import("./apps/server/src/logger.ts");
      const logger = createLogger("test.levels");
      console.log(JSON.stringify({ debug: logger.isLevelEnabled("debug"), info: logger.isLevelEnabled("info") }));
    `, { CHRONA_LOG_LEVEL: "info" });

    expect(logs).toEqual([{ debug: false, info: true }]);
  });
});
