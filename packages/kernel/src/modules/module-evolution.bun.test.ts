import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { moduleContext } from "./module-context";
import { moduleEvolutionOutcomes, recordModuleActivation, updateModuleEvolution } from "./module-evolution";
import { moduleIncidents, recordModuleFailure, recordModuleOutputMismatch, recordModuleRecovery } from "./module-diagnostics";
import { moduleManifestSchema } from "@chrona/contracts/steward";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

async function rollbackFixture(options: { paused?: boolean; migrating?: boolean; migration?: boolean; migrated?: boolean; verified?: boolean; firstInstall?: boolean; dataSchema?: number; manifestSchema?: number; previousSchema?: number; entry?: boolean; secret?: boolean; effect?: "network"; recordedDelivery?: boolean; targetStatus?: "approved" | "pending_review" | "rejected" } = {}) {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-evolution-"); closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "auto rollback" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "app", activeHash: "candidate", status: options.paused ? "paused" : options.migrating ? "migrating" : "active", dataSchema: options.dataSchema ?? 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "app", entry: "index.ts", keepAlive: true, tests: ["test.ts"],
    listen: options.entry ? "/api/app" : undefined, effects: options.effect ? [options.effect] : [], secrets: options.secret ? ["demo_credential"] : [], data: { schema: options.manifestSchema ?? 1 } });
  const previousHash = await storeTestModuleMaterial(join(dataDir, "platform"), { ...manifest, data: { schema: options.previousSchema ?? options.manifestSchema ?? 1 } }, "previous");
  if (!options.firstInstall) await db.moduleVersion.create({ data: { moduleId: module.id, hash: previousHash, manifest: { ...manifest, data: { schema: options.previousSchema ?? options.manifestSchema ?? 1 } }, source: "user", status: options.targetStatus ?? "approved", intent: {}, report: {} } });
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: "candidate", manifest, source: "user", status: "approved", intent: { changes: ["safe fix"] }, report: { tests: [], continuity: { status: "passed", fromSchema: 1, toSchema: 1, migrated: options.migrated ?? false } } } });
  const ports = { db, dataDir, publicUrl: null, now: () => new Date("2026-10-30T12:00:00Z") };
  const context = moduleContext(ports, workspace.id);
  const activation = await db.$transaction(tx => recordModuleActivation(context, tx, { moduleId: module.id, previousHash: options.firstInstall ? null : previousHash, hash: "candidate" }));
  await updateModuleEvolution(db, { workspaceId: workspace.id, moduleId: module.id, activationId: activation.activationId, hash: "candidate", status: "failed", now: ports.now() });
  if (options.verified) await updateModuleEvolution(db, { workspaceId: workspace.id, moduleId: module.id, activationId: activation.activationId, hash: "candidate", capability: "tool:read", now: ports.now() });
  if (options.migration) await db.moduleMigration.create({ data: { moduleId: module.id, hash: "candidate", fromSchema: 1, toSchema: 1, previousStatus: "active", createdAt: ports.now() } });
  if (options.recordedDelivery) {
    const timer = await db.timer.create({ data: { workspaceId: workspace.id, moduleId: module.id, rule: {}, timerId: "Recorded delivery", status: "done" } });
    await db.moduleInvocation.create({ data: { workspaceId: workspace.id, caller: "system:timers", target: module.name, tool: "deliver", mode: "timer", key: `${timer.id}:recorded`, args: { timerId: timer.id }, status: "unknown", error: "Delivery interrupted; outcome unknown" } });
  }
  return { db, workspace, module, context, manifest, activation, dataDir, previousHash };
}

test("activation outcome is tied to the active candidate and successful capability verification is idempotent", async () => {
  const db = testDb(); closes.push(() => db.$disconnect());
  const workspace = await db.workspace.create({ data: { name: "evolution" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "candidate", dataSchema: 2 } });
  const manifest = { manifestVersion: 1, version: "0.1.0", name: "example", entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], uses: [], data: { schema: 2 } };
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: "old", manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: "candidate", manifest, source: "user", status: "approved", intent: { changes: ["repair search"], preserves: [] }, report: { tests: [], continuity: { status: "skipped" } } } });
  const context = moduleContext({ db, dataDir: "/tmp/not-used", publicUrl: null, now: () => new Date("2026-10-25T14:00:00Z") }, workspace.id);
  const outcome = await db.$transaction(tx => recordModuleActivation(context, tx, { moduleId: module.id, previousHash: "old", hash: "candidate" }));
  expect(outcome).toMatchObject({ previousHash: "old", candidateHash: "candidate", status: "awaiting-verification", changes: ["repair search"], observedCapabilities: [], dataHandling: expect.stringContaining("保留当前数据") });
  const now = new Date("2026-10-25T14:01:00Z");
  await recordModuleOutputMismatch(db, { workspaceId: workspace.id, moduleId: module.id, activationId: outcome.activationId, hash: "candidate", tool: "read", callId: "call-1", issues: ["$.value required"], now });
  expect((await moduleEvolutionOutcomes(db, workspace.id, module.id))[0]).toMatchObject({ status: "failed" });
  expect(await db.audit.count({ where: { kind: "module_runtime_incident" } })).toBe(0);
  await updateModuleEvolution(db, { workspaceId: workspace.id, moduleId: module.id, activationId: outcome.activationId, hash: "candidate", capability: "tool:read", now: new Date(now.getTime() + 1) });
  const afterFirstSuccess = await moduleEvolutionOutcomes(db, workspace.id, module.id);
  await updateModuleEvolution(db, { workspaceId: workspace.id, moduleId: module.id, activationId: outcome.activationId, hash: "candidate", capability: "tool:read", now: new Date(now.getTime() + 2) });
  expect(await moduleEvolutionOutcomes(db, workspace.id, module.id)).toEqual(afterFirstSuccess);
  expect(await db.audit.count({ where: { kind: "module_evolution_outcome" } })).toBe(0);
  expect((await moduleEvolutionOutcomes(db, workspace.id, module.id))[0]).toMatchObject({ status: "verified", observedCapabilities: ["tool:read"], nextAction: expect.stringContaining("其他工具尚未") });
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ activeHash: "candidate", dataSchema: 2 });
});

