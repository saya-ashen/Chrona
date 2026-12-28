import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { moduleSupervisor } from "./module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import "./module-effects";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

test("[KERNEL-243] [KERNEL-248] [KERNEL-219] [KERNEL-208] registration retries separately from unconfirmed activation and follows dependency changes", async () => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-register-"));
  const workspace = await db.workspace.create({ data: { name: "Registration" } });
  let clock = Date.now(), initialized = 0, calls = 0, failing = true;
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind === "activated") { initialized++; throw Object.assign(new Error("Initialization result unknown"), { code: "conflict", reason: "not_dispatched" }); }
    if (event.trigger.kind === "register") {
      calls++;
      if (failing) throw Object.assign(new Error("Cyclic call"), { code: "conflict", reason: "not_dispatched" });
    }
    return {};
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(clock), sandbox: { available: true, startModule: peer.startModule } };
  const supervisor = moduleSupervisor(ports);
  cleanups.push(async () => { await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", requires: { "kernel.lifecycle": "^1.1.0" }, name: "register-entry", entry: "index.ts", tests: ["test.ts"], activated: true, register: true, uses: ["registry.set"], effects: [] });
  const app = await db.module.create({ data: { workspaceId: workspace.id, name: manifest.name } });
  const hash = await installTestModuleVersion(ports, app, manifest);
  const { recordModuleActivation } = await import("./module-evolution");
  const { moduleContext } = await import("./module-context");
  const { activationId } = await recordModuleActivation(moduleContext(ports, workspace.id), db, { moduleId: app.id, previousHash: null, hash });
  const outcome = () => db.moduleActivation.findUniqueOrThrow({ where: { activationId } });
  const refresh = async () => {
    await supervisor.reconcile();
    for (let i = 0; i < 200 && !supervisor.idle(); i++) await Bun.sleep(5);
    expect(supervisor.idle()).toBe(true);
    return supervisor.registration(app.id, hash);
  };
  expect(await refresh()).toMatchObject({ state: "retrying", attempts: 1, reason: "not_dispatched", nextAt: new Date(clock + 30000).toISOString() });
  await refresh();
  expect(calls).toBe(1);
  clock += 30000;
  failing = false;
  expect(await refresh()).toMatchObject({ state: "ready", attempts: 2 });
  expect(await outcome()).toMatchObject({ status: "awaiting-verification", checks: { registration: { state: "ready", attempts: 2 } } });
  const registry = await db.module.create({ data: { workspaceId: workspace.id, name: "registry" } });
  const initial = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "registry", entry: "index.ts", tests: ["test.ts"], effects: [],
    tools: [{ name: "set", description: "Set", parameters: { type: "object", properties: {} }, output: {} }] });
  await installTestModuleVersion(ports, registry, initial, "r1");
  await refresh();
  expect(calls).toBe(3);
  const { generationHistory } = await import("./generation-preview");
  const current = await db.publication.findFirstOrThrow({ where: { workspaceId: workspace.id }, orderBy: { createdAt: "desc" } });
  const { planId, ...prior } = current.details as Record<string, string>;
  await db.publication.update({ where: { id: current.id }, data: { details: {
    ...prior, configuration: { planId }, activations: {},
  }, observed: { [app.name]: hash } } });
  const previous = async () => (await generationHistory(db, workspace.id)).find(row => row.id === current.id)!;
  expect((await previous()).details.configuration.planId).toBe(planId);
  expect((await previous()).observations).toContainEqual(expect.objectContaining({ name: app.name, status: "verified" }));
  await installTestModuleVersion(ports, registry, initial, "r2");
  failing = true;
  await refresh();
  for (const advance of [30000, 60000, 120000, 240000]) { clock += advance; await refresh(); }
  expect(supervisor.registration(app.id, hash)).toMatchObject({ state: "failed", attempts: 4 });
  const { currentGeneration } = await import("./generation-preview");
  expect(await currentGeneration(ports, workspace.id)).toMatchObject({ last: { status: "registration-failed" } });
  expect((await previous()).observations).toContainEqual(expect.objectContaining({ name: app.name, status: "verified" }));
  expect(await outcome()).toMatchObject({ checks: { registration: { state: "failed", attempts: 4, reason: "not_dispatched" } } });
  failing = false;
  expect(await supervisor.requestRegistration(app.id, "stale")).toBe(false);
  expect(await supervisor.requestRegistration(app.id, hash)).toBe(true);
  expect(await refresh()).toMatchObject({ state: "ready", attempts: 1 });
  expect(await currentGeneration(ports, workspace.id)).toMatchObject({ last: { status: "awaiting-verification" } });
  expect(calls).toBe(8);
  await db.module.update({ where: { id: registry.id }, data: { activationId: crypto.randomUUID() } });
  await refresh();
  expect(calls).toBe(9);
  const dependency = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "registry", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [] });
  await installTestModuleVersion(ports, registry, dependency);
  await refresh();
  expect(calls).toBe(10);
  await supervisor.settleModule(registry.id);
  await refresh();
  await refresh();
  expect(calls).toBe(11);
  const requests = Array.from({ length: 3 }, () => supervisor.requestRegistration(app.id, hash));
  expect(await Promise.all(requests)).toEqual([true, true, true]);
  await refresh();
  expect(calls).toBe(12);
  expect(initialized).toBe(1);
  expect(await db.moduleRun.count({ where: { moduleId: app.id, triggerId: "register" } })).toBe(0);
  expect(supervisor.tryQuiesce()).toBe(true);
  expect(await supervisor.requestRegistration(app.id, hash)).toBe(false);
  await db.module.update({ where: { id: registry.id }, data: { activeHash: "r3" } });
  await supervisor.reconcile();
  expect(calls).toBe(12);
});

test("[KERNEL-208] a lost activation response does not replay the handler or pause the application", async () => {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-activation-"));
  const workspace = await db.workspace.create({ data: { name: "Activation delivery" } });
  let deliveries = 0;
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind === "activated") { deliveries++; throw new Error("Activation response lost"); }
    return {};
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(), sandbox: { available: true, startModule: peer.startModule } };
  const supervisor = moduleSupervisor(ports);
  cleanups.push(async () => { await supervisor.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "activation-entry", entry: "index.ts", tests: ["test.ts"], requires: { "kernel.lifecycle": "^1.1.0" }, register: true, activated: true, keepAlive: true, effects: [] });
  const app = await db.module.create({ data: { workspaceId: workspace.id, name: manifest.name, activeHash: "activation-v1" } });
  const hash = await installTestModuleVersion(ports, app, manifest);
  await supervisor.reconcile();
  for (let attempt = 0; attempt < 3; attempt++) {
    for (let i = 0; i < 300 && !supervisor.idle(); i++) await Bun.sleep(10);
    expect(supervisor.idle()).toBe(true);
    if (attempt < 2) await supervisor.reconcile();
  }
  expect(deliveries).toBe(1);
  expect(await db.module.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ status: "active", activeHash: hash });
});
