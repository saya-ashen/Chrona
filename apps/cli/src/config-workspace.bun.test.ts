import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliTestEnv, managerDiagnostics, spawnCli } from "./cli-process.fixture";
import { moduleSource } from "@chrona/runtime-config/declarations";

async function runtimePackage(root: string, appVersion: string) {
  await mkdir(root, { recursive: true });
  const manifest = { manifestVersion: 1, version: appVersion, name: "sample", entry: "index.ts", keepAlive: true,
    settingsSchema: { thinking: { title: "Reasoning", scope: "module", description: "Reasoning", apply: "reload", schema: { type: "string", default: "", enum: ["", "low", "high"] } } } };
  await writeFile(join(root, "module.json"), JSON.stringify(manifest));
  await writeFile(join(root, "index.ts"), 'import { on } from "chrona"; on("tool", async () => ({}));');
  await writeFile(join(root, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
    build: { commands: [], toolchain: "fixture", target: `${process.platform}-${process.arch}` } }));
}

test("[CLI-069] [KERNEL-246] live configuration, Git restore, frozen settings and lock after rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-apply-"));
  const config = join(root, "custom"), dir = join(root, "sample"), env = cliTestEnv(root);
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  env.PORT = String(reservation.port);
  await reservation.stop(true);
  const command = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", ...args).result;
  async function run(...args: string[]) {
    const result = await command(...args);
    expect(result.code, await managerDiagnostics(root, result)).toBe(0);
    return result.stdout;
  }
  delete env.CHRONA_CONFIG_DIR;
  const file = join(config, "modules/sample.ts"), lockPath = join(config, "chrona.lock");
  const source = (thinking: string) => moduleSource({ source: { package: "../sample" }, enabled: true, thinking });
  const show = async () => JSON.parse(await run("config", "show"));
  const status = async () => JSON.parse(await run("status"));
  try {
    await run("init", config, "--minimal");
    await writeFile(file, source("low"));
    await runtimePackage(dir, "1.0.0");
    await run("apply", config, "--yes");
    const first = await status(), lock = await readFile(lockPath, "utf8");
    expect(await run("config", "types", config)).toContain('thinking?: "" | "low" | "high"');
    const original = JSON.parse(await run("config", "history"))[0].commit;
    await rename(dir, dir + ".offline");
    await writeFile(file, source("invalid"));
    expect((await command("apply")).code).not.toBe(0);
    expect((await show()).effective.modules.sample.settings.thinking).toBe("low");
    await writeFile(file, source("high"));
    const plan = JSON.parse(await run("config", "plan"));
    await run("config", "switch", "--plan", plan.planId);
    expect((await show()).effective.modules.sample.settings.thinking).toBe("high");
    await run("config", "commit", "higher");
    const unconfirmed = await command("config", "restore", original);
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain("--yes");
    expect(unconfirmed.stdout).toContain("thinking");
    expect(await readFile(file, "utf8")).toBe(source("high"));
    expect((await show()).effective.modules.sample.settings.thinking).toBe("high");
    await run("config", "restore", original, "--yes");
    expect(await readFile(file, "utf8")).toBe(source("low"));
    await writeFile(file, moduleSource({ source: { package: "../sample" }, enabled: false, thinking: "low" }));
    await run("apply", "--yes");
    expect((await show()).effective.modules.sample.enabled).toBe(false);
    await writeFile(file, source("high"));
    await run("apply", "--yes");
    expect((await status()).pid).toBe(first.pid);
    expect(await readFile(lockPath, "utf8")).toBe(lock);
    expect(JSON.parse(await run("config", "publications"))).toHaveLength(1);
    await runtimePackage(dir, "1.1.0");
    await writeFile(file, source("low"));
    await run("update", "sample", "--yes");
    expect((await status()).modules[0].version).toBe("1.1.0");
    const middleLock = await readFile(lockPath, "utf8");
    await runtimePackage(dir, "1.2.0");
    await writeFile(file, source("high"));
    await run("update", "sample", "--yes");
    const latest = JSON.parse(await run("config", "publications"))[0].operationId;
    const latestLock = await readFile(lockPath, "utf8");
    const refused = await command("rollback");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--yes");
    expect(await readFile(lockPath, "utf8")).toBe(latestLock);
    await run("rollback", "--yes");
    expect((await status()).modules[0].version).toBe("1.1.0");
    expect(await readFile(lockPath, "utf8")).toBe(middleLock);
    expect(await readFile(file, "utf8")).toBe(source("low"));
    await run("rollback", "--yes");
    expect((await status()).modules[0].version).toBe("1.0.0");
    expect(await readFile(lockPath, "utf8")).toBe(lock);
    expect(await readFile(file, "utf8")).toBe(source("high"));
    expect((await show()).effective.modules.sample.settings.thinking).toBe("high");
    const oldest = await status();
    const exhausted = await command("rollback");
    expect(exhausted.code).not.toBe(0);
    expect(exhausted.stderr).toContain("No matching previous publication");
    expect((await status()).pid).toBe(oldest.pid);
    expect(await readFile(lockPath, "utf8")).toBe(lock);
    await run("rollback", latest, "--yes");
    expect((await status()).modules[0].version).toBe("1.2.0");
    expect(await readFile(lockPath, "utf8")).toBe(latestLock);
    await run("rollback", "--yes");
    expect(await readFile(lockPath, "utf8")).toBe(middleLock);
    await run("stop");
    const offline = await command("config", "restore", original);
    expect(offline.code).toBe(1);
    expect(offline.stderr).toContain("--yes");
    expect(await readFile(lockPath, "utf8")).toBe(middleLock);
  } finally {
    await command("stop");
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
