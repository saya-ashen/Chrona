import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as syncFilesystem from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import * as filesystem from "node:fs/promises";
import type { Prisma } from "@chrona/db";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { installTestModuleVersion, seedTestGeneration, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { createStewardService } from "../runtime/service";
import { moduleContext } from "./module-context";
import { migrationDirectory } from "./module-data";
import { startMigration } from "./module-generation";
import { migrateData, recoverMigrations, type PreparedMigration } from "./module-migration";
import { migrationFixture } from "./module-migration-crash.fixture";
import type { StewardPorts } from "../ports";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function fixture() {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-migration-owner-");
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspaceId = (await db.workspace.create({ data: { name: "migration" } })).id;
  const now = new Date("2026-11-05T12:00:00Z");
  const ports: StewardPorts = { db, dataDir, now: () => now, publicUrl: null, sandbox: { available: true, runModule: async input => {
    await writeFile(join(input.dataDir, "state"), "migrated");
    return { status: "succeeded", exitCode: 0, output: "", error: null };
  } } };
  const context = moduleContext(ports, workspaceId);
  const module = await db.module.create({ data: { workspaceId, name: "sample", activeHash: "old", dataSchema: 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "sample", entry: "index.ts", keepAlive: true, tests: ["test.ts"], data: { schema: 2, migrate: "migrate.ts" }, effects: [] });
  const version = await db.moduleVersion.create({ data: { moduleId: module.id, hash: await storeTestModuleMaterial(context.platform, manifest), manifest, source: "user", status: "approved", intent: {}, report: {} } });
  const live = join(dataDir, "platform/data", module.id);
  await mkdir(live, { recursive: true }); await writeFile(join(live, "state"), "original");
  const prepared: PreparedMigration = { module, version, manifest, from: 1, to: 2, startedAt: new Date(now) };
  const start = (hash = version.hash) => db.$transaction(tx => startMigration(context, tx, module.id, hash, { from: 1, to: 2 }));
  return { db, context, ports, module, version, prepared, start, live, now, workspaceId };
}
for (const reason of ["activate", "rollback"] as const) test(`[KERNEL-245] cross-schema ${reason} preserves declared disablement`, async () => {
  const f = await fixture();
  const original = { ...f.prepared.manifest, data: { schema: 1 } };
  f.module.activeHash = await installTestModuleVersion(f.ports, f.module, original);
  const names = [f.module.name];
  await seedTestGeneration(f.ports, f.workspaceId, names, names);
  f.prepared.module.status = "paused";
  await f.start(); await f.db.audit.deleteMany(); await migrateData(f.context, f.prepared, reason);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.version.hash, dataSchema: 2, status: "paused", runtimeHold: null });
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
});
for (const offset of [-60_000, 0, 60_000]) test(`migration admission orders same-clock transactions after prior offset ${offset}`, async () => {
  const f = await fixture();
  await f.db.audit.create({ data: { workspaceId: f.workspaceId, subjectId: f.module.id, actorKey: "chrona", kind: "module_migration_started", details: { hash: "history" }, createdAt: new Date(f.now.getTime() + offset) } });
  await f.db.moduleMigration.create({ data: { moduleId: f.module.id, hash: "history", fromSchema: 1, toSchema: 2, previousStatus: "active", createdAt: new Date(f.now.getTime() + offset) } });
  // Real database transactions serialize concurrent writers; each reads the preceding committed timestamp.
  await Promise.all([f.start("first"), f.start()]);
  const rows = await f.db.audit.findMany({ where: { subjectId: f.module.id, kind: "module_migration_started" }, orderBy: { createdAt: "asc" } });
  expect(rows).toHaveLength(3);
  expect(rows[1]!.createdAt.getTime()).toBeGreaterThan(rows[0]!.createdAt.getTime());
  expect(rows[2]!.createdAt.getTime()).toBeGreaterThan(rows[1]!.createdAt.getTime());
  const owner = (rows[2]!.details as { hash: string }).hash;
  f.prepared.startedAt = owner === f.version.hash ? rows[2]!.createdAt : await f.start();
  await migrateData(f.context, f.prepared, "rollback");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.version.hash, status: "active" });
});
for (const changed of ["candidate", "hash", "status", "identity"] as const) test(`failed migration cannot compensate after losing ${changed} ownership`, async () => {
  const f = await fixture(); await f.start();
  f.ports.sandbox!.runModule = async input => {
    await writeFile(join(input.dataDir, "state"), "partial");
    if (changed === "candidate") await f.start("newer");
    else await f.db.module.update({ where: { id: f.module.id }, data: changed === "hash" ? { activeHash: "new-owner" } : changed === "status" ? { status: "paused" } : { name: "changed-owner" } });
    return { status: "failed", exitCode: 1, output: "", error: "synthetic" };
  };
  await expect(migrateData(f.context, f.prepared, "activate")).rejects.toThrow();
  const current = await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } });
  expect(current.status).toBe(changed === "status" ? "paused" : "migrating");
  expect(current.activeHash).toBe(changed === "hash" ? "new-owner" : "old");
  expect(current.name).toBe(changed === "identity" ? "changed-owner" : f.module.name);
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("original");
  expect(await f.db.moduleVersion.findUniqueOrThrow({ where: { id: f.version.id } })).toMatchObject({ status: "approved" });
});