test("stale failure and recovery callbacks cannot change same-hash activation diagnostics", async () => {
  const f = await rollbackFixture();
  const current = await f.db.$transaction(tx => recordModuleActivation(f.context, tx, { moduleId: f.module.id, previousHash: "candidate", hash: "candidate" }));
  const evidence = { phase: "event" as const, reason: "late failure", runId: null, triggerId: "tool:read", delivery: "handler" as const, pid: 1, exitCode: 1, signal: null, stderr: "" };
  expect(await recordModuleFailure(f.db, { workspaceId: f.workspace.id, moduleId: f.module.id, activationId: f.activation.activationId, hash: "candidate", now: f.context.ports.now(), retry: false, evidence })).toBeNull();
  await recordModuleRecovery(f.context.ports, { workspaceId: f.workspace.id, moduleId: f.module.id, hash: "candidate", activationId: f.activation.activationId, triggerId: "tool:read" });
  expect(await moduleIncidents(f.db, f.workspace.id, f.module.id)).toEqual([]);
  expect((await moduleEvolutionOutcomes(f.db, f.workspace.id, f.module.id))[0]).toMatchObject({ activationId: current.activationId, status: "awaiting-verification", observedCapabilities: [] });
});

test("a same-hash activation cannot interleave between mismatch epoch check and audit append", async () => {
  const f = await rollbackFixture();
  let queryReached!: () => void, continueQuery!: () => void;
  const reached = new Promise<void>(resolve => { queryReached = resolve; });
  const continuation = new Promise<void>(resolve => { continueQuery = resolve; });
  const interceptAudit = (delegate: object) => new Proxy(delegate, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property !== "findFirst") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        const rows = await value.apply(target, args);
        if ((args[0] as { where?: { candidateHash?: string } })?.where?.candidateHash === "candidate") {
          queryReached();
          await continuation;
        }
        return rows;
      };
    },
  });
  const interceptDb = (client: typeof f.db) => new Proxy(client, {
    get(target, property, receiver) {
      if (property === "moduleActivation") return interceptAudit(Reflect.get(target, property, receiver));
      const value = Reflect.get(target, property, receiver);
      if (property !== "$transaction") return typeof value === "function" ? value.bind(target) : value;
      return (callback: (tx: unknown) => unknown) => value.call(target, (tx: object) => callback(new Proxy(tx, {
        get(transaction, key, txReceiver) { return key === "moduleActivation" ? interceptAudit(Reflect.get(transaction, key, txReceiver)) : Reflect.get(transaction, key, txReceiver); },
      })));
    },
  });
  const raceDb = interceptDb(f.db);
  const mismatch = recordModuleOutputMismatch(raceDb, { workspaceId: f.workspace.id, moduleId: f.module.id, activationId: f.activation.activationId,
    hash: "candidate", tool: "read", callId: "late-mismatch", issues: ["$.value required"], now: f.context.ports.now() });
  await reached;
  let activationFinished = false;
  const reactivation = f.db.$transaction(tx => recordModuleActivation(f.context, tx, { moduleId: f.module.id, previousHash: "candidate", hash: "candidate" }))
    .then(outcome => { activationFinished = true; return outcome; });
  await Bun.sleep(25);
  expect(activationFinished).toBe(false);
  continueQuery();
  await mismatch;
  const current = await reactivation;
  expect(current.activationId).not.toBe(f.activation.activationId);
  expect((await moduleEvolutionOutcomes(f.db, f.workspace.id, f.module.id))[0]).toMatchObject({ activationId: current.activationId, status: "awaiting-verification" });
  expect(await f.db.audit.count({ where: { kind: "module_output_mismatch", subjectId: f.module.id } })).toBe(1);
});
