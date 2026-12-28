import { join } from "node:path";
import type { Prisma } from "@chrona/db";
import { z } from "zod";
import { moduleManifestSchema, moduleVersionHashSchema } from "@chrona/contracts/steward";
import { createApprovals, resolveApprovalIn } from "../approvals";
import type { ApprovedAction } from "../ports";
import { StewardError } from "../errors";
import { assertDynamicModuleActivation, expireModuleApprovals, moduleVersionGit, requireModule, type ModuleContext, type ModuleVersion } from "./module-context";
import { dataEmpty, snapshotAt, type Restore } from "./module-data";
import { assertCompatible } from "./module-compatibility";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { activateGenerationIn, activateIn, generationTrial, installedGeneration, startMigration } from "./module-generation";
import { buildManagedChanges } from "./generation-store";
import { withMaterialPublication } from "./module-artifacts";
import { ensureVersionMaterial } from "./module-source";
import { migrateData, shareActivation, type MigrationTarget, type PreparedMigration } from "./module-migration";
import { assertCandidateVersionIn, setCandidateSetStateIn } from "./module-candidate-records";
import { removeApproved } from "./module-remove";
import { moduleRemovePayloadSchema } from "./module-remove-payload";
import { assertExternalModule } from "./module-identity";

/** Setup approves each checked input before using its SDK. Nothing runs until the complete target is published. */
export async function approveInitialGit(context: ModuleContext, version: ModuleVersion) {
  const { db, workspaceId } = context, { moduleId, hash } = version;
  await db.$transaction(async tx => {
    const candidate = await approvedVersion(tx, moduleId, hash);
    if (!moduleVersionGit(candidate)?.initialMaterialDigest) throw new StewardError("conflict", "Expected a Git setup version");
    await assertCandidateVersionIn(context, tx, candidate);
    const approval = await tx.approval.findFirstOrThrow({ where: { workspaceId, moduleId, action: "activate_module", status: "open",
      payload: { path: "$.hash", equals: hash } } });
    await resolveApprovalIn(tx, context, approval.id, { decision: "approve" }, "cli");
    await tx.moduleVersion.update({ where: { id: candidate.id }, data: { status: "approved" } });
  });
}
export async function activateInitialGit(context: ModuleContext, versions: ModuleVersion[]) {
  return context.db.$transaction(async tx => {
    const changes: Record<string, { hash: string }> = {};
    for (const version of versions) {
      const module = await assertExternalModule(tx, context.workspaceId, version.moduleId, "install");
      if (module.activeHash || module.dataSchema !== null) throw new StewardError("conflict", "Initial installation baseline changed");
      changes[module.name] = { hash: version.hash };
    }
    const target = await buildManagedChanges(context, tx, changes);
    return activateGenerationIn(context, tx, target.id, { admission: { moduleIds: versions.map(version => version.moduleId) } });
  }, { timeout: 60_000 });
}