test("another database writer can finish while the migration copies its backup", async () => {
  const f = await fixture(); await f.start();
  const copying = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const copy = filesystem.copyFile;
  const paused = spyOn(filesystem, "copyFile").mockImplementation(async (source, target, flags) => {
    if (String(target) === join(migrationDirectory(f.context.platform, f.module.id, f.prepared.startedAt), "backup", "state")) {
      copying.resolve();
      await resume.promise;
    }
    return copy(source, target, flags);
  });
  const migration = migrateData(f.context, f.prepared, "activate");
  try {
    await Promise.race([copying.promise, migration.then(() => { throw new Error("Migration did not copy its backup"); })]);
    await f.db.workspace.create({ data: { name: "concurrent writer" } });
  } finally {
    resume.resolve();
    paused.mockRestore();
    await migration;
  }
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
});

function beforeActivation(tx: Prisma.TransactionClient, preparedHash: string, work: () => Promise<void>) {
  return new Proxy(tx, { get(target, key) {
    if (key !== "module") return Reflect.get(target, key);
    return new Proxy(target.module, { get(delegate, property) {
      if (property !== "update") return Reflect.get(delegate, property);
      return async (args: Prisma.ModuleUpdateArgs) => {
        if (args.data.activeHash === preparedHash) await work();
        return delegate.update(args);
      };
    } });
  } });
}
for (const failure of ["activation", "commit"] as const) test(`post-swap ${failure} failure restores original data and database`, async () => {
  const f = await fixture(); await f.start();
  const transaction = f.db.$transaction.bind(f.db);
  let armed = true, observedSwap = false;
  const fail = async () => {
    observedSwap = true;
    expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
    armed = false; throw new Error(`synthetic ${failure} rejection`);
  };
  f.db.$transaction = ((work: (tx: Prisma.TransactionClient) => Promise<unknown>) => transaction(async tx => {
    const result = await work(beforeActivation(tx, f.version.hash, async () => { if (armed && failure === "activation") await fail(); }));
    // Callback returned normally. Reject before durable commit; the real adapter rolls the DB transaction back.
    if (armed && failure === "commit" && (await tx.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash === f.version.hash) await fail();
    return result;
  })) as typeof f.db.$transaction;
  await migrateData(f.context, f.prepared, "activate");
  expect(observedSwap).toBe(true);
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("original");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: "old", dataSchema: 1 });
  expect(await f.db.moduleVersion.findUniqueOrThrow({ where: { id: f.version.id } })).toMatchObject({ status: "rejected" });
});
test("post-swap competing candidate waits for activation commit and keeps the committed data", async () => {
  const f = await fixture(); await f.start();
  let signal!: () => void, observedSwap = false, admitted = false;
  const swapping = new Promise<void>(resolve => { signal = resolve; });
  // Launch outside the transaction callback so it is an independent database writer.
  const contender = (async () => { await swapping; await f.start("newer"); admitted = true; })();
  const transaction = f.db.$transaction.bind(f.db);
  f.db.$transaction = ((work: (tx: Prisma.TransactionClient) => Promise<unknown>) => transaction(tx => work(beforeActivation(tx, f.version.hash, async () => {
    observedSwap = true; signal();
    expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(admitted).toBe(false);
  })))) as typeof f.db.$transaction;
  await migrateData(f.context, f.prepared, "activate"); await contender;
  expect(observedSwap).toBe(true); expect(admitted).toBe(true);
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "migrating", activeHash: f.version.hash, dataSchema: 2 });
});
test("failed in-lock data restoration retains old data for crash recovery and reports both failures", async () => {
  const f = await fixture(); await f.start();
  const transaction = f.db.$transaction.bind(f.db);
  f.db.$transaction = ((work: (tx: Prisma.TransactionClient) => Promise<unknown>) => transaction(tx => work(beforeActivation(tx, f.version.hash, async () => { throw new Error("synthetic activation failure"); })))) as typeof f.db.$transaction;
  const rename = syncFilesystem.renameSync;
  const broken = spyOn(syncFilesystem, "renameSync").mockImplementation((from, to) => {
    if (basename(String(from)) === "old") throw new Error("synthetic recovery failure");
    return rename(from, to);
  });
  try {
    await expect(migrateData(f.context, f.prepared, "activate")).rejects.toBeInstanceOf(AggregateError);
    expect(await readFile(join(migrationDirectory(f.context.platform, f.module.id, f.prepared.startedAt), "old", "state"), "utf8")).toBe("original");
    expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "migrating", activeHash: "old" });
  } finally { broken.mockRestore(); }
  await recoverMigrations(f.context, new Date(f.now.getTime() + 16 * 60_000));
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("original");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: "old" });
});
test.each(["immediate compensation", "failed restore", "failed transaction"] as const)("[KERNEL-101] interrupted backup publication preserves the snapshot: %s", async recovery => {
  const f = await fixture();
  const snapshot = join(f.context.platform, "snapshots", f.module.id, "schema-1");
  await mkdir(snapshot, { recursive: true });
  await writeFile(join(snapshot, "state"), "previous snapshot");
  await f.start();
  const rename = syncFilesystem.renameSync;
  const broken = spyOn(syncFilesystem, "renameSync").mockImplementation((from, to) => {
    if (to === snapshot && (basename(String(from)) === "backup" || recovery === "failed restore")) throw new Error("interrupted snapshot publication");
    return rename(from, to);
  });
  const transaction = f.db.$transaction.bind(f.db);
  let calls = 0;
  f.db.$transaction = ((work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    if (++calls === 3 && recovery === "failed transaction") return Promise.reject(new Error("cannot start compensation"));
    return transaction(work);
  }) as typeof f.db.$transaction;
  try {
    const migration = migrateData(f.context, f.prepared, "activate");
    if (recovery === "failed restore") await expect(migration).rejects.toBeInstanceOf(AggregateError);
    else if (recovery === "failed transaction") await expect(migration).rejects.toMatchObject({
      name: "AggregateError", cause: { message: "cannot start compensation" },
      errors: [{ message: "interrupted snapshot publication" }, { message: "cannot start compensation" }],
    });
    else await migration;
  } finally { broken.mockRestore(); }
  if (recovery !== "immediate compensation") await recoverMigrations(f.context, new Date(f.now.getTime() + 16 * 60_000));
  expect(await readFile(join(snapshot, "state"), "utf8")).toBe("previous snapshot");
  expect(await readFile(join(f.live, "state"), "utf8")).toBe("original");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: "old" });
});

