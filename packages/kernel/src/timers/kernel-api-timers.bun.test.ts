import { join } from "node:path";
import { Socket } from "node:net";
import { moduleContext } from "../modules/module-context";
import { activateIn } from "../modules/module-generation";
import { ensureVersionMaterial } from "../modules/module-source";
import { installTestModuleVersion, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import "../modules/module-effects";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { moduleEventMessageSchema, moduleEventSchema, moduleManifestSchema, type ModuleEvent } from "@chrona/contracts/steward";
import { testDb } from "../__testing__/test-db";
import { registerSystemModules } from "../system/system-modules";
import { callStatus, callSync, kernelOrigin } from "../modules/module-calls";
import { testModuleProcess } from "../__testing__/module-test-process";
import { moduleSupervisor } from "../modules/module-supervisor";
import { drainTimers } from "./timers";
import type { StewardPorts } from "../ports";
import type { Prisma } from "@chrona/db";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(handler?: Parameters<typeof testModuleProcess>[0]) {
  registerSystemModules();
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-api-");
  const workspace = await db.workspace.create({ data: { name: "public API" } });
  let time = Date.parse("2026-11-10T12:00:00Z");
  const received: ModuleEvent["trigger"][] = [];
  const peer = testModuleProcess(async (event, call, input) => { received.push(event.trigger); return handler ? handler(event, call, input) : { result: { ok: true } }; });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(time), sandbox: { available: true, startModule: peer.startModule } };
  cleanup.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  async function app(name: string) {
    const row = await db.module.create({ data: { workspaceId: workspace.id, name, dataSchema: 1, activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, uses: ["timers.*"], keepAlive: true, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "observe", description: "Observe", visibility: ["modules", "owner"], parameters: { type: "object", properties: {} }, output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! } };
    return { row, origin, manifest };
  }
  return { db, ports, workspace, app, received, peer, advance: (ms: number) => { time += ms; }, owner: { ...kernelOrigin(workspace.id), caller: { kind: "owner" as const, via: null } } };
}

type TimerFixture = Awaited<ReturnType<typeof fixture>>;
type App = Awaited<ReturnType<TimerFixture["app"]>>;
const every = (id = "check", milliseconds = 60_000) => ({ id, schedule: { kind: "every" as const, milliseconds } });
const list = async (f: TimerFixture, app: App) => (await callSync(f.ports, app.origin, "timers.list", {})).output;
const eventReceipt = (f: TimerFixture, eventId: string) => callStatus(f.ports, kernelOrigin(f.workspace.id), eventId);

async function approveNextVersion(f: TimerFixture, app: App) {
  const context = moduleContext(f.ports, f.workspace.id);
  const hash = await storeTestModuleMaterial(context.platform, app.manifest, "v2");
  const version = await f.db.moduleVersion.create({ data: { moduleId: app.row.id, hash, manifest: app.manifest,
    source: "user", status: "approved", intent: {}, report: {} } });
  await ensureVersionMaterial(context, version);
  return { context, hash };
}

test("cancel confirmed before process connects prevents the unsent timer", async () => {
  const f = await fixture(), app = await f.app("cancel-before-send");
  const start = f.ports.sandbox!.startModule!;
  let cancelledBeforeSend = false;
  f.ports.sandbox!.startModule = input => {
    let child: ReturnType<typeof start> | undefined;
    const exited = (async () => {
      expect(f.received).toHaveLength(0);
      await callSync(f.ports, app.origin, "timers.cancel", { id: "check" }, { key: "cancel" });
      cancelledBeforeSend = true;
      child = start(input);
      return child.exited;
    })();
    return { pid: 1, exited, stderr: () => "", kill: () => child?.kill() };
  };
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(cancelledBeforeSend).toBe(true);
  const unsent = await f.db.moduleRun.findFirstOrThrow();
  expect(unsent.output).toEqual({ delivery: "not_sent" });
  const receipt = await eventReceipt(f, unsent.triggerId);
  expect(receipt).toMatchObject({ callId: unsent.triggerId, status: "deferred" });
  expect(await list(f, app)).toMatchObject({ items: [{ id: "check", status: "cancelled", nextAt: null }] });
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(await eventReceipt(f, unsent.triggerId)).toEqual(receipt);
  expect(f.received).toHaveLength(0);
});

test("slow handlers cannot backdate another application wake admission", async () => {
  const actualTimes: string[] = [];
  const f = await fixture(async (_event, _call, input) => {
    if (input.codeDir.endsWith(first.row.activeHash!)) f.advance(60_000);
    else actualTimes.push(f.ports.now().toISOString());
    return { result: { ok: true } };
  }), first = await f.app("first-clock"), second = await f.app("second-clock");
  await callSync(f.ports, first.origin, "timers.set", { id: "first", schedule: { kind: "at", at: new Date(f.ports.now().getTime() + 59_000).toISOString() } }, { key: "set" });
  await callSync(f.ports, second.origin, "timers.set", { id: "second", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id); await drainTimers(f.ports, f.workspace.id);
  expect(actualTimes).toEqual(["2026-11-10T12:02:00.000Z"]);
  const ledger = await f.db.moduleInvocation.findMany({ where: { mode: "timer", targetModuleId: second.row.id } });
  expect(ledger).toHaveLength(1);
  expect(ledger[0]!.createdAt.toISOString()).toBe(actualTimes[0]!);
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(actualTimes).toEqual(["2026-11-10T12:02:00.000Z", "2026-11-10T12:03:00.000Z"]);
});

test("[KERNEL-248] restart reconciles exact successful completion without redelivery", async () => {
  const f = await fixture(), app = await f.app("recovery-clock");
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  let failSettlement = true;
  const dbWithCrash = new Proxy(f.db, { get(target, key) {
    if (key === "$transaction") return (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => target.$transaction(async tx => work(new Proxy(tx, { get(txTarget, txKey) {
      if (txKey !== "moduleInvocation") return Reflect.get(txTarget, txKey);
      return new Proxy(txTarget.moduleInvocation, { get(delegate, method) {
        if (method !== "update") return Reflect.get(delegate, method);
        return (arg: Prisma.ModuleInvocationUpdateArgs) => {
          if (failSettlement && arg.where.id?.startsWith("timer-event:") && arg.data.status === "succeeded") { failSettlement = false; throw new Error("simulated crash before timer settlement"); }
          return delegate.update(arg);
        };
      } });
    } })));
    return Reflect.get(target, key);
  } });
  const firstPorts = { ...f.ports, db: dbWithCrash };
  cleanup.push(() => moduleSupervisor(firstPorts).stop());
  f.advance(60_000);
  await expect(drainTimers(firstPorts, f.workspace.id)).rejects.toThrow("simulated crash");
  const evidence = await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: app.row.id } });
  const before = await f.db.moduleInvocation.findFirstOrThrow({ where: { mode: "timer" } });
  expect(evidence).toMatchObject({ exitCode: 0, output: null }); expect(before.status).toBe("running");
  // Earlier attempts definitively rejected before send must not hide the later successful run.
  await f.db.moduleRun.create({ data: { moduleId: app.row.id, hash: app.row.activeHash!, triggerId: before.id, firedAt: f.ports.now(), exitCode: 1, output: { delivery: "not_sent" } } });
  // Retry the same runtime after its failed settlement, then verify restart is also harmless.
  await drainTimers(firstPorts, f.workspace.id);
  const restartedPorts = { ...f.ports, db: new Proxy(f.db, {}) };
  await drainTimers(restartedPorts, f.workspace.id);
  const after = await f.db.timer.findFirstOrThrow({ where: {} });
  expect(evidence.triggerId).toBe(before.id);
  expect(after.status).toBe("active"); expect(after.nextAt).not.toBeNull();
  expect((await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: before.id } })).status).toBe("succeeded");
  expect(f.received).toHaveLength(1);
});


