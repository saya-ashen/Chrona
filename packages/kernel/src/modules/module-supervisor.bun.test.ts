import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import "./module-effects";
import { mkdtemp, rm} from "node:fs/promises";
import { join } from "node:path";


import { moduleManifestSchema, type ModuleEvent } from "@chrona/contracts/steward";
import { ModuleActivationAnnouncements } from "./module-supervisor-activation";
import { createModuleSupervisor, moduleSupervisor } from "./module-supervisor";
import { linkRetirementWait, trackDelivery, type Delivery, type Instance } from "./module-supervisor-state";
import { registerSystemModules } from "../system/system-modules";
import { callsSettled, callSync, kernelOrigin } from "./module-calls";
import { installNotifyTarget } from "../__testing__/test-notify-target";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { notices } from "../__testing__/test-notices";
import { moduleIncidents } from "./module-diagnostics";
import { moduleContext } from "./module-context";
import { recordModuleActivation, moduleEvolutionOutcomes, updateModuleEvolution } from "./module-evolution";
import { moduleFailurePolicy, recordModuleExecution } from "./module-failure-policy";


const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const event: ModuleEvent = { trigger: { id: "daily", kind: "tool", args: {}, caller: { kind: "owner", via: null }, firedAt: "2026-10-21T00:00:00Z" }, now: "2026-10-21T00:00:00Z", params: {} };
async function until(condition: () => boolean | Promise<boolean>) { for (let i = 0; i < 200; i++) { if (await condition()) return; await Bun.sleep(5); } throw new Error("Condition not reached"); }
function clock() {
  let time = 0;
  const tasks = new Map<number, { at: number; fn: () => void }>(); let id = 0;
  return { timers: { setTimeout: ((fn: () => void, ms: number) => { tasks.set(++id, { at: time + ms, fn }); return id; }) as unknown as typeof setTimeout, clearTimeout: ((id: number) => { tasks.delete(id); }) as unknown as typeof clearTimeout },
    pending: () => [...tasks.values()].map(task => task.at - time),
    advance(ms: number) { time += ms; for (const [id, task] of [...tasks]) if (task.at <= time) { tasks.delete(id); task.fn(); } } };
}
async function fixture({ activated, settingsSchema, stateless, shared = false, keepAlive = false, idleMs, listen, uses = ["notify.send", "provider.wake"], handler = async () => ({}) }: { activated?: boolean; settingsSchema?: unknown; stateless?: true; shared?: boolean; keepAlive?: boolean; idleMs?: number; listen?: string; uses?: string[]; handler?: Parameters<typeof testModuleProcess>[0] } = {}) {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-test-");
  const workspace = await db.workspace.create({ data: { name: "supervisor" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "v1" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "example", entry: "index.ts", tests: ["test.ts"], keepAlive, listen, effects: [], register: activated, ...(activated ? { requires: { "kernel.lifecycle": "^1.1.0" } } : {}), activated, settingsSchema, stateless, uses: stateless ? [] : uses, tools: [{ readOnly: stateless, name: "daily", description: "Ordinary application operation", visibility: ["owner"], parameters: { type: "object", properties: {} },
      output: {}
}] });
  const hash = await installTestModuleVersion({ db, dataDir }, module, manifest);
  module.activeHash = hash;
  const peer = testModuleProcess(handler), fakeClock = clock();
  let now = 0;
  const ports: StewardPorts = { db, dataDir, now: () => new Date(Date.UTC(2026, 9, 21) + now++), publicUrl: null, sandbox: { available: true, startModule: peer.startModule } };
  const activation = await db.$transaction(tx => recordModuleActivation(moduleContext(ports, workspace.id), tx, { moduleId: module.id, previousHash: null, hash }));
  const supervisor = shared ? moduleSupervisor(ports) : createModuleSupervisor(ports, { timers: fakeClock.timers, idleMs });
  let stopErrors: Error[] | undefined;
  cleanups.push(async () => {
    try {
      await callsSettled(ports);
      if (!shared) await moduleSupervisor(ports).stop();
      if (stopErrors) await expect(supervisor.stop()).rejects.toMatchObject({ name: "AggregateError", errors: stopErrors });
      else await supervisor.stop();
    } finally {
      await db.$disconnect();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  return { db, module, manifest, hash, ports, supervisor, activation, ...peer, ...fakeClock,
    expectStopErrors: (...errors: Error[]) => { stopErrors = errors; }, deliver: () => supervisor.deliver(module.id, hash, event) };
}
test("supervisor starts keep-alive processes without producing health events", async () => {
  const seen: ModuleEvent[] = [];
  const f = await fixture({ keepAlive: true, handler: async event => { seen.push(event); return {}; } });
  await f.supervisor.reconcile();
  f.advance(120000);
  await f.supervisor.reconcile();
  expect(f.processes).toHaveLength(1);
  expect(seen).toEqual([]);
  for (const retired of ["readiness", "reportHealth", "refreshHealth"]) expect(f.supervisor).not.toHaveProperty(retired);
  expect(await f.db.moduleRun.count()).toBe(0);
  expect((await moduleEvolutionOutcomes(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ status: "awaiting-verification", observedCapabilities: [] });
});

test("one module with unknown stop does not block other keep-alive modules", async () => {
  const f = await fixture({ keepAlive: true });
  const unknown = new Error("synthetic descendant stop unknown");
  f.expectStopErrors(unknown);
  await f.supervisor.start();
  f.processes[0]!.rejectExit(unknown);
  await until(() => f.supervisor.status(f.module.id, f.hash, true).state === "unknown");
  const other = await f.db.module.create({ data: { workspaceId: f.module.workspaceId, name: "other", activeHash: f.hash } });
  const otherHash = await installTestModuleVersion(f.ports, other, { ...f.manifest, name: "other" });
  await expect(f.supervisor.reconcile()).resolves.toBeUndefined();
  expect(f.supervisor.status(f.module.id, f.hash, true)).toMatchObject({ state: "unknown" });
  expect(f.supervisor.status(other.id, otherHash, true)).toMatchObject({ state: "running" });
});

test.each([false, true])("cold HTTP waits for authenticated readiness (reconciled=%s)", async reconciled => {
  const f = await fixture({ keepAlive: true, listen: "/api/example" });
  if (reconciled) await f.supervisor.reconcile();
  let resolved = false;
  const listener = f.supervisor.listener("/api/example").then(endpoint => { resolved = true; return endpoint; });
  await until(() => f.pending().includes(60_000));
  expect(resolved).toBe(false);
  expect(f.processes).toHaveLength(1);
  f.processes[0]!.httpReady("http://127.0.0.1:43210");
  const endpoint = { endpoint: "http://127.0.0.1:43210", token: f.processes[0]!.input.ipcToken, publicAccess: false };
  expect(await listener).toEqual(endpoint);
  expect(await f.supervisor.listener("/api/example")).toEqual(endpoint);
  expect(await f.db.moduleRun.count()).toBe(0);
  expect((await moduleEvolutionOutcomes(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ status: "awaiting-verification", observedCapabilities: [] });
});

test.each(["stop", "exit", "timeout", "disable"])("HTTP readiness wait settles safely on %s", async action => {
  const f = await fixture({ keepAlive: true, listen: "/api/example" });
  await f.supervisor.reconcile();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(async () => { errors.mockRestore(); });
  const listener = f.supervisor.listener("/api/example");
  await until(() => f.pending().includes(60_000));
  if (action === "stop") await f.supervisor.stop();
  if (action === "exit") f.processes[0]!.kill();
  if (action === "timeout") f.advance(60_000);
  if (action === "disable") {
    await f.db.module.update({ where: { id: f.module.id }, data: { status: "disabled" } });
    f.processes[0]!.httpReady("http://127.0.0.1:43210");
  }
  expect(await listener).toBeNull();
  const diagnostics = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(diagnostics).toContainEqual(expect.objectContaining({ component: "module-supervisor", event: "listener.failed", moduleId: f.module.id, hash: f.hash, path: "/api/example", error: expect.any(String) }));
  if (action === "timeout") expect(diagnostics).toContainEqual(expect.objectContaining({ error: "Error: Module HTTP start timeout" }));
});

test("[KERNEL-206] replacement during failed startup releases only the retired process after exit", async () => {
  const f = await fixture({ keepAlive: true });
  const ready = Promise.withResolvers<void>();
  const peer = testModuleProcess(async () => ({}), () => ready.promise, { deferExit: true });
  f.ports.sandbox!.startModule = peer.startModule;
  const starting = f.supervisor.reconcile();
  try {
    await until(() => peer.processes.length === 1);
    f.advance(1_000_000);
    await until(() => peer.processes[0]!.socket.destroyed);
    const hash = await installTestModuleVersion(f.ports, f.module, f.manifest, "startup-v2");
    f.ports.sandbox!.startModule = f.startModule;
    await f.supervisor.reconcile();
    expect(f.supervisor.status(f.module.id, hash, true).state).toBe("stopping");
    expect(f.processes).toHaveLength(0);
    peer.processes[0]!.resolveExit();
    await starting;
    await f.supervisor.reconcile();
    await f.supervisor.deliver(f.module.id, hash, event);
    expect(f.processes).toHaveLength(1);
  } finally {
    peer.processes[0]?.resolveExit();
    ready.resolve();
    await starting;
  }
});

test("[KERNEL-206] a process exit after listener IPC readiness releases the gate after backoff", async () => {
  const f = await fixture({ keepAlive: true, listen: "/api/recovery" });
  let firstExit = true;
  const peer = testModuleProcess(async () => ({}), undefined, { deferExit: true, onReady: () => {
    if (firstExit) { firstExit = false; peer.processes[0]!.resolveExit(); peer.processes[0]!.kill(); }
  } });
  f.ports.sandbox!.startModule = peer.startModule;
  try {
    await expect(f.supervisor.listener("/api/recovery")).resolves.toBeNull();
    await expect(Promise.resolve().then(() => f.deliver())).rejects.toMatchObject({ stage: "unavailable" });
    f.advance(1000);
    await f.deliver();
    expect(peer.processes).toHaveLength(2);
  } finally {
    const stopping = f.supervisor.stop();
    for (const process of peer.processes) process.resolveExit();
    await stopping;
  }
});

test("[KERNEL-206] a transient recovery lookup failure retains a retry path behind backoff", async () => {
  const f = await fixture({ keepAlive: true, listen: "/api/recovery" }), peer = testModuleProcess(async () => ({}));
  let failStart = true, failLookup = false;
  const findUnique = f.db.module.findUnique.bind(f.db.module);
  Object.defineProperty(f.db.module, "findUnique", { configurable: true, value: async (...args: Parameters<typeof findUnique>) => {
    if (failLookup) { failLookup = false; throw new Error("synthetic recovery lookup failure"); }
    return findUnique(...args);
  } });
  f.ports.sandbox!.startModule = input => {
    if (failStart) { failStart = false; failLookup = true; throw new Error("synthetic listener startup failure"); }
    return peer.startModule(input);
  };
  try {
    await expect(f.supervisor.listener("/api/recovery")).resolves.toBeNull();
    await expect(Promise.resolve().then(() => f.deliver())).rejects.toMatchObject({ stage: "unavailable" });
    f.advance(1000);
    await until(() => f.pending().includes(1000));
    await expect(Promise.resolve().then(() => f.deliver())).rejects.toMatchObject({ stage: "unavailable" });
    f.advance(1000);
    await f.deliver();
    expect(peer.processes).toHaveLength(1);
  } finally {
    const stopping = f.supervisor.stop();
    for (const process of peer.processes) process.resolveExit();
    await stopping;
  }
});

test("ordinary tool delivery records observed behavior without readiness claims", async () => {
  const seen: ModuleEvent[] = [];
  const f = await fixture({ handler: async event => { seen.push(event); return { result: { applied: true } }; } });
  await f.deliver();
  expect(seen.map(event => event.trigger.kind)).toEqual(["tool"]);
  expect(await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.module.id } })).toMatchObject({ triggerId: "tool:daily", exitCode: 0 });
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toEqual([]);
  expect((await moduleEvolutionOutcomes(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ observedCapabilities: ["tool:daily"] });
});

test.each([false, true] as const)("start failure cannot rewrite a member selection (oldFails=%s)", async oldFails => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-auto-rollback-");
  const workspace = await db.workspace.create({ data: { name: "auto rollback" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "v2", dataSchema: 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "example", entry: "index.ts", keepAlive: true, tests: ["test.ts"], listen: "/api/example", effects: ["network"] });

  const ports: StewardPorts = { db, dataDir,
    now: () => new Date("2026-10-30T12:00:00Z"), publicUrl: null,
    sandbox: { available: true, startModule: (() => {
      const peer = testModuleProcess(async () => ({}));
      return input => input.codeDir.endsWith("/" + hash) || oldFails ? (() => { throw new Error("synthetic start failure"); })() : peer.startModule(input);
    })() } };
  const previousHash = await installTestModuleVersion(ports, { ...module, activeHash: null }, manifest, "v1");
  const hash = await installTestModuleVersion(ports, { ...module, activeHash: null }, manifest, "v2");
  await db.moduleVersion.updateMany({ where: { moduleId: module.id }, data: { report: { continuity: { status: "passed", fromSchema: 1, toSchema: 1, migrated: false } } } });
  const outcome = await db.$transaction(tx => recordModuleActivation(moduleContext(ports, workspace.id), tx, { moduleId: module.id, previousHash, hash }));
  const supervisor = createModuleSupervisor(ports);
  cleanups.push(async () => { await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  await supervisor.reconcile();
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ activeHash: hash });
  expect((await moduleEvolutionOutcomes(db, workspace.id, module.id))[0]).toMatchObject({ activationId: outcome.activationId, status: "failed" });
  expect(await db.moduleRun.count()).toBe(1);
});

test.each(["handler", "lost"] as const)("post-delivery %s failures never trigger automatic code rollback", async stage => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-post-delivery-");
  const workspace = await db.workspace.create({ data: { name: "post-delivery" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "v2", dataSchema: 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "example", entry: "index.ts", keepAlive: true, tests: ["test.ts"], tools: [{ name: "daily", description: "Ordinary application operation", visibility: ["owner"], parameters: { type: "object", properties: {} },
      output: {}
}], effects: [] });

  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-10-30T12:00:00Z"), publicUrl: null,
    sandbox: { available: true, startModule: (() => {
      const peer = testModuleProcess(async () => {
        if (stage === "handler") throw new Error("handler failed");
        peer.processes[0]!.kill(); return {};
      });
      return peer.startModule;
    })() } };
  const previousHash = await installTestModuleVersion(ports, { ...module, activeHash: null }, manifest, "v1");
  const hash = await installTestModuleVersion(ports, { ...module, activeHash: null }, manifest, "v2");
  await db.moduleVersion.updateMany({ where: { moduleId: module.id }, data: { report: { continuity: { status: "passed", fromSchema: 1, toSchema: 1, migrated: false } } } });
  const outcome = await db.$transaction(tx => recordModuleActivation(moduleContext(ports, workspace.id), tx, { moduleId: module.id, previousHash, hash }));
  const supervisor = createModuleSupervisor(ports);
  cleanups.push(async () => { await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  await expect(supervisor.deliver(module.id, hash, event)).rejects.toMatchObject({ stage });
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ activeHash: hash, status: "active" });
  expect((await moduleEvolutionOutcomes(db, workspace.id, module.id)).find(item => item.activationId === outcome.activationId)).toMatchObject({ status: stage === "handler" ? "awaiting-verification" : "failed", rollback: { attempted: false, result: "not-attempted" } });
});

test("failed recovery diagnostics persistence does not convert a successful delivery into transport failure", async () => {
  let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ handler: async () => { await gate; return {}; } });
  const context = moduleContext(f.ports, f.module.workspaceId);
  await f.db.$transaction(tx => recordModuleActivation(context, tx, { moduleId: f.module.id, previousHash: null, hash: f.hash }));
  const delivery = f.deliver(); await until(() => f.processes.length === 1);
  const rawDb = f.db as unknown as { $transaction: (...args: unknown[]) => unknown };
  const original = rawDb.$transaction;
  rawDb.$transaction = () => Promise.reject(new Error("synthetic diagnostic storage failure"));
  try {
    finish();
    await expect(delivery).resolves.toBeTruthy();
    expect(await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.module.id } })).toMatchObject({ exitCode: 0 });
  } finally { rawDb.$transaction = original; }
});

