import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertSafeBind, isTrustedRequestOrigin, isUnsafePublicBindOverride, readEnv, resetEnvCacheForTests, resolveAllowedOrigins, resolvePort } from "./env";

const tempDirs: string[] = [];

function tempConfig(content: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "chrona-server-env-test-"));
  tempDirs.push(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function resetEnv() {
  delete process.env.HOST;
  delete process.env.PORT;
  delete process.env.API_KEY;
  delete process.env.DATABASE_URL;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.CHRONA_CONFIG_FILE;
  delete process.env.CHRONA_MIGRATIONS_DIR;
  delete process.env.CHRONA_UNSAFE_PUBLIC_BIND;
  delete process.env.CHRONA_UNSAFE_CORS;
  delete process.env.CHRONA_EMAIL_TRIGGER_SECRET;
  resetEnvCacheForTests();
}

describe("server environment safety", () => {
  afterEach(() => {
    resetEnv();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to local-only binding", () => {
    resetEnv();
    expect(readEnv().HOST).toBe("127.0.0.1");
  });

  it("loads server config file before validating env", () => {
    process.env.CHRONA_CONFIG_FILE = tempConfig({
      server: { host: "0.0.0.0", port: 3200, allowedOrigins: ["http://localhost:3200"], unsafePublicBind: true },
      database: { url: "file:/tmp/chrona-config.db", migrationsDir: "/tmp/chrona-migrations" },
      security: { apiKey: "from-config" },
    });
    const env = readEnv();

    expect(env.HOST).toBe("0.0.0.0");
    expect(env.PORT).toBe("3200");
    expect(env.ALLOWED_ORIGINS).toBe("http://localhost:3200");
    expect(env.DATABASE_URL).toBe("file:/tmp/chrona-config.db");
    expect(env.API_KEY).toBe("from-config");
  });

  it("ignores removed legacy environment variables", () => {
    resetEnv();
    process.env.CHRONA_EMAIL_TRIGGER_SECRET = "short";
    expect(readEnv()).not.toHaveProperty("CHRONA_EMAIL_TRIGGER_SECRET");
  });

  it("keeps env values above server config file values", () => {
    process.env.CHRONA_CONFIG_FILE = tempConfig({ server: { port: 3200 } });
    process.env.PORT = "3109";

    expect(readEnv().PORT).toBe("3109");
  });

  it("allows only loopback binds without an API key or explicit override", async () => {
    const env = readEnv();
    const insecureBind = {
      ...env,
      API_KEY: undefined,
      CHRONA_UNSAFE_PUBLIC_BIND: undefined,
    };

    for (const host of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]) {
      await expect(assertSafeBind({ ...insecureBind, HOST: host })).resolves.toBeUndefined();
    }
    for (const host of ["0.0.0.0", "::", "192.168.1.50"]) {
      await expect(assertSafeBind({ ...insecureBind, HOST: host })).rejects.toThrow(
        "Refusing to start Chrona",
      );
    }

    await expect(assertSafeBind({ ...insecureBind, HOST: "0.0.0.0", API_KEY: "key" }))
      .resolves.toBeUndefined();
    await expect(assertSafeBind({ ...insecureBind, HOST: "::", CHRONA_UNSAFE_PUBLIC_BIND: "1" }))
      .resolves.toBeUndefined();
  });

  it("reports invalid port syntax and accepts only the inclusive bind range", () => {
    resetEnv();
    process.env.PORT = "12.5";
    expect(() => readEnv()).toThrow("PORT must be a valid integer string");
    delete process.env.PORT;
    const env = readEnv();
    for (const port of [1, 65535]) expect(resolvePort({ ...env, PORT: String(port) })).toBe(port);
    for (const PORT of ["0", "65536", "NaN"]) {
      expect(() => resolvePort({ ...env, PORT })).toThrow("PORT must be a valid port number");
    }
  });

  it("matches exact origins and normalizes a comma-delimited allowlist", () => {
    resetEnv();
    const requestUrl = "http://localhost:3101/api/relay";
    const allowed = resolveAllowedOrigins({ ...readEnv(), ALLOWED_ORIGINS: " https://allow.example, ,https://other.example " });
    expect(allowed).toEqual(["https://allow.example", "https://other.example"]);
    for (const origin of [undefined, "http://localhost:3101", ...allowed]) {
      expect(isTrustedRequestOrigin(requestUrl, origin, allowed)).toBe(true);
    }
    for (const origin of ["null", "http://localhost:3102", "https://allow.example:444"]) {
      expect(isTrustedRequestOrigin(requestUrl, origin, allowed)).toBe(false);
      expect(isTrustedRequestOrigin(requestUrl, origin, ["*"])).toBe(true);
    }
  });

  it("reports an unsafe public bind only when the override actually allows it", async () => {
    resetEnv();
    const env = { ...readEnv(), HOST: "0.0.0.0", API_KEY: undefined, CHRONA_UNSAFE_PUBLIC_BIND: "1" };
    expect(await isUnsafePublicBindOverride(env)).toBe(true);
    expect(await isUnsafePublicBindOverride({ ...env, HOST: "127.0.0.1" })).toBe(false);
    expect(await isUnsafePublicBindOverride({ ...env, API_KEY: "test-key" })).toBe(false);
    expect(await isUnsafePublicBindOverride({ ...env, CHRONA_UNSAFE_PUBLIC_BIND: undefined })).toBe(false);
  });

  it("requires an explicit unsafe override for wildcard CORS", () => {
    const env = readEnv();
    expect(resolveAllowedOrigins({ ...env, ALLOWED_ORIGINS: undefined })).toEqual([]);
    expect(() => resolveAllowedOrigins({ ...env, ALLOWED_ORIGINS: "*" })).toThrow(
      "CHRONA_UNSAFE_CORS=1",
    );
    expect(
      resolveAllowedOrigins({ ...env, ALLOWED_ORIGINS: "*", CHRONA_UNSAFE_CORS: "1" }),
    ).toEqual(["*"]);
  });
});