test("keyless set preserves an identical plan and updates changed configuration", async () => {
  const f = await fixture(), app = await f.app("ensure-clock");
  const args = { id: "check", schedule: { kind: "every", milliseconds: 60_000 }, payload: { a: 1, b: 2 } };
  const first = (await callSync(f.ports, app.origin, "timers.set", args)).output;
  f.advance(10_000);
  expect((await callSync(f.ports, app.origin, "timers.set", { ...args, payload: { b: 2, a: 1 } })).output).toEqual(first);
  const update = { ...args, schedule: { ...args.schedule, milliseconds: 120_000 } };
  const changed = (await callSync(f.ports, app.origin, "timers.set", update)).output;
  expect(changed).not.toEqual(first);
  expect(changed).toMatchObject({ schedule: update.schedule, nextAt: new Date(f.ports.now().getTime() + 120_000).toISOString() });
  f.advance(120_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  expect((await callSync(f.ports, app.origin, "timers.set", update)).output).toMatchObject({ lastResult: "delivered" });
});

test("timers.set preserves a literal __proto__ payload key in the delivered event", async () => {
  const f = await fixture(), app = await f.app("literal-payload-clock");
  const payload = [{ ["__proto__"]: [] }];
  await callSync(f.ports, app.origin, "timers.set", { ...every(), payload });
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  const [trigger] = f.received;
  if (trigger?.kind !== "timer") throw new Error("Expected a timer event");
  expect(trigger.payload).toStrictEqual(payload);
});

test("switching versions removes obsolete schedules before the replacement registers and preserves unknown outcomes", async () => {
  const f = await fixture(), app = await f.app("version-clock"), other = await f.app("other-clock");
  const { buildGeneration } = await import("../modules/generation-store");
  const { activateGeneration } = await import("../modules/module-generation");
  const sources: Record<string, string> = { "chrona.config.ts": "export default {modules:managedModules()};" };
  const managed = { "version-clock": "modules/version-clock.ts", "other-clock": "modules/other-clock.ts" };
  for (const path of Object.values(managed)) sources[path] = "export default {};";
  const ctx = moduleContext(f.ports, f.workspace.id);
  const initial = await buildGeneration(ctx, { sources, managed }, { "version-clock": app.origin.caller.hash, "other-clock": other.origin.caller.hash });
  await activateGeneration(ctx, initial.id);
  const args = { id: "check", schedule: { kind: "every", milliseconds: 60_000 } };
  await callSync(f.ports, app.origin, "timers.set", args, { key: "set-v1" });
  await callSync(f.ports, app.origin, "timers.set", { ...args, id: "uncertain" }, { key: "set-uncertain" });
  await f.db.timer.updateMany({ where: { moduleId: app.row.id, timerId: "uncertain" }, data: { status: "unknown", nextAt: null } });
  await callSync(f.ports, other.origin, "timers.set", { ...args, schedule: { ...args.schedule, milliseconds: 300_000 } }, { key: "set-other" });
  const { context, hash } = await approveNextVersion(f, app);
  await ensureVersionMaterial(context, await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: app.row.id, hash: app.origin.caller.hash } } }));
  await f.db.$transaction(tx => activateIn(context, tx, { moduleId: app.row.id, hash: hash, reason: "activate" }));
  expect(await f.db.timer.count({ where: { moduleId: app.row.id, timerId: "check" } })).toBe(0);
  const v2Origin = { ...app.origin, caller: { ...app.origin.caller, hash } };
  expect((await callSync(f.ports, v2Origin, "timers.list", {})).output).toMatchObject({ items: [{ id: "uncertain", status: "unknown" }] });
  expect((await callSync(f.ports, other.origin, "timers.list", {})).output).toMatchObject({ items: [{ id: "check", status: "active" }] });
  await callSync(f.ports, v2Origin, "timers.cancel", { id: "uncertain" }, { key: "cancel-uncertain" });
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: { settings: { wake: { minIntervalMs: 120_000 } } } });
  expect((await callSync(f.ports, v2Origin, "timers.set", { ...args, id: "uncertain" })).output)
    .toMatchObject({ id: "uncertain", status: "unknown", nextAt: null });
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: { settings: {} } });
  await callSync(f.ports, v2Origin, "timers.set", args);
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  const delivered = await f.db.moduleInvocation.findFirstOrThrow({ where: { mode: "timer", status: "succeeded", targetModuleId: app.row.id } });
  await f.db.$transaction(tx => activateIn(context, tx, { moduleId: app.row.id, hash: app.origin.caller.hash, reason: "rollback" }));
  expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toMatchObject({ items: [{ id: "uncertain", status: "unknown" }] });
  expect(await f.db.moduleInvocation.findUnique({ where: { id: delivered.id } })).toMatchObject({ status: "succeeded" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  await moduleSupervisor(f.ports).settleModule(app.row.id);
  await callSync(f.ports, app.origin, "timers.set", args);
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findFirst({ where: { mode: "timer", targetHash: app.origin.caller.hash },
    select: { status: true, error: true } })).toMatchObject({ status: "succeeded", error: null });
  expect(f.received).toHaveLength(2);
});