const restoreApproval = z.object({ schema: z.int().positive(), snapshotAt: z.string(), target: z.object({
  generationId: moduleVersionHashSchema, baseline: moduleVersionHashSchema, operationId: z.uuid(), planId: moduleVersionHashSchema,
  configured: z.array(z.string()),
}) });
async function checkApproval(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction, moduleId: string) {
  const { workspaceId } = context;
  const approval = await tx.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "activate_module", status: "approved", moduleId } });
  if (!approval || JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Module approval does not match");
}
async function approvedVersion(tx: Prisma.TransactionClient, moduleId: string, hash: string) {
  const version = await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } } });
  if (version?.status !== "pending_review") throw new StewardError("conflict", "Module version is not pending review");
  return version;
}
async function prepareApproved(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction, target: { moduleId: string;
  hash: string }) {
  const { moduleId, hash } = target;
  const module = await requireModule(context, tx, moduleId);
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  await checkApproval(context, tx, action, module.id);
  if (module.activeHash === hash) return null;
  const version = await approvedVersion(tx, moduleId, hash);
  const receipt = await approvedCandidate(context, tx, action, version);
  await assertDynamicModuleActivation(tx, context.workspaceId, moduleId);
  const staged = (version.intent as Prisma.JsonObject).prepare;
  const manifest = moduleManifestSchema.parse(version.manifest), from = module.dataSchema, to = manifest.data.schema;
  if (!staged && from !== null && to > from && !await dataEmpty(join(context.platform, "data", moduleId))) {
    await assertCompatible(tx, context.workspaceId, manifest.name, manifest);
    const startedAt = await startMigration(context, tx, moduleId, hash, { from, to });
    return { module, version, manifest, from, to, startedAt };
  }
  await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "approved" } });
  if (!staged) await activateIn(context, tx, { moduleId, hash, reason: "activate" });
  if (receipt) await setCandidateSetStateIn(context, tx, receipt, "approved", action.approvalId);
  return null;
}
export async function activateApprovedIn(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction) {
  const payload = action.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.kind !== "activate_module") return;
  if (action.workspaceId !== context.workspaceId || typeof payload.moduleId !== "string" ||
    typeof payload.hash !== "string") throw new StewardError("invalid", "Invalid module approval");
  return prepareApproved(context, tx, action, { moduleId: payload.moduleId, hash: payload.hash });
}
export async function onApproved(context: ModuleContext, action: ApprovedAction) {
  const payload = action.payload as Prisma.JsonObject | null;
  if (typeof payload?.moduleId !== "string" || (payload.kind !== "activate_module" && payload.kind !== "module_remove")) {
    return applyApproved(context, action);
  }
  const key = JSON.stringify([action.workspaceId, action.approvalId, action.payload]);
  return shareActivation(context, payload.moduleId, key, () => applyApproved(context, action));
}
async function applyApproved(context: ModuleContext, action: ApprovedAction) {
  const approval = await context.db.approval.findFirst({ where: { id: action.approvalId, workspaceId: context.workspaceId, status: "approved" } });
  if (!approval || action.workspaceId !== context.workspaceId ||
    JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Module approval does not match");
  if (moduleRemovePayloadSchema.safeParse(action.payload).success) return removeApproved(context, action);
  const target = action.payload as Prisma.JsonObject | null;
  if (target?.kind === "activate_module" && typeof target.moduleId === "string" && typeof target.hash === "string") {
    const module = await requireModule(context, context.db, target.moduleId);
    await checkApproval(context, context.db, action, module.id);
    if (module.activeHash === target.hash) return;
    if (target.restore) {
      const { target: generation, ...restore } = restoreApproval.parse(target.restore);
      await migrateApprovedData(context, module.name, generation, { ...restore, hash: target.hash });
      return;
    }
    const version = await approvedVersion(context.db, module.id, target.hash);
    await approvedCandidate(context, context.db, action, version);
    await ensureVersionMaterial(context, version);
  }
  const prepared = await context.db.$transaction(tx => activateApprovedIn(context, tx, action));
  if (!prepared) return;
  await migrateData(context, prepared, "activate");
}
async function requestRestore(context: ModuleContext, module: { id: string; name: string }, hash: string, schema: number, target: MigrationTarget) {
  const moduleId = module.id, snapshot = snapshotAt(context, moduleId, schema);
  if (!snapshot) throw new StewardError("conflict", `没有 schema ${schema} 的数据快照，无法回滚到该版本`);
  await expireModuleApprovals(context, moduleId);
  const approval = await createApprovals(context).create({ moduleId, action: "activate_module",
    title: `恢复模块数据 ${module.name}`, detail: "停服后确认恢复旧版本的数据快照并切换完整代际",
    payload: { kind: "activate_module", moduleId, hash, restore: { schema, snapshotAt: snapshot, target } },
    preview: `将恢复 ${snapshot} 的数据，此后写入的数据会丢失；当前数据会另存为 before-rollback-<iso>。\n目标代际 ${target.generationId}\nhash: ${hash}` });
  return { status: "pending_approval" as const, approvalId: approval.id };
}

/** Only a reviewed offline switch can change a data schema. Plain historical activation never enters here. */
export async function migrateApprovedData(context: ModuleContext, name: string | string[], target: MigrationTarget, restore?: Restore & { hash: string }) {
  const names = typeof name === "string" ? [name] : name;
  if (!names.length || (restore && names.length !== 1)) throw new StewardError("conflict", "Restore one application at a time");
  const { manifest: generation, trial } = await generationTrial(context, target.generationId);
  const batch = await withMaterialPublication(context.platform, async () => {
    const changes = [];
    for (const name of names) {
      const member = generation.selected.find(item => item.name === name);
      if (!member) throw new StewardError("conflict", "Expected a selected application for migration");
      changes.push(await prepareDataChange(context, name, member.hash, restore));
    }
    const pending = changes.filter(change => !change.empty);
    const downgrade = pending.find(change => change.to < change.from);
    if (downgrade && names.length !== 1) throw new StewardError("conflict", "Restore one application at a time with data loss approval");
    const now = context.now();
    const migrations = await context.db.$transaction(async tx => {
      const state = await installedGeneration(tx, context.workspaceId);
      if (state.baseline !== target.baseline) throw new StewardError("conflict", "Installed generation changed");
      const prepared: PreparedMigration[] = [];
      for (const change of pending) {
        const { module, version, from, to } = change;
        if (!restore) {
          await assertExecutionModuleIdle(tx, module.id);
          await tx.module.update({ where: { id: module.id }, data: { executionFenceAt: now } });
          if (downgrade) break;
        }
        const startedAt = await startMigration(context, tx, module.id, version.hash, { from, to });
        prepared.push({ ...change, startedAt });
      }
      return prepared;
    });
    if (downgrade && !restore) return requestRestore({ ...context, now: () => now }, downgrade.module, downgrade.version.hash, downgrade.to, target);
    return { migrations, target, trial, moduleIds: changes.map(change => change.module.id) };
  });
  if ("status" in batch) return batch;
  const publication = await migrateData(context, batch, "rollback", restore);
  if (!publication) throw new StewardError("conflict", "Data restore failed. Previous data and generation preserved");
  const { outcomes: _, ...result } = publication;
  return result;
}
function checkRestore(context: ModuleContext, version: ModuleVersion, restore: Restore & { hash: string }, from: number, to: number) {
  if (restore.hash !== version.hash || restore.schema !== to || to >= from || snapshotAt(context, version.moduleId, to) !== restore.snapshotAt) {
    throw new StewardError("conflict", "Module restore snapshot is missing or changed");
  }
}
async function prepareDataChange(context: ModuleContext, name: string, hash: string, restore?: Restore & { hash: string }) {
  const { workspaceId, db } = context;
  const version = await db.moduleVersion.findFirstOrThrow({ where: { module: { workspaceId, name }, hash, status: "approved" }, include: { module: true } });
  const { module, moduleId } = version;
  const manifest = moduleManifestSchema.parse(version.manifest), from = module.dataSchema, to = manifest.data.schema;
  if (from === null || from === to) throw new StewardError("conflict", "No data migration required; select a generation instead");
  await ensureVersionMaterial(context, version);
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  if (restore) checkRestore(context, version, restore, from, to);
  const empty = !restore && await dataEmpty(join(context.platform, "data", moduleId));
  return { module, version, manifest, from, to, empty };
}

async function approvedCandidate(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction,
  version: Awaited<ReturnType<typeof approvedVersion>>) {
  const receipt = await assertCandidateVersionIn(context, tx, version);
  if (receipt && (receipt.state !== "pending_approval" || receipt.approvalId !== action.approvalId)) throw new StewardError("conflict",
    "Approval does not bind this fixed receipt");
  return receipt;
}