test("a successful stale callback after same-hash reactivation cannot verify the newer epoch", async () => {
  let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ handler: async () => { await gate; return {}; } });
  const context = moduleContext(f.ports, f.module.workspaceId);
  const first = await f.db.$transaction(tx => recordModuleActivation(context, tx, { moduleId: f.module.id, previousHash: null, hash: f.hash }));
  await updateModuleEvolution(f.db, { workspaceId: f.module.workspaceId, moduleId: f.module.id, activationId: first.activationId, hash: f.hash, status: "failed", now: f.ports.now() });
  const delivery = f.deliver(); await until(() => f.processes.length === 1);
  const second = await f.db.$transaction(tx => recordModuleActivation(context, tx, { moduleId: f.module.id, previousHash: f.hash, hash: f.hash }));
  finish(); await delivery;
  const outcomes = await moduleEvolutionOutcomes(f.db, f.module.workspaceId, f.module.id);
  expect(outcomes.find(item => item.activationId === first.activationId)).toMatchObject({ status: "failed", observedCapabilities: [] });
  expect(outcomes.find(item => item.activationId === second.activationId)).toMatchObject({ status: "awaiting-verification", observedCapabilities: [] });
});

test("lazy start uses per-instance loopback credentials, idle stop and restart", async () => {
  const f = await fixture();
  await f.supervisor.start(); expect(f.processes).toHaveLength(0);
  await f.deliver(); expect(f.processes).toHaveLength(1);
  const { ipcEndpoint, ipcToken } = f.processes[0]!.input;
  expect(ipcEndpoint).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/);
  expect(ipcToken).toMatch(/^[a-f0-9]{64}$/);
  f.advance(600_000);
  await until(() => f.supervisor.status(f.module.id, f.hash, false).state === "idle");
  await f.deliver(); expect(f.processes).toHaveLength(2);
});
test("lifecycle barriers drain tools and cannot leave an idle timer closing later work", async () => {
  const gates: (() => void)[] = [], entered: string[] = [];
  const f = await fixture({ activated: true, idleMs: 1000, handler: async event => {
    entered.push(event.trigger.kind);
    await new Promise<void>(resolve => { gates.push(resolve); }); return {};
  } });
  const first = f.deliver();
  await until(() => gates.length === 1);
  const lifecycle = f.supervisor.deliver(f.module.id, f.hash, {
    ...event, trigger: { kind: "activated", id: "activated", firedAt: event.now },
  });
  gates[0]!(); await first;
  await until(() => gates.length === 2);
  expect(entered).toEqual(["tool", "activated"]);
  f.advance(500);
  gates[1]!(); await lifecycle;
  f.advance(100);
  const third = f.deliver();
  await until(() => gates.length === 3);
  f.advance(1000);
  expect(f.processes[0]!.socket.destroyed).toBe(false);
  gates[2]!(); await third;
  f.advance(1000);
  await until(() => f.processes[0]!.socket.destroyed);
});