test("restart settles a retired timer when its only attempt was certainly not sent", async () => {
  const f = await fixture(), app = await f.app("unsent-clock");
  const args = { id: "check", schedule: { kind: "every", milliseconds: 60_000 } };
  await callSync(f.ports, app.origin, "timers.set", args);
  const timer = await f.db.timer.findFirstOrThrow();
  const eventId = "interrupted-unsent-timer";
  await f.db.timer.update({ where: { id: timer.id }, data: { status: "retiring", nextAt: null } });
  await f.db.moduleInvocation.create({ data: { id: eventId, workspaceId: f.workspace.id,
    caller: "kernel", target: app.row.name, targetIdentity: app.row.id, targetBound: true, targetModuleId: app.row.id,
    targetHash: app.origin.caller.hash, tool: "timer", args: { timerId: timer.id, revision: (timer.rule as { revision: string }).revision },
    key: eventId, mode: "timer", status: "running", attempts: 1 } });
  await f.db.moduleRun.create({ data: { moduleId: app.row.id, hash: app.origin.caller.hash, triggerId: eventId,
    firedAt: f.ports.now(), exitCode: 1, output: { delivery: "not_sent" } } });
  await drainTimers(f.ports, f.workspace.id);
  expect((await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: eventId } })).status).toBe("deferred");
  expect((await callSync(f.ports, app.origin, "timers.set", args)).output).toMatchObject({ status: "active" });
  expect(f.received).toHaveLength(0);
});

test("an in-flight delivery cannot re-arm its timer after upgrade and rollback", async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const f = await fixture(async event => {
    if (event.trigger.kind === "timer") { started.resolve(); await finish.promise; }
    return { result: { ok: true } };
  });
  const app = await f.app("running-clock");
  const { context, hash } = await approveNextVersion(f, app);
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set-v1" });
  f.advance(60_000);
  const delivery = drainTimers(f.ports, f.workspace.id);
  try {
    await started.promise;
    await f.db.$transaction(tx => activateIn(context, tx, { moduleId: app.row.id, hash: hash, reason: "activate" }));
    await f.db.$transaction(tx => activateIn(context, tx, { moduleId: app.row.id, hash: app.origin.caller.hash, reason: "rollback" }));
    expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toMatchObject({ items: [] });
    await expect(callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }))
      .rejects.toMatchObject({ code: "conflict" });
  } finally {
    finish.resolve();
    await delivery;
  }
  expect(await f.db.timer.count()).toBe(0);
  expect(await f.db.moduleInvocation.findFirst({ where: { mode: "timer" } })).toMatchObject({ status: "succeeded" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
});

