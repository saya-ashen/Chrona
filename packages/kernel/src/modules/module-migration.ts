import { mkdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";
import type { Prisma } from "@chrona/db";
import { RUN_LIMITS, type moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError } from "../errors";
import { notifyLifecycle } from "../notify-user";
import { json, type ModuleContext, type ModuleVersion, type BuildReport, type TestReport, type requireModule } from "./module-context";
import { migrationDirectory, migrationPathExists, prepareData, publishDataBackup, recoverDataBackup, type Restore } from "./module-data";
import { activateGenerationIn, activateIn } from "./module-generation";
import type { trialPages } from "./generation-trial";
import { assertExternalModule } from "./module-identity";
import { ensureVersionMaterial } from "./module-source";
import { findCandidateSet, setCandidateSetStateIn } from "./module-candidate-records";

export type MigrationTarget = { generationId: string; baseline: string; planId: string; operationId: string; configured: string[] };
type MigrationBatch = { migrations: PreparedMigration[]; moduleIds: string[]; target: MigrationTarget; trial?: Awaited<ReturnType<typeof trialPages>> };
export type PreparedMigration = {
  module: Awaited<ReturnType<typeof requireModule>>; version: ModuleVersion;
  manifest: z.output<typeof moduleManifestSchema>; from: number | null; to: number; startedAt: Date };
class MigrationOwnershipLost extends StewardError {}

function checkRecovery(original: unknown, failures: unknown[]) {
  if (!failures.length) return;
  // A stale worker must not compensate the replacement or report it as a broken recovery.
  if (failures.every(failure => failure instanceof MigrationOwnershipLost)) throw failures[0];
  throw new AggregateError([original, ...failures], "Migration activation and data recovery failed", { cause: failures[0] });
}
async function withMigrationOwner<T>(context: ModuleContext, migrations: PreparedMigration[], reason: "activate" | "rollback",
  work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return context.db.$transaction(async tx => {
    // Acquire SQLite's writer lock before reading ownership; no author code runs in this transaction.
    for (const prepared of migrations) {
      const locked = await tx.module.updateMany({ where: { id: prepared.module.id, workspaceId: context.workspaceId, status: "migrating",
        name: prepared.module.name, activeHash: prepared.module.activeHash,
        migration: { hash: prepared.version.hash, createdAt: prepared.startedAt } }, data: { status: "migrating" } });
      if (locked.count !== 1) throw new MigrationOwnershipLost("conflict", "Module changed during migration");
      await assertExternalModule(tx, context.workspaceId, prepared.module.id, reason);
    }
    return work(tx);
  });
}
async function migrationFailed(context: ModuleContext, tx: Prisma.TransactionClient, prepared: PreparedMigration,
  reason: "activate" | "rollback", { output, restore }: { output: TestReport[number]; restore?: Restore }) {
  const { workspaceId, ports } = context, { module, version } = prepared;
  await tx.module.update({ where: { id: module.id }, data: { status: module.status } });
  if (reason === "activate") await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "rejected", report: json({
    ...version.report as BuildReport, migration: { ...output, exitCode: output.exitCode || 1 } }) } });
  if (reason !== "rollback" || restore) await notifyLifecycle(tx, ports, workspaceId,
    `${restore ? "module-restore-failed" : "module-migration-failed"}:${version.id}`, { kind: "module-migration-failed", app: module.name,
    restore: !!restore, module: module.id });
}
const recoveryWindowMs = 15 * 60_000;
const timeoutReason = "数据迁移超时（含准备副本共 15 分钟），旧数据未切换";