test("reconciliation polls every thirty seconds", async () => {
  const f = await fixture();
  let polls = 0;
  const findMany = f.db.module.findMany.bind(f.db.module);
  f.db.module.findMany = ((...args: Parameters<typeof findMany>) => { polls++; return findMany(...args); }) as typeof findMany;
  await f.supervisor.start(); expect(polls).toBe(1);
  f.advance(29_999); expect(polls).toBe(1);
  f.advance(1); await until(() => polls === 2);
});
test("shutdown immediately after spawning settles startup without leaking or restarting", async () => {
  const f = await fixture({ keepAlive: true });
  const sandbox = f.ports.sandbox!, startModule = sandbox.startModule!;
  let stopping: Promise<void> | undefined;
  sandbox.startModule = input => {
    const process = startModule(input);
    queueMicrotask(() => { stopping = f.supervisor.stop(); });
    return process;
  };
  await f.supervisor.start();
  expect(stopping).toBeDefined();
  await stopping;
  expect(f.processes).toHaveLength(1);
  expect(f.processes[0]!.socket.destroyed).toBe(true);
  expect(await f.db.moduleRun.count()).toBeLessThanOrEqual(1);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toHaveLength(1);
  f.advance(60_000);
  await f.supervisor.reconcile();
  expect(f.processes).toHaveLength(1);
});
test("keepAlive starts at runtime start, restarts with backoff and pauses after three crashes", async () => {
  const f = await fixture({ keepAlive: true });
  await f.supervisor.start(); expect(f.processes).toHaveLength(1);
  for (let i = 0; i < 3; i++) {
    f.processes[i]!.kill();
    await until(async () => await f.db.moduleRun.count() === i + 1);
    // Let cleanup and restart scheduling finish.
    await Bun.sleep(20);
    f.advance(2 ** i * 1000 - 1); await Bun.sleep(10); expect(f.processes).toHaveLength(i + 1);
    f.advance(1);
    if (i < 2) await until(() => f.processes.length === i + 2 && f.supervisor.status(f.module.id, f.hash, true).state === "running");
  }
  await until(async () => (await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).status === "paused");
  expect((await notices(f.db, { kind: "module-paused" })).length).toBe(1);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ status: "unresolved", failures: 3, evidence: { phase: "process", exitCode: 1 } }]);
  f.advance(60_000); await Bun.sleep(20); expect(f.processes).toHaveLength(3);
});
test("[KERNEL-126] handler errors leave concurrent work and the serving instance intact", async () => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  const f = await fixture({ handler: async () => {
    if (++calls === 1) { entered.resolve(); await gate.promise; }
    else if (calls <= 4) throw Object.assign(new Error("bad event"), { code: [undefined, "failed", "unknown"][calls - 2] });
    return { result: "ok" };
  } });
  const pending = f.deliver();
  await entered.promise;
  try {
    for (let i = 0; i < 3; i++) await expect(f.deliver()).rejects.toMatchObject({ stage: "handler", message: "bad event" });
  } finally { gate.resolve(); }
  expect(await pending).toMatchObject({ result: { result: "ok" } });
  await f.deliver();
  expect(f.processes).toHaveLength(1);
  expect(await f.db.moduleRun.count({ where: { exitCode: 1 } })).toBe(3);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toEqual([]);
});
async function crashingFixture() {
  const f = await fixture({ handler: async () => {
    if (crash) f.processes.at(-1)!.kill();
    return { result: "wrong type" };
  } });
  let crash = false;
  return { ...f, crash: async () => {
    crash = true;
    try { await expect(f.deliver()).rejects.toMatchObject({ stage: "lost" }); }
    finally { crash = false; }
  } };
}
test("same-hash reactivation starts a fresh failure streak and incident", async () => {
  const f = await crashingFixture();
  await f.crash();
  await f.crash();
  const [old] = await moduleIncidents(f.db, f.module.workspaceId, f.module.id);
  const next = await f.db.$transaction(tx => recordModuleActivation(moduleContext(f.ports, f.module.workspaceId), tx, { moduleId: f.module.id, previousHash: f.hash, hash: f.hash }));
  await f.crash();
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active" });
  const incidents = await moduleIncidents(f.db, f.module.workspaceId, f.module.id);
  expect(incidents).toMatchObject([{ activationId: next.activationId, failures: 1, revision: 1 }, { id: old!.id, activationId: f.activation.activationId, failures: 2, revision: old!.revision }]);
  expect(incidents[0]!.id).not.toBe(old!.id);
  expect(await moduleFailurePolicy(f.db, { workspaceId: f.module.workspaceId, moduleId: f.module.id, hash: f.hash, activationId: next.activationId })).toMatchObject({ consecutiveFailures: 1, shouldPause: false });
});

test("supervisor restarts retain the activation's real crash streak and pause on the third exit", async () => {
  const f = await fixture({ keepAlive: true });
  let supervisor = f.supervisor;
  for (let i = 0; i < 3; i++) {
    await supervisor.start();
    expect(f.processes).toHaveLength(i + 1);
    f.processes[i]!.kill();
    if (i < 2) {
      await until(() => supervisor.status(f.module.id, f.hash, true).state === "backoff");
      await supervisor.stop();
      supervisor = createModuleSupervisor(f.ports, { timers: f.timers });
      const current = supervisor; cleanups.push(() => current.stop());
    } else await until(async () => (await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).status === "paused");
  }
  expect(await f.db.moduleRun.count()).toBe(3);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ failures: 3, activationId: f.activation.activationId, status: "unresolved" }]);
  await supervisor.reconcile();
  expect(f.processes).toHaveLength(3);
});

test.each(["before", "between"] as const)("output mismatches %s execution failures never count toward the pause", async placement => {
  const f = await crashingFixture();
  const mismatch = () => f.supervisor.deliver(f.module.id, f.hash, event, { validateResult: () => "module_output_mismatch" });
  if (placement === "before") { await mismatch(); await mismatch(); }
  await f.crash();
  if (placement === "between") { await mismatch(); await mismatch(); }
  await f.crash();
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active" });
  expect(await moduleFailurePolicy(f.db, { workspaceId: f.module.workspaceId, moduleId: f.module.id, hash: f.hash, activationId: f.activation.activationId })).toMatchObject({ consecutiveFailures: 2 });
  await f.crash();
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "paused" });
});

test.each([true, false])("[KERNEL-126] concurrent failures consume one restart attempt (retainHistory %s)", async retainHistory => {
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const f = await fixture({ keepAlive: true, handler: async () => {
    if (++calls === 3) f.processes[0]!.kill();
    await gate.promise;
    return {};
  } });
  await f.supervisor.start();
  const deliver = () => f.supervisor.deliver(f.module.id, f.hash, event, { retainHistory });
  const results = await Promise.allSettled([deliver(), deliver(), deliver()]);
  gate.resolve();
  expect(results.map(result => result.status === "rejected" && result.reason.stage).sort()).toEqual(["lost", "lost", "lost"]);
  expect(await f.db.moduleRun.count({ where: { error: { not: null } } })).toBe(retainHistory ? 3 : 1);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([
    { failures: 1, deliveryUnknown: true, status: "retrying" },
  ]);
  expect(await moduleFailurePolicy(f.db, { workspaceId: f.module.workspaceId, moduleId: f.module.id, hash: f.hash,
    activationId: f.activation.activationId })).toMatchObject({ consecutiveFailures: 1 });
  f.advance(1000);
  await until(() => f.processes.length === 2 && f.supervisor.status(f.module.id, f.hash, true).state === "running");
  expect(calls).toBe(3);
});
test("one real exit seen by both the socket and process observers counts once", async () => {
  const f = await fixture({ keepAlive: true });
  await f.supervisor.start();
  f.processes[0]!.kill();
  await until(() => f.supervisor.status(f.module.id, f.hash, true).state === "backoff");
  await Bun.sleep(60);
  expect(await f.db.moduleRun.count()).toBe(1);
  expect(await f.db.audit.count({ where: { kind: "module_execution_result" } })).toBe(0);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ failures: 1, revision: 1 }]);
  expect(await moduleFailurePolicy(f.db, { workspaceId: f.module.workspaceId, moduleId: f.module.id, hash: f.hash, activationId: f.activation.activationId })).toMatchObject({ consecutiveFailures: 1 });
});

test.each([{ stateless: true as const }, { keepAlive: true, listen: "/api/example" }])(
  "[KERNEL-239] only stateless failures can restore the complete stable generation (%j)", async options => {
  const f = await fixture({ ...options, handler: async () => ({ result: "ok" }) });
  const { storeTestModuleMaterial } = await import("../__testing__/module-release-test-fixture");
  const { activateIn, installedGeneration } = await import("./module-generation");
  const { recordModuleExecution } = await import("./module-failure-policy");
  const { pauseFailedModule } = await import("./module-effects");
  const { workspaceId, id: moduleId } = f.module, context = moduleContext(f.ports, workspaceId);
  const stable = await installedGeneration(f.db, workspaceId);
  await f.deliver();
  async function select(label: string) {
    const hash = await storeTestModuleMaterial(context.platform, f.manifest, label);
    await f.db.moduleVersion.create({ data: { moduleId, hash, manifest: f.manifest, status: "approved", source: "user", intent: {}, report: {} } });
    return f.db.$transaction(tx => activateIn(context, tx, { moduleId, hash, reason: "activate" }));
  }
  await select("unverified");
  const { activationId, candidateHash: hash } = await select("failed");
  const execution = { workspaceId, moduleId, hash, activationId, triggerId: "process", firedAt: f.ports.now() };
  for (const resultId of ["one", "two", "three"]) {
    await recordModuleExecution(f.db, { ...execution, now: f.ports.now(), resultId, outcome: "failure" });
    await pauseFailedModule(f.ports, execution, resultId);
  }
  const recovered = await installedGeneration(f.db, workspaceId);
  if (options.stateless) {
    expect(recovered).toMatchObject({ generationId: stable.generationId, modules: [{ activeHash: f.hash, status: "active" }] });
  } else {
    expect(recovered).toMatchObject({ modules: [{ activeHash: hash, status: "paused", runtimeHold: "fault" }] });
  }
  expect(await f.db.generation.count()).toBe(3);
  expect(await f.db.publication.count()).toBe(options.stateless ? 4 : 3);
});

test("[KERNEL-245] a workspace with no publications cannot run projected rows", async () => {
  const f = await fixture({ keepAlive: true, listen: "/api/example" });
  await f.db.workspace.update({ where: { id: f.module.workspaceId }, data: { publicationId: null } });
  await f.db.publication.deleteMany();
  await f.supervisor.reconcile();
  await expect(f.deliver()).rejects.toThrow("not active");
  expect(await f.supervisor.listener("/api/example")).toBeNull();
  expect(await f.supervisor.knownListener("/api/example")).toBe(false);
  expect(f.processes).toHaveLength(0);
  expect(await f.db.moduleRun.count()).toBe(0);
});

test("[KERNEL-245] repair restores only declared software and settings and never releases holds or fences", async () => {
  const f = await fixture({ keepAlive: true }), id = f.module.id, workspaceId = f.module.workspaceId;
  const fence = f.ports.now();
  const original = await f.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  await f.db.workspace.update({ where: { id: workspaceId }, data: { settings: { timezone: "UTC", moduleSettings: { stale: {} } } } });
  await f.db.module.update({ where: { id }, data: { activeHash: null, status: "paused" } });
  await f.supervisor.reconcile();
  expect(f.processes).toHaveLength(1);
  expect(await f.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).toMatchObject({ settings: original.settings, publicationId: original.publicationId });
  for (const runtimeHold of ["fault", "restore", "remove"]) {
    await f.db.module.update({ where: { id }, data: { status: "active", activeHash: "b".repeat(64), runtimeHold, executionFenceAt: fence } });
    await f.supervisor.reconcile();
    expect(await f.db.module.findUniqueOrThrow({ where: { id } })).toMatchObject({ activeHash: f.hash, status: "paused", runtimeHold, executionFenceAt: fence });
    await expect(f.deliver()).rejects.toThrow("not active");
  }
  await f.db.module.update({ where: { id }, data: { status: "migrating", activeHash: null } });
  await f.supervisor.reconcile();
  expect((await f.db.module.findUniqueOrThrow({ where: { id } })).activeHash).toBeNull();
  expect(await f.db.publication.count()).toBe(1);
});