test("[KERNEL-156] listing hides stale schedules without rewriting the owner or deleting timers", async () => {
  const f = await fixture(), app = await f.app("stale-clock");
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  await f.db.timer.updateMany({ where: { moduleId: app.row.id }, data: { status: "stale", nextAt: null } });
  await f.db.$executeRawUnsafe("CREATE TRIGGER forbid_list_write BEFORE UPDATE ON Workspace BEGIN SELECT RAISE(ABORT, 'read wrote workspace'); END");
  expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toEqual({ items: [], nextCursor: null });
  expect(await f.db.timer.count({ where: { moduleId: app.row.id, status: "stale" } })).toBe(1);
});

test("[KERNEL-156] past timer IDs do not exhaust future schedules", async () => {
  const f = await fixture(), app = await f.app("many-timers");
  const schedule = { kind: "every", milliseconds: 60_000 };
  await f.db.timer.createMany({ data: Array.from({ length: 100 }, (_, i) => ({
    id: `old-${i}`, timerId: `old-${i}`, workspaceId: app.row.workspaceId, moduleId: app.row.id,
    rule: { hash: app.origin.caller.hash, revision: `r${i}`, schedule }, status: "done", payload: {},
  })) });
  expect((await callSync(f.ports, app.origin, "timers.set", { id: "new", schedule })).output).toMatchObject({ id: "new", status: "active" });
});


test("pause while connecting defers the unsent timer until the same version resumes", async () => {
  const f = await fixture(), app = await f.app("pause-clock");
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    let child: ReturnType<typeof start> | undefined;
    const exited = (async () => {
      await f.db.module.update({ where: { id: app.row.id }, data: { status: "paused" } });
      child = start(input); return child.exited;
    })();
    return { pid: 1, exited, stderr: () => "", kill: () => child?.kill() };
  };
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(0);
  const unsent = await f.db.moduleRun.findFirstOrThrow();
  expect(unsent.output).toEqual({ delivery: "not_sent" });
  expect(await eventReceipt(f, unsent.triggerId)).toMatchObject({ callId: unsent.triggerId, status: "deferred" });
  expect((await f.db.timer.findFirstOrThrow()).status).toBe("active");
  await f.db.module.update({ where: { id: app.row.id }, data: { status: "active" } });
  f.ports.sandbox!.startModule = start;
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([expect.objectContaining({ eventId: unsent.triggerId })]);
  expect(await eventReceipt(f, unsent.triggerId)).toMatchObject({ callId: unsent.triggerId, status: "succeeded" });
});

test("connection delay records committed dispatch time before the event is sent", async () => {
  const f = await fixture(), app = await f.app("connect-clock");
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => { f.advance(70_000); return start(input); };
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  const invocation = await f.db.moduleInvocation.findFirstOrThrow({ where: { mode: "timer" } });
  expect(invocation.createdAt.toISOString()).toBe("2026-11-10T12:02:10.000Z");
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
});

test("public timer inputs enforce future instants and the configured minimum interval", async () => {
  const f = await fixture(), app = await f.app("timer-boundaries");
  const at = (offset: number) => ({ id: "once", schedule: { kind: "at", at: new Date(f.ports.now().getTime() + offset).toISOString() } });
  const set = (args: unknown) => callSync(f.ports, app.origin, "timers.set", args);
  for (const args of [at(-1), at(0), every("too-fast", 59_999), { id: "both", schedule: { ...at(1).schedule, milliseconds: 60_000 } }]) {
    await expect(set(args)).rejects.toMatchObject({ code: "invalid" });
  }
  await expect(callSync(f.ports, app.origin, "timers.cancel", { id: "once" })).rejects.toMatchObject({ code: "invalid" });
  expect(await list(f, app)).toEqual({ items: [], nextCursor: null });

  const firstAt = at(1).schedule.at;
  const receipt = (await set(at(1))).output;
  expect(receipt).toMatchObject({ status: "active", nextAt: firstAt });
  expect((await set(every("periodic"))).output).toMatchObject({ status: "active" });
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(0);
  f.advance(1);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([expect.objectContaining({ timerId: "once", scheduledAt: firstAt, firedAt: firstAt })]);
  expect(await list(f, app)).toMatchObject({ items: [expect.objectContaining({ id: "once", status: "done", nextAt: null, lastResult: "delivered" }),
    expect.objectContaining({ id: "periodic", status: "active" })] });
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
});

