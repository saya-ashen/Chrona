import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { moduleContext } from "./module-context";
import { startMigration } from "./module-generation";
import { migrateData, recoverMigrations } from "./module-migration";
import { activateApprovedIn } from "./module-activation";
import { completeApprovedOperationsIn } from "./module-operation-result";
import { requestStatus } from "./module-status";
import { migrationCrashExit, migrationFixture, type MigrationCrashStage } from "./module-migration-crash.fixture";
import type { StewardPorts } from "../ports";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

test("a leftover data-old from a committed migration never replaces current data", async () => {
  await mkdir(".tmp", { recursive: true });
  const db = testDb(), dataDir = await mkdtemp(join(process.cwd(), ".tmp", "chrona-stale-migration-"));
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "stale migration recovery" } });
  const now = new Date("2026-11-05T12:00:00Z");
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => now, sandbox: { available: true, isolated: true, async runModule(input) {
    await writeFile(join(input.dataDir, "value.txt"), "migrated");
    return { status: "succeeded", output: "", error: null, exitCode: 0 };
  } } };
  const context = moduleContext(ports, workspace.id);
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "old", dataSchema: 1, status: "active" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, data: { schema: 2, migrate: "migrate.ts" } });
  const version = await db.moduleVersion.create({ data: { moduleId: module.id, hash: await storeTestModuleMaterial(context.platform, manifest), source: "user", manifest, intent: {}, report: {}, status: "pending_review" } });
  const live = join(context.platform, "data", module.id), old = join(context.platform, "data-old", module.id);
  await mkdir(live, { recursive: true });
  await writeFile(join(live, "value.txt"), "original");
  const startedAt = await db.$transaction(tx => startMigration(context, tx, module.id, version.hash, { from: 1, to: 2 }));
  await migrateData(context, { module, version, manifest, from: 1, to: 2, startedAt }, "activate");
  expect(await readFile(join(live, "value.txt"), "utf8")).toBe("migrated");

  // Simulate a committed migration's cleanup being interrupted, then new user writes.
  await mkdir(old, { recursive: true });
  await writeFile(join(old, "stale.txt"), "stale data from the previous migration");
  await writeFile(join(live, "current.txt"), "current user data");
  const nextManifest = moduleManifestSchema.parse({ ...manifest, data: { schema: 3, migrate: "migrate.ts" } });
  const nextVersion = await db.moduleVersion.create({ data: { moduleId: module.id, hash: await storeTestModuleMaterial(context.platform, nextManifest), source: "user", manifest: nextManifest, intent: {}, report: {}, status: "pending_review" } });
  const payload = { kind: "activate_module", moduleId: module.id, hash: nextVersion.hash };
  const approval = await db.approval.create({ data: { workspaceId: workspace.id, moduleId: module.id, action: "activate_module", status: "approved", title: "migrate", detail: "migrate", preview: "migrate", payload, resolvedAt: now } });
  const prepared = await db.$transaction(tx => activateApprovedIn(context, tx, { workspaceId: workspace.id, approvalId: approval.id, payload }));
  expect(prepared).toBeTruthy();
  // Crash after admission commits, before migrateData prepares or swaps any directory.
  now.setTime(now.getTime() + 16 * 60_000);
  await recoverMigrations(context);
  expect(await readFile(join(live, "current.txt"), "utf8")).toBe("current user data");
  await expect(readFile(join(live, "stale.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

test.each([false, true])("paused app migration preserves state and data (failure=%s)", async failure => {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-paused-migration-");
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "migration" } });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-05T12:00:00Z"), sandbox: { available: true, isolated: true, async runModule(input) {
    await writeFile(join(input.dataDir, "value.txt"), "migrated");
    return { status: failure ? "failed" : "succeeded", output: "", error: failure ? "synthetic failure" : null, exitCode: failure ? 1 : 0 };
  } } };
  const context = moduleContext(ports, workspace.id);
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "old", dataSchema: 1, status: "paused" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, data: { schema: 2, migrate: "migrate.ts" } });
  const version = await db.moduleVersion.create({ data: { moduleId: module.id, hash: await storeTestModuleMaterial(context.platform, manifest), source: "user", manifest, intent: {}, report: {}, status: "pending_review" } });
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: "old", manifest: { ...manifest, data: { schema: 1 } },
    source: "user", intent: {}, report: {}, status: "approved" } });
  const timer = await db.timer.create({ data: { workspaceId: workspace.id, moduleId: module.id, timerId: "retained legacy timer", rule: { kind: "every", minutes: 60 }, status: "cancelled", nextAt: null } });
  const data = join(context.platform, "data", module.id);
  await mkdir(data, { recursive: true }); await writeFile(join(data, "value.txt"), "original");
  const startedAt = await db.$transaction(tx => startMigration(context, tx, module.id, version.hash, { from: 1, to: 2 }));
  await migrateData(context, { module, version, manifest, from: 1, to: 2, startedAt }, "activate");
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ status: "paused", activeHash: failure ? "old" : version.hash, dataSchema: failure ? 1 : 2 });
  expect(await readFile(join(data, "value.txt"), "utf8")).toBe(failure ? "original" : "migrated");
  expect(await db.moduleVersion.findUniqueOrThrow({ where: { id: version.id } })).toMatchObject({ status: failure ? "rejected" : "approved" });
  expect(await db.timer.findMany({ where: { moduleId: module.id } })).toMatchObject([{ id: timer.id, status: "cancelled", nextAt: null }]);
  await requestStatus(context, module.id, "active", "explicit enable");
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ status: "active", activeHash: failure ? "old" : version.hash, dataSchema: failure ? 1 : 2 });
  expect(await db.timer.findMany({ where: { moduleId: module.id } })).toMatchObject([{ id: timer.id, status: "cancelled", nextAt: null }]);
});

