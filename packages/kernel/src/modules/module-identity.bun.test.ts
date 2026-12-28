import { afterEach, expect, test } from "bun:test";
import { ensureVersionMaterial } from "./module-source";
import { mkdtemp, rm } from "node:fs/promises";
import { KERNEL_MODULE_NAMES, LOCAL_CAPABILITY_NAMES, moduleManifestSchema } from "@chrona/contracts/steward";
import { storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { moduleContext } from "./module-context";
import { activateGeneration, activateIn } from "./module-generation";
import { buildManagedChange } from "./generation-store";
import { buildPending } from "./module-build";
import { setTestStatus } from "../__testing__/module-transition.fixture";
import { assertExternalModule, assertExternalName, assertModuleOperation, moduleCapabilities, moduleIdentity } from "./module-identity";
import { moduleSupervisor } from "./module-supervisor";
import type { StewardPorts } from "../ports";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function fixture() {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/chrona-identity-");
  closes.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "identity" } });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-05T12:00:00Z") };
  const context = moduleContext(ports, workspace.id);
  async function app(name: string, source = "user") {
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [] });
    const module = await db.module.create({ data: { workspaceId: workspace.id, name, activeHash: "old", dataSchema: 1 } });
    const oldHash = await storeTestModuleMaterial(context.platform, manifest, "old"), nextHash = await storeTestModuleMaterial(context.platform, manifest, "next");
    module.activeHash = oldHash;
    await db.module.update({ where: { id: module.id }, data: { activeHash: oldHash } });
    for (const hash of [oldHash, nextHash]) {
      const version = await db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, source, status: "approved", intent: { changes: [hash] }, report: {} } });
      await ensureVersionMaterial(context, version);
    }
    return { ...module, manifest, oldHash, nextHash };
  }
  return { db, workspace, ports, context, app, dataDir };
}

test("an ordinary external entry accepts checked updates, rollback and deletion", async () => {
  const name = "ordinary-entry";
  const f = await fixture(), app = await f.app(name);
  const prior = await f.db.$transaction(tx => buildManagedChange(f.context, tx, name, { hash: app.oldHash }));
  expect(moduleIdentity(app)).toMatchObject({ origin: "external", capabilities: { build: true, propose: true, activate: true, update: true, rollback: true, remove: true, install: false } });
  for (const operation of ["build", "propose", "activate", "update", "rollback"] as const) {
    expect(() => assertModuleOperation(app, operation)).not.toThrow();
    expect(await assertExternalName(f.db, f.workspace.id, name, operation)).toMatchObject({ id: app.id });
  }
  for (const operation of ["remove", "install"] as const) expect(() => assertModuleOperation(app, operation)).not.toThrow();
  await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: app.id, hash: app.nextHash, reason: "activate" }));
  expect(await f.db.module.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ activeHash: app.nextHash });
  await activateGeneration(f.context, prior.id);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ activeHash: app.oldHash });
});

test("source annotations do not change application identity or removability", async () => {
  const name = "legacy-source-entry";
  const f = await fixture(), app = await f.app(name, "build");
  expect(moduleIdentity(app)).toMatchObject({ origin: "external", capabilities: { build: true, propose: true, update: true, rollback: true, remove: true } });
  for (const operation of ["build", "propose", "activate", "update", "rollback"] as const) {
    expect(() => assertModuleOperation(app, operation)).not.toThrow();
  }
  expect(() => assertModuleOperation(app, "remove")).not.toThrow();
  expect(await assertExternalName(f.db, f.workspace.id, name, "propose")).toMatchObject({ id: app.id });
  expect(moduleIdentity({ name }, { removable: false }).capabilities.remove).toBe(false);
  expect(moduleIdentity({ name: "other-entry" }, { removable: false }).capabilities.remove).toBe(false);
});

test("kernel capabilities and external configuration and removal flags are independent", () => {
  expect(moduleCapabilities("kernel", { configurable: true, removable: true })).toEqual({
    build: false, propose: false, activate: false, update: false, rollback: false, remove: false, install: false,
    enable: false, disable: false, configure: true, diagnose: false,
  });
  expect(moduleIdentity({ name: "ordinary" }, { configurable: true, removable: false })).toEqual({
    origin: "external", capabilities: { build: true, propose: true, activate: true, update: true, rollback: true,
      remove: false, install: false, enable: true, disable: true, configure: true, diagnose: true },
  });
});