test("overdue periodic wakes coalesce across midnight and dispatch once at the next exact boundary", async () => {
  const f = await fixture(), app = await f.app("coalesced-clock");
  const args = { ...every(), payload: { item: "wake" } };
  f.advance(11 * 3_600_000 + 58 * 60_000);
  const initial = (await callSync(f.ports, app.origin, "timers.set", args)).output;
  f.advance(4 * 60_000);
  await Promise.all([drainTimers(f.ports, f.workspace.id), drainTimers(f.ports, f.workspace.id)]);
  expect(f.received).toEqual([expect.objectContaining({ timerId: "check", scheduledAt: "2026-11-10T23:59:00.000Z",
    firedAt: "2026-11-11T00:02:00.000Z", payload: args.payload })]);
  const first = f.received[0]!;
  if (first.kind !== "timer") throw new Error("Expected a timer event");
  expect(initial).toMatchObject({ revision: first.timerRevision, nextAt: first.scheduledAt });
  const originalReceipt = await eventReceipt(f, first.eventId);
  expect(originalReceipt).toMatchObject({ callId: first.eventId, status: "succeeded" });
  expect(await list(f, app)).toMatchObject({ items: [{ revision: first.timerRevision, nextAt: "2026-11-11T00:03:00.000Z" }] });
  f.advance(59_999);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  f.advance(1);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(2);
  const second = f.received[1]!;
  if (second.kind !== "timer") throw new Error("Expected a second timer event");
  expect(second.eventId).not.toBe(first.eventId);
  expect(second).toMatchObject({ timerRevision: first.timerRevision,
    scheduledAt: "2026-11-11T00:03:00.000Z", firedAt: "2026-11-11T00:03:00.000Z" });
  expect(await eventReceipt(f, first.eventId)).toEqual(originalReceipt);
});

test("another application can wake while additional due timers wait for their application's admission interval", async () => {
  const f = await fixture(), gated = await f.app("gated-clock"), other = await f.app("independent-clock");
  const start = f.ports.now().getTime();
  for (const [app, id, offset] of [[gated, "first", 1], [gated, "tail", 2], [other, "other", 3]] as const) {
    await callSync(f.ports, app.origin, "timers.set", { id, schedule: { kind: "at", at: new Date(start + offset).toISOString() } });
  }
  f.advance(3);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([expect.objectContaining({ timerId: "first" }), expect.objectContaining({ timerId: "other" })]);
  f.advance(59_999);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(2);
  f.advance(1);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(3);
  expect(f.received[2]).toMatchObject({ timerId: "tail", firedAt: new Date(start + 60_003).toISOString() });
});

function observeTimerSocketWrites(onWrite?: (socket: Socket, chunk: Buffer, write: Socket["write"]) => boolean) {
  const write = Socket.prototype.write;
  const frames: Buffer[] = [];
  const spy = spyOn(Socket.prototype, "write").mockImplementation(function (this: Socket, chunk: string | Uint8Array, ...options: unknown[]) {
    if (Buffer.isBuffer(chunk) && chunk.includes('"kind":"timer"') && chunk.includes('"timerId":"check"')) {
      frames.push(chunk);
      if (onWrite) return onWrite(this, chunk, write);
    }
    return Reflect.apply(write, this, [chunk, ...options]);
  });
  return { frames, restore: () => spy.mockRestore() };
}

