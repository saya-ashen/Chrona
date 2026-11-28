import { join } from "node:path";
import { moduleContext } from "../modules/module-context";
import { switchActiveIn } from "../modules/module-generation";
import { ensureVersionMaterial } from "../modules/module-source";
import { installTestModuleVersion, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import "../modules/module-effects";
import { mkdtemp, rm } from "node:fs/promises";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { testDb } from "../__testing__/test-db";
import { registerSystemModules } from "../system/system-modules";
import { callSync, kernelOrigin } from "../modules/module-calls";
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
  const received: unknown[] = [];
  const peer = testModuleProcess(async (event, call, input) => { received.push(event.trigger); return handler ? handler(event, call, input) : { result: { ok: true } }; });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(time), sandbox: { available: true, isolated: true, startModule: peer.startModule } };
  cleanup.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  async function app(name: string, scope?: "owner:tools") {
    const row = await db.module.create({ data: { workspaceId: workspace.id, name, activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ name, scopes: scope ? [scope] : [], uses: ["*"], keepAlive: true, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "observe", description: "Observe", visibility: ["modules", "owner"], parameters: { type: "object", properties: {} }, output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! } };
    return { row, origin, manifest };
  }
  return { db, ports, workspace, app, received, advance: (ms: number) => { time += ms; }, owner: { ...kernelOrigin(workspace.id), caller: { kind: "owner" as const, via: null } } };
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
  expect(f.received).toHaveLength(0);
  expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toMatchObject({ items: [{ id: "check", status: "cancelled" }] });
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

test("restart reconciles exact successful completion without redelivery", async () => {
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
  expect(evidence.exitCode).toBe(0); expect(before.status).toBe("running");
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

test("switching versions removes obsolete schedules before the replacement registers and preserves unknown outcomes", async () => {
  const f = await fixture(), app = await f.app("version-clock"), other = await f.app("other-clock");
  const args = { id: "check", schedule: { kind: "every", milliseconds: 60_000 } };
  await callSync(f.ports, app.origin, "timers.set", args, { key: "set-v1" });
  await callSync(f.ports, app.origin, "timers.set", { ...args, id: "uncertain" }, { key: "set-uncertain" });
  await f.db.timer.updateMany({ where: { moduleId: app.row.id, timerId: "uncertain" }, data: { status: "unknown", nextAt: null } });
  await callSync(f.ports, other.origin, "timers.set", { ...args, schedule: { ...args.schedule, milliseconds: 300_000 } }, { key: "set-other" });
  const hash = await storeTestModuleMaterial(join(f.ports.dataDir, "platform"), app.manifest, "v2");
  const version = await f.db.moduleVersion.create({ data: { moduleId: app.row.id, hash, manifest: app.manifest, source: "user", status: "approved", intent: {}, report: {} } });
  const context = moduleContext(f.ports, f.workspace.id);
  await ensureVersionMaterial(context, version);
  await ensureVersionMaterial(context, await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: app.row.id, hash: app.origin.caller.hash } } }));
  await f.db.$transaction(tx => switchActiveIn(context, tx, app.row.id, hash));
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
  await f.db.$transaction(tx => switchActiveIn(context, tx, app.row.id, app.origin.caller.hash, { operation: "rollback" }));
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
  const app = await f.app("running-clock"), context = moduleContext(f.ports, f.workspace.id);
  const hash = await storeTestModuleMaterial(context.platform, app.manifest, "v2");
  const version = await f.db.moduleVersion.create({ data: { moduleId: app.row.id, hash, manifest: app.manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await ensureVersionMaterial(context, version);
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set-v1" });
  f.advance(60_000);
  const delivery = drainTimers(f.ports, f.workspace.id);
  try {
    await started.promise;
    await f.db.$transaction(tx => switchActiveIn(context, tx, app.row.id, hash));
    await f.db.$transaction(tx => switchActiveIn(context, tx, app.row.id, app.origin.caller.hash, { operation: "rollback" }));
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

test("listing clears stale schedules left by an earlier kernel", async () => {
  const f = await fixture(), app = await f.app("stale-clock");
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  await f.db.timer.updateMany({ where: { moduleId: app.row.id }, data: { status: "stale", nextAt: null } });
  expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toEqual({ items: [], nextCursor: null });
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
  expect((await f.db.moduleRun.findFirstOrThrow()).output).toEqual({ delivery: "not_sent" });
  expect((await f.db.timer.findFirstOrThrow()).status).toBe("active");
  await f.db.module.update({ where: { id: app.row.id }, data: { status: "active" } });
  f.ports.sandbox!.startModule = start;
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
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