test("[KERNEL-245] a projected active row cannot run outside the selected generation", async () => {
  const f = await fixture({ handler: async () => ({ result: "ok" }) });
  const { installedGeneration } = await import("./module-generation");
  const workspaceId = f.module.workspaceId;
  const initial = await installedGeneration(f.db, workspaceId);
  await f.deliver();
  expect((await f.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).stableGenerationId).toBe(initial.generationId);
  await f.db.module.update({ where: { id: f.module.id }, data: { dataSchema: 2 } });
  await f.supervisor.reconcile();
  await expect(f.deliver()).rejects.toThrow("not active");
  expect(await f.db.publication.count()).toBe(1);
  await f.db.module.update({ where: { id: f.module.id }, data: { dataSchema: 1 } });
  await f.db.workspace.update({ where: { id: workspaceId }, data: { publicationId: null } });
  await expect(f.deliver()).rejects.toThrow("not active");
});

test("[KERNEL-243] [KERNEL-232] history and stability wait for unchanged members to serve the new publication", async () => {
  const f = await fixture({ handler: async () => ({ result: "ok" }) });
  const { currentGeneration } = await import("./generation-preview");
  const { activateIn } = await import("./module-generation");
  const { storeTestModuleMaterial } = await import("../__testing__/module-release-test-fixture");
  const { workspaceId } = f.module, context = moduleContext(f.ports, workspaceId);
  const current = () => currentGeneration(f.ports, workspaceId);
  await f.deliver();
  const previous = (await current()).stableGenerationId;
  const other = await f.db.module.create({ data: { workspaceId, name: "other" } });
  const manifest = { ...f.manifest, name: other.name }, hash = await storeTestModuleMaterial(context.platform, manifest);
  await f.db.moduleVersion.create({ data: { moduleId: other.id, hash, manifest, status: "approved", source: "user", intent: {}, report: {} } });
  await f.db.$transaction(tx => activateIn(context, tx, { moduleId: other.id, hash, reason: "activate" }));
  await f.supervisor.deliver(other.id, hash, event);
  const pending = await current();
  expect(pending).toMatchObject({ stableGenerationId: previous, last: { status: "awaiting-verification", observations: [
    { name: "example", status: "awaiting-verification" }, { name: "other", status: "verified" },
  ] } });
  await f.deliver();
  expect(await current()).toMatchObject({ stableGenerationId: pending.generationId, last: { status: "observed" } });
});

test("[CONFIG-005] preview and apply deliver native nested settings to the next event", async () => {
  registerSystemModules();
  const { selectedConfig } = await import("./config-workspace");
  const { writeWorkspace } = await import("@chrona/runtime-config/workspace");
  const schema = { type: "object", additionalProperties: false, default: {}, properties: {
    "example.card": { type: "object", additionalProperties: false, properties: {
      order: { type: "array", items: { type: "string" } }, disabled: { type: "array", items: { type: "string" } },
    }, "x-chrona-disjoint-lists": ["order", "disabled"] },
  } };
  const f = await fixture({ settingsSchema: { display: { title: "Display", description: "Display", scope: "module", apply: "next-task", schema } },
    handler: async ({ params }) => ({ result: params.display }) });
  const { workspaceId } = f.module;
  await f.db.module.update({ where: { id: f.module.id }, data: { dataSchema: f.manifest.data.schema } });
  f.ports.configDir = f.ports.dataDir;
  const active = (await selectedConfig(moduleContext(f.ports, workspaceId)))!;
  await writeWorkspace(f.ports.configDir, undefined, active.snapshot, active.lock);
  const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner", via: null } as const };
  const { revision, baseline } = (await callSync(f.ports, owner, "config.read", {})).output as Record<string, string>;
  const input = (disabled: string[]) => ({ revision, baseline, change: { name: "example",
    settings: { display: { "example.card": { order: ["b", "a"], disabled } } } } });
  await expect(callSync(f.ports, owner, "config.preview", input(["a"]))).rejects.toThrow("settings.display.example.card.disabled[0]");
  const { output } = await callSync(f.ports, owner, "config.preview", input([]));
  const { plan } = output as { plan: { planId: string; impacts: object[] } };
  expect(plan.impacts).toContainEqual({ module: "example", field: "display", apply: "next-task" });
  await callSync(f.ports, owner, "config.apply", { ...input([]), planId: plan.planId }, { key: "nested" });
  expect(await f.deliver()).toMatchObject({ result: { result: input([]).change.settings.display } });
});

test("[KERNEL-243] [KERNEL-241] only a successful business event sent with new settings verifies that revision", async () => {
  const { activateGeneration } = await import("./module-generation");
  const { buildGeneration } = await import("./generation-store");
  const { generationHistory } = await import("./generation-preview");
  let entered = false, finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ settingsSchema: { count: { title: "Count", scope: "module", apply: "next-task", schema: { type: "number", default: 3 }, description: "Count" } },
    handler: async ({ params }) => { if (params.count === 3) { entered = true; await gate; } return { result: params.count }; } });
  const { workspaceId } = f.module, context = moduleContext(f.ports, workspaceId);
  const history = async () => (await generationHistory(f.db, workspaceId)).slice(0, 1);
  const old = f.deliver();
  try {
    await until(() => entered);
    await f.db.module.update({ where: { id: f.module.id }, data: { dataSchema: f.manifest.data.schema } });
    const source = "export default {modules:{example:{count:7}}};";
    const target = await buildGeneration(context, { sources: { "chrona.config.ts": source } }, { example: f.hash });
    await activateGeneration(context, target.id);
  } finally { finish(); }
  expect(await old).toMatchObject({ result: { result: 3 } });
  expect(await history()).toMatchObject([{ status: "awaiting-verification" }]);
  await f.supervisor.deliver(f.module.id, f.hash, event, { validateResult: () => "invalid" });
  expect(await history()).toMatchObject([{ status: "awaiting-verification" }]);
  const state = () => f.db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  expect((await state()).stableGenerationId).toBeNull();
  expect(await f.deliver()).toMatchObject({ result: { result: 7 } });
  expect(await history()).toMatchObject([{ status: "observed", observations: [{ name: "example", status: "verified" }] }]);
  await f.deliver();
  const stable = await f.db.publication.findFirstOrThrow({ where: { id: (await state()).publicationId! } });
  expect(stable.observed).toEqual({ example: f.hash });
  expect((await state()).stableGenerationId).toBe(stable.generationId);
  const sources = { "chrona.config.ts": "export default {modules:{example:{count:9}}};" };
  const next = await buildGeneration(context, { sources }, { example: f.hash });
  await activateGeneration(context, next.id);
  expect((await state()).stableGenerationId).toBe(stable.generationId);
  expect(next.id).not.toBe(stable.generationId);
  expect(f.processes).toHaveLength(1);
});
test("[KERNEL-221] independent tools finish on their own versions before the old material is released", async () => {
  let finish!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ stateless: true, handler: async (_event, _call, input) => {
    if (input.codeDir.endsWith(f.hash)) { entered = true; await gate; }
    return { result: input.codeDir };
  } });
  for (const change of [{ content: true }, { uses: ["notify.send"] }, { storage: { items: { kind: "kv" } } }]) {
    expect(moduleManifestSchema.safeParse({ ...f.manifest, ...change }).success).toBe(false);
  }
  const old = f.deliver();
  try {
    await until(() => entered);
    const next = await installTestModuleVersion(f.ports, f.module, f.manifest, "v2");
    const reply = await f.supervisor.deliver(f.module.id, next, event);
    expect(reply).toMatchObject({ result: { result: expect.stringContaining(next) } });
    expect(f.supervisor.liveHashes()).toEqual(new Set([f.hash, next]));
    expect(f.processes[0]!.socket.destroyed).toBe(false);
  } finally { finish(); }
  expect(await old).toMatchObject({ result: { result: expect.stringContaining(f.hash) } });
  await until(() => !f.supervisor.liveHashes().has(f.hash));
});
test("version switch waits for the old event to drain and process stop before delivering new events", async () => {
  let finish!: () => void, entered = false, settled = false, nextSettled = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ handler: async (_event, _call, input) => { if (input.codeDir.endsWith(f.hash)) { entered = true; await gate; } return { result: input.codeDir }; } });
  // Observe both requests immediately, then release the old event after verifying the new one waits.
  const old = f.deliver().then(reply => { settled = true; return { reply }; }, error => { settled = true; return { error }; });
  try {
    await until(() => entered);
    const nextHash = await installTestModuleVersion(f.ports, f.module, f.manifest, "v2");
    const next = f.supervisor.deliver(f.module.id, nextHash, event).then(reply => { nextSettled = true; return { reply }; }, error => {
      nextSettled = true; return { error }; });
    await until(() => f.supervisor.status(f.module.id, nextHash, false).state === "stopping");
    expect(nextSettled).toBe(false);
    expect(settled).toBe(false);
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.socket.destroyed).toBe(false);
    finish();
    expect(await old).toMatchObject({ reply: { result: { result: expect.stringContaining(f.hash) } } });
    expect(await next).toMatchObject({ reply: { result: { result: expect.stringContaining(nextHash) } } });
    expect(f.processes).toHaveLength(2);
    expect(f.processes[1]!.input.dataDir).toBe(f.processes[0]!.input.dataDir);
  } finally {
    finish();
  }
  await f.supervisor.stop(); expect(f.processes.every(process => process.socket.destroyed)).toBe(true);
});
test.each(["same activation", "new hash", "new activation"])("rejected exit retains ownership and blocks %s without automatic restart", async replacement => {
  const f = await fixture({ keepAlive: true });
  const unknown = new Error("synthetic descendant stop unknown");
  f.expectStopErrors(unknown);
  await f.supervisor.start();
  f.processes[0]!.rejectExit(unknown);
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).length === 1);
  expect(f.supervisor.status(f.module.id, f.hash, true)).toMatchObject({ state: "unknown", pid: 1, error: expect.stringContaining(unknown.message) });
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ status: "unresolved", failures: 1, evidence: { phase: "process", exitCode: null } }]);
  // No restart timer survives an unknown exit; the polling loop is still present.
  expect(f.pending()).toEqual([30_000]);
  f.advance(1000);
  const errors = spyOn(console, "error");
  await f.supervisor.reconcile();
  expect(errors.mock.calls.some(([line]) => String(line).includes('"event":"reconcile.module_failed"') && String(line).includes(unknown.message))).toBe(true);
  errors.mockRestore();
  expect(f.processes).toHaveLength(1);
  const hash = replacement === "new hash" ? await installTestModuleVersion(f.ports, f.module, f.manifest, "v2") : f.hash;
  if (replacement !== "same activation") await f.db.$transaction(tx => recordModuleActivation(moduleContext(f.ports, f.module.workspaceId), tx, { moduleId: f.module.id, previousHash: f.hash, hash }));
  await expect(f.supervisor.deliver(f.module.id, hash, event)).rejects.toMatchObject({ stage: "unavailable", message: unknown.message });
  await expect(f.supervisor.settleModule(f.module.id)).rejects.toBe(unknown);
  await expect(f.supervisor.stop()).rejects.toMatchObject({ name: "AggregateError", errors: [unknown] });
  expect(f.supervisor.status(f.module.id, hash, true)).toMatchObject({ state: "unknown", pid: 1 });
  expect(f.processes).toHaveLength(1);
  expect(await f.db.moduleRun.count()).toBe(1);
  expect(f.pending()).toEqual([]);
});