test.each([false, true])("migration completion shares the activation transaction and data swap (callback failure=%s)", async failure => {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-migration-completion-");
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "migration completion" } });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-05T12:00:00Z"), sandbox: { available: true, isolated: true, async runModule(input) {
    await writeFile(join(input.dataDir, "value.txt"), "migrated");
    return { status: "succeeded", output: "", error: null, exitCode: 0 };
  } } };
  const context = moduleContext(ports, workspace.id);
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example", activeHash: "old", dataSchema: 1, status: "active" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, data: { schema: 2, migrate: "migrate.ts" } });
  const version = await db.moduleVersion.create({ data: { moduleId: module.id, hash: await storeTestModuleMaterial(context.platform, manifest), source: "user", manifest, intent: {}, report: {}, status: "approved" } });
  const approval = await db.approval.create({ data: { workspaceId: workspace.id, action: "activate_module", status: "approved", title: "restore", detail: "restore", preview: "restore", payload: {}, resolvedAt: ports.now() } });
  const receipt = { operationId: "migration-rollback", moduleId: module.id, status: "pending_approval", approvalId: approval.id };
  const invocation = await db.moduleInvocation.create({ data: { id: receipt.operationId, workspaceId: workspace.id, caller: "owner", target: "modules", targetIdentity: "system:modules", tool: "rollback", args: { moduleId: module.id, hash: version.hash, reason: "restore" }, key: "rollback-once", mode: "sync", status: "succeeded", output: receipt } });
  const completed = { ...receipt, status: "done", result: { moduleId: module.id, status: "active", activeHash: version.hash } };
  const live = join(context.platform, "data", module.id);
  await mkdir(live, { recursive: true }); await writeFile(join(live, "value.txt"), "original");
  const startedAt = await db.$transaction(tx => startMigration(context, tx, module.id, version.hash, { from: 1, to: 2 }));
  const observations: unknown[] = [];
  const migration = migrateData(context, { module, version, manifest, from: 1, to: 2, startedAt }, "rollback", undefined, async tx => {
    await completeApprovedOperationsIn(tx, workspace.id, approval.id);
    // Assert these observations outside migrateData, which handles callback exceptions as migration failures.
    observations.push({
      module: await tx.module.findUniqueOrThrow({ where: { id: module.id } }),
      invocation: await tx.moduleInvocation.findUniqueOrThrow({ where: { id: invocation.id } }),
      data: await readFile(join(live, "value.txt"), "utf8"),
      activations: await tx.moduleActivation.count({ where: { moduleId: module.id } }),
    });
    if (failure) throw new Error("synthetic completion failure after caching done");
  });
  if (failure) await expect(migration).rejects.toThrow("模块回滚未完成");
  else await migration;
  expect(observations).toHaveLength(1);
  expect(observations[0]).toMatchObject({
    module: { status: "active", activeHash: version.hash, dataSchema: 2 },
    invocation: { status: "succeeded", output: receipt, operationOutput: completed },
    data: "migrated", activations: 1,
  });
  expect(await db.module.findUniqueOrThrow({ where: { id: module.id } })).toMatchObject({ status: "active", activeHash: failure ? "old" : version.hash, dataSchema: failure ? 1 : 2, activationId: failure ? module.activationId : expect.any(String) });
  expect(await readFile(join(live, "value.txt"), "utf8")).toBe(failure ? "original" : "migrated");
  const retained = await db.moduleInvocation.findUniqueOrThrow({ where: { id: invocation.id } });
  expect({ ...retained, operationOutput: null }).toEqual({ ...invocation, operationOutput: null });
  expect(retained.operationOutput).toEqual(failure ? null : completed);
  expect(await db.moduleActivation.count({ where: { moduleId: module.id } })).toBe(failure ? 0 : 1);
  expect(await db.audit.count({ where: { workspaceId: workspace.id, subjectId: module.id, kind: "module_rollback" } })).toBe(failure ? 0 : 1);
  expect(await db.moduleVersion.findUniqueOrThrow({ where: { id: version.id } })).toMatchObject({ status: "approved" });
  await expect(readFile(join(context.platform, "data-old", module.id, "value.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(context.platform, "data-next", `${module.id}.${startedAt.getTime()}`), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

async function upgradedApp() {
  const f = await migrationFixture(close => closes.push(close));
  const approval = await f.requestUpgrade();
  expect(await f.processRuns()).toBe("");
  await f.approve(approval.id);
  expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash: f.upgradeHash, status: "active" }]);
  expect(await f.processRuns()).toBe("index.ts\n");
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
  expect(await readFile(join(f.live, "migration-effects"), "utf8")).toBe("1→2\n");
  const originalSnapshot = join(f.snapshots, "schema-1");
  expect(await readFile(join(originalSnapshot, "state"), "utf8")).toBe("original");
  expect(await readFile(join(originalSnapshot, "nested", "bytes"))).toEqual(f.originalBytes);
  await writeFile(join(f.live, "state"), "user write after upgrade");
  f.now.setTime(f.now.getTime() + 60_000);
  return { ...f, originalSnapshot };
}

