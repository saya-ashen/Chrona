import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { applyChronaRuntimeConfigToEnv, chronaDatabaseUrl, chronaDataDir, loadChronaRuntimeConfig } from "./runtime-config";

const tempDirs: string[] = [];

function tempConfig(content: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "chrona-config-test-"));
  tempDirs.push(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(content));
  return path;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime config", () => {
  it("returns empty config when configured file is absent", () => {
    const loaded = loadChronaRuntimeConfig({ CHRONA_CONFIG_FILE: join(dirname(tempConfig({})), "missing.json") });

    expect(loaded).toEqual({ config: {}, path: null });
  });

  it("loads config file and applies env defaults", () => {
    const path = tempConfig({
      server: { host: "0.0.0.0", port: 3200, allowedOrigins: ["http://localhost:3200"], unsafePublicBind: true },
      database: { url: "file:/tmp/chrona.db", migrationsDir: "/opt/chrona/migrations" },
      security: { apiKey: "secret" },
    });
    const env: NodeJS.ProcessEnv = { CHRONA_CONFIG_FILE: path };

    const loaded = applyChronaRuntimeConfigToEnv(env);

    expect(loaded.path).toBe(path);
    expect(env.HOST).toBe("0.0.0.0");
    expect(env.PORT).toBe("3200");
    expect(env.ALLOWED_ORIGINS).toBe("http://localhost:3200");
    expect(env.CHRONA_UNSAFE_PUBLIC_BIND).toBe("1");
    expect(env.DATABASE_URL).toBe("file:/tmp/chrona.db");
    expect(env.CHRONA_MIGRATIONS_DIR).toBe("/opt/chrona/migrations");
    expect(env.API_KEY).toBe("secret");
  });

  it("keeps explicit environment variables above config values", () => {
    const path = tempConfig({ server: { port: 3200 }, database: { url: "file:/tmp/config.db" } });
    const env: NodeJS.ProcessEnv = {
      CHRONA_CONFIG_FILE: path,
      PORT: "9999",
      DATABASE_URL: "file:/tmp/env.db",
    };

    applyChronaRuntimeConfigToEnv(env);

    expect(env.PORT).toBe("9999");
    expect(env.DATABASE_URL).toBe("file:/tmp/env.db");
  });

  it("uses XDG_CONFIG_HOME unless an explicit trimmed path is given", () => {
    const explicitPath = tempConfig({ server: { port: 3200 } });
    const xdgRoot = mkdtempSync(join(tmpdir(), "chrona-config-xdg-test-"));
    tempDirs.push(xdgRoot);
    mkdirSync(join(xdgRoot, "chrona"));
    const xdgPath = join(xdgRoot, "chrona", "config.json");
    writeFileSync(xdgPath, JSON.stringify({ server: { port: 3300 } }));

    expect(loadChronaRuntimeConfig({ XDG_CONFIG_HOME: xdgRoot, CHRONA_CONFIG_FILE: " " }))
      .toEqual({ path: xdgPath, config: { server: { port: 3300 } } });
    expect(loadChronaRuntimeConfig({
      XDG_CONFIG_HOME: xdgRoot,
      CHRONA_CONFIG_FILE: ` ${relative(process.cwd(), explicitPath)} `,
    })).toEqual({ path: explicitPath, config: { server: { port: 3200 } } });
  });

  for (const [field, value] of [["web", { dist: null }], ["experimental", { dashboardAiSummary: true }]] as const) {
    it(`rejects retired ${field} config with path and field diagnostics`, () => {
      const path = tempConfig({ [field]: value });
      expect(() => loadChronaRuntimeConfig({ CHRONA_CONFIG_FILE: path }))
        .toThrow(`Invalid Chrona config ${path}`);
      expect(() => loadChronaRuntimeConfig({ CHRONA_CONFIG_FILE: path })).toThrow(field);
    });
  }

  it("preserves the parser cause for malformed JSON", () => {
    const path = tempConfig({});
    writeFileSync(path, "{");
    let failure: unknown;
    try { loadChronaRuntimeConfig({ CHRONA_CONFIG_FILE: path }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(`Invalid Chrona config ${path}`);
    expect((failure as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it.each([1, 65535])("accepts endpoint port %i and preserves explicit empty env values", (port) => {
    const path = tempConfig({ server: { port, host: "127.0.0.1", allowedOrigins: [], unsafePublicBind: false }, security: { apiKey: null } });
    const env: NodeJS.ProcessEnv = { CHRONA_CONFIG_FILE: path, HOST: "" };

    applyChronaRuntimeConfigToEnv(env);

    expect(env).toEqual({ CHRONA_CONFIG_FILE: path, HOST: "", PORT: String(port), ALLOWED_ORIGINS: "", CHRONA_UNSAFE_PUBLIC_BIND: "0" });
  });

  it("loads empty sections without adding environment variables", () => {
    const config = { server: {}, database: {}, security: {} };
    const path = tempConfig(config);
    const env = { CHRONA_CONFIG_FILE: path };
    expect(applyChronaRuntimeConfigToEnv(env)).toEqual({ config, path });
    expect(env).toEqual({ CHRONA_CONFIG_FILE: path });
  });

  it.each([
    ["root", null],
    ["server.port", { server: { port: 0, unsafePublicBind: true }, database: { url: "file:fixture.db" } }],
    ["server.port", { server: { port: 65536 } }],
    ["server.port", { server: { port: 1.5 } }],
    ["server.port", { server: { port: "1234" } }],
    ["server.host", { server: { host: "" } }],
    ["server.allowedOrigins.0", { server: { allowedOrigins: [""] } }],
    ["database.url", { database: { url: "" } }],
    ["database.migrationsDir", { database: { migrationsDir: "" } }],
    ["security.apiKey", { security: { apiKey: "" } }],
  ])("diagnoses %s without partially applying config", (field, config) => {
    const path = tempConfig(config);
    const env = { CHRONA_CONFIG_FILE: path, HOST: "unchanged" };
    expect(() => applyChronaRuntimeConfigToEnv(env)).toThrow(`Invalid Chrona config ${path}:\n  ${field}:`);
    expect(env).toEqual({ CHRONA_CONFIG_FILE: path, HOST: "unchanged" });
  });

  it("does not fall back to XDG when the explicit file is missing", () => {
    const root = dirname(tempConfig({}));
    const xdgPath = join(root, "chrona", "config.json");
    mkdirSync(dirname(xdgPath));
    writeFileSync(xdgPath, '{"server":{"port":4242}}');
    expect(loadChronaRuntimeConfig({ XDG_CONFIG_HOME: root, CHRONA_CONFIG_FILE: join(root, "missing.json") }))
      .toEqual({ config: {}, path: null });
  });

  it("diagnoses an existing directory supplied as the config file", () => {
    const path = dirname(tempConfig({}));
    expect(() => loadChronaRuntimeConfig({ CHRONA_CONFIG_FILE: path })).toThrow(`Invalid Chrona config ${path}`);
  });

  it.each([
    ["linux", [".local", "share", "chrona"]],
    ["darwin", ["Library", "Application Support", "chrona"]],
    ["win32", ["AppData", "Roaming", "chrona"]],
  ] as const)("selects data locations for %s", (platform, fallback) => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...original, value: platform });
    try {
      const profile = join(tmpdir(), "chrona-config-profile");
      const custom = join(tmpdir(), "chrona-config-custom");
      const env = { USERPROFILE: profile, CHRONA_DATA_DIR: " " };
      expect(chronaDataDir(env)).toBe(join(profile, ...fallback));
      expect(chronaDataDir({ ...env, HOME: custom })).toBe(join(custom, ...fallback));
      expect(chronaDataDir({})).toBe(join(homedir(), ...fallback));
      expect(chronaDataDir({ ...env, CHRONA_DATA_DIR: "selected" })).toBe(resolve("selected"));
      expect(chronaDatabaseUrl(env)).toBe(`file:${join(profile, ...fallback, "chrona.db")}`);
      expect(chronaDatabaseUrl({ ...env, DATABASE_URL: "" })).toBe("");
      const platformEnv = { ...env, XDG_DATA_HOME: custom, APPDATA: custom };
      expect(chronaDataDir(platformEnv)).toBe(platform === "darwin" ? join(profile, ...fallback) : join(custom, "chrona"));
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });
});