test("failure in the dispatch transaction rolls back admission and writes zero events", async () => {
  const f = await fixture(), app = await f.app("precommit-clock");
  await callSync(f.ports, app.origin, "timers.set", every());
  // The claim updates Timer before inserting the invocation. Dispatch updates the invocation first.
  await f.db.$executeRawUnsafe(`CREATE TRIGGER timer_dispatch_failure BEFORE UPDATE OF "lastAt" ON "Timer"
    WHEN EXISTS (SELECT 1 FROM "ModuleInvocation" WHERE "mode" = 'timer' AND "status" = 'running')
    BEGIN SELECT RAISE(ABORT, 'timer dispatch fault before commit'); END`);
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => { f.advance(17); return start(input); };
  f.advance(60_000);
  const claimAt = f.ports.now();
  const socketWrites = observeTimerSocketWrites();
  try { await drainTimers(f.ports, f.workspace.id); }
  finally { socketWrites.restore(); }
  expect(socketWrites.frames).toHaveLength(0);
  const claim = await f.db.moduleInvocation.findFirstOrThrow({ where: { mode: "timer" } });
  expect(claim.createdAt).toEqual(claimAt);
  expect(await eventReceipt(f, claim.id)).toMatchObject({ callId: claim.id, status: "failed", error: "Timer delivery failed" });
  expect(await list(f, app)).toMatchObject({ items: [{ status: "failed", nextAt: null }] });
  expect(f.received).toHaveLength(0);
  await f.db.$executeRawUnsafe("DROP TRIGGER timer_dispatch_failure");
  f.advance(120_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(0);
});

test.each(["before any bytes", "after a partial frame"] as const)("committed dispatch lost %s stays unknown without replay", async point => {
  const f = await fixture(), app = await f.app("socket-fault-clock");
  await callSync(f.ports, app.origin, "timers.set", every());
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => { f.advance(17); return start(input); };
  const databases = await f.db.$queryRaw<{ name: string; file: string }[]>`PRAGMA database_list`;
  const reader = new Database(databases.find(row => row.name === "main")!.file, { readonly: true });
  const admission = reader.query<{ status: string; createdAt: string; lastAt: string }, [string]>(`
    SELECT invocation.status, invocation.createdAt, timer.lastAt
    FROM "ModuleInvocation" AS invocation
    JOIN "Timer" AS timer ON timer.id = json_extract(invocation.args, '$.timerId')
    WHERE invocation.id = ? AND invocation.mode = 'timer'`);
  const admissionsAtWrite: ReturnType<typeof admission.get>[] = [];
  const bytes: Buffer[] = [];
  const socketWrites = observeTimerSocketWrites((socket, chunk, write) => {
    const { event: { trigger } } = moduleEventMessageSchema.parse(JSON.parse(chunk.toString()));
    if (trigger.kind !== "timer") throw new Error("Expected a timer event");
    // Capture committed state synchronously because the delivery path catches write errors.
    admissionsAtWrite.push(admission.get(trigger.eventId));
    const peer = f.peer.processes[0]!.socket;
    peer.on("data", data => { bytes.push(data); });
    if (point === "before any bytes") throw new Error("timer socket fault before native write");
    // Flush the real TCP stream without the delimiter, then close without an SDK reply.
    return write.call(socket, chunk.subarray(0, -1), undefined, () => { socket.end(); });
  });
  f.advance(60_000);
  const dispatchAt = new Date(f.ports.now().getTime() + 17);
  try { await drainTimers(f.ports, f.workspace.id); }
  finally { socketWrites.restore(); reader.close(); }
  expect(socketWrites.frames).toHaveLength(1);
  expect(admissionsAtWrite.map(row => row && { status: row.status, createdAt: new Date(row.createdAt), lastAt: new Date(row.lastAt) }))
    .toEqual([{ status: "running", createdAt: dispatchAt, lastAt: dispatchAt }]);
  const observed = Buffer.concat(bytes);
  if (point === "after a partial frame") expect(observed.includes(socketWrites.frames[0]!.subarray(0, -1))).toBe(true);
  else expect(observed.includes('"kind":"timer"')).toBe(false);
  expect(f.received).toHaveLength(0);
  const claim = await f.db.moduleInvocation.findFirstOrThrow({ where: { mode: "timer" } });
  expect(claim.createdAt).toEqual(dispatchAt);
  const receipt = await eventReceipt(f, claim.id);
  expect(receipt).toMatchObject({ callId: claim.id, status: "unknown", error: "Timer delivery outcome unknown" });
  expect(await list(f, app)).toMatchObject({ items: [{ status: "unknown", nextAt: null }] });
  f.advance(120_000);
  await drainTimers({ ...f.ports, db: new Proxy(f.db, {}) }, f.workspace.id);
  expect(await eventReceipt(f, claim.id)).toEqual(receipt);
  expect(f.received).toHaveLength(0);
});

test("a subprocess effect followed by a lost reply stays unknown until a new keyed set", async () => {
  const f = await fixture(), app = await f.app("lost-reply-clock"), args = every();
  const original = await callSync(f.ports, app.origin, "timers.set", args, { key: "original-set" });
  const originalReceipt = await callStatus(f.ports, app.origin, { target: "timers.set", key: "original-set" });
  const effectFile = join(f.ports.dataDir, "platform/data", app.row.id, "effects.ndjson");
  let starts = 0;
  f.ports.sandbox!.startModule = input => {
    starts++;
    const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dirname, "timer-lost-reply.fixture.ts")], {
      stdin: "ignore", stdout: "ignore", stderr: "pipe",
      env: { ...process.env, CHRONA_TEST_ENDPOINT: input.ipcEndpoint, CHRONA_TEST_IPC_TOKEN: input.ipcToken, CHRONA_TEST_APP_DATA: input.dataDir },
    });
    let stderr = "";
    void new Response(child.stderr).text().then(text => { stderr = text; }, error => { stderr = String(error); });
    const exited = child.exited.then(code => ({ code, signal: child.signalCode }));
    return { pid: child.pid, exited, stderr: () => stderr, kill: () => child.kill() };
  };
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  const effects = await readFile(effectFile, "utf8");
  const [effect, ...duplicates] = effects.trim().split("\n");
  expect(duplicates).toHaveLength(0);
  const trigger = moduleEventSchema.shape.trigger.parse(JSON.parse(effect!));
  if (trigger.kind !== "timer") throw new Error("Expected a timer event");
  expect(trigger.timerId).toBe(args.id);
  expect(original.output).toMatchObject({ revision: trigger.timerRevision });
  const lost = await eventReceipt(f, trigger.eventId);
  expect(lost).toMatchObject({ callId: trigger.eventId, status: "unknown" });

  const restarted = { ...f.ports, db: new Proxy(f.db, {}) };
  cleanup.push(() => moduleSupervisor(restarted).stop());
  await moduleSupervisor(f.ports).stop();
  f.advance(180_000);
  await drainTimers(restarted, f.workspace.id);
  expect(await callStatus(restarted, app.origin, { target: "timers.set", key: "original-set" })).toEqual(originalReceipt);
  expect(await callSync(restarted, app.origin, "timers.set", args, { key: "original-set" })).toEqual(original);
  await callSync(restarted, app.origin, "timers.cancel", { id: args.id }, { key: "cancel-unknown" });
  expect((await callSync(restarted, app.origin, "timers.set", args)).output)
    .toMatchObject({ revision: trigger.timerRevision, status: "unknown", nextAt: null });
  expect(await eventReceipt(f, trigger.eventId)).toEqual(lost);
  expect(await readFile(effectFile, "utf8")).toBe(effects);
  expect(starts).toBe(1);

  const recovery = await callSync(restarted, app.origin, "timers.set", args, { key: "verified-rearm" });
  expect(recovery.output).toMatchObject({ status: "active", nextAt: new Date(f.ports.now().getTime() + 60_000).toISOString() });
  expect(recovery.output).not.toMatchObject({ revision: trigger.timerRevision });
  f.ports.sandbox!.startModule = f.peer.startModule;
  f.advance(60_000);
  await drainTimers(restarted, f.workspace.id);
  expect(f.received).toHaveLength(1);
  const rearmed = f.received[0]!;
  if (rearmed.kind !== "timer") throw new Error("Expected the rearmed timer event");
  expect(rearmed.timerId).toBe(args.id);
  expect(rearmed.eventId).not.toBe(trigger.eventId);
  expect(await eventReceipt(f, rearmed.eventId)).toMatchObject({ status: "succeeded" });
  expect(await eventReceipt(f, trigger.eventId)).toEqual(lost);
  expect(await readFile(effectFile, "utf8")).toBe(effects);
});

