import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema, timerViewSchema } from "@chrona/contracts/steward";
import { inspectSqliteRuntimeLock, sqliteRuntimeLockPath } from "@chrona/db/sqlite-runtime-lock";
import { buildManagedChange } from "../../../packages/kernel/src/modules/generation-store";
import { createStewardService, installedGeneration, moduleContext } from "@chrona/kernel";
import { installTestModuleVersion, storeTestModuleMaterial, installScenarioProvider,
  openScenarioDatabase, resumableScenarioTurn, scenarioProviderId, untilScenario } from "@chrona/kernel/test-support";
import { cliTestEnv, spawnCli } from "./cli-process.fixture";

const entrySource = `import { chrona } from "chrona";
import { join } from "node:path";
chrona.serve(async () => Response.json({ version: chrona.self.hash, state: await Bun.file(join(chrona.paths.data, "state")).text() }));`;
const stateSource = `import { chrona, on } from "chrona";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
on("timer", async event => {
  await appendFile(join(chrona.paths.data, "wake.log"), event.timerId + "\\n");
});
chrona.serve(async request => {
  const { target, args, options } = await request.json();
  try { return Response.json(await chrona.call(target, args, options)); }
  catch (error) { return Response.json({ code: error.code, message: error.message }, { status: 409 }); }
});`;
const migrationSource = `import { join } from "node:path";
const state = join(process.env.CHRONA_DATA, "state");
if (await Bun.file(state).text() !== "valuable application data") throw new Error("Migration did not receive original data");
await Bun.write(state, "partial migration write");
throw new Error("fixture migration threw after its partial write");`;
const stateUses = ["agent.providers", "agent.run", "agent.read", "approvals.request", "approvals.list", "approvals.resolve", "timers.set", "timers.list", "modules.list"];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }, 15_000);