const rollbackCrashes = [
  { stage: "prepared", live: "user write after upgrade", next: "original", old: null },
  { stage: "live moved", live: null, next: "original", old: "user write after upgrade" },
  { stage: "new live", live: "original", next: null, old: "user write after upgrade" },
  { stage: "committed", live: "original", next: null, old: "user write after upgrade" },
] satisfies { stage: MigrationCrashStage; live: string | null; next: string | null; old: string | null }[];

async function expectState(directory: string, expected: string | null) {
  if (expected === null) await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  else expect(await readFile(join(directory, "state"), "utf8")).toBe(expected);
}

async function interruptMigration(f: Awaited<ReturnType<typeof migrationFixture>>, approvalId: string, stage: MigrationCrashStage) {
  const child = Bun.spawn([process.execPath, "--no-install", join(import.meta.dirname, "module-migration-crash.fixture.ts"), f.dataDir,
    f.workspaceId, f.moduleId, approvalId, f.now.toISOString(), stage], { stdout: "ignore", stderr: "pipe", timeout: 5_000 });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ exitCode, stderr }).toEqual({ exitCode: migrationCrashExit, stderr: "" });
  await f.reopen();
}

test("reopens and recovers an upgrade interrupted after the migration script changes its copy", async () => {
  const stage = "script partial";
  const f = await migrationFixture(close => closes.push(close), stage);
  const approval = await f.requestUpgrade();
  expect(await f.processRuns()).toBe("");
  const startedAt = new Date(f.now);
  await interruptMigration(f, approval.id, stage);

  expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash: f.originalHash, status: "migrating" }]);
  await expectState(f.live, "original");
  await expectState(f.next(startedAt), "partial");
  await expectState(f.old(startedAt), null);
  await expect(stat(join(f.next(startedAt), "migration-effects"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.processRuns()).toBe("index.ts\n");

  f.now.setTime(f.now.getTime() + 15 * 60_000 + 1);
  for (let recoveries = 0; recoveries < 2; recoveries++) {
    await f.api().modules.recoverMigrations();
    expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash: f.originalHash, status: "active" }]);
    await expectState(f.live, "original");
    expect(await readFile(join(f.live, "nested", "bytes"))).toEqual(f.originalBytes);
    await expectState(f.next(startedAt), null);
    await expectState(f.old(startedAt), null);
    expect(await f.processRuns()).toBe("index.ts\n");
  }
});

