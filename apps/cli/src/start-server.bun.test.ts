import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { cliMigrationsDir, cliTestEnv, spawnCli } from "./cli-process.fixture";
import { bundledNames, loadSetupPins } from "./setup-pins";
import { chronaLocalUrl, findResourceDir, getChronaDataDir, resolveMigrationsDir, startChronaServer } from "./start-server";

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  process.env = { ...ORIGINAL_ENV };
});

it.skipIf(process.platform === "win32")("[CLI-004] bare Chrona offers Setup in an interactive terminal", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-start-offer-"));
  const resources = join(root, "resources");
  mkdirSync(join(resources, "prisma"), { recursive: true });
  symlinkSync(cliMigrationsDir, join(resources, "prisma", "migrations"), "dir");
  symlinkSync(resolve(import.meta.dir, "../../../packages/app-sdk"), join(resources, "module-sdk"), "dir");
  {
    const name = "web";
    const dir = join(resources, "modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, secrets: [name + "_key"] }));
    writeFileSync(join(dir, "index.ts"), "export {};\n");
    writeFileSync(join(dir, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
      build: { commands: [], toolchain: "bun", target: "any" } }));
  }
  try {
    const preview = await declineSetup(root, resources, "将安装 Web 以启动浏览器向导 [Y/n]");
    expect(preview).toContain("web_key");
  }
  finally { rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === "win32")("[CLI-009] show each bundled application's fixed source and permissions before a single confirmation", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-setup-review-"));
  const resources = join(root, "resources"), setup = join(resources, "setup"), repo = join(root, "fixture");
  try {
    mkdirSync(setup, { recursive: true });
    mkdirSync(join(resources, "prisma"));
    symlinkSync(cliMigrationsDir, join(resources, "prisma", "migrations"), "dir");
    symlinkSync(resolve(import.meta.dir, "../../../packages/app-sdk"), join(resources, "module-sdk"), "dir");
    await Bun.$`git init -q -b setup ${repo}`;
    const { moduleContext, proposeInitialGit, moduleMaterialDigest, snapshotModuleMaterial } = await import("@chrona/kernel");
    const pins: Record<string, string> = {}, digests: Record<string, string> = {};
    for (const file of ["package.json", "bun.lock", "index.ts"]) writeFileSync(join(repo, file), "{}");
    for (const name of bundledNames) {
      const manifest = { name, version: "1.0.0", runtime: { keepAlive: true }, permissions: { admin: true, uses: ["notify.send"] }, secrets: { [name + "_key"]: {} } };
      writeFileSync(join(repo, "module.config.ts"), `import { defineModule } from "chrona"; export default defineModule(${JSON.stringify(manifest)});`);
      const dir = join(setup, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, name, version: manifest.version, entry: "index.ts",
        ...manifest.runtime, ...manifest.permissions, secrets: Object.keys(manifest.secrets) }));
      writeFileSync(join(dir, "index.ts"), "export {};\n");
      writeFileSync(join(dir, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
        build: { commands: [], toolchain: "bun " + Bun.version, target: `${process.platform}-${process.arch}` } }));
      digests[name] = moduleMaterialDigest(await snapshotModuleMaterial(setup, name, { verifyTree: true }));
      await Bun.$`git -C ${repo} add .`;
      await Bun.$`git -C ${repo} -c user.name=test -c user.email=test@example.invalid commit -qm ${name}`;
      pins[name] = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
      await Bun.$`git -C ${repo} bundle create ${join(setup, name + ".bundle")} refs/heads/setup`;
    }
    writeFileSync(join(resources, "setup-pins.json"), JSON.stringify(pins));
    const unattended = await spawnCli(root, { ...cliTestEnv(root), CHRONA_RESOURCE_DIR: resources }, "bun-entry.ts", "setup").result;
    expect(unattended.stderr).toContain("chrona setup --yes");
    expect(unattended.stdout).not.toContain("读取随包");
    const preview = await declineSetup(root, resources, "将从发行包安装 Web、Chat、Direct 和 Author（含应用构建和提交权限） [Y/n]");
    for (const name of bundledNames) {
      expect(preview).toContain(`${name} 1.0.0`);
      expect(preview).toContain(pins[name]!);
      expect(preview).toContain(`材料 ${digests[name]}  数据格式 1  构建 无`);
      expect(preview).toContain(`管理员 是  凭据 ${name}_key`);
    }
    expect(preview).toContain("调用 notify.send");
    expect(preview).not.toContain("允许构建？");
    const { PrismaClient } = await import("@chrona/db/generated/prisma/client");
    const { PrismaBunSqlite } = await import("prisma-adapter-bun-sqlite");
    const dataDir = join(root, "data"), url = "file:" + join(dataDir, "chrona.db");
    const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url }) });
    try {
      const context = moduleContext({ db, dataDir, now: () => new Date(), publicUrl: null }, "ws_default");
      await proposeInitialGit(context, { name: "web", commit: pins.web!, root, dir: "fixture", retry: false, runtime: { root: setup, digest: digests.web! }, prepare: {} });
    } finally { await db.$disconnect(); }
    rmSync(join(setup, "web.bundle"));
    const resumed = await declineSetup(root, resources, "将从发行包安装 Web、Chat、Direct 和 Author（含应用构建和提交权限） [Y/n]");
    const [review] = resumed.split("[web] 继续已有安装记录。");
    expect(review).toContain(`@ ${pins.web}`);
    expect(review).toContain("数据格式 1  构建 无");
    expect(resumed).toContain("[web] 继续已有安装记录。");
    expect(existsSync(join(root, "config/chrona.lock"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function declineSetup(root: string, resources: string, prompt: string) {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = reservation.port!;
  reservation.stop(true);
  const decoder = new TextDecoder();
  let output = "", answered = false;
  const child = Bun.spawn([process.execPath, "--no-env-file", resolve(import.meta.dir, "bun-entry.ts")], {
    cwd: root, env: { ...cliTestEnv(root), CHRONA_RESOURCE_DIR: resources, CHRONA_MODULE_RESOURCES: join(resources, "modules"), PORT: String(port) }, timeout: 8_000, killSignal: "SIGKILL",
    terminal: { cols: 160, data(terminal, bytes) {
      output += decoder.decode(bytes, { stream: true });
      if (!answered && output.includes(prompt)) { answered = true; terminal.write("n\r"); }
    } },
  });
  try {
    expect(await child.exited, output).toBe(0);
    expect(output).toContain(prompt);
    expect(output.split(prompt)[0]).toContain("应用会以当前系统用户的权限运行本地代码。应用审批不提供系统级沙箱隔离。");
    expect(output.split(prompt)).toHaveLength(2);
    expect(output).not.toContain("#setup=");
    return output.split(prompt)[0]!;
  } finally { child.terminal?.close(); }
}

it("[CLI-009] a full release rejects substituted or missing setup pins", () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-release-pins-"));
  const expected = { web: "1".repeat(40), chat: "3".repeat(40), direct: "4".repeat(40), author: "5".repeat(40) };
  try {
    expect(() => loadSetupPins(dir, expected)).toThrow("提交与当前发行包不符");
    const path = join(dir, "setup-pins.json");
    writeFileSync(path, JSON.stringify({ ...expected, web: "5".repeat(40) }));
    expect(() => loadSetupPins(dir, expected)).toThrow("提交与当前发行包不符");
    writeFileSync(path, JSON.stringify(expected));
    expect(loadSetupPins(dir, expected)).toEqual(expected);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("findResourceDir", () => {
  it("uses the observed cwd and preserves environment, argv0, executable and package priority", () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-resource-path-"));
    const candidates = ["configured", "launcher/resources", "binary/resources", "package/resources", "package"];
    for (const candidate of candidates) mkdirSync(join(root, candidate, "prisma/migrations"), { recursive: true });
    const input = { cwd: root, resourceDir: "configured", argv0: "launcher/chrona", executable: join(root, "binary/chrona"), packageDir: "package" };
    try {
      for (const candidate of candidates) {
        expect(findResourceDir(input)).toBe(candidate === "launcher/resources" || candidate === "binary/resources" ? join(root, candidate) : candidate);
        rmSync(join(root, candidate, "prisma"), { recursive: true });
      }
      expect(findResourceDir(input)).toBe("configured");
      expect(() => findResourceDir({ ...input, packageDir: undefined })).toThrow("process package path is unavailable");
      mkdirSync(join(root, "resources/prisma/migrations"), { recursive: true });
      expect(findResourceDir({ ...input, packageDir: "" })).toBe("resources");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("resolves checkout migrations and keeps packaged resources ahead of source definitions", () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-source-migrations-"));
    const source = join(root, "packages/db/prisma/migrations");
    const packaged = join(root, "prisma/migrations");
    try {
      mkdirSync(source, { recursive: true });
      expect(findResourceDir({ cwd: root, argv0: "missing/chrona", executable: "missing/chrona", packageDir: root })).toBe(root);
      expect(resolveMigrationsDir(root)).toBe(source);
      mkdirSync(packaged, { recursive: true });
      expect(resolveMigrationsDir(root)).toBe(packaged);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("preserves no-argument resolution for a relative resource override", () => {
    process.env.CHRONA_RESOURCE_DIR = "prisma/..";
    expect(findResourceDir()).toBe("prisma/..");
  });
});

describe("chronaLocalUrl", () => {
  it.each([
    ["127.0.0.1", "127.0.0.1"], ["0.0.0.0", "localhost"], ["::", "localhost"],
    ["[::]", "localhost"], ["::1", "[::1]"], ["[::1]", "[::1]"],
  ])("formats host %s as %s", (host, urlHost) => {
    expect(chronaLocalUrl(host, 4310)).toBe(`http://${urlHost}:4310`);
  });
});

describe("startChronaServer", () => {
  it("initializes packaged runtime paths before booting with explicit bind options", async () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-start-server-"));
    const resourceDir = join(import.meta.dir, "../../..");
    const originalLog = console.log;
    const output: string[] = [];
    let booted = false;

    process.env.CHRONA_DATA_DIR = join(directory, "data");
    process.env.CHRONA_CONFIG_DIR = join(directory, "config");
    process.env.CHRONA_RESOURCE_DIR = resourceDir;
    process.env.CHRONA_NO_OPEN = "1";
    delete process.env.CHRONA_MIGRATIONS_DIR;
    delete process.env.DATABASE_URL;
    delete process.env.HOST;
    delete process.env.PORT;
    console.log = (...values: unknown[]) => output.push(values.join(" "));

    try {
      await startChronaServer(async () => {
        booted = true;
        expect(process.env.HOST).toBe("0.0.0.0");
        expect(process.env.PORT).toBe("4310");
        expect(process.env.DATABASE_URL).toBe(`file:${join(getChronaDataDir(), "chrona.db")}`);
        expect(process.env.CHRONA_MIGRATIONS_DIR).toBe(join(resourceDir, "packages/db/prisma/migrations"));
      }, { host: "0.0.0.0", port: "4310", open: false });

      expect(booted).toBe(true);
      // Packaged launch delegates the sole lock/migration ownership to prepareChronaRuntime.
      expect(existsSync(join(getChronaDataDir(), "chrona.db"))).toBe(false);
      expect(output).toContain("🚀 Starting Chrona on http://localhost:4310");
      expect(output).toContain("⚡ Chrona — personal steward");
      if (process.platform !== "win32") {
        expect(statSync(getChronaDataDir()).mode & 0o777).toBe(0o700);
        expect(statSync(join(process.env.CHRONA_CONFIG_DIR!, ".env")).mode & 0o777).toBe(0o600);
      }
    } finally {
      console.log = originalLog;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function occupyLoopbackPort() {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("port fixture") });
}

async function waitForReadiness(cli: ReturnType<typeof spawnCli>, address: string) {
  const deadline = performance.now() + 8_000;
  let failure: unknown;
  while (performance.now() < deadline && cli.child.exitCode === null) {
    const ready = await fetch(`${address}/ready`, { signal: AbortSignal.timeout(250) }).catch((error: unknown) => {
      failure = error;
      return null;
    });
    if (ready?.ok) {
      expect(await ready.json()).toEqual({ status: "ready" });
      return;
    }
    if (ready) failure = `${ready.status} ${await ready.text()}`;
    await Bun.sleep(50);
  }
  cli.child.kill("SIGKILL");
  const { code, stdout, stderr } = await cli.result;
  throw new Error(`Chrona did not become ready (exit ${code}):\n${stdout}\n${stderr}`, { cause: failure });
}

async function expectCleanShutdown(cli: ReturnType<typeof spawnCli>, signal: "SIGTERM" | "SIGINT", databaseUrl: string) {
  cli.child.kill(signal);
  const { code, stdout, stderr } = await cli.result;
  expect(code, `${stdout}\n${stderr}`).toBe(0);
  expect(stdout.split("\n").filter(line => line.includes('"event":"shutdown complete"'))).toEqual([
    expect.stringContaining(`"signal":"${signal}"`),
  ]);
  expect(inspectSqliteRuntimeLock(databaseUrl).state).toBe("missing");
}

describe("CLI runtime startup", () => {
  it.skipIf(process.platform === "win32")("starts an empty kernel, rejects a second process and restarts after both shutdown signals", async () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-runtime-"));
    const env = cliTestEnv(root);
    const databasePath = join(root, "storage", "chrona.db");
    const databaseUrl = `file:${databasePath}`;
    const reservation = occupyLoopbackPort();
    const port = reservation.port!;
    const address = `http://127.0.0.1:${port}`;
    reservation.stop(true);
    const filePort = port === 65535 ? port - 1 : port + 1;
    const writeConfig = (url: string) => writeFileSync(env.CHRONA_CONFIG_FILE!, JSON.stringify({
      server: { host: "0.0.0.0", port: filePort }, database: { url, migrationsDir: cliMigrationsDir },
    }));
    const runEnv = { ...env, HOST: "127.0.0.1", PORT: String(port) };
    const children: ReturnType<typeof spawnCli>[] = [];
    try {
      writeConfig(databaseUrl);
      const first = spawnCli(root, runEnv, "run.ts");
      children.push(first);
      await waitForReadiness(first, address);
      const health = await fetch(`${address}/health`, { signal: AbortSignal.timeout(2_000) });
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ status: "ok", server: "chrona-hono", provider: { available: false } });
      const home = await fetch(address, { signal: AbortSignal.timeout(2_000) });
      expect(home.status).toBe(404);
      expect(await home.json()).toEqual({ error: "Not found" });
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: first.child.pid });

      const contender = await spawnCli(root, runEnv, "run.ts").result;
      expect(contender.code).toBe(1);
      expect(contender.stderr).toContain("database is already in use by another running process");
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: first.child.pid });
      await waitForReadiness(first, address);
      await expectCleanShutdown(first, "SIGTERM", databaseUrl);

      {
        using db = new Database(databasePath, { readwrite: true });
        expect(db.query("SELECT id, name FROM Workspace").all()).toEqual([{ id: "ws_default", name: "Personal" }]);
        expect(db.query("SELECT name FROM Module").all()).toEqual([]);
        db.run("UPDATE Workspace SET name = 'My workspace' WHERE id = 'ws_default'");
      }

      const unusedDb = join(root, "ignored.db");
      writeConfig(`file:${unusedDb}`);
      const restart = spawnCli(root, { ...env, HOST: "0.0.0.0", PORT: "invalid", DATABASE_URL: databaseUrl },
        "bun-entry.ts", "start", "--host", "127.0.0.1", "--port", String(port), "--no-open");
      children.push(restart);
      await waitForReadiness(restart, address);
      await expectCleanShutdown(restart, "SIGINT", databaseUrl);
      const rebound = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
      rebound.stop(true);
      using db = new Database(databasePath, { readonly: true });
      expect(db.query("SELECT id, name FROM Workspace").all()).toEqual([{ id: "ws_default", name: "My workspace" }]);
      expect(existsSync(unusedDb)).toBe(false);
      expect(existsSync(join(env.CHRONA_DATA_DIR!, "chrona.db"))).toBe(false);
    } finally {
      for (const cli of children) cli.child.kill("SIGKILL");
      await Promise.all(children.map(cli => cli.result));
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    ["invalid JSON", '{"server":'],
    ["server.port", JSON.stringify({ server: { port: 65536 } })],
  ])("rejects bad configuration (%s) before touching runtime storage", async (reason, contents) => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-bad-config-"));
    const env = cliTestEnv(root);
    try {
      writeFileSync(env.CHRONA_CONFIG_FILE!, contents);
      const result = await spawnCli(root, env, "run.ts").result;
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`Invalid Chrona config ${env.CHRONA_CONFIG_FILE!}`);
      if (reason === "server.port") expect(result.stderr).toContain("server.port");
      expect(existsSync(env.CHRONA_DATA_DIR!)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it("releases the runtime lock when configured migrations cannot initialize storage", async () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-bad-migrations-"));
    const env = cliTestEnv(root);
    const migrationsDir = join(root, "empty-migrations");
    const databasePath = join(env.CHRONA_DATA_DIR!, "chrona.db");
    try {
      mkdirSync(migrationsDir);
      writeFileSync(env.CHRONA_CONFIG_FILE!, JSON.stringify({ database: { migrationsDir } }));
      const result = await spawnCli(root, env, "run.ts").result;
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`No migrations found in: ${migrationsDir}`);
      expect(existsSync(databasePath)).toBe(false);
      expect(inspectSqliteRuntimeLock(`file:${databasePath}`).state).toBe("missing");
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 15_000);

  it("reports an occupied configured port and releases ownership of the migrated database", async () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-occupied-port-"));
    const env = cliTestEnv(root);
    const server = occupyLoopbackPort();
    const databasePath = join(env.CHRONA_DATA_DIR!, "chrona.db");
    try {
      writeFileSync(env.CHRONA_CONFIG_FILE!, JSON.stringify({
        server: { port: server.port }, database: { migrationsDir: cliMigrationsDir },
      }));
      const result = await spawnCli(root, env, "run.ts").result;
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/EADDRINUSE|address already in use/i);
      expect(result.stderr).toContain(String(server.port));
      expect(inspectSqliteRuntimeLock(`file:${databasePath}`).state).toBe("missing");
      using db = new Database(databasePath, { readonly: true });
      expect(db.query("SELECT id, name FROM Workspace").all()).toEqual([{ id: "ws_default", name: "Personal" }]);
      const response = await fetch(server.url, { signal: AbortSignal.timeout(2_000) });
      expect(await response.text()).toBe("port fixture");
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  for (const source of ["env", "config"] as const) it.skipIf(process.platform === "win32")(`[CLI-029] packaged start with no bind flags honors ${source} bind settings and the configured database URL`, async () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-packaged-bind-"));
    const env = cliTestEnv(root);
    const reservation = occupyLoopbackPort();
    const port = reservation.port!;
    reservation.stop(true);
    const databaseUrl = `file:${join(root, "storage", "selected.db")}`;
    const config = { server: { host: "localhost", port }, database: { url: databaseUrl, migrationsDir: cliMigrationsDir } };
    if (source === "env") {
      env.HOST = "localhost";
      env.PORT = String(port);
      env.DATABASE_URL = databaseUrl;
      config.server.host = "127.0.0.1";
      config.server.port = port === 65535 ? port - 1 : port + 1;
      config.database.url = `file:${join(root, "ignored.db")}`;
    }
    writeFileSync(env.CHRONA_CONFIG_FILE!, JSON.stringify(config));
    const cli = spawnCli(root, env, "bun-entry.ts", "start", "--no-open");
    try {
      await waitForReadiness(cli, `http://localhost:${port}`);
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: cli.child.pid });
      await expectCleanShutdown(cli, "SIGTERM", databaseUrl);
      expect((await cli.result).stdout).toContain(`🚀 Starting Chrona on http://localhost:${port}`);
      expect(existsSync(join(root, "storage", "selected.db"))).toBe(true);
      expect(existsSync(join(root, "ignored.db"))).toBe(false);
      expect(existsSync(join(env.CHRONA_DATA_DIR!, "chrona.db"))).toBe(false);
    } finally {
      cli.child.kill("SIGKILL");
      await cli.result;
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
