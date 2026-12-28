import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { moduleManifestSchema, secretNames } from "@chrona/contracts/steward";
import { createSecrets, installedGeneration, moduleSupervisor, restartImpact, withRestart } from "@chrona/kernel";
import { version } from "../package.json";
import { migrationCheck, summarizeDataState, assertKernelCompatibility } from "../../../scripts/deployment-controls";
import { getChronaDataDir } from "./start-server";
import { prepareManagedWeb } from "./setup";
import type { prepareChronaRuntime } from "./runtime";

type Runtime = Awaited<ReturnType<typeof prepareChronaRuntime>>;
const location = () => resolve(getChronaDataDir(), "kernel-updates");
function checkUpdateTarget(db: Database, release: string, joint: boolean) {
  // The target checks the reviewed combination, not old applications against a new kernel.
  if (joint && db.query("SELECT 1 FROM Module WHERE workspaceId != 'ws_default' AND status='active'").get()) {
    throw new Error("Joint update requires review of all active workspaces");
  }
  if (!joint) assertKernelCompatibility(db, release);
  if (migrationCheck(db, release, joint).status !== "ok") throw new Error("Incompatible migration history");
}
export function idleDatabase(url: string, release?: string, stopped = false, joint = false) {
  const path = sqlitePathFromFileUrl(url);
  if (!path || path === ":memory:") throw new Error("Updates require persistent SQLite storage");
  const db = new Database(path, { readonly: true });
  try {
    const uptime = process.platform === "linux" ? /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1] : null;
    const state = summarizeDataState(db, uptime ? Number(uptime) : null, stopped ? "stopped" : "online");
    if (state.unknownStops) throw new Error("Resolve unconfirmed process stops before updating");
    if (release) checkUpdateTarget(db, release, joint);
    return state.unsettledRuns + state.unsettledCalls + state.unsettledInvocations + state.unsettledCommands + state.pendingCallbacks === 0;
  } finally { db.close(); }
}
async function applyLocalConfiguration(runtime: Runtime, input: { expected?: string; commit?: string; revision?: string }) {
  const { ports } = runtime.steward;
  const { callSync } = await import("@chrona/kernel");
  const owner = { workspaceId: "ws_default", caller: { kind: "owner" as const, via: null }, chain: [], path: [] };
  const invoke = async (name: string, args: object) => (await callSync(ports, owner, "config." + name, args)).output;
  if (input.commit && input.revision) return Response.json(await invoke("rollback", { commit: input.commit, revision: input.revision }));
  const { revision, baseline } = await invoke("read", {}) as { revision: string; baseline: string };
  const { plan } = await invoke("preview", { revision, baseline }) as {
    plan: { planId: string; restart: { modules: string[]; tasks: string[] }; maintenance: boolean; changes: { before?: string; after?: string }[] };
  };
  if (plan.maintenance || plan.changes.some(item => item.before !== item.after)) {
    return new Response("Software changes require chrona apply", { status: 409 });
  }
  if (!input.expected && plan.restart.modules.length) return Response.json({ planId: plan.planId, restart: plan.restart }, { status: 428 });
  return Response.json(await invoke("apply", { revision, baseline, planId: input.expected ?? plan.planId }));
}
async function kernelStatus(runtime: Runtime) {
  const { service, ports } = runtime.steward;
  const available = new Set((await createSecrets(ports.dataDir).list()).map(item => item.name));
  const rows = await service.forWorkspace("ws_default").modules.list();
  const modules = await Promise.all(rows.filter(row => row.activeHash).map(async row => {
    const where = { moduleId_hash: { moduleId: row.id, hash: row.activeHash! } };
    const selected = await ports.db.moduleVersion.findUniqueOrThrow({ where, select: { manifest: true } });
    const manifest = moduleManifestSchema.parse(selected.manifest);
    const { runtime, registration, activation, incident } = row.health;
    return { name: row.name, version: manifest.version, status: row.status, runtime, registration, activation, incident,
      missingCredentials: secretNames(manifest).filter(name => !available.has(name)) };
  }));
  return { status: "running", pid: process.pid, version, modules, update: ports.update, tasks: (await restartImpact(ports, "ws_default", null)).tasks };
}
type StartupModule = { name: string; runtime: string; registration?: string; reason?: string };
type StartupProbe = { started: boolean; modules: StartupModule[] };

function startupLevel(runtime: string, registration: string | undefined, connected: boolean, ready: boolean) {
  if (ready) return 4;
  if (registration === "running" || registration === "retrying") return 3;
  if (connected) return 2;
  return runtime === "starting" ? 1 : 0;
}
function startupState({ name, runtime, registration, reason }: StartupModule, started: boolean) {
  const connected = runtime === "idle" || runtime === "running";
  const detail = `${name} (runtime=${runtime}${registration ? ", registration=" + registration : ""}${reason ? ", reason=" + reason : ""})`;
  // Before initial reconciliation, a keep-alive module may simply not have had its turn yet.
  const failed = registration === "failed" || ["backoff", "unknown"].includes(runtime) || started && runtime === "unavailable";
  const ready = connected && (!registration || registration === "ready");
  const level = startupLevel(runtime, registration, connected, ready);
  return { connected, detail, failed, ready, level };
}

