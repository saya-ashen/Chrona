import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { chronaDatabaseUrl } from "@chrona/runtime-config";
import { activeLock, runAdmin } from "./admin";
import { kernelLaunch, verifyKernel, type Kernel } from "./manager-kernel";
import { getChronaDataDir } from "./start-server";
import type { ManagedWeb } from "./setup-pins";

const logPath = () => join(getChronaDataDir(), "kernel.log");
const socket = () => join(getChronaDataDir(), "kernel-updates/control.sock");
const ownership = () => inspectSqliteRuntimeLock(chronaDatabaseUrl());
type KernelStatus = { status: string; pid?: number; tasks?: string[]; web?: ManagedWeb;
  modules?: { name: string; status: string; runtime: { state: string }; registration?: { state: string; reason?: string } }[] };
async function control(action: "status" | "stop" | "maintenance", includeWeb = false) {
  const result = await fetch(`http://localhost/${action}${includeWeb ? "?web" : ""}`, { method: action === "status" ? "GET" : "POST",
    unix: socket(), signal: AbortSignal.timeout(action === "maintenance" ? 35_000 : 10_000) });
  if (!result.ok) throw new Error(await result.text());
  return result.json() as Promise<KernelStatus>;
}
export async function kernelStatus() {
  const lock = ownership();
  if (lock.state !== "live") return { status: lock.state === "missing" ? "stopped" : lock.state };
  if (!existsSync(socket())) return { status: "busy", pid: lock.pid };
  return control("status");
}
export async function stopKernel(maintenance = false): Promise<boolean> {
  const lock = ownership();
  if (lock.state === "missing") return false;
  if (lock.state !== "live" || !existsSync(socket())) throw new Error("Cannot confirm kernel ownership. Check chrona doctor and the service log.");
  await control(maintenance ? "maintenance" : "stop");
  const deadline = Date.now() + 35_000;
  while (ownership().state !== "missing") {
    if (Date.now() >= deadline) throw new Error("Kernel shutdown not confirmed. Check chrona logs.");
    await Bun.sleep(100);
  }
  return true;
}

function hasDatabase() {
  const file = sqlitePathFromFileUrl(chronaDatabaseUrl());
  return file && existsSync(file);
}
export const publishedLock = () => hasDatabase() ? activeLock() : null;
export async function publishedKernel() {
  if (hasDatabase()) return await runAdmin("kernel-lock", [], { quiet: true }) as Kernel | null;
}
async function launchOptions() {
  const kernel = await publishedKernel();
  if (!kernel) return;
  await verifyKernel(kernel);
  const { command, env } = kernelLaunch(kernel);
  return { command, env: { ...process.env, ...env, CHRONA_MANAGER_KERNEL: String(kernel.artifact) } };
}
/** A direct start by the service or owner must select the published kernel even with an edited working tree. */
export async function selectManagedKernel(options: { setup?: boolean; implicitSetup?: boolean }) {
  if (options.setup || process.env.CHRONA_MANAGER_KERNEL) return;
  const selected = await launchOptions();
  if (!selected) return;
  options.implicitSetup = false;
  const { command, env } = selected;
  if (process.execPath === command[0]) { Object.assign(process.env, env); return; }
  const args = [...command, "start", "--no-open"];
  if (process.platform !== "win32" && "execve" in process && typeof process.execve === "function") process.execve(command[0]!, args, env);
  const child = Bun.spawn(args, { env, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await child.exited);
}
export async function restartAfterMaintenance(result: NonNullable<import("@chrona/kernel").StewardPorts["update"]>, previous?: string | null, jointBaseline?: string) {
  const launch = await launchOptions();
  if (!launch) throw new Error("Missing active kernel");
  const argv = [...launch.command, "start", "--no-open"];
  const env = { ...launch.env, CHRONA_UPDATE_RESULT: JSON.stringify(result),
    ...(jointBaseline ? { CHRONA_JOINT_BASELINE: jointBaseline } : {}),
    ...(previous ? { CHRONA_PREVIOUS_GENERATION: previous } : {}) };
  if (process.platform !== "win32" && "execve" in process && typeof process.execve === "function") process.execve(argv[0]!, argv, env);
  const child = Bun.spawn(argv, { env, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await child.exited);
}
export async function reportRunningKernel(confirmed?: KernelStatus) {
  const { web, ...status } = confirmed ?? await control("status", true);
  console.log(JSON.stringify(status, null, 2));
  return web;
}
function startupFailure(child: Pick<ReturnType<typeof spawn>, "signalCode" | "exitCode">) {
  return child.signalCode ?? (child.exitCode === null ? "timeout" : `exit code ${child.exitCode}`);
}

async function waitForUpdatedApps(initial: KernelStatus, targets: string[]) {
  if (!targets.length) return initial;
  const { waitForStartup } = await import("./update-runtime");
  let status = initial, first = true;
  try {
    await waitForStartup(async () => {
      if (!first) status = await control("status", true);
      first = false;
      if (status.pid !== initial.pid) throw new Error("Kernel changed during update");
      const modules = targets.map(name => {
        const row = status.modules?.find(item => item.name === name);
        if (row?.status !== "active") throw new Error(`${name}: ${row?.status ?? "missing"}`);
        return { name, runtime: row.runtime.state, registration: row.registration?.state, reason: row.registration?.reason };
      });
      return { started: true, modules };
    }, 30_000, undefined, "Application update");
    return status;
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : error}. Current selection retained. Check chrona status and chrona logs; use chrona rollback to restore the previous selection.`, { cause: error });
  }
}

export async function startKernel(targets: string[] = []) {
  const selected = await launchOptions();
  if (!selected) throw new Error("No published kernel. Run chrona apply first.");
  const { command, env } = selected;
  const log = openSync(logPath(), "a", 0o600);
  try {
    const child = spawn(command[0]!, [...command.slice(1), "start", "--no-open"], { env, detached: true, stdio: ["ignore", log, log] });
    let failure: Error | undefined;
    child.once("error", error => { failure = error; });
    child.unref();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
      if (failure) throw failure;
      const lock = ownership();
      if (lock.state === "live" && lock.pid === child.pid && existsSync(socket())) {
        const status = await control("status", true);
        if (status.pid === child.pid) return reportRunningKernel(await waitForUpdatedApps(status, targets));
      }
      await Bun.sleep(100);
    }
    if (failure) throw failure;
    throw new Error(`Kernel startup not confirmed (${startupFailure(child)}). Check ${logPath()}`);
  } finally { closeSync(log); }
}
export async function showLogs(name?: string) {
  if (name) {
    const rows = await runAdmin("modules", [], { quiet: true }) as { name: string; runs: unknown[]; health: unknown }[];
    const row = rows.find(item => item.name === name);
    if (!row) throw new Error(`Unknown application: ${name}`);
    console.log(JSON.stringify({ name, runs: row.runs, health: row.health }, null, 2));
    return;
  }
  const log = Bun.file(logPath());
  if (!await log.exists()) throw new Error("No Manager log. For a user service use chrona service logs.");
  console.log((await log.slice(Math.max(0, log.size - 64 * 1024)).text()).trimEnd());
}