test.each(["cancel", "replace"] as const)("late completion preserves a timer %s after sending", async change => {
  const started = Promise.withResolvers<Extract<ModuleEvent["trigger"], { kind: "timer" }>>();
  const finish = Promise.withResolvers<void>();
  const f = await fixture(async event => {
    if (event.trigger.kind === "timer") { started.resolve(event.trigger); await finish.promise; }
    return { result: { ok: true } };
  });
  const app = await f.app("late-completion-clock"), args = every();
  const submitted = await callSync(f.ports, app.origin, "timers.set", args, { key: "initial" });
  f.advance(60_000);
  const delivery = drainTimers(f.ports, f.workspace.id);
  let trigger: Awaited<typeof started.promise>;
  let changed: Awaited<ReturnType<typeof list>>;
  try {
    trigger = await Promise.race([started.promise, delivery.then(() => { throw new Error("Timer did not reach peer"); })]);
    expect(await eventReceipt(f, trigger.eventId)).toMatchObject({ callId: trigger.eventId, status: "running" });
    if (change === "cancel") {
      const cancelled = await callSync(f.ports, app.origin, "timers.cancel", { id: args.id }, { key: "cancel" });
      expect(cancelled.output).toEqual({ id: args.id, status: "cancelled" });
      expect(await callSync(f.ports, app.origin, "timers.cancel", { id: args.id }, { key: "cancel" })).toEqual(cancelled);
      await expect(callSync(f.ports, app.origin, "timers.set", args)).rejects.toMatchObject({ code: "conflict" });
      changed = await list(f, app);
      expect(changed).toMatchObject({ items: [{ revision: trigger.timerRevision, status: "cancelled", nextAt: null }] });
    } else {
      const update = every(args.id, 120_000);
      const replacement = await callSync(f.ports, app.origin, "timers.set", update);
      expect(replacement.output).not.toMatchObject({ revision: trigger.timerRevision });
      changed = await list(f, app);
      expect(changed).toMatchObject({ items: [replacement.output] });
    }
  } finally {
    finish.resolve();
    await delivery;
  }
  expect(await list(f, app)).toEqual(changed);
  expect(await eventReceipt(f, trigger.eventId)).toMatchObject({ callId: trigger.eventId, status: "succeeded" });
  expect(await callSync(f.ports, app.origin, "timers.set", args, { key: "initial" })).toEqual(submitted);
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([trigger]);
});

test("switch committed before socket send retires the unsent timer and lets the new version register", async () => {
  const f = await fixture(), app = await f.app("retired-before-send"), args = every();
  const { context, hash } = await approveNextVersion(f, app);
  await callSync(f.ports, app.origin, "timers.set", args);
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    let child: ReturnType<typeof start> | undefined;
    const exited = (async () => {
      await f.db.$transaction(tx => activateIn(context, tx, { moduleId: app.row.id, hash: hash, reason: "activate" }));
      child = start(input);
      return child.exited;
    })();
    return { pid: 1, exited, stderr: () => "", kill: () => child?.kill() };
  };
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  const unsent = await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: app.row.id } });
  expect(unsent.output).toEqual({ delivery: "not_sent" });
  const deferred = await eventReceipt(f, unsent.triggerId);
  expect(deferred).toMatchObject({ status: "deferred" });
  expect(f.received).toHaveLength(0);
  const v2 = { ...app, origin: { ...app.origin, caller: { ...app.origin.caller, hash } } };
  expect(await list(f, v2)).toEqual({ items: [], nextCursor: null });
  f.ports.sandbox!.startModule = start;
  await moduleSupervisor(f.ports).settleModule(app.row.id);
  await callSync(f.ports, v2.origin, "timers.set", args);
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([expect.objectContaining({ timerId: args.id })]);
  expect(f.received[0]).not.toMatchObject({ eventId: unsent.triggerId });
  expect(await eventReceipt(f, unsent.triggerId)).toEqual(deferred);
});