test.each(rollbackCrashes)("reopens and recovers a snapshot rollback interrupted at $stage", async interruption => {
  const f = await upgradedApp();
  const submitted = await f.submitRollback();
  expect(submitted).toMatchObject({ moduleId: f.moduleId, status: "pending_approval" });
  expect(typeof submitted.approvalId).toBe("string");
  expect(await f.readOperation()).toEqual(submitted);
  expect(await f.api().approvals.list("open")).toMatchObject([{ id: submitted.approvalId }]);
  await expectState(f.live, "user write after upgrade");
  const startedAt = new Date(f.now);
  await interruptMigration(f, submitted.approvalId!, interruption.stage);

  const committed = interruption.stage === "committed";
  const recover = (elapsed: number) => f.api().modules.recoverMigrations(new Date(f.now.getTime() + elapsed));
  const deadline = 15 * 60_000;
  for (const elapsed of [deadline - 1, deadline]) {
    await recover(elapsed);
    await expectState(f.live, interruption.live);
    await expectState(f.next(startedAt), interruption.next);
    await expectState(f.old(startedAt), interruption.old);
    expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash: committed ? f.originalHash : f.upgradeHash,
      status: committed ? "active" : "migrating" }]);
  }
  if (committed) {
    // A later write distinguishes the committed live directory from the interrupted cleanup's copy.
    await writeFile(join(f.live, "after-commit"), "still current");
  } else {
    expect(await f.readOperation(submitted.operationId)).toMatchObject({ status: "running", approvalId: submitted.approvalId });
  }
  const activeHash = committed ? f.originalHash : f.upgradeHash;
  for (const elapsed of [deadline + 1, deadline + 2]) {
    await recover(elapsed);
    expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash, status: "active" }]);
    await expectState(f.live, committed ? "original" : "user write after upgrade");
    expect(await readFile(join(f.live, "nested", "bytes"))).toEqual(f.originalBytes);
    await expectState(f.next(startedAt), null);
    await expectState(f.old(startedAt), committed ? "user write after upgrade" : null);
  }
  const backups = `before-rollback-${f.now.toISOString()}`;
  expect((await readdir(f.snapshots)).sort()).toEqual([backups, "schema-1"]);
  const beforeRollback = join(f.snapshots, backups);
  await expectState(beforeRollback, "user write after upgrade");
  expect(await readFile(join(beforeRollback, "migration-effects"), "utf8")).toBe("1→2\n");
  await expectState(f.originalSnapshot, "original");
  if (committed) {
    await expect(stat(join(f.live, "migration-effects"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(f.live, "after-commit"), "utf8")).toBe("still current");
    // The first read after disabling the app must use the durable completion written before reply loss.
    await f.api().modules.disable(f.moduleId, "cli");
  }
  const operation = await f.readOperation(submitted.operationId);
  expect(operation).toMatchObject({ approvalId: submitted.approvalId, operationId: submitted.operationId,
    status: committed ? "done" : "unknown", ...(committed ? { result: { moduleId: f.moduleId, activeHash: f.originalHash, status: "active" } } : { error: { code: "unknown" } }) });
  expect(await f.readOperation()).toEqual(operation);
  expect(await f.submitRollback()).toEqual(submitted);
  expect(await f.processRuns()).toBe("index.ts\n");
});

test.each(["missing", "changed after request"] as const)("rejects a %s rollback snapshot without touching the live generation", async fault => {
  const f = await upgradedApp();
  if (fault === "missing") await rm(f.originalSnapshot, { recursive: true });
  const submitted = await f.submitRollback();
  if (fault === "missing") {
    expect(submitted).toMatchObject({ status: "failed", error: { code: "conflict" } });
    expect(await f.readOperation(submitted.operationId)).toEqual(submitted);
  } else {
    expect(submitted.status).toBe("pending_approval");
    expect(typeof submitted.approvalId).toBe("string");
    expect(await f.api().approvals.list("open")).toMatchObject([{ id: submitted.approvalId }]);
    const changed = new Date("2026-11-05T00:00:00Z");
    await utimes(f.originalSnapshot, changed, changed);
    await expect(f.approve(submitted.approvalId!)).rejects.toMatchObject({ code: "conflict" });
    expect(await f.readOperation(submitted.operationId)).toMatchObject({ status: "unknown", error: { code: "unknown" } });
    await expectState(f.originalSnapshot, "original");
  }
  expect(await f.submitRollback()).toEqual(submitted);
  expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, activeHash: f.upgradeHash, status: "active" }]);
  await expectState(f.live, "user write after upgrade");
  expect(await readFile(join(f.live, "nested", "bytes"))).toEqual(f.originalBytes);
  await expectState(f.next(f.now), null);
  await expectState(f.old(f.now), null);
  expect(await readdir(f.snapshots)).toEqual(fault === "missing" ? [] : ["schema-1"]);
  expect(await f.processRuns()).toBe("index.ts\n");
});