test("post-commit cleanup failure retains old data without undoing committed activation", async () => {
  const f = await fixture(); await f.start();
  const remove = filesystem.rm;
  const attempt = migrationDirectory(f.context.platform, f.module.id, f.prepared.startedAt);
  const broken = spyOn(filesystem, "rm").mockImplementation(async (path, options) => {
    if (path === attempt) throw new Error("synthetic cleanup failure");
    return remove(path, options);
  });
  try {
    await expect(migrateData(f.context, f.prepared, "activate")).rejects.toThrow("synthetic cleanup failure");
    expect(await readFile(join(migrationDirectory(f.context.platform, f.module.id, f.prepared.startedAt), "old", "state"), "utf8")).toBe("original");
    expect(await readFile(join(f.live, "state"), "utf8")).toBe("migrated");
    expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: f.version.hash, dataSchema: 2 });
  } finally { broken.mockRestore(); }
});

const expiredOutcomes = [
  ["failure", "an expired worker cannot compensate a readmitted migration of the same version"],
  ["success", "an expired worker cannot commit a readmitted migration of the same version"],
] as const;
for (const [outcome, name] of expiredOutcomes) test(name, async () => {
  const f = await migrationFixture(close => closes.push(close));
  const approval = await f.requestUpgrade();
  const firstReady = Promise.withResolvers<void>(), secondReady = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>(), releaseSecond = Promise.withResolvers<void>();
  const sandbox = f.ports.sandbox!, run = sandbox.runModule!;
  let attempts = 0, replacementDirectory: string | undefined;
  sandbox.runModule = async input => {
    const attempt = ++attempts;
    const result = await run(input);
    expect(result.status).toBe("succeeded");
    if (attempt === 1) {
      firstReady.resolve();
      await releaseFirst.promise;
      // A stale migration process can recreate its work directory after recovery.
      await mkdir(input.dataDir, { recursive: true });
      await writeFile(join(input.dataDir, "state"), "stale worker write");
      return outcome === "success" ? result : { ...result, status: "failed", exitCode: 1, error: "late failure of the expired worker" };
    }
    replacementDirectory = input.dataDir;
    await writeFile(join(input.dataDir, "attempt"), String(attempt));
    secondReady.resolve();
    await releaseSecond.promise;
    return result;
  };

  const first = f.approve(approval.id);
  let second: ReturnType<typeof f.approve> | undefined;
  try {
    await Promise.race([firstReady.promise, first.then(() => { throw new Error("First attempt did not reach its barrier"); })]);
    f.now.setTime(f.now.getTime() + 15 * 60_000 + 1);
    await f.api().modules.recoverMigrations();
    expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, status: "active", activeHash: f.originalHash }]);
    expect(await readFile(join(f.live, "state"), "utf8")).toBe("original");
    second = f.approve(approval.id);
    await Promise.race([secondReady.promise, second.then(() => { throw new Error("Replacement did not reach its barrier"); })]);
    const stagedState = join(replacementDirectory!, "state"), stagedAttempt = join(replacementDirectory!, "attempt");
    expect(await readFile(stagedAttempt, "utf8")).toBe("2");
    releaseFirst.resolve();
    const [expired] = await Promise.allSettled([first]);
    const [whileReplacing] = await f.api().modules.list();
    const [beforeReplacement] = await f.api().modules.diagnostics(f.moduleId);
    const afterExpired = { status: whileReplacing?.status, activeHash: whileReplacing?.activeHash,
      live: await readFile(join(f.live, "state"), "utf8"), staged: existsSync(stagedState) ? await readFile(stagedState, "utf8") : null,
      stagedAttempt: existsSync(stagedAttempt) ? await readFile(stagedAttempt, "utf8") : null, activations: beforeReplacement?.evolution.length };
    releaseSecond.resolve();
    const [replacement] = await Promise.allSettled([second]);
    const [current] = await f.api().modules.list();
    const [final] = await f.api().modules.diagnostics(f.moduleId);
    const liveAttempt = join(f.live, "attempt");
    expect({ expired, afterExpired, replacement, activeHash: current?.activeHash, live: await readFile(join(f.live, "state"), "utf8"),
      liveAttempt: existsSync(liveAttempt) ? await readFile(liveAttempt, "utf8") : null, activations: final?.evolution.length,
      processes: await f.processRuns() }).toMatchObject({
      expired: { status: "rejected", reason: { code: "conflict" } },
      afterExpired: { status: "migrating", activeHash: f.originalHash, live: "original", staged: "migrated", stagedAttempt: "2", activations: 0 },
      replacement: { status: "fulfilled" }, activeHash: f.upgradeHash, live: "migrated", liveAttempt: "2", activations: 1,
      processes: "index.ts\nindex.ts\n",
    });
  } finally {
    releaseFirst.resolve();
    releaseSecond.resolve();
    await Promise.allSettled([first, second]);
  }
});