test("exit rejection before authentication retains startup ownership and blocks retry", async () => {
  const f = await fixture();
  const unknown = new Error("synthetic startup stop unknown");
  f.expectStopErrors(unknown);
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    const process = start(input);
    f.processes[0]!.rejectExit(unknown);
    return process;
  };
  await expect(f.deliver()).rejects.toMatchObject({ stage: "unavailable", message: unknown.message });
  expect(f.supervisor.status(f.module.id, f.hash, false)).toMatchObject({ state: "unknown", pid: 1 });
  await expect(f.deliver()).rejects.toMatchObject({ stage: "unavailable", message: unknown.message });
  expect(f.processes).toHaveLength(1);
  expect(await f.db.moduleRun.count()).toBe(1);
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ status: "unresolved", evidence: { phase: "start", exitCode: null } }]);
  expect(f.pending()).toEqual([]);
});

test("in-flight exit rejection reports lost delivery and retains ownership without replay", async () => {
  const unknown = new Error("synthetic in-flight stop unknown");
  let deliveries = 0;
  const f = await fixture({ keepAlive: true, handler: async () => { deliveries++; f.processes[0]!.rejectExit(unknown); return {}; } });
  f.expectStopErrors(unknown);
  await expect(f.deliver()).rejects.toMatchObject({ stage: "lost", message: unknown.message });
  await expect(f.deliver()).rejects.toMatchObject({ stage: "unavailable", message: unknown.message, cause: unknown });
  expect(f.supervisor.status(f.module.id, f.hash, true)).toMatchObject({ state: "unknown", pid: 1 });
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toMatchObject([{ status: "unresolved", failures: 1, deliveryUnknown: true, evidence: { phase: "event", delivery: "lost", exitCode: null } }]);
  f.advance(60_000);
  expect(f.pending()).toEqual([]);
  expect(f.processes).toHaveLength(1);
  expect(deliveries).toBe(1);
  expect(await f.db.moduleRun.count()).toBe(1);
});

test("stop aggregates every unknown owner while still stopping healthy modules", async () => {
  const f = await fixture({ keepAlive: true });
  const others: { id: string; hash: string }[] = [];
  for (const name of ["second", "healthy"]) {
    const module = await f.db.module.create({ data: { workspaceId: f.module.workspaceId, name, activeHash: f.hash } });
    const hash = await installTestModuleVersion(f.ports, module, { ...f.manifest, name });
    others.push({ id: module.id, hash });
  }
  const unknowns = [new Error("synthetic first stop unknown"), new Error("synthetic second stop unknown")];
  f.expectStopErrors(...unknowns);
  await f.supervisor.reconcile();
  expect(f.processes).toHaveLength(3);
  const first = f.processes.find(process => process.input.dataDir.endsWith(f.module.id))!;
  const second = f.processes.find(process => process.input.dataDir.endsWith(others[0]!.id))!;
  const healthy = f.processes.find(process => process.input.dataDir.endsWith(others[1]!.id))!;
  first.rejectExit(unknowns[0]!);
  second.rejectExit(unknowns[1]!);
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).length === 1 && (await moduleIncidents(f.db, f.module.workspaceId, others[0]!.id)).length === 1);
  expect(healthy.socket.destroyed).toBe(false);
  const logs: string[] = [];
  const logging = spyOn(console, "error").mockImplementation(line => { logs.push(String(line)); });
  try { await expect(f.supervisor.stop()).rejects.toBeInstanceOf(AggregateError); }
  finally { logging.mockRestore(); }
  const failures = logs.map(line => JSON.parse(line)).filter(item => item.event === "module.shutdown.failed");
  expect(failures.sort((a, b) => a.module.localeCompare(b.module))).toEqual([
    { component: "module-supervisor", event: "module.shutdown.failed", module: "example", moduleId: f.module.id, hash: f.hash, pid: f.processes.indexOf(first) + 1, error: String(unknowns[0]) },
    { component: "module-supervisor", event: "module.shutdown.failed", module: "second", moduleId: others[0]!.id, hash: others[0]!.hash, pid: f.processes.indexOf(second) + 1, error: String(unknowns[1]) },
  ]);
  expect(healthy.socket.destroyed).toBe(true);
  for (const moduleId of [f.module.id, others[0]!.id]) expect(f.supervisor.status(moduleId, f.hash, true)).toMatchObject({ state: "unknown" });
  expect(f.pending()).toEqual([]);
});

test("tool events overlap and declared calls retain their delivery receipts", async () => {
  let active = 0, maximum = 0;
  const f = await fixture({ uses: ["notify.send"], handler: async (_event, call) => {
    maximum = Math.max(maximum, ++active);
    const reply = await call("call", { target: "notify.send", args: { key: "key", level: "now", title: "Title", body: "Body" }, mode: "async", key: "key" } as never);
    await Bun.sleep(5); active--; return { result: reply };
  } });
  await installNotifyTarget(f.ports, f.module.workspaceId, true);
  const replies = await Promise.all([f.deliver(), f.deliver()]);
  expect(maximum).toBe(2); expect(f.processes).toHaveLength(1);
  expect(replies[0]).toMatchObject({ result: { result: { result: { status: "queued", duplicate: false } } } });
  expect(await f.db.moduleCall.count({ where: { method: "call", status: { not: "rejected" } } })).toBe(0);
});
test("duplicate keys return duplicate and a different event does not swallow the next notification", async () => {
  // Keys scoped to the event, as the SDK shorthands send them.
  const f = await fixture({ handler: async (event, call) => ({ result: await call("call", { target: "notify.send", args: { key: `${event.trigger.firedAt}:key`, level: "now", title: "Title", body: "Body" }, mode: "async", key: `${event.trigger.firedAt}:key` } as never) }) });
  await installNotifyTarget(f.ports, f.module.workspaceId, true);
  expect(await f.deliver()).toMatchObject({ result: { result: { result: { status: "queued", duplicate: false } } } });
  await callsSettled(f.ports);
  const first = await f.db.moduleInvocation.findFirstOrThrow({ where: { target: "notify", tool: "send" } });
  expect(first).toMatchObject({ status: "succeeded", attempts: 1 });
  expect(await f.deliver()).toMatchObject({ result: { result: { result: { callId: first.id, status: "succeeded", duplicate: true } } } });
  expect(await f.db.moduleInvocation.count({ where: { target: "notify", tool: "send" } })).toBe(1);
  await f.supervisor.deliver(f.module.id, f.hash, { ...event, trigger: { ...event.trigger, firedAt: "2026-10-22T00:00:00Z" } });
  await callsSettled(f.ports);
  expect((await notices(f.db)).length).toBe(2);
  expect(await f.db.moduleInvocation.count({ where: { target: "notify", tool: "send", status: "succeeded", attempts: 1 } })).toBe(2);
  expect(await f.db.moduleCall.count({ where: { method: "call", status: { not: "rejected" } } })).toBe(0);
});

test("crash evidence is attributed, backoff cannot be bypassed, and reconnect remains unverified until a real call succeeds", async () => {
  const f = await fixture({ keepAlive: true });
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => ({ ...start(input), stderr: () => "panic: Failed to start HTTP Client thread; password=example-private" });
  await f.supervisor.start();
  f.processes[0]!.kill();
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).length === 1);
  await until(() => f.supervisor.status(f.module.id, f.hash, true).state === "backoff");
  await expect(f.deliver()).rejects.toMatchObject({ stage: "unavailable" });
  expect(await f.db.moduleRun.count()).toBe(1);
  const [failure] = await moduleIncidents(f.db, f.module.workspaceId, f.module.id);
  expect(failure).toMatchObject({ status: "retrying", evidence: { pid: 1, exitCode: 1 } });
  expect(failure!.evidence.stderr).toContain("HTTP Client thread");
  expect(failure!.evidence.stderr).not.toContain("example-private");
  f.advance(1000);
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]?.status === "verifying");
  await f.deliver();
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ status: "recovered", failures: 1 });
  await f.supervisor.stop();
  expect(f.supervisor.status(f.module.id, f.hash, true)).toEqual({ state: "unobserved", pid: null });
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]!.status).toBe("recovered");
});

test("lost in-flight delivery is never replayed and remains marked uncertain after functionality recovers", async () => {
  let calls = 0;
  const f = await fixture({ keepAlive: true, handler: async () => { calls++; if (calls === 1) f.processes[0]!.kill(); return {}; } });
  await expect(f.deliver()).rejects.toMatchObject({ stage: "lost" });
  expect(calls).toBe(1);
  const [failure] = await moduleIncidents(f.db, f.module.workspaceId, f.module.id);
  expect(failure).toMatchObject({ status: "retrying", deliveryUnknown: true, evidence: { phase: "event", delivery: "lost", exitCode: 1, triggerId: "tool:daily" } });
  expect(failure!.evidence.runId).toBe((await f.db.moduleRun.findFirstOrThrow()).id);
  f.advance(1000);
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]?.status === "verifying");
  expect(calls).toBe(1);
  await f.deliver();
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ status: "recovered", deliveryUnknown: true });
});