type Timer = ReturnType<typeof timerViewSchema.parse>;
type TimerPage = { items: Timer[]; nextCursor: string | null };
type Run = { runId: string; contextId: string; status: string };
type RunRead = { ended: boolean; run: Run; items: { payload: { value: unknown } }[] };
const noChildSignals = process.platform === "win32";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "chrona-upgrade-rescue-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(reservation.port), base = reservation.url.href;
  await reservation.stop(true);
  const env = cliTestEnv(root), dataDir = env.CHRONA_DATA_DIR!, databaseUrl = `file:${join(dataDir, "chrona.db")}`;
  await mkdir(env.CHRONA_MODULE_RESOURCES!);
  Object.assign(env, { HOST: "127.0.0.1", PORT: port, DATABASE_URL: databaseUrl, CHRONA_STEWARD_TICK_SECONDS: "0.05",
    CHRONA_PROCESS_HELPER: process.env.CHRONA_PROCESS_HELPER });
  const db = openScenarioDatabase(databaseUrl);
  cleanups.push(() => db.$disconnect());
  const workspaceId = "ws_default", ports = { db, dataDir, now: () => new Date(), publicUrl: null };
  await db.workspace.create({ data: { id: workspaceId, name: "Populated instance" } });
  const entry = await db.module.create({ data: { workspaceId, name: "rescue-entry", dataSchema: 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: entry.name, entry: "index.ts", keepAlive: true, listen: "/", data: { schema: 1 } });
  const original = await installTestModuleVersion(ports, entry, manifest, "original", entrySource);
  const folder = join(dataDir, "platform/data", entry.id);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "state"), "valuable application data");
  const control = await db.module.create({ data: { workspaceId, name: "rescue-state" } });
  await installTestModuleVersion(ports, control, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: control.name, entry: "index.ts", keepAlive: true,
    listen: "/api/rescue-state", uses: stateUses, admin: true }), "state", stateSource);
  await installScenarioProvider(ports, workspaceId, resumableScenarioTurn);
  const platform = join(dataDir, "platform");
  const candidate = { ...manifest, data: { schema: 2, migrate: "index.ts" } };
  const failed = await storeTestModuleMaterial(platform, candidate, "migration", migrationSource);
  const broken = await storeTestModuleMaterial(platform, manifest, "broken", `throw new Error("fixture listener startup failed");`);
  const absent = "a".repeat(64);
  await db.moduleVersion.createMany({ data: [
    { hash: failed, status: "pending_review", manifest: candidate },
    { hash: broken, status: "approved", manifest },
    { hash: absent, status: "approved", manifest },
  ].map(version => ({ ...version, moduleId: entry.id, source: "user", intent: {}, report: {} })) });
  const context = moduleContext(ports, workspaceId);
  const originalId = (await installedGeneration(db, workspaceId)).generationId!;
  const brokenId = (await buildManagedChange(context, db, entry.name, { hash: broken })).id;
  const absentId = (await buildManagedChange(context, db, entry.name, { hash: absent })).id;
  const activation = await createStewardService(ports).forWorkspace(workspaceId).approvals.create({ action: "activate_module", moduleId: entry.id,
    title: "Upgrade populated entry", detail: "Migrate application data", preview: "schema 1 to 2", payload: { kind: "activate_module", moduleId: entry.id, hash: failed } });

  let server: ReturnType<typeof spawnCli> | undefined;
  cleanups.push(async () => {
    if (server?.child.exitCode === null) server.child.kill("SIGTERM");
    await server?.result;
  });
  const request = (path: string, options?: RequestInit) => fetch(new URL(path, base), { signal: AbortSignal.timeout(3_000), ...options });
  const activate = async (id: string) => {
    const script = 'import {runAdmin} from ' + JSON.stringify(join(import.meta.dir, 'admin.ts')) + ';await runAdmin("activate-generation", [process.argv[1]])';
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script, id], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  const cli = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", ...args).result;
  async function start() {
    server = spawnCli(root, env, "bun-entry.ts", "start", "--no-open");
    await untilScenario("CLI HTTP readiness", async () => {
      if (server!.child.exitCode !== null) throw new Error(`CLI exited: ${JSON.stringify(await server!.result)}`);
      try { const response = await request("/ready"); return response.status; }
      catch (error) {
        if (!(error instanceof TypeError)) throw error;
        return error.message;
      }
    }, status => status === 200);
    expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: server.child.pid });
  }
  async function stop() {
    server!.child.kill("SIGTERM");
    const result = await server!.result;
    expect(result.code, result.stderr).toBe(0);
    expect(inspectSqliteRuntimeLock(databaseUrl).state).toBe("missing");
    server = undefined;
  }
  async function call<T>(target: string, args: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
    const response = await request("/api/rescue-state/call", { method: "POST", body: JSON.stringify({ target, args, options }) });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body as T;
  }
  const read = (run: Run) => call<RunRead>("agent.read", { runId: run.runId, view: "native" });
  const run = (prompt: string, contextId?: string) => call<Run>("agent.run", { providerId: scenarioProviderId, prompt, contextId }, { key: prompt });
  return { activate, start, stop, cli, call, read, run, request, original, failed, broken, originalId, brokenId, absentId, activation, databaseUrl, entry,
    wakeLog: () => Bun.file(join(dataDir, "platform/data", control.id, "wake.log")),
    selection: () => db.module.findUniqueOrThrow({ where: { id: entry.id } }),
    appState: () => readFile(join(folder, "state"), "utf8"),
  };
}

type Rescue = Awaited<ReturnType<typeof fixture>>;
const originalData = "valuable application data";
async function expectEntry(f: Rescue) {
  const response = await f.request("/");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ version: f.original, state: originalData });
}
async function populate(f: Rescue) {
  await f.start();
  await expectEntry(f);
  await untilScenario("registered Provider", () => f.call<{ items: { id: string; available: boolean }[] }>("agent.providers"),
    page => page.items.some(item => item.id === scenarioProviderId && item.available));
  const run = await f.run("saved conversation");
  const saved = await untilScenario("initial Run", () => f.read(run), result => result.ended);
  expect(saved.run.status).toBe("finished");
  expect(saved.items.map(item => item.payload.value)).toEqual([{ prompt: "saved conversation", previousSession: null }]);
  await f.call("approvals.request", { title: "Pending user decision" }, { key: "pending-decision", mode: "async", reply: true });
  const pending = await untilScenario("saved approval", () => f.call<{ items: { id: string; title: string }[] }>("approvals.list"),
    page => page.items.some(item => item.title.endsWith("Pending user decision")));
  const approval = pending.items.find(item => item.title.endsWith("Pending user decision"))!;
  const schedule = { kind: "at", at: new Date(Date.now() + 5_000).toISOString() };
  const timer = await f.call<Timer>("timers.set", { id: "saved-clock", schedule }, { key: "saved-clock" });
  expect(timer).toMatchObject({ id: "saved-clock", status: "active", nextAt: schedule.at });
  expect(await f.wakeLog().exists()).toBe(false);
  await f.stop();
  expect(await f.wakeLog().exists()).toBe(false);
  return { run, saved, approval, timer, schedule };
}