test("a delayed recovery scan preserves the next migration's staged data", async () => {
  const f = await migrationFixture(close => closes.push(close));
  const approval = await f.requestUpgrade();
  const successorHash = await f.addUpgrade(3);
  const firstReady = Promise.withResolvers<void>(), releaseFirst = Promise.withResolvers<void>();
  const scanReady = Promise.withResolvers<void>(), releaseScan = Promise.withResolvers<void>();
  const secondReady = Promise.withResolvers<void>(), releaseSecond = Promise.withResolvers<void>();
  const sandbox = f.ports.sandbox!, run = sandbox.runModule!;
  let attempts = 0, replacementDirectory: string | undefined;
  sandbox.runModule = async input => {
    const first = ++attempts === 1;
    if (!first) replacementDirectory = input.dataDir;
    const result = await run(input);
    expect(result.status).toBe("succeeded");
    (first ? firstReady : secondReady).resolve();
    await (first ? releaseFirst : releaseSecond).promise;
    return result;
  };

  const scanDb = new Proxy(f.ports.db, { get(db, key) {
    if (key !== "moduleMigration") return Reflect.get(db, key);
    return { async findUnique(args: Prisma.ModuleMigrationFindUniqueArgs) {
      // Hold the expired scan result without holding a database write lock.
      const migration = await db.moduleMigration.findUnique(args);
      expect(migration?.hash).toBe(f.upgradeHash);
      scanReady.resolve();
      await releaseScan.promise;
      return migration;
    } };
  } });
  const scanModules = createStewardService({ ...f.ports, db: scanDb }).forWorkspace(f.workspaceId).modules;

  const first = f.approve(approval.id);
  let recovery: Promise<void> | undefined, replacement: ReturnType<typeof f.approve> | undefined;
  try {
    await Promise.race([firstReady.promise, first.then(() => { throw new Error("Upgrade finished before its script barrier"); })]);
    f.now.setTime(f.now.getTime() + 15 * 60_000 + 1);
    recovery = scanModules.recoverMigrations();
    await Promise.race([scanReady.promise, recovery.then(() => { throw new Error("Recovery did not read the expired migration"); })]);
    releaseFirst.resolve();
    await first;
    expect(await f.api().modules.list()).toMatchObject([{ id: f.moduleId, status: "active", activeHash: f.upgradeHash }]);

    const nextApproval = await f.requestUpgrade(successorHash);
    replacement = f.approve(nextApproval.id);
    await Promise.race([secondReady.promise, replacement.then(() => { throw new Error("Next upgrade finished before its script barrier"); })]);
    const stagedState = join(replacementDirectory!, "state");
    expect(await readFile(stagedState, "utf8")).toBe("migrated again");
    releaseScan.resolve();
    await recovery;
    const [duringUpgrade] = await f.api().modules.list();
    const afterScan = { status: duringUpgrade?.status, activeHash: duringUpgrade?.activeHash,
      staged: existsSync(stagedState) ? await readFile(stagedState, "utf8") : null };
    releaseSecond.resolve();
    const [upgraded] = await Promise.allSettled([replacement]);
    const [current] = await f.api().modules.list();
    const [final] = await f.api().modules.diagnostics(f.moduleId);
    expect({ afterScan, upgraded, status: current?.status, activeHash: current?.activeHash,
      live: await readFile(join(f.live, "state"), "utf8"), activations: final?.evolution.length, processes: await f.processRuns() }).toMatchObject({
      afterScan: { status: "migrating", activeHash: f.upgradeHash, staged: "migrated again" },
      upgraded: { status: "fulfilled" }, status: "active", activeHash: successorHash, live: "migrated again", activations: 2, processes: "index.ts\nindex.ts\n",
    });
  } finally {
    releaseFirst.resolve();
    releaseScan.resolve();
    releaseSecond.resolve();
    await Promise.allSettled([first, recovery, replacement]);
  }
});