test.each([...KERNEL_MODULE_NAMES, ...LOCAL_CAPABILITY_NAMES])("a reserved identity cannot be admitted or used: %s", async name => {
  const f = await fixture();
  await expect(assertExternalName(f.db, f.workspace.id, name, "propose"))
    .rejects.toMatchObject({ code: "forbidden", reason: "reserved_module_name" });
  expect(await f.db.module.findFirst({ where: { workspaceId: f.workspace.id, name } })).toBeNull();
  const app = await f.db.module.create({ data: { workspaceId: f.workspace.id, name } });
  await expect(assertExternalModule(f.db, f.workspace.id, app.id, "activate"))
    .rejects.toMatchObject({ code: "conflict", reason: "module_identity_conflict" });
});

test("material identity resolves an ordinary name only in its own workspace", async () => {
  const f = await fixture();
  const name = "ordinary";
  expect(await assertExternalName(f.db, f.workspace.id, name, "propose")).toBeNull();
  const app = await f.db.module.create({ data: { workspaceId: f.workspace.id, name } });
  const other = await f.db.workspace.create({ data: { name: "other" } });
  const namesake = await f.db.module.create({ data: { workspaceId: other.id, name } });
  expect(await assertExternalName(f.db, other.id, name, "propose")).toMatchObject({ id: namesake.id });
  await expect(assertExternalModule(f.db, other.id, app.id, "build")).rejects.toMatchObject({ code: "not_found" });
  expect(await assertExternalModule(f.db, f.workspace.id, app.id, "build")).toMatchObject({ id: app.id });
});

test.each(["building", "pending_review"])("%s candidate claiming a kernel name is rejected before dependency install, author tests or activation", async status => {
  const f = await fixture(), app = await f.app("example");
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: app.id, hash: app.nextHash } }, data: { status } });
  await f.db.module.update({ where: { id: app.id }, data: { name: "agent" } });
  let executed = 0;
  f.ports.packages = { install: async () => { executed++; throw new Error("must not install"); } } as NonNullable<StewardPorts["packages"]>;
  await buildPending(f.context);
  expect(executed).toBe(0);
  expect((await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: app.id, hash: app.nextHash } } })).status).toBe("rejected");
  expect((await f.db.module.findUniqueOrThrow({ where: { id: app.id } })).activeHash).toBe(app.oldHash);
  expect(await f.db.agentContext.count()).toBe(0);
});

test("ordinary application activation preserves pause and independent timer state", async () => {
  const f = await fixture(), app = await f.app("example");
  expect(moduleManifestSchema.safeParse({ ...app.manifest, triggers: [{ id: "daily", schedule: { kind: "daily", time: "09:00" } }] }).success).toBe(false);
  const dynamic = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId: app.id, rule: { kind: "at", at: "2026-12-01T12:00:00Z" }, payload: { task: "later" }, timerId: "later", nextAt: new Date("2026-12-01T12:00:00Z") } });
  const independentlyPaused = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId: app.id, rule: { kind: "at", at: "2026-12-01T12:00:00Z" }, payload: { task: "manual" }, timerId: "manual", status: "paused" } });
  const prior = await f.db.$transaction(tx => buildManagedChange(f.context, tx, app.name, { hash: app.oldHash }));
  await activateGeneration(f.context, prior.id);
  await setTestStatus(f.context, app.id, "paused", "maintenance");
  await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: app.id, hash: app.nextHash, reason: "activate" }));
  expect((await f.db.module.findUniqueOrThrow({ where: { id: app.id } }))).toMatchObject({ activeHash: app.nextHash, status: "paused" });
  expect(await f.db.timer.count({ where: { moduleId: app.id } })).toBe(2);
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: dynamic.id } })).toMatchObject({ status: "active" });
  await setTestStatus(f.context, app.id, "active", "explicit enable");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({ status: "active", activeHash: app.nextHash });
  expect(await f.db.timer.count({ where: { moduleId: app.id } })).toBe(2);
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: dynamic.id } })).toMatchObject({ status: "active", nextAt: dynamic.nextAt });
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: independentlyPaused.id } })).toMatchObject({ status: "paused", nextAt: null });
});
