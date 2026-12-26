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
export type PreparedMigration = { target?: MigrationTarget; trial?: Awaited<ReturnType<typeof trialPages>>;
  module: Awaited<ReturnType<typeof requireModule>>; version: ModuleVersion;
  manifest: z.output<typeof moduleManifestSchema>; from: number | null; to: number; startedAt: Date };
async function withMigrationOwner<T>(context: ModuleContext, prepared: PreparedMigration, reason: "activate" | "rollback",
  work: (tx: Prisma.TransactionClient) => Promise<T>) {
  return context.db.$transaction(async tx => {
    // Acquire SQLite's writer lock before reading ownership; no author code runs in this transaction.
    const locked = await tx.module.updateMany({ where: { id: prepared.module.id, workspaceId: context.workspaceId, status: "migrating",
      name: prepared.module.name, activeHash: prepared.module.activeHash,
      migration: { hash: prepared.version.hash, createdAt: prepared.startedAt } }, data: { status: "migrating" } });
    if (locked.count !== 1) throw new StewardError("conflict", "Module changed during migration");
    await assertExternalModule(tx, context.workspaceId, prepared.module.id, reason);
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
async function finishMigration(context: ModuleContext, tx: Prisma.TransactionClient, prepared: PreparedMigration, reason: "activate" |
  "rollback", { output, restore }: { output: TestReport[number]; restore?: Restore }) {
  const { module, version, from, to } = prepared;
  if (reason === "activate") await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "approved", report: json({
    ...version.report as BuildReport, migration: output }) } });
  const dataHandling = restore
    ? `已恢复 schema ${to} 的快照 ${restore.snapshotAt}；切换前当前数据另存为 before-rollback 快照。`
    : `已将数据迁移 schema ${String(from)} → ${to}；迁移前数据快照保留。`;
  // Restore the pre-migration status inside the swap transaction so the reviewed baseline can be compared exactly.
  if (prepared.target || module.status === "paused") await tx.module.update({ where: { id: module.id }, data: { status: module.status } });
  if (prepared.target) {
    const { generationId, baseline, ...options } = prepared.target;
    return activateGenerationIn(context, tx, generationId, { ...options, trial: prepared.trial,
      admission: { moduleIds: [module.id], dataHandling } }, baseline);
  }
  await activateIn(context, tx, { moduleId: module.id, hash: version.hash, reason, dataHandling });
  if (reason === "activate") {
    const receipt = await findCandidateSet({ ...context, db: tx as ModuleContext["db"] }, version);
    if (receipt) await setCandidateSetStateIn(context, tx, receipt, "approved", receipt.approvalId);
  }
}
export async function migrateData(context: ModuleContext, prepared: PreparedMigration, reason: "activate" | "rollback", restore?: Restore,
  completedIn?: (tx: Prisma.TransactionClient) => Promise<void>) {
  const { platform } = context, { module, from, to } = prepared, moduleId = module.id;
  const attempt = migrationDirectory(platform, moduleId, prepared.startedAt);
  const live = join(platform, "data", moduleId), next = join(attempt, "data"), old = join(attempt, "old");
  let output: TestReport[number] = { stdout: "", stderr: "Data migration failed", exitCode: 1 };
  const attemptState = { keepForRecovery: false };
  try {
    await ensureVersionMaterial(context, prepared.version);
    await withMigrationOwner(context, prepared, reason, async () => undefined);
    output.stderr = "迁移副本准备失败，请检查数据目录、文件类型和权限";
    await prepareData(context, moduleId, attempt, to, restore);
    output.stderr = "Data migration failed";
    await withMigrationOwner(context, prepared, reason, async () => {
      attemptState.keepForRecovery = true;
      publishDataBackup(context, moduleId, attempt, { from, to }, restore);
      attemptState.keepForRecovery = false;
    });
    if (!restore) {
      const migration = await runMigration(context, prepared, next);
      output = migration.output;
      if (!migration.succeeded) throw new Error("Migration failed");
    }
    const publication = await withMigrationOwner(context, prepared, reason, async tx => {
      mkdirSync(live, { recursive: true });
      renameSync(live, old);
      attemptState.keepForRecovery = true;
      renameSync(next, live);
      const result = await finishMigration(context, tx, prepared, reason, { output, restore });
      await completedIn?.(tx);
      return result;
    });
    attemptState.keepForRecovery = false;
    return publication;
  } catch (error) {
    console.error(JSON.stringify({ component: "module-migration", event: "migration_failed", moduleId,
      hash: prepared.version.hash, error: error instanceof Error ? error.message : String(error) }));
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOSPC" || code === "EDQUOT") output.stderr = "数据迁移空间或配额不足，请为备份和转换副本腾出空间";
    // Both callback and commit can fail. Reacquire ownership before changing live data again.
    await withMigrationOwner(context, prepared, reason, async tx => {
      try {
        recoverDataBackup(platform, moduleId, attempt, from);
        restoreSwap(live, old, join(attempt, "discarded-live"));
      } catch (recovery) {
        attemptState.keepForRecovery = true;
        throw new AggregateError([error, recovery], "Migration activation and data recovery failed", { cause: recovery });
      }
      await migrationFailed(context, tx, prepared, reason, { output, restore });
    });
    attemptState.keepForRecovery = false;
    if (reason === "rollback" && !restore) throw new StewardError("conflict", "数据迁移失败，旧版本和数据保持不变");
    return;
  } finally {
    if (!attemptState.keepForRecovery) await rm(attempt, { recursive: true, force: true });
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