test("startup failures capture evidence, retry only finitely and pause without a connected process", async () => {
  const f = await fixture({ keepAlive: true });
  let starts = 0;
  f.ports.sandbox!.startModule = () => { starts++; throw new Error("Runtime failed to launch"); };
  await f.supervisor.start();
  for (const delay of [1000, 2000]) {
    f.advance(delay);
    await until(() => starts === (delay === 1000 ? 2 : 3));
    await until(async () => await f.db.moduleRun.count() === starts);
    await Bun.sleep(20);
  }
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ failures: 3, status: "unresolved", evidence: { phase: "start", pid: null } });
  f.advance(60_000); await f.supervisor.reconcile(); expect(starts).toBe(3);
});

test("an idle disconnected channel is detected even when the module process has not exited", async () => {
  const f = await fixture({ keepAlive: true });
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    const peer = start(input);
    let finish!: (exit: { code: number | null; signal: string | null }) => void;
    return { ...peer, exited: new Promise(resolve => { finish = resolve; }), kill() { peer.kill(); finish({ code: null, signal: "SIGKILL" }); } };
  };
  await f.supervisor.start();
  f.processes[0]!.kill();
  await until(async () => (await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).length === 1);
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ failures: 1, status: "retrying", evidence: { phase: "process", reason: "Module disconnected", signal: null } });
  await until(() => f.supervisor.status(f.module.id, f.hash, true).state === "backoff");
  expect(await f.db.moduleRun.count()).toBe(1);
});

test("a module terminated with Chrona (SIGTERM) is restarted without an incident", async () => {
  const f = await fixture({ keepAlive: true });
  const start = f.ports.sandbox!.startModule!;
  let starts = 0;
  f.ports.sandbox!.startModule = input => {
    starts++;
    const peer = start(input);
    return { ...peer, exited: peer.exited.then(() => ({ code: null, signal: "SIGTERM" })) };
  };
  await f.supervisor.start();
  f.processes[0]!.kill();
  await until(() => f.supervisor.status(f.module.id, f.hash, true).state === "backoff");
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toHaveLength(0);
  expect(await f.db.moduleRun.count()).toBe(0);
  f.advance(60_000); await until(() => starts === 2);
});
test("exit before handshake retains the real signal and stderr rather than the cleanup kill", async () => {
  const f = await fixture({ keepAlive: true });
  f.ports.sandbox!.startModule = () => ({ pid: 999, exited: Promise.resolve({ code: null, signal: "SIGABRT" }), stderr: () => "panic: runtime initialization", kill() {} });
  await f.supervisor.start();
  expect((await moduleIncidents(f.db, f.module.workspaceId, f.module.id))[0]).toMatchObject({ evidence: { phase: "start", pid: 999, signal: "SIGABRT", stderr: "panic: runtime initialization" } });
});

test("old-version failures cannot pause the newly activated version", async () => {
  let fail!: () => void;
  const gate = new Promise<void>(resolve => { fail = resolve; });
  const f = await fixture({ handler: async () => { await gate; throw new Error("old version failed"); } });
  for (let i = 0; i < 2; i++) await f.db.moduleRun.create({ data: { moduleId: f.module.id, hash: f.hash, triggerId: "daily", firedAt: f.ports.now(), exitCode: -1, error: "old failure" } });
  const request = f.deliver();
  await until(() => f.processes.length === 1);
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: "v2", manifest: f.manifest, source: "user", intent: {}, report: {}, status: "approved" } });
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: "v2" } });
  fail(); await expect(request).rejects.toThrow("old version failed");
  expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: "v2" });
  expect(await notices(f.db, { kind: "module-paused" })).toHaveLength(0);
});

test("normal lazy idle stop and administrative stop do not produce faults", async () => {
  const f = await fixture();
  await f.supervisor.start();
  expect(f.supervisor.status(f.module.id, f.hash, false).state).toBe("idle");
  await f.deliver();
  f.advance(600_000);
  await until(() => f.processes[0]!.socket.destroyed);
  await f.supervisor.stop();
  expect(await moduleIncidents(f.db, f.module.workspaceId, f.module.id)).toEqual([]);
});
test("register reaches opted-in modules once per version and again when a module they use changes version", async () => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-activated-");
  const workspace = await db.workspace.create({ data: { name: "activated" } });
  const create = async (name: string, label: string, extra: Record<string, unknown>) => {
    const module = await db.module.create({ data: { workspaceId: workspace.id, name } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "go", description: "go", parameters: { type: "object", properties: {} }, output: {} }], ...extra });
    const hash = await installTestModuleVersion({ db, dataDir }, module, manifest, label);
    return { ...module, activeHash: hash };
  };
  const web = await create("web", "w1", {}), app = await create("app", "a1", { requires: { "kernel.lifecycle": "^1.1.0" }, register: true, uses: ["web.*"] });
  const wildcard = await create("wildcard", "all1", { requires: { "kernel.lifecycle": "^1.1.0" }, register: true, uses: ["*"] });
  await create("quiet", "q1", { uses: ["web.page-set"] });
  const seen: string[] = [];
  const peer = testModuleProcess(async (event, _call, input) => { if (event.trigger.kind === "register") seen.push(input.codeDir.split("/").at(-1)!); return {}; });
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-11-02T12:00:00Z"), publicUrl: null, sandbox: { available: true, startModule: peer.startModule } };
  const supervisor = createModuleSupervisor(ports);
  cleanups.push(async () => { await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  await supervisor.reconcile(); await until(() => seen.length === 2);
  await supervisor.reconcile(); await Bun.sleep(50);
  expect(seen).toEqual([app.activeHash, wildcard.activeHash]);
  // web changes version: the app that uses it hears again; the module that did not opt in never does.
  await installTestModuleVersion({ db, dataDir }, web, moduleManifestSchema.parse((await db.moduleVersion.findFirstOrThrow({ where: { moduleId: web.id } })).manifest), "w2");
  await supervisor.reconcile(); await until(() => seen.length === 3);
  expect(seen).toEqual([app.activeHash, wildcard.activeHash, app.activeHash]);
});

test("[KERNEL-205] dependency registration waits for the old process to stop before delivering register", async () => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-activation-switch-");
  const workspace = await db.workspace.create({ data: { name: "activation-switch" } });
  const create = async (name: string, label: string, extra: Record<string, unknown>) => {
    const module = await db.module.create({ data: { workspaceId: workspace.id, name } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "go", description: "go", parameters: { type: "object", properties: {} }, output: {} }], ...extra });
    const hash = await installTestModuleVersion({ db, dataDir }, module, manifest, label);
    return { ...module, activeHash: hash, manifest };
  };
  const web = await create("web", "w1", { tools: [
    { name: "page-set", description: "Register a page", parameters: { type: "object", properties: {} }, output: {} },
    { name: "hold", description: "Hold an in-flight request", parameters: { type: "object", properties: {} }, output: {} },
  ] });
  await create("app", "a1", { requires: { "kernel.lifecycle": "^1.1.0" }, register: true, uses: ["web.page-set"] });
  let pageSets = 0, activations = 0, release!: () => void, markHold!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), holdEntered = new Promise<void>(resolve => { markHold = resolve; });
  const peer = testModuleProcess(async (event, call, input) => {
    if (input.identity.name === "web" && event.trigger.kind === "tool" && event.trigger.id === "page-set") { pageSets++; return {}; }
    if (input.identity.name === "web" && event.trigger.kind === "tool" && event.trigger.id === "hold") { markHold(); await gate; return {}; }
    if (input.identity.name === "app" && event.trigger.kind === "register") {
      activations++;
      const response = await call("call", { target: "web.page-set", args: {}, mode: "sync", reply: false });
      if (response && typeof response === "object" && "error" in response) throw new Error("web.page-set failed");
    }
    return {};
  }, undefined, { deferExit: true });
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-12-13T12:00:00Z"), publicUrl: null,
    sandbox: { available: true, startModule: peer.startModule } };
  const supervisor = moduleSupervisor(ports);
  cleanups.push(async () => { release(); await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  try {
    await supervisor.reconcile();
    await until(() => pageSets === 1);

    const held = supervisor.deliver(web.id, web.activeHash!, { ...event, trigger: { kind: "tool", id: "hold", args: {}, caller: { kind: "owner", via: null }, firedAt: ports.now().toISOString() } });
    await holdEntered;
    const oldWeb = peer.processes.find(process => process.input.identity.name === "web")!;
    const webClosed = new Promise<void>(resolve => oldWeb.socket.once("close", () => resolve()));
    const webV2 = await installTestModuleVersion({ db, dataDir }, web, web.manifest, "w2");
    await supervisor.reconcile();
    await until(() => activations === 2);
    expect(pageSets).toBe(1);
    expect(oldWeb.socket.destroyed).toBe(false);

    release();
    await held;
    await Promise.race([webClosed, Bun.sleep(3000).then(() => { throw new Error("old process socket did not close"); })]);
    expect(pageSets).toBe(1);
    expect(peer.processes.filter(process => process.input.identity.name === "web")).toHaveLength(1);
    const probe = supervisor.deliver(web.id, webV2, { ...event, trigger: { kind: "tool", id: "page-set", args: {},
      caller: { kind: "owner", via: null }, firedAt: ports.now().toISOString() } }, { timeoutMs: 250 });
    await expect(probe).rejects.toMatchObject({ stage: "unavailable" });
    expect(pageSets).toBe(1);
    expect(peer.processes.filter(process => process.input.identity.name === "web")).toHaveLength(1);
    oldWeb.resolveExit();
    await until(() => pageSets === 2);
    expect(oldWeb.socket.destroyed).toBe(true);
    expect(activations).toBe(2);
    expect(peer.processes.some(process => process.input.identity.name === "web" && process.input.codeDir.endsWith(webV2))).toBe(true);
  } finally {
    release();
    const stopping = supervisor.stop();
    for (const process of peer.processes) process.resolveExit();
    await stopping;
  }
});