async function restoreEntry(f: Rescue) {
  const activate = (id: string) => f.activate(id);
  expect(await activate(f.brokenId)).toMatchObject({ code: 0 });
  await f.start();
  expect((await f.request("/")).status).toBe(503);
  const doctor = await untilScenario("recorded listener startup failure", () => f.cli("doctor"), result => result.stdout.includes("rescue-entry (/):"));
  expect(doctor.code, doctor.stderr).toBe(1);
  expect(doctor.stdout).toMatch(/\[error\] externalApps: rescue-entry \(\/\): .*Module process exited/);
  expect(doctor.stdout).toContain("chrona admin diagnostics rescue-entry");
  expect(await activate(f.originalId)).toMatchObject({ code: 1, stderr: expect.stringContaining("already in use") });
  expect((await f.selection()).activeHash).toBe(f.broken);
  await f.stop();

  const lock = sqliteRuntimeLockPath(f.databaseUrl);
  await writeFile(lock, "malformed-lock", { mode: 0o600 });
  expect(await activate(f.originalId)).toMatchObject({ code: 1, stderr: expect.stringContaining("incomplete database maintenance lock") });
  expect(await readFile(lock, "utf8")).toBe("malformed-lock");
  expect((await f.selection()).activeHash).toBe(f.broken);
  await rm(lock);
  for (const [attempt, error] of [[() => f.cli("admin", "prepare", f.entry.name, f.failed), /not approved/],
    [() => activate(f.absentId), /material|ENOENT/i]] as const) {
    const rejected = await attempt();
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toMatch(error);
    expect((await f.selection()).activeHash).toBe(f.broken);
    expect(inspectSqliteRuntimeLock(f.databaseUrl).state).toBe("missing");
  }
  expect(await activate(f.originalId)).toMatchObject({ code: 0, stdout: expect.stringContaining(f.originalId) });
  await f.start();
  await expectEntry(f);
  expect((await f.cli("doctor")).code).toBe(0);
}

test.skipIf(noChildSignals)("[REL-011] recovers a populated CLI instance with failed migration and an unavailable entry app", async () => {
  const f = await fixture(), saved = await populate(f);
  await f.start();
  await expectEntry(f);
  expect(await f.read(saved.run)).toEqual(saved.saved);
  expect(await f.call("approvals.list")).toMatchObject({ items: expect.arrayContaining([saved.approval]) });
  await f.call("approvals.resolve", { approval: f.activation.id, decision: "approve" }, { key: "apply-upgrade" });
  expect((await f.selection())).toMatchObject({ activeHash: f.original, status: "active", dataSchema: 1 });
  expect(await f.appState()).toBe(originalData);
  const modules = await f.cli("admin", "modules");
  expect(modules.code, modules.stderr).toBe(0);
  expect(JSON.parse(modules.stdout)).toContainEqual(expect.objectContaining({ id: f.entry.id, activeHash: f.original,
    versions: expect.arrayContaining([expect.objectContaining({ hash: f.failed, status: "rejected", errors: [expect.stringContaining("fixture migration threw after its partial write")] })]) }));
  await expectEntry(f);
  const timer = await untilScenario("persisted Timer wake", () => f.call<TimerPage>("timers.list"), page => page.items[0]?.status === "done");
  expect(timer).toMatchObject({ items: [{ ...saved.timer, schedule: saved.schedule, status: "done", nextAt: null, lastResult: "delivered" }] });
  expect(await f.wakeLog().text()).toBe("saved-clock\n");
  await f.stop();

  await restoreEntry(f);
  expect(await f.read(saved.run)).toEqual(saved.saved);
  expect(await f.call("approvals.list")).toMatchObject({ items: [saved.approval] });
  expect(await f.call("approvals.resolve", { approval: saved.approval.id, decision: "approve" }, { key: "continue-decision" })).toMatchObject({ status: "approved" });
  const resumed = await f.run("continued conversation", saved.run.contextId);
  const completed = await untilScenario("resumed conversation", () => f.read(resumed), result => result.ended);
  expect(completed.run).toMatchObject({ contextId: saved.run.contextId, status: "finished" });
  expect(completed.items.map(item => item.payload.value)).toEqual([{ prompt: "continued conversation", previousSession: "durable-session" }]);
  expect(await f.call<TimerPage>("timers.list")).toEqual(timer);
  expect(await f.wakeLog().text()).toBe("saved-clock\n");
  await f.stop();
}, 45_000);
