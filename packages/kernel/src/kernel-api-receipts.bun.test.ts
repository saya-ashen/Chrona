import { installTestModuleVersion } from "./__testing__/module-release-test-fixture";
import { createRemovalApproval } from "./__testing__/module-transition.fixture";
import { moduleContext } from "./modules/module-context";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { moduleCallSchema, moduleManifestSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { callStatus, callSync, callsSettled, enqueueCall, kernelOrigin, runDueCalls } from "./modules/module-calls";
import { handleModuleCall } from "./modules/module-effects";
import { moduleSupervisor } from "./modules/module-supervisor";
import { registerSystemModules } from "./system/system-modules";
import type { StewardPorts } from "./ports";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  registerSystemModules();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-api-receipts-"));
  const databaseUrl = `file:${join(dataDir, "test.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: resolve(import.meta.dirname, "../../../packages/db/prisma/migrations") });
  const connect = () => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  const ports: StewardPorts = { db: connect(), dataDir, publicUrl: null, now: () => new Date("2026-11-10T12:00:00Z") };
  cleanup.push(async () => {
    try { await callsSettled(ports); await moduleSupervisor(ports).stop(); }
    finally { await ports.db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); }
  });
  const workspace = await ports.db.workspace.create({ data: { name: "receipt regressions" } });
  const owner = { ...kernelOrigin(workspace.id), caller: { kind: "owner" as const, via: null } };
  async function app(name: string, admin = false) {
    const row = await ports.db.module.create({ data: { workspaceId: workspace.id, name, activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, admin, uses: ["*"], entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "observe", description: "Observe", parameters: { type: "object", properties: {} }, output: { type: "object", properties: {} } }] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! } };
    return { row, manifest, origin, scope: { workspaceId: workspace.id, moduleId: row.id, hash: row.activeHash!, manifest } };
  }
  async function reopen() {
    await callsSettled(ports); await moduleSupervisor(ports).stop(); await ports.db.$disconnect();
    ports.db = connect();
  }
  return { ports, get db() { return ports.db; }, workspace, owner, app, reopen };
}

test("[KERNEL-248] unsupported lifecycle calls cannot create or replay receipts", async () => {
  const f = await fixture();
  for (const target of ["modules.remove", "modules.operation"]) {
    await expect(callSync(f.ports, f.owner, target, {}, { key: "missing" })).rejects.toMatchObject({ code: "not_found" });
  }
  expect(await f.db.moduleInvocation.count()).toBe(0);
});

test("concurrent timer calls consume one key and create one timer", async () => {
  const f = await fixture(), app = await f.app("concurrent"), target = "timers.set", key = "once";
  const args = { id: "original", schedule: { kind: "every", milliseconds: 120_000 } };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const first = callSync(f.ports, {
    ...app.origin,
    async beforeDelivery() { entered.resolve(); await release.promise; },
  }, target, args, { key });
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error("First call missed its delivery barrier"); })]);
    const read = () => callStatus(f.ports, app.origin, { target, key });
    const inFlight = await read();
    expect(inFlight).toMatchObject({ status: "running" });
    expect(await f.db.timer.count()).toBe(0);
    await expect(callSync(f.ports, app.origin, target, args, { key })).rejects.toMatchObject({ code: "unknown" });
    await expect(callSync(f.ports, app.origin, target, { ...args, id: "changed" }, { key })).rejects.toMatchObject({ code: "conflict" });
    release.resolve();
    const submitted = await first;
    const receipt = submitted.output;
    expect(submitted.callId).toBe(inFlight.callId);
    expect(receipt).toMatchObject({ id: "original", status: "active" });
    expect(await read()).toMatchObject({ callId: submitted.callId, status: "succeeded", output: receipt });
    expect(await callSync(f.ports, app.origin, target, args, { key })).toEqual(submitted);
    expect(await f.db.timer.count()).toBe(1);
  } finally {
    release.resolve();
    await Promise.allSettled([first]);
  }
});

test.each(["same", "different"] as const)("first keyed sync calls with %s arguments both miss before claiming the receipt", async scenario => {
  const f = await fixture(), app = await f.app("first-claim"), target = "timers.set", key = "once";
  const args = { id: "original", schedule: { kind: "every", milliseconds: 120_000 } };
  const requests = [args, scenario === "same" ? { ...args } : { ...args, id: "changed" }];
  const bothMissed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let misses = 0;
  f.ports.db = f.db.$extends({ query: { moduleInvocation: { async findFirst({ args: queryArgs, query }) {
    const receipt = await query(queryArgs);
    if (queryArgs.where?.key === key && misses < requests.length) {
      expect(receipt).toBeNull();
      if (++misses === requests.length) bothMissed.resolve();
      await release.promise;
    }
    return receipt;
  } } } }) as typeof f.db;
  const submit = (raw: typeof args) => callSync(f.ports, app.origin, target, raw, { key });
  const calls = requests.map(submit), settled = Promise.allSettled(calls);
  try {
    await Promise.race([bothMissed.promise, ...calls]);
    expect(misses).toBe(2);
  } finally {
    release.resolve();
    await settled;
  }
  const outcomes = await settled;
  const winner = outcomes.findIndex(outcome => outcome.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  const submitted = await calls[winner]!;
  const competing = outcomes[1 - winner]!;
  if (scenario === "different") {
    expect(competing).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
  } else {
    // A duplicate can observe the first claim while delivery is still in flight.
    if (competing.status === "rejected") expect(competing.reason).toMatchObject({ code: "unknown" });
    else expect(competing.value).toEqual(submitted);
    expect(await submit(requests[1 - winner]!)).toEqual(submitted);
  }
  const receipt = submitted.output;
  expect(receipt).toMatchObject({ id: "original", status: "active" });
  expect(await callStatus(f.ports, app.origin, { target, key })).toMatchObject({ callId: submitted.callId, status: "succeeded", output: receipt });
  expect(await f.db.timer.count()).toBe(1);
});

test("concurrent enqueues with one key deliver only the original timer request", async () => {
  const f = await fixture(), app = await f.app("queued"), target = "timers.set", key = "once";
  const args = { id: "original", schedule: { kind: "every", milliseconds: 120_000 } };
  const enqueue = (raw: typeof args) => enqueueCall({ tx: f.db, ports: f.ports, origin: app.origin, target, raw }, { key });
  const [a, b] = await Promise.all([enqueue(args), enqueue(args)]);
  expect(a.callId).toBe(b.callId);
  expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
  await expect(enqueue({ ...args, id: "changed" })).rejects.toMatchObject({ code: "conflict" });
  expect(await runDueCalls(f.ports, f.workspace.id)).toBe(1);
  const receipt = await callStatus(f.ports, app.origin, { target, key });
  expect(receipt).toMatchObject({ callId: a.callId, status: "succeeded" });
  expect(receipt.output).toMatchObject({ id: "original", status: "active" });
  expect(await f.db.timer.count()).toBe(1);
  expect(await runDueCalls(f.ports, f.workspace.id)).toBe(0);
});

test("an approval for the prior version cannot remove the current application", async () => {
  const f = await fixture(), app = await f.app("updated");
  const receipt = await createRemovalApproval(moduleContext(f.ports, f.workspace.id), app.row.id, "remove original version");
  const nextHash = await installTestModuleVersion(f.ports, app.row, app.manifest, "next version");
  expect(nextHash).not.toBe(app.row.activeHash);
  await expect(callSync(f.ports, f.owner, "approvals.resolve", { approval: receipt.id, decision: "approve" })).rejects.toMatchObject({ code: "conflict" });
  expect((await callSync(f.ports, f.owner, "modules.describe", { moduleId: app.row.id })).output).toMatchObject({ activeHash: nextHash, status: "active" });
  const denied = await callSync(f.ports, f.owner, "approvals.resolve", { approval: receipt.id, decision: "deny" });
  expect(denied.output).toMatchObject({ id: receipt.id, status: "denied" });
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "module_removed", subjectId: app.row.id } })).toBe(0);
});

test("[KERNEL-093] repeating a committed removal approval during backup copies data only once", async () => {
  const f = await fixture(), { row } = await f.app("repeated-approval"), moduleId = row.id;
  const { id: approvalId } = await createRemovalApproval(moduleContext(f.ports, f.workspace.id), moduleId, "unused");
  const approve = () => callSync(f.ports, f.owner, "approvals.resolve", { approval: approvalId, decision: "approve" });
  const source = join(f.ports.dataDir, "platform", "data", moduleId);
  await filesystem.mkdir(source, { recursive: true });
  await filesystem.writeFile(join(source, "state"), "original");
  const copying = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const cp = filesystem.cp;
  let backups = 0;
  const copy = spyOn(filesystem, "cp").mockImplementation(async (from, to, options) => {
    if (from !== source) return cp(from, to, options);
    copying.resolve();
    await release.promise;
    await cp(from, to, options);
    backups++;
  });
  const repeatedEntered = Promise.withResolvers<void>();
  let repeating = false;
  f.ports.db = f.db.$extends({ query: { approval: { async findFirst({ args, query }) {
    const approval = await query(args);
    if (repeating && args.where?.id === approvalId && approval?.status === "approved") repeatedEntered.resolve();
    return approval;
  } } } }) as typeof f.db;
  const first = approve();
  let repeated: ReturnType<typeof approve> | undefined;
  try {
    await Promise.race([copying.promise, first.then(() => { throw new Error("Removal missed the backup barrier"); })]);
    repeating = true;
    f.ports.now = () => new Date("2026-11-10T12:00:01Z");
    repeated = approve();
    await Promise.race([repeatedEntered.promise, repeated.then(() => { throw new Error("Repeated approval missed its decision barrier"); })]);
    const approved = expect.objectContaining({ id: approvalId, status: "approved" });
    expect((await callSync(f.ports, f.owner, "approvals.list", { status: "approved" })).output).toEqual({ items: [approved], nextCursor: null });
    expect(await f.db.module.count({ where: { id: moduleId } })).toBe(1);
    release.resolve();
    const outcomes = await Promise.allSettled([first, repeated]);
    expect(await f.db.module.count({ where: { id: moduleId } })).toBe(0);
    expect(backups).toBe(1);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "fulfilled", value: { output: approved } });
  } finally {
    release.resolve();
    await Promise.allSettled([first, repeated]);
    copy.mockRestore();
  }
});

test.each(["sync", "async"] as const)("%s keyed write commits its receipt without attempting routed-call diagnostics", async mode => {
  const f = await fixture(), app = await f.app("entry", true);
  // Fail any unexpected routed-call insert; successful routes must not attempt one.
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_route_log BEFORE INSERT ON "ModuleCall" WHEN NEW.method = 'call' BEGIN SELECT RAISE(FAIL, 'private-database-error-payload'); END`);
  const diagnostic = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => { diagnostic.mockRestore(); });
  const target = "timers.set", key = "private-request-key", args = { id: "receipt", schedule: { kind: "every", milliseconds: 120_000 } };
  const request = moduleCallSchema.parse({ id: "write", method: "call", params: { target, args, mode, key } });
  const response = await handleModuleCall(f.ports, { ...app.scope, eventKey: "private-event-key" }, request);
  expect(response).not.toHaveProperty("error");
  if (mode === "sync") expect(response).toMatchObject({ result: { output: { id: "receipt", status: "active" } } });
  else expect(response).toMatchObject({ result: { callId: expect.any(String), status: "queued" } });
  // Wait for the route's own delivery loop; manually draining here would hide a missed wake-up.
  await callsSettled(f.ports);
  const status = await callStatus(f.ports, app.origin, { target, key });
  expect(status).toMatchObject({ status: "succeeded", output: { id: "receipt", status: "active" } });
  const timer = await f.db.timer.findFirstOrThrow({ where: { moduleId: app.row.id, timerId: "receipt" } });
  expect(await f.db.moduleCall.count()).toBe(0);
  expect(await handleModuleCall(f.ports, app.scope, { ...request, id: "replay" })).toMatchObject(mode === "sync" ? { result: { output: status.output } } : { result: { callId: status.callId, duplicate: true } });
  await callsSettled(f.ports);
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: timer.id } })).toEqual(timer);
  expect(await f.db.moduleInvocation.count({ where: { workspaceId: f.workspace.id, target: "timers", tool: "set", key } })).toBe(1);
  expect(diagnostic).not.toHaveBeenCalled();
});

test("[KERNEL-248] rejected-call diagnostics preserve the routing error when their insert fails", async () => {
  const f = await fixture(), app = await f.app("entry", true);
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_route_log BEFORE INSERT ON "ModuleCall" WHEN NEW.method = 'call' BEGIN SELECT RAISE(FAIL, 'private-database-error-payload'); END`);
  const diagnostic = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => { diagnostic.mockRestore(); });
  const request = moduleCallSchema.parse({ id: "invalid", method: "call", params: { target: "settings.update", args: { unexpected: "private-argument" }, mode: "sync", key: "invalid-operation" } });
  expect(await handleModuleCall(f.ports, app.scope, request)).toMatchObject({ error: { code: "invalid" } });
  expect(diagnostic).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(diagnostic.mock.calls[0]![0]))).toEqual({ component: "module-effects", event: "module_call.persist_failed", moduleId: app.row.id, method: "call", status: "rejected" });
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("private-");
});