export async function waitForStartup(probe: () => Promise<StartupProbe>, windowMs: number,
  clock = { now: () => performance.now(), sleep: (ms: number) => Bun.sleep(ms) }, label = "Joint startup") {
  const start = clock.now(), hardLimit = 3 * windowMs;
  let deadline = windowMs, stage = "supervisor", blockers = "";
  const elapsed = () => clock.now() - start;
  const diagnostic = (event: string, detail: string, cause?: unknown) =>
    new Error(`${label} ${event} after ${Math.floor(elapsed())}ms (${stage}): ${detail}`, { cause });
  const timeout = () => diagnostic("timeout", blockers || "startup probe not confirmed");
  const progress = new Map<string, number>();
  function checkModules({ started, modules }: StartupProbe) {
    const waiting = [];
    for (const module of modules) {
      const { name, registration } = module;
      const { connected, detail, failed, ready, level } = startupState(module, started);
      if (failed) {
        stage = registration === "failed" ? "registration" : "runtime";
        throw diagnostic("failed", detail);
      }
      // Only a new high-water mark counts. Repeated retries and reconnects buy no extra time.
      const prior = progress.get(name);
      if (prior === undefined || level > prior) {
        if (prior !== undefined && registration !== "retrying") deadline = Math.min(hardLimit, elapsed() + windowMs);
        progress.set(name, level);
      }
      if (!ready) waiting.push({ connected, detail });
    }
    return waiting;
  }
  for (;;) {
    if (elapsed() >= deadline) throw timeout();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sample = probe().catch(error => { throw diagnostic("failed", String(error), error); });
    const { started, modules } = await Promise.race([sample, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout()), Math.ceil(deadline - elapsed()));
    })]).finally(() => clearTimeout(timer));
    if (elapsed() >= deadline) throw timeout();
    const waiting = checkModules({ started, modules });
    if (started && !waiting.length) return;
    stage = !started ? "supervisor" : waiting.some(item => !item.connected) ? "runtime" : "registration";
    blockers = waiting.map(item => item.detail).join(", ");
    await clock.sleep(Math.min(150, deadline - elapsed()));
  }
}

export async function verifyJointStartup(runtime: Runtime, expected: string, timeout = 30_000) {
  const { ports } = runtime.steward, supervisor = moduleSupervisor(ports);
  let started = false, failure: Error | undefined;
  let members: { moduleId: string; name: string; hash: string; keepAlive: boolean; register?: boolean }[] | undefined;
  // Keep-alive processes start serially, followed by asynchronous registration in module order.
  void supervisor.start().then(() => { started = true; }, error => { failure = new Error("Supervisor startup failed: " + String(error)); });
  await waitForStartup(async () => {
    const state = await installedGeneration(ports.db, "ws_default");
    if (state.baseline !== expected) throw new Error("Joint publication changed during startup");
    if (failure) throw failure;
    members ??= await Promise.all(state.modules.filter(row => row.status === "active").map(async row => {
      const hash = row.activeHash!, moduleId = row.id;
      const version = await ports.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId, hash } }, select: { manifest: true } });
      const { keepAlive, register } = moduleManifestSchema.parse(version.manifest);
      return { moduleId, name: row.name, hash, keepAlive, register };
    }));
    const modules = members.map(({ moduleId, name, hash, keepAlive, register }) => {
      const runtime = supervisor.status(moduleId, hash, keepAlive);
      const registration: { state: string; reason?: string } | undefined = register ? supervisor.registration(moduleId, hash) : undefined;
      return { name, runtime: runtime.state, registration: registration?.state,
        reason: registration?.reason ?? (runtime.state === "unknown" ? runtime.error : undefined) };
    });
    return { started, modules };
  }, timeout);
}
export async function attachControl(runtime: Runtime, localUrl: string, shutdown: () => Promise<void>) {
  const dir = location();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const socket = join(dir, "control.sock");
  rmSync(socket, { force: true });
  let web = await prepareManagedWeb(runtime, localUrl);
  async function configure(request: Request) {
    const response = await applyLocalConfiguration(runtime, await request.json());
    if (response.ok) {
      web = await prepareManagedWeb(runtime, localUrl);
    }
    return response;
  }
  const server = Bun.serve({ unix: socket, maxRequestBodySize: 4096, async fetch(request) {
    const { pathname: path, searchParams } = new URL(request.url);
    if (path === "/status" && request.method === "GET") {
      const status = await kernelStatus(runtime);
      return Response.json(searchParams.has("web") ? { ...status, web } : status);
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (path === "/config") {
      try { return await configure(request); }
      catch (error) { return new Response(String(error), { status: 400 }); }
    }
    if (["/stop", "/maintenance"].includes(path)) {
      if (path === "/maintenance") {
        try {
          await withRestart(runtime.steward.ports, "ws_default", null, async () => {
            setImmediate(() => void shutdown());
          });
          // Keep admission closed between the control response and process exit.
          runtime.steward.ports.restarting = new Set(["*"]);
        } catch (error) { return new Response(String(error), { status: 409 }); }
      } else setImmediate(() => void shutdown());
      return Response.json({ status: "stopping" });
    }
    return new Response(null, { status: 404 });
  } });
  return () => server.stop(true);
}