async function runMigration(context: ModuleContext, prepared: PreparedMigration, next: string) {
  const { manifest, from, to, version } = prepared;
  if (!manifest.data.migrate) throw new Error("Migration entry missing");
  const now = context.ports.now();
  const remaining = recoveryWindowMs - Math.max(0, now.getTime() - prepared.startedAt.getTime());
  if (remaining <= 0) return { succeeded: false, output: { stdout: "", stderr: timeoutReason, exitCode: 1 } };
  const { sandbox } = context.ports;
  if (!sandbox?.available || !sandbox.runModule) throw new Error("Sandbox unavailable");
  const limit = RUN_LIMITS.jobOutputBytes;
  const result = await sandbox.runModule({ codeDir: join(context.store, version.hash), dataDir: next, resources: manifest.storage,
    entry: manifest.data.migrate, input: { migrate: { from, to }, now: now.toISOString() },
    network: false, timeoutMs: remaining, maxOutputBytes: limit });
  const output = { stdout: result.output.slice(0, limit), exitCode: result.exitCode ?? 1,
    stderr: result.status === "timed_out" ? timeoutReason : (result.error ?? "").slice(0, limit) };
  return { output, succeeded: result.status === "succeeded" && result.exitCode === 0 && Buffer.byteLength(result.output) <= limit };
}
function restoreSwap(live: string, old: string, discarded: string) {
  if (!migrationPathExists(old)) return;
  // Keep both renames in the writer's turn. A timed-out callback cannot resume halfway through the swap.
  if (migrationPathExists(live)) renameSync(live, discarded);
  renameSync(old, live);
}
async function finishMigration(context: ModuleContext, tx: Prisma.TransactionClient, prepared: PreparedMigration, reason: "activate" | "rollback",
  { batch, output, restore }: { batch: boolean; output: TestReport[number]; restore?: Restore }) {
  const { module, version, from, to } = prepared;
  if (reason === "activate") await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "approved", report: json({
    ...version.report as BuildReport, migration: output }) } });
  const dataHandling = restore
    ? `已恢复 schema ${to} 的快照 ${restore.snapshotAt}；切换前当前数据另存为 before-rollback 快照。`
    : `已将数据迁移 schema ${String(from)} → ${to}；迁移前数据快照保留。`;
  // Restore the pre-migration status inside the swap transaction so the reviewed baseline can be compared exactly.
  if (batch || module.status === "paused") await tx.module.update({ where: { id: module.id }, data: { status: module.status } });
  if (batch) return dataHandling;
  await activateIn(context, tx, { moduleId: module.id, hash: version.hash, reason, dataHandling });
  if (reason === "activate") {
    const receipt = await findCandidateSet({ ...context, db: tx as ModuleContext["db"] }, version);
    if (receipt) await setCandidateSetStateIn(context, tx, receipt, "approved", receipt.approvalId);
  }
}
export async function migrateData(context: ModuleContext, input: PreparedMigration | MigrationBatch, reason: "activate" | "rollback", restore?: Restore,
  completedIn?: (tx: Prisma.TransactionClient) => Promise<void>) {
  const { platform } = context;
  const migrations = "migrations" in input ? input.migrations : [input];
  const attempts = migrations.map(prepared => {
    const moduleId = prepared.module.id, attempt = migrationDirectory(platform, moduleId, prepared.startedAt);
    const output: TestReport[number] = { stdout: "", stderr: "Data migration failed", exitCode: 1 };
    return { prepared, moduleId, attempt, output, keepForRecovery: false, live: join(platform, "data", moduleId),
      next: join(attempt, "data"), old: join(attempt, "old") };
  });
  async function compensate(error: unknown) {
    if (!attempts.length) throw error;
    console.error(JSON.stringify({ component: "module-migration", event: "migration_failed", moduleIds: attempts.map(item => item.moduleId),
      error: error instanceof Error ? error.message : String(error) }));
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const failures = [];
    // Both callback and commit can fail. Recover each owned directory even if another recovery fails.
    for (const item of attempts.reverse()) {
      const { prepared, moduleId, attempt, output, live, old } = item;
      if (code === "ENOSPC" || code === "EDQUOT") output.stderr = "数据迁移空间或配额不足，请为备份和转换副本腾出空间";
      try {
        await withMigrationOwner(context, [prepared], reason, async tx => {
          recoverDataBackup(platform, moduleId, attempt, prepared.from);
          restoreSwap(live, old, join(attempt, "discarded-live"));
          await migrationFailed(context, tx, prepared, reason, { output, restore });
        });
        item.keepForRecovery = false;
      } catch (recovery) {
        item.keepForRecovery = true;
        failures.push(recovery);
      }
    }
    checkRecovery(error, failures);
  }
  try {
    for (const item of attempts) {
      const { prepared, moduleId, attempt, next } = item, { from, to } = prepared;
      await ensureVersionMaterial(context, prepared.version);
      await withMigrationOwner(context, [prepared], reason, async () => undefined);
      item.output.stderr = "迁移副本准备失败，请检查数据目录、文件类型和权限";
      await prepareData(context, moduleId, attempt, to, restore);
      item.output.stderr = "Data migration failed";
      await withMigrationOwner(context, [prepared], reason, async () => {
        item.keepForRecovery = true;
        publishDataBackup(context, moduleId, attempt, { from, to }, restore);
        item.keepForRecovery = false;
      });
      if (!restore) {
        const migration = await runMigration(context, prepared, next);
        item.output = migration.output;
        if (!migration.succeeded) throw new Error("Migration failed");
      }
    }
    const publication = await withMigrationOwner(context, migrations, reason, async tx => {
      const details = [];
      for (const item of attempts) {
        const { live, old, next, prepared, output } = item;
        mkdirSync(live, { recursive: true });
        renameSync(live, old);
        item.keepForRecovery = true;
        renameSync(next, live);
        const detail = await finishMigration(context, tx, prepared, reason, { batch: "migrations" in input, output, restore });
        if (detail) details.push(attempts.length > 1 ? `${prepared.module.name}: ${detail}` : detail);
      }
      if ("migrations" in input) {
        const { generationId, baseline, ...options } = input.target;
        return activateGenerationIn(context, tx, generationId, { ...options, trial: input.trial,
          admission: { moduleIds: input.moduleIds, dataHandling: details.join("\n") || undefined } }, baseline);
      }
      await completedIn?.(tx);
      return undefined;
    });
    for (const item of attempts) item.keepForRecovery = false;
    return publication;
  } catch (error) {
    await compensate(error);
    if (reason === "rollback" && !restore) throw new StewardError("conflict", "数据迁移失败，旧版本和数据保持不变");
    return;
  } finally {
    for (const item of attempts) if (!item.keepForRecovery) await rm(item.attempt, { recursive: true, force: true });
  }
}
// Recovery can see a committed approval before its original caller starts migration.
const activating = new WeakMap<ModuleContext["db"], Map<string, { moduleId: string; promise: Promise<void> }>>();
export async function shareActivation(context: ModuleContext, moduleId: string, key: string, apply: () => Promise<void>) {
  let pending = activating.get(context.db);
  if (!pending) { pending = new Map(); activating.set(context.db, pending); }
  const running = pending.get(key);
  if (running) return running.promise;
  const attempt = { moduleId, promise: apply() };
  pending.set(key, attempt);
  try { await attempt.promise; } finally {
    if (pending.get(key) === attempt) pending.delete(key);
  }
}
export async function recoverMigrations(context: ModuleContext, now = context.ports.now()) {
  const { db, workspaceId, platform } = context;
  for (const module of await db.module.findMany({ where: { workspaceId, status: "migrating" } })) {
    await assertExternalModule(db, workspaceId, module.id, "activate");
    const started = await db.moduleMigration.findUnique({ where: { moduleId: module.id } });
    if (!started || started.createdAt.getTime() >= now.getTime() - recoveryWindowMs) continue;
    const previousStatus = started.previousStatus === "paused" ? "paused" : "active";
    const attempt = migrationDirectory(platform, module.id, started.createdAt);
    const recovered = await db.$transaction(async tx => {
      const locked = await tx.module.updateMany({ where: { id: module.id, workspaceId, status: "migrating", activeHash: module.activeHash,
        migration: { hash: started.hash, createdAt: started.createdAt } }, data: { status: previousStatus } });
      if (locked.count !== 1) return false;
      const live = join(platform, "data", module.id);
      recoverDataBackup(platform, module.id, attempt, started.fromSchema);
      const old = join(attempt, "old");
      const recoverySource = migrationPathExists(old) ? old : join(platform, "data-old", module.id);
      if (migrationPathExists(recoverySource)) mkdirSync(attempt, { recursive: true });
      restoreSwap(live, recoverySource, join(attempt, "discarded-live"));
      return true;
    });
    if (!recovered) continue;
    const pending = activating.get(db);
    for (const [key, running] of pending ?? []) if (running.moduleId === module.id) pending?.delete(key);
    await rm(attempt, { recursive: true, force: true });
  }
}