test("[KERNEL-205] a concurrent delivery cannot bypass a keepAlive startup failure before backoff", async () => {
  const f = await fixture({ keepAlive: true }), peer = testModuleProcess(async () => ({}));
  let holdLookup = false, releaseLookup!: () => void, markLookup!: () => void;
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
  const lookupEntered = new Promise<void>(resolve => { markLookup = resolve; });
  const findFirst = f.db.moduleActivation.findFirst.bind(f.db.moduleActivation);
  Object.defineProperty(f.db.moduleActivation, "findFirst", { configurable: true, value: async (args: Parameters<typeof findFirst>[0]) => {
    if (holdLookup) { holdLookup = false; markLookup(); await lookupGate; }
    return findFirst(args);
  } });
  let failStart = true;
  f.ports.sandbox!.startModule = input => {
    if (failStart) { failStart = false; holdLookup = true; throw new Error("synthetic keepAlive startup failure"); }
    return peer.startModule(input);
  };
  const starting = f.supervisor.start();
  try {
    await lookupEntered;
    expect(f.supervisor.status(f.module.id, f.hash, true).state).toBe("backoff");
    await expect(f.deliver()).rejects.toMatchObject({ stage: "unavailable" });
    releaseLookup();
    await starting;
    expect(f.supervisor.status(f.module.id, f.hash, true).state).toBe("backoff");
    f.advance(1000);
    await until(() => peer.processes.length === 1);
    expect(peer.processes).toHaveLength(1);
  } finally {
    releaseLookup();
    await f.supervisor.stop();
  }
});

test("[KERNEL-205] a timed-out ownership wait never dispatches after the old instance stops", async () => {
  let finish!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture({ handler: async (_event, _call, input) => { if (input.codeDir.endsWith(f.hash)) { entered = true; await gate; } return {}; } });
  try {
    const old = f.deliver();
    await until(() => entered);
    const nextHash = await installTestModuleVersion(f.ports, f.module, f.manifest, "timeout-v2");
    const next = f.supervisor.deliver(f.module.id, nextHash, event, { timeoutMs: 1000, deadline: f.ports.now().getTime() + 5000 });
    await until(() => f.supervisor.status(f.module.id, nextHash, false).state === "stopping");
    f.advance(1000);
    await expect(next).rejects.toMatchObject({ stage: "unavailable" });
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.socket.destroyed).toBe(false);
    finish();
    await old;
    await f.supervisor.stop();
    expect(f.processes).toHaveLength(1);
  } finally { finish(); }
});

test("[KERNEL-205] an unsent timeout leaves the healthy module process available", async () => {
  let release!: () => void, markDispatch!: () => void, markDispatchDone!: () => void, handled = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const dispatchEntered = new Promise<void>(resolve => { markDispatch = resolve; });
  const dispatchDone = new Promise<void>(resolve => { markDispatchDone = resolve; });
  const f = await fixture({ handler: async () => { handled++; return {}; } });
  try {
    const pending = f.supervisor.deliver(f.module.id, f.hash, event, { timeoutMs: 1000, dispatch: async send => {
      markDispatch(); await gate; try { send(); } finally { markDispatchDone(); }
    } });
    await dispatchEntered;
    f.advance(1000);
    await expect(pending).rejects.toMatchObject({ stage: "unavailable" });
    release();
    await dispatchDone;
    expect((await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.module.id } })).output).toBeNull();
    expect(handled).toBe(0);
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.socket.destroyed).toBe(false);
    await f.deliver();
    expect(handled).toBe(1);
    expect(f.processes).toHaveLength(1);
  } finally { release(); }
});

test("[KERNEL-205] the final send fence rejects a dispatch released after its deadline", async () => {
  let now = Date.UTC(2026, 9, 21), release!: () => void, markDispatch!: () => void, markDone!: () => void, handled = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { markDispatch = resolve; });
  const done = new Promise<void>(resolve => { markDone = resolve; });
  const f = await fixture({ handler: async () => { handled++; return {}; } });
  f.ports.now = () => new Date(now);
  try {
    const pending = f.supervisor.deliver(f.module.id, f.hash, event, { timeoutMs: 1000, dispatch: async send => {
      markDispatch(); await gate; try { send(); } finally { markDone(); }
    } });
    await entered;
    now += 1001;
    release();
    await done;
    await expect(pending).rejects.toMatchObject({ stage: "unavailable" });
    f.advance(2000);
    expect(handled).toBe(0);
    expect(f.processes).toHaveLength(1);
    expect(f.processes[0]!.socket.destroyed).toBe(false);
    await f.deliver();
    expect(handled).toBe(1);
    expect(f.processes).toHaveLength(1);
  } finally { release(); }
});

test("[KERNEL-205] an unconfirmed stop during an ownership wait blocks the replacement", async () => {
  const f = await fixture();
  const unknown = new Error("synthetic retirement stop proof unknown");
  f.expectStopErrors(unknown);
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    const process = start(input), peer = f.processes.at(-1)!;
    return { ...process, kill: () => peer.rejectExit(unknown) };
  };
  await f.deliver();
  const nextHash = await installTestModuleVersion(f.ports, f.module, f.manifest, "unknown-stop-v2");
  await expect(f.supervisor.deliver(f.module.id, nextHash, event)).rejects.toMatchObject({ stage: "unavailable", message: unknown.message });
  expect(f.supervisor.status(f.module.id, nextHash, false)).toMatchObject({ state: "unknown", error: expect.stringContaining(unknown.message) });
  expect(f.processes).toHaveLength(1);
});

test.each(["before", "after"])("[KERNEL-016] independent IPC calls arriving %s retirement avoid a same-hash wait cycle", async timing => {
  type Call = Parameters<Parameters<typeof testModuleProcess>[0]>[1];
  const calls = new Map<string, Call>();
  const holding = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await fixture({ shared: true, uses: ["other.daily"], handler: async (_, call, input) => {
    if (timing === "after" && input.identity.name === "example" && calls.has("example")) {
      holding.resolve();
      await release.promise;
    } else calls.set(input.identity.name, call);
    return { result: {} };
  } });
  const other = await f.db.module.create({ data: { workspaceId: f.module.workspaceId, name: "other" } });
  const tools = f.manifest.tools.map(tool => ({ ...tool, visibility: ["modules", "owner"] }));
  let held: Promise<unknown> | undefined;
  for (const module of [f.module, other]) {
    const uses = module === other ? ["example.daily"] : ["other.daily"];
    const manifest = moduleManifestSchema.parse({ ...f.manifest, name: module.name, tools, uses });
    const hash = await installTestModuleVersion(f.ports, module, manifest, module.name);
    await f.supervisor.deliver(module.id, hash, event);
    if (timing === "after" && module === f.module) {
      held = f.supervisor.deliver(module.id, hash, event);
      await holding.promise;
    }
  }
  if (timing === "before") {
    const deliver = f.supervisor.deliver.bind(f.supervisor);
    const both = Promise.withResolvers<void>();
    let arrived = 0;
    f.supervisor.deliver = async (...args) => {
      if (++arrived === 2) both.resolve();
      await both.promise;
      return deliver(...args);
    };
  }
  for (const { id } of [f.module, other]) {
    await f.db.module.update({ where: { id }, data: { activationId: crypto.randomUUID() } });
  }
  const invoke = (from: string, moduleId: string) => calls.get(from)!("call", {
    target: { moduleId, tool: "daily" }, args: {}, mode: "sync", reply: false, timeoutMs: 3000,
  });
  const first = invoke("other", f.module.id);
  if (held) {
    try {
      await until(() => f.supervisor.status(f.module.id, null, false).state === "stopping");
      expect(await invoke("example", other.id)).toMatchObject({ error: { code: "unavailable", message: "Module is retiring" } });
    } finally {
      release.resolve();
      await held;
    }
    expect(await first).toMatchObject({ result: { output: {} } });
    return;
  }
  const second = invoke("example", other.id);
  expect(await Promise.race([first, second])).toMatchObject({ error: { code: "cycle" } });
  expect(await Promise.all([first, second])).toContainEqual(expect.objectContaining({ result: { output: {} } }));
});

test("[KERNEL-016] the retirement wait edge makes reentrant delivery fail cycle detection", () => {
  const delivery = () => ({ promise: Promise.resolve({} as never), waits: new Set<Delivery>() });
  const parent = delivery(), retiring = delivery();
  const shortWait = linkRetirementWait(parent, [retiring]), longWait = linkRetirementWait(parent, [retiring]);
  shortWait();
  expect(parent.waits.has(retiring)).toBe(true);
  const target = { barrier: parent, closing: false, deliveries: new Map() } as unknown as Instance;
  try {
    expect(() => trackDelivery(target, event, new Map([["retiring-run", retiring]]), "retiring-run", async () => ({} as never)))
      .toThrow("Call would wait on its own lifecycle barrier");
  } finally { longWait(); }
  expect(parent.waits.size).toBe(0);
});

test("[KERNEL-016] retirement waiting rejects a cycle back through the app activation barrier", async () => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/cms-retirement-cycle-");
  const workspace = await db.workspace.create({ data: { name: "retirement-cycle" } });
  const create = async (name: string, label: string, extra: Record<string, unknown>) => {
    const module = await db.module.create({ data: { workspaceId: workspace.id, name } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "go", description: "go", parameters: { type: "object", properties: {} }, output: {} }], ...extra });
    const hash = await installTestModuleVersion({ db, dataDir }, module, manifest, label);
    return { ...module, activeHash: hash, manifest };
  };
  const web = await create("web", "w1", { uses: ["app.go"], tools: [
    { name: "page-set", description: "Register a page", parameters: { type: "object", properties: {} }, output: {} },
    { name: "hold", description: "Hold an in-flight request", parameters: { type: "object", properties: {} }, output: {} },
  ] });
  const app = await create("app", "a1", { requires: { "kernel.lifecycle": "^1.1.0" }, register: true, uses: ["web.page-set"], tools: [
    { name: "go", description: "go", visibility: ["modules", "owner"], parameters: { type: "object", properties: {} }, output: {} },
  ] });
  let pageSets = 0, activations = 0, cycleCode: string | undefined, pageSetCode: string | undefined, release!: () => void, markHold!: () => void, markCallApp!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), holdEntered = new Promise<void>(resolve => { markHold = resolve; });
  const appCallStarted = new Promise<void>(resolve => { markCallApp = resolve; });
  const peer = testModuleProcess(async (event, call, input) => {
    const isWebTool = input.identity.name === "web" && event.trigger.kind === "tool";
    if (isWebTool && event.trigger.id === "page-set") { pageSets++; return {}; }
    if (isWebTool && event.trigger.id === "hold") {
      markHold(); await gate; markCallApp();
      const response = await call("call", { target: "app.go", args: {}, mode: "sync", reply: false });
      if (response && typeof response === "object" && "error" in response) {
        const detail = (response as { error?: { code?: string; message?: string } }).error;
        cycleCode = `${detail?.code}: ${detail?.message}`;
        return {};
      }
    }
    if (input.identity.name === "app" && event.trigger.kind === "register") {
      activations++;
      const response = await call("call", { target: "web.page-set", args: {}, mode: "sync", reply: false });
      if (response && typeof response === "object" && "error" in response) {
        const detail = (response as { error?: { code?: string; message?: string } }).error;
        pageSetCode = detail?.code;
        throw Object.assign(new Error(`web.page-set failed: ${detail?.code}:${detail?.message}`), { code: detail?.code });
      }
    }
    return {};
  });
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-12-13T12:00:00Z"), publicUrl: null,
    sandbox: { available: true, startModule: peer.startModule } };
  const supervisor = moduleSupervisor(ports);
  cleanups.push(async () => { release(); await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  try {
    await supervisor.reconcile();
    await until(() => pageSets === 1);
    const held = supervisor.deliver(web.id, web.activeHash!, { ...event, trigger: { kind: "tool", id: "hold", args: {},
      caller: { kind: "owner", via: null }, firedAt: ports.now().toISOString() } });
    await holdEntered;
    const oldWeb = peer.processes.find(process => process.input.identity.name === "web")!;
    await installTestModuleVersion({ db, dataDir }, app, app.manifest, "a2");
    const currentWeb = await db.module.findUniqueOrThrow({ where: { id: web.id } });
    await db.module.update({ where: { id: web.id }, data: { activationId: `${currentWeb.activationId}-next` } });
    await supervisor.reconcile();
    await until(() => activations === 2);
    expect(pageSets).toBe(1);
    expect(oldWeb.socket.destroyed).toBe(false);
    release();
    await appCallStarted;
    await held;
    await until(() => pageSetCode === "cycle" || !!cycleCode?.startsWith("cycle:"));
    if (pageSetCode === "cycle") {
      expect(pageSets).toBe(1);
    } else {
      await until(() => pageSets === 2);
    }
    expect(activations).toBe(2);
    await supervisor.stop();
    expect(oldWeb.socket.destroyed).toBe(true);
  } finally { release(); }
});