test.each(["mismatched success", "ambiguous success", "unproven earlier attempt"] as const)("restart does not infer completion from %s", async evidence => {
  const f = await fixture(), app = await f.app("recovery-evidence"), other = await f.app("other-recovery-evidence"), args = every();
  const { hash: otherHash } = await approveNextVersion(f, app);
  const initial = await callSync(f.ports, app.origin, "timers.set", args);
  const timer = await f.db.timer.findFirstOrThrow();
  const revision = (timer.rule as { revision: string }).revision;
  f.advance(60_000);
  const eventId = "timer-event:interrupted-after-claim";
  await f.db.$transaction(async tx => {
    await tx.timer.update({ where: { id: timer.id }, data: { status: "running", nextAt: new Date(f.ports.now().getTime() + 60_000) } });
    await tx.moduleInvocation.create({ data: { id: eventId, workspaceId: f.workspace.id,
      caller: "kernel", target: app.row.name, targetIdentity: app.row.id, targetBound: true, targetModuleId: app.row.id,
      targetHash: app.origin.caller.hash, tool: "timer", args: { timerId: timer.id, revision }, key: eventId, mode: "timer",
      status: "running", attempts: evidence === "unproven earlier attempt" ? 2 : 1, createdAt: f.ports.now() } });
    const run = { moduleId: app.row.id, hash: app.origin.caller.hash, triggerId: eventId, firedAt: f.ports.now(), exitCode: 0 };
    if (evidence === "mismatched success") {
      await tx.moduleRun.createMany({ data: [
        { ...run, hash: otherHash },
        { ...run, triggerId: `${eventId}-other` },
        { ...run, moduleId: other.row.id },
      ] });
    } else if (evidence === "ambiguous success") {
      await tx.moduleRun.createMany({ data: [run, { ...run, exitCode: -1 }] });
    } else {
      await tx.moduleRun.create({ data: { ...run, exitCode: 1, output: { delivery: "not_sent" } } });
    }
  });
  await callSync(f.ports, app.origin, "timers.cancel", { id: args.id }, { key: "before-restart" });
  await drainTimers(f.ports, f.workspace.id);
  const receipt = await eventReceipt(f, eventId);
  expect(receipt).toMatchObject({ callId: eventId, status: "unknown", error: "Timer delivery interrupted; outcome unknown" });
  expect(initial.output).toMatchObject({ revision });
  expect(await list(f, app)).toMatchObject({ items: [{ revision, status: "unknown", nextAt: null }] });
  f.advance(180_000);
  await drainTimers({ ...f.ports, db: new Proxy(f.db, {}) }, f.workspace.id);
  expect(await eventReceipt(f, eventId)).toEqual(receipt);
  expect(f.received).toHaveLength(0);
});

// dispatchTimer recomputes nextAt from the regressed clock and repeats the already dispatched eventId.
test("a clock step backward during dispatch never reuses an already delivered occurrence", async () => {
  const f = await fixture(), app = await f.app("clock-regression");
  await callSync(f.ports, app.origin, "timers.set", every());
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => { f.advance(-1); return start(input); };
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  const [first] = f.received;
  if (first?.kind !== "timer") throw new Error("Expected a timer event");
  expect(first.scheduledAt).toBe("2026-11-10T12:01:00.000Z");
  const originalReceipt = await eventReceipt(f, first.eventId);
  expect(originalReceipt).toMatchObject({ callId: first.eventId, status: "succeeded" });
  // A duplicate can rewrite the admission and settlement times without changing the public receipt.
  const readSettlement = () => f.db.moduleInvocation.findUniqueOrThrow({ where: { id: first.eventId },
    select: { attempts: true, createdAt: true, finishedAt: true } });
  const originalSettlement = await readSettlement();
  // Advance by the admission interval, stopping 1 ms before the next scheduled occurrence.
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(await eventReceipt(f, first.eventId)).toEqual(originalReceipt);
  expect(await readSettlement()).toEqual(originalSettlement);
  expect(f.received).toEqual([first]);
  expect(await list(f, app)).toMatchObject({ items: [{ nextAt: "2026-11-10T12:02:00.000Z" }] });
  f.advance(1);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(2);
  expect(f.received[1]).toMatchObject({ scheduledAt: "2026-11-10T12:02:00.000Z" });
  expect(f.received[1]).not.toMatchObject({ eventId: first.eventId });
  expect(await eventReceipt(f, first.eventId)).toEqual(originalReceipt);
  expect(await readSettlement()).toEqual(originalSettlement);
});
