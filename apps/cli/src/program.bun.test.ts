import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createProgram, type StartCommandOptions } from "./program";
import { cliTestEnv } from "./cli-process.fixture";

test("Chrona retains its local commands and explicit start options", async () => {
  const starts: StartCommandOptions[] = [];
  const program = createProgram({ startServer: async options => { starts.push(options); } });
  expect(program.commands.map(command => command.name())).toEqual(["start", "inspect", "source", "apply", "install", "update", "kernel", "status", "logs", "stop", "restart",
    "setup", "service", "backup", "restore", "doctor", "config", "init", "remove", "enable", "disable", "rollback", "package", "admin", "generation"]);
  await program.parseAsync(["start", "--host", "0.0.0.0", "--port", "4310", "--no-open"], { from: "user" });
  expect(starts).toEqual([{ host: "0.0.0.0", port: "4310", open: false }]);
});

test("start parser enables browser opening by default", async () => {
  const starts: StartCommandOptions[] = [];
  const program = createProgram({ startServer: async options => { starts.push(options); } });
  await program.parseAsync(["start"], { from: "user" });
  expect(starts).toEqual([expect.objectContaining({ open: true })]);
});

test.each([
  ["--port", "commander.optionMissingArgument"],
  ["--unknown", "commander.unknownOption"],
])("start parser rejects %s before invoking startup", async (option, code) => {
  const starts: StartCommandOptions[] = [];
  const program = createProgram({ startServer: async options => { starts.push(options); } });
  const start = program.commands.find(command => command.name() === "start")!;
  start.exitOverride().configureOutput({ writeErr: () => undefined });
  await expect(program.parseAsync(["start", option], { from: "user" })).rejects.toMatchObject({ code, exitCode: 1 });
  expect(starts).toEqual([]);
});

test.each(["start", "setup"])("[CLI-003] unpackaged %s exits with packaged-binary guidance", async command => {
  const root = mkdtempSync(join(tmpdir(), "chrona-cli-unpackaged-"));
  const env = cliTestEnv(root);
  try {
    const result = spawnSync(process.execPath, ["--no-env-file", resolve(import.meta.dir, "index.ts"), command], {
      cwd: root, env, encoding: "utf8", timeout: 10_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`chrona ${command} is only available in packaged Chrona binaries.`);
    expect(existsSync(env.CHRONA_CONFIG_DIR!)).toBe(false);
    expect(existsSync(env.CHRONA_DATA_DIR!)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("[CLI-009] Setup passes deployment options to one server startup", async () => {
  const calls: StartCommandOptions[] = [];
  const program = createProgram({ startServer: async options => { calls.push(options); } });
  await program.parseAsync(["setup", "--yes", "--no-open", "--host", "0.0.0.0", "--port", "4310", "--public-url", "https://chrona.example", "--service"], { from: "user" });
  expect(calls).toEqual([{ yes: true, open: false, host: "0.0.0.0", port: "4310", publicUrl: "https://chrona.example", service: true, setup: true }]);
});

test("[CLI-033] service dry run prints user service configuration without initializing Chrona", () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-cli-service-"));
  const env: NodeJS.ProcessEnv = { ...cliTestEnv(root), API_KEY: "test-owner-sentinel" };
  try {
    const result = spawnSync(process.execPath, [resolve(import.meta.dir, "bun-entry.ts"), "service", "install", "--dry-run", "--data-dir", root],
      { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain(env.API_KEY!);
    expect(existsSync(env.CHRONA_CONFIG_DIR!)).toBe(false);
    if (process.platform === "linux") {
      expect(result.stdout).toContain('"start" "--no-open"');
      expect(result.stdout).toContain("TimeoutStopSec=35");
      expect(result.stdout).toContain("KillSignal=SIGTERM");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const entry of ["index.ts", "bun-entry.ts"]) {
  test(`${entry} help and removed commands never initialize private server state or execute a child`, () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-cli-help-"));
    const config = join(root, "config"), data = join(root, "data"), marker = join(root, "child-ran");
    const env = { ...process.env, DATABASE_URL: "invalid:test-must-not-load", CHRONA_CONFIG_DIR: config, CHRONA_DATA_DIR: data, API_KEY: "test-owner-sentinel" };
    const run = (...args: string[]) => spawnSync(process.execPath, [resolve(import.meta.dir, entry), ...args], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
    try {
      const help = run("--help");
      expect(help.status, help.stderr).toBe(0);
      expect(help.stdout).toContain("start"); expect(help.stdout).toContain("admin");
      expect(help.stdout).not.toMatch(/executor|owner.?key|device/i);
      const legacy = run("executor", "run");
      expect(legacy.status).not.toBe(0); expect(legacy.stderr).toContain("unknown command");
      const dispatch = run("__executor-process", "[]", marker, process.execPath, "-e", `Bun.write(${JSON.stringify(marker)}, "ran")`);
      expect(dispatch.status).not.toBe(0); expect(dispatch.stderr).toContain("unknown command");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(config)).toBe(false); expect(existsSync(data)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