test.each(["handler", "lost", "lost-without-diagnostics"] as const)("unconfirmed activation (%s) never records success or replays after restart", async failure => {
  const f = await fixture({ activated: true });
  if (failure === "lost-without-diagnostics") {
    await f.db.$executeRawUnsafe("CREATE TRIGGER fail_activation_diagnostic BEFORE INSERT ON Audit BEGIN SELECT RAISE(ABORT, 'Synthetic diagnostic failure'); END");
  }
  let effects = 0;
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind === "activated") {
      effects++;
      if (failure === "handler") throw new Error("registration password=fixture-value failed");
      peer.processes.at(-1)!.kill();
    }
    return {};
  });
  f.ports.sandbox = { available: true, startModule: peer.startModule };
  const logs = spyOn(console, "error").mockImplementation(() => {});
  try {
    await f.supervisor.reconcile();
    await until(() => logs.mock.calls.some(([line]) => String(line).includes('"event":"activation.failed"')));
    const file = Bun.file(join(f.ports.dataDir, "platform", "activated.json"));
    expect(JSON.parse(await file.text())[f.module.id]).toMatchObject({ signature: f.hash, status: "unconfirmed" });
    const dependency = await f.db.module.create({ data: { workspaceId: f.module.workspaceId, name: "notify", activeHash: "n1" } });
    await f.db.moduleVersion.create({ data: { moduleId: dependency.id, hash: "n1", manifest: { manifestVersion: 1, version: "0.1.0", name: "notify", entry: "index.ts", effects: [], tests: ["test.ts"] }, source: "user", status: "approved", intent: {}, report: {} } });
    for (let pass = 0; pass < 3; pass++) { await f.supervisor.reconcile(); await Bun.sleep(20); }
    await f.supervisor.stop();
    const restarted = createModuleSupervisor(f.ports, { timers: f.timers });
    try {
      for (let pass = 0; pass < 3; pass++) { await restarted.reconcile(); await Bun.sleep(20); }
      expect(effects).toBe(1);
    } finally { await restarted.stop(); }
    expect(JSON.stringify(logs.mock.calls)).not.toContain("fixture-value");
  } finally { logs.mockRestore(); }
});

test("[KERNEL-205] late activation check after an unsent timeout cannot suppress the next announcement", async () => {
  let handled = 0;
  const f = await fixture({ activated: true, handler: async event => {
    if (event.trigger.kind === "activated") handled++;
    return {};
  } });
  const modules = await f.db.module.findMany();
  const announcements = new ModuleActivationAnnouncements(f.ports,
    (id, hash, event, options) => f.supervisor.deliver(id, hash, event, { ...options, timeoutMs: 5000 }), () => false);
  const lookup = f.db.module.findUniqueOrThrow.bind(f.db.module);
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  Object.defineProperty(f.db.module, "findUniqueOrThrow", { configurable: true, value: async (args: Parameters<typeof lookup>[0]) => {
    if (args.select?.activationId && f.processes.length) { entered.resolve(); await gate.promise; }
    return lookup(args);
  } });
  const first = announcements.announce(modules);
  try {
    await entered.promise;
    f.advance(1_000_000);
    await first;
    expect(handled).toBe(0);
    gate.resolve();
    await f.db.module.findMany();
    await announcements.announce(modules);
    expect(handled).toBe(1);
    await announcements.announce(modules);
    expect(handled).toBe(1);
  } finally { gate.resolve(); }
});

test("activation failures proven unsent remain retryable without recording success", async () => {
  let activations = 0;
  const f = await fixture({ activated: true, handler: async event => {
    if (event.trigger.kind === "activated") activations++;
    return {};
  } });
  const sandbox = f.ports.sandbox;
  f.ports.sandbox = { available: false };
  const file = Bun.file(join(f.ports.dataDir, "platform", "activated.json"));
  await f.supervisor.reconcile();
  await until(() => f.supervisor.idle());
  expect(f.supervisor.registration(f.module.id, f.hash)).toMatchObject({ state: "retrying" });
  expect(activations).toBe(0);
  expect(JSON.parse(await file.text())[f.module.id]).toBeUndefined();

  // Both initialization and registration failed. Restore service before the third failure pauses the module.
  f.ports.sandbox = sandbox;
  f.advance(120_000);
  await f.supervisor.reconcile();
  await until(() => f.supervisor.idle());
  expect(activations).toBe(1);
  expect(JSON.parse(await file.text())[f.module.id]).toBe(f.hash);
  await f.supervisor.reconcile();
  await until(() => f.supervisor.idle());
  expect(activations).toBe(1);
});


test("internal delivery fence rejects before execution and never sends an event", async () => {
  const f = await fixture();
  await expect(f.supervisor.deliver(f.module.id, f.hash, event, { beforeDelivery: async () => { throw new Error("callback identity changed"); } })).rejects.toMatchObject({ stage: "unavailable", message: "callback identity changed" });
  expect(f.processes).toHaveLength(0);
  expect(await f.db.moduleRun.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_execution_result" } })).toBe(0);
  await f.deliver();
  expect(await f.db.moduleRun.count()).toBe(1);
});


test.each(["user", "build"])("approved ordinary Pi from %s runs from store without a privileged host binding", async source => {
  const f = await fixture({ keepAlive: true });
  const manifest = moduleManifestSchema.parse({ ...f.manifest, name: "pi" });
  const pi = await f.db.module.create({ data: { workspaceId: f.module.workspaceId, name: "pi" } });
  const hash = await installTestModuleVersion(f.ports, pi, manifest, source);
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: pi.id, hash } }, data: { source } });
  await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused", runtimeHold: "fault" } });
  await f.db.$transaction(tx => recordModuleActivation(moduleContext(f.ports, f.module.workspaceId), tx, { moduleId: pi.id, hash, previousHash: null }));
  await f.supervisor.reconcile();
  expect(f.processes.map(process => process.input.codeDir)).toEqual([join(f.ports.dataDir, "platform/store", hash)]);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: pi.id } })).toMatchObject({ activeHash: hash, status: "active" });
});

test("audit retention cannot reset activation ownership, failure streak or receipt deduplication", async () => {
  const f = await fixture();
  const input = { workspaceId: f.module.workspaceId, moduleId: f.module.id, hash: f.hash, activationId: f.activation.activationId, outcome: "failure" as const, now: f.ports.now() };
  await f.db.$transaction(tx => recordModuleExecution(tx, { ...input, resultId: "first" }));
  await f.db.audit.deleteMany();
  expect(await f.db.$transaction(tx => recordModuleExecution(tx, { ...input, resultId: "first" }))).toMatchObject({ consecutiveFailures: 1, duplicate: true });
  await f.db.$transaction(tx => recordModuleExecution(tx, { ...input, resultId: "second" }));
  expect(await f.db.$transaction(tx => recordModuleExecution(tx, { ...input, resultId: "third" }))).toMatchObject({ consecutiveFailures: 3, shouldPause: true });
  expect(await f.db.moduleExecutionResult.count()).toBe(3);
});


test("public health preserves stopping evidence while configured status is paused", async () => {
  registerSystemModules(); let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ shared: true, handler: async () => { entered = true; await gate; return {}; } });
  const delivery = f.deliver();
  try {
    await until(() => entered);
    await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused", runtimeHold: "fault" } });
    await f.supervisor.reconcile();
    const result = await callSync(f.ports, { ...kernelOrigin(f.module.workspaceId), caller: { kind: "owner", via: null } }, "modules.health", { moduleId: f.module.id });
    expect(result.output).toMatchObject({ items: [{ configuredStatus: "paused", runtime: { state: "stopping", pid: 1 } }] });
  } finally { release(); await delivery; }
});

test("public health retains unknown process ownership after the application is paused", async () => {
  registerSystemModules();
  const f = await fixture({ shared: true }), unknown = new Error("synthetic public stop unknown");
  f.expectStopErrors(unknown); await f.deliver();
  f.processes[0]!.rejectExit(unknown);
  await until(() => f.supervisor.status(f.module.id, f.hash, false).state === "unknown");
  await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused", runtimeHold: "fault" } });
  const result = await callSync(f.ports, { ...kernelOrigin(f.module.workspaceId), caller: { kind: "owner", via: null } }, "modules.health", { moduleId: f.module.id });
  expect(result.output).toMatchObject({ items: [{ configuredStatus: "paused", runtime: { state: "unknown", pid: 1, error: expect.stringContaining(unknown.message) } }] });
});
