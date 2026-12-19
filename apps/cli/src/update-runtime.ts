import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { backupSqliteDatabase, restoreSqliteDatabase } from "@chrona/db/sqlite-backup";
import { resumeSqliteRuntimeLock, type SqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { kernelUpdateInput, updatePreferences, type UpdateRequest, type UpdateStatus } from "@chrona/contracts/steward";
import { migrationCheck, summarizeDataState, assertKernelCompatibility } from "../../../scripts/deployment-controls";
import { verifyReleaseIdentity } from "../../../scripts/build/release-identity";
import { createKernelUpdater, readRecord, saveRecord } from "./kernel-update";
import { buildIdentity } from "./update-source";
import { getChronaDataDir, type ChronaStartOptions } from "./start-server";
import type { prepareChronaRuntime } from "./runtime";

type Runtime = Awaited<ReturnType<typeof prepareChronaRuntime>>;
const exec = (process as NodeJS.Process & { execve?: (path: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
const active = dirname(process.execPath);
const installed = () => "isStandaloneExecutable" in Bun && Bun.isStandaloneExecutable === true && existsSync(join(active, "release-identity.json"));
const managed = () => installed() && !!exec && process.platform !== "win32" && !active.startsWith("/nix/store/") && process.env.CHRONA_UPDATE_MANAGED !== "external";
const location = () => resolve(getChronaDataDir(), "kernel-updates");
const resultPath = () => join(location(), "result.json");
const trialPath = () => join(location(), "trial.json");
export function inheritedLock(url: string) {
  const stamp = process.env.CHRONA_TRIAL_LOCK;
  delete process.env.CHRONA_TRIAL_LOCK;
  return stamp ? resumeSqliteRuntimeLock(url, stamp) : undefined;
}
function launch(dir: string, held?: SqliteRuntimeLock): never {
  const binary = join(dir, "chrona"), resources = join(dir, "resources");
  const env = { ...process.env, ...(held && { CHRONA_TRIAL_LOCK: held.createdAt }),
    CHRONA_RESOURCE_DIR: resources, CHRONA_MIGRATIONS_DIR: join(resources, "prisma/migrations") };
  exec!(binary, [binary, "start", "--no-open"], env);
  throw new Error("Cannot execute selected kernel");
}
export function idleDatabase(url: string, release?: string, stopped = false) {
  const path = sqlitePathFromFileUrl(url);
  if (!path || path === ":memory:") throw new Error("Updates require persistent SQLite storage");
  const db = new Database(path, { readonly: true });
  try {
    const uptime = process.platform === "linux" ? /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1] : null;
    const state = summarizeDataState(db, uptime ? Number(uptime) : null, stopped ? "stopped" : "online");
    if (state.unknownStops) throw new Error("Resolve unconfirmed process stops before updating");
    if (release) assertKernelCompatibility(db, release);
    if (release && migrationCheck(db, release).status !== "ok") throw new Error("Incompatible migration history");
    return state.unsettledRuns + state.unsettledCalls + state.unsettledInvocations + state.unsettledCommands + state.pendingCallbacks === 0;
  } finally { db.close(); }
}
async function verify(dir: string, digest: string) {
  await verifyReleaseIdentity(dir);
  if ((await buildIdentity(dir)).digest !== digest) throw new Error("Staged kernel changed");
}
function recordFailure(release: string, failedDigest: string, error: string) {
  const last = readRecord(resultPath());
  saveRecord(resultPath(), { ...(last?.release === release && last), release, failedDigest, error });
}
function stagedDirectory(path: string) {
  return dirname(path) === location() && /^stage-[a-z0-9]+$/i.test(basename(path));
}
function retireOldRelease(last: { release: string; previous?: string; backup?: string } | undefined, previous: string) {
  if (!last || last.release !== previous) return;
  const old = last.previous && dirname(last.previous);
  try {
    if (old && stagedDirectory(old) && old !== dirname(active) && old !== dirname(previous)) {
      rmSync(old, { recursive: true, force: true });
    }
    if (last.backup && last.backup === join(dirname(previous), "backup.db") && stagedDirectory(dirname(previous))) {
      rmSync(last.backup, { force: true });
      rmSync(last.backup + ".tar", { force: true });
    }
  } catch (error) { console.error("Unable to retire old kernel files", error); }
}
function rollback(url: string, held: SqliteRuntimeLock, trial: { previous: string; backup: string; digest: string }) {
  restoreSqliteDatabase(url, trial.backup, { dataDir: getChronaDataDir(), force: true }, held);
  recordFailure(trial.previous, trial.digest, "Startup failed. Previous kernel restored.");
  rmSync(trialPath());
  launch(trial.previous, held);
}
/** Called before migrations. A successful trial commits only after binding HTTP, before serving traffic. */
export async function selectKernel(url: string, held?: SqliteRuntimeLock) {
  if (!managed()) return;
  const trial = readRecord(trialPath());
  if (trial) {
    if (!held || trial.release !== active || trial.pid !== process.pid) throw new Error("Interrupted kernel switch. Inspect trial.json and the backup before recovery.");
    try { await verify(active, trial.digest); }
    catch (error) {
      console.error("Candidate verification failed", error);
      rollback(url, held, trial);
    }
    return {
      commit() {
        const prior = readRecord(resultPath());
        saveRecord(resultPath(), { release: active, digest: trial.digest, previous: trial.previous, backup: trial.backup });
        rmSync(trialPath());
        retireOldRelease(prior, trial.previous);
      },
      rollback: () => rollback(url, held, trial),
    };
  }
  const last = readRecord(resultPath());
  if (last?.release && last.release !== active) {
    if (last.digest) await verify(last.release, last.digest);
    launch(last.release, held);
  }
}
function stopFailed(digest: string, error: unknown): never {
  console.error("Cannot confirm kernel shutdown", error);
  recordFailure(active, digest, "Shutdown unconfirmed. Inspect the service log before retrying.");
  process.exit(1);
}
async function switchRelease(runtime: Runtime, http: { stop(): Promise<void>; idle(): boolean }, url: string,
  release: string, status: UpdateStatus): Promise<false> {
  const digest = status.candidate!.digest;
  await verify(release, digest);
  if (!idleDatabase(url, release) || !http.idle() || !runtime.steward.tryQuiesce()) return false;
  const deadline = setTimeout(() => stopFailed(digest, "Shutdown timed out"), 30_000);
  try {
    await http.stop();
    await runtime.stop(true);
  } catch (error) { stopFailed(digest, error); }
  finally { clearTimeout(deadline); }
  try {
    if (!idleDatabase(url, release, true)) throw new Error("New work arrived during shutdown");
    const backup = join(dirname(release), "backup.db");
    backupSqliteDatabase(url, backup, getChronaDataDir(), runtime.databaseLock);
    saveRecord(trialPath(), { pid: process.pid, release, digest, backup, previous: active });
    launch(release, runtime.databaseLock);
  } catch (error) {
    console.error("Kernel switch failed", error);
    rmSync(trialPath(), { force: true });
    recordFailure(active, digest, "Kernel switch failed before launch");
    launch(active, runtime.databaseLock);
  }
}
function parseCommand(raw: unknown): UpdateRequest {
  if (raw && typeof raw === "object" && "action" in raw && raw.action === "configure" && "preferences" in raw) {
    return { action: "configure", preferences: updatePreferences.parse(raw.preferences) };
  }
  return kernelUpdateInput.parse(raw);
}
export async function attachUpdater(runtime: Runtime, url: string, stopHttp: () => Promise<void>, httpIdle: () => boolean) {
  const dir = location();
  const update = (release: string, state: UpdateStatus) => switchRelease(runtime, { stop: stopHttp, idle: httpIdle }, url, release, state);
  const updater = await createKernelUpdater(dir, active, managed() ? update : undefined);
  runtime.steward.ports.kernelUpdate = updater.request;
  if (!managed()) return () => updater.stop();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const socket = join(dir, "control.sock");
  rmSync(socket, { force: true });
  const server = Bun.serve({ unix: socket, maxRequestBodySize: 4096, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    try { return Response.json(await updater.request(parseCommand(await request.json()))); }
    catch (error) { return new Response(String(error), { status: 400 }); }
  } });
  const timer = setInterval(() => void updater.tick(() => !httpIdle() ? "http" : !runtime.steward.idle() ? "tasks" : idleDatabase(url) || "database"), 3000);
  return () => { clearInterval(timer); updater.stop(); server.stop(true); };
}
export async function updateCommand(options: ChronaStartOptions & { source?: string; apply?: string; cancel?: boolean; status?: boolean }) {
  const socket = join(resolve(options.dataDir ?? getChronaDataDir()), "kernel-updates/control.sock");
  async function call(command: UpdateRequest): Promise<UpdateStatus> {
    const response = await fetch("http://localhost/", { unix: socket, method: "POST", body: JSON.stringify(command) });
    if (!response.ok) throw new Error(await response.text());
    return response.json() as Promise<UpdateStatus>;
  }
  if (options.source) await call({ action: "configure", preferences: { source: options.source, autoCheck: true, autoDownload: false, autoInstall: false } });
  let result = await call(options.apply ? { action: "apply", digest: options.apply } : { action: options.cancel ? "cancel" : options.status ? "status" : "check" });
  while (result.phase === "checking") { await Bun.sleep(150); result = await call({ action: "status" }); }
  console.log(JSON.stringify(result, null, 2));
  if (result.phase === "failed") process.exitCode = 1;
}
