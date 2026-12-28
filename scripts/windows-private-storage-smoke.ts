#!/usr/bin/env bun

import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { releasePaths, releaseSmokeEnvironment } from "./build/release-smoke";
import { sqliteRuntimeLockPath } from "../packages/db/src/sqlite-runtime-lock";

if (process.platform !== "win32") {
  console.log("Windows private-storage smoke skipped outside Windows.");
  process.exit(0);
}

const ROOT = resolve(import.meta.dirname, "..");
const { binaryPath: binary, releaseDir } = releasePaths("windows-x64");
const root = mkdtempSync(join(tmpdir(), "chrona-windows-acl-"));
const data = join(root, "data");
const config = join(root, "config");
const appdata = join(root, "appdata");
const databaseUrl = `file:${join(data, "chrona.db")}`;
const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
const port = server.port;
server.stop(true);
const env = { ...releaseSmokeEnvironment(data, config), APPDATA: appdata, CHRONA_RESOURCE_DIR: join(releaseDir, "resources") };

async function waitForHealth(runtime: Bun.Subprocess) {
  const deadline = Date.now() + 25_000;
  let reason = "unreachable";
  while (Date.now() < deadline) {
    if (runtime.exitCode !== null) throw new Error(`Windows packaged Chrona exited early: ${runtime.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
      reason = response.statusText;
    } catch (error) { reason = String(error); }
    await Bun.sleep(200);
  }
  throw new Error("Windows packaged Chrona did not become healthy: " + reason);
}

try {
  mkdirSync(appdata, { recursive: true });
  const runtime = Bun.spawn([binary, "start", "--host", "127.0.0.1", "--port", String(port), "--no-open"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  try {
    await waitForHealth(runtime);
  } finally {
    if (runtime.exitCode === null) runtime.kill();
    await runtime.exited;
  }
  // Windows termination does not run the child exit hook. The smoke harness
  // observed that exact process exit, so it can safely remove only its lock.
  rmSync(sqliteRuntimeLockPath(databaseUrl), { force: true });
  const doctor = Bun.spawn([binary, "doctor"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
  const code = await doctor.exited;
  const output = `${await new Response(doctor.stdout).text()}\n${await new Response(doctor.stderr).text()}`;
  if (code !== 0 || output.includes("[error] dataDirectoryPermissions") || output.includes("[error] databasePermissions") || output.includes("[error] configDirectoryPermissions")) {
    throw new Error(`Windows ACL doctor smoke failed:\n${output}`);
  }
  console.log("✓ Windows private-storage ACL smoke passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
