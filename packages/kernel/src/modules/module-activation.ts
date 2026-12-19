import { fenceAgentVersionChange } from "../agent/module-drain";
import { join } from "node:path";
import type { Prisma } from "@chrona/db";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createApprovals } from "../approvals";
import type { ApprovedAction } from "../ports";
import { StewardError } from "../errors";
import { assertDynamicModuleActivation, expireModuleApprovals, requireModule, type ModuleContext } from "./module-context";
import { dataEmpty, snapshotAt, type Restore } from "./module-data";
import { assertCompatible } from "./module-compatibility";
import { activateIn, startMigration } from "./module-generation";
import { withMaterialPublication } from "./module-artifacts";
import { moduleGitHash } from "./module-git";
import { ensureVersionMaterial } from "./module-source";
import { migrateData, shareActivation } from "./module-migration";
import { assertCandidateVersionIn, setCandidateSetStateIn } from "./module-candidate-records";
import { removeApproved } from "./module-remove";
import { moduleRemovePayloadSchema } from "./module-remove-payload";
import { assertExternalModule } from "./module-identity";
import { assertExactReleaseUpdateIn } from "./module-exact-release";
import type { BuildReport } from "./module-context";
import { completeApprovedOperations, completeApprovedOperationsIn } from "./module-operation-result";

function parseRestore(value: Prisma.JsonValue | undefined): Restore | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.schema !== "number" || !Number.isInteger(value.schema) ||
    value.schema < 1 || typeof value.snapshotAt !== "string") throw new StewardError("invalid", "Invalid module restore approval");
  return { schema: value.schema, snapshotAt: value.snapshotAt };
}
async function checkApproval(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction, moduleId: string) {
  const { workspaceId } = context;
  const approval = await tx.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "activate_module", status: "approved", moduleId } });
  if (!approval || JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Module approval does not match");
}
async function approvedVersion(tx: Prisma.TransactionClient, moduleId: string, hash: string, restore?: Restore) {
  const version = await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } } });
  if (!version || version.status !== (restore ? "approved" : "pending_review")) throw new StewardError("conflict",
    restore ? "Module version is not approved" : "Module version is not pending review");
  return version;
}
async function prepareApproved(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction, target: { moduleId: string;
  hash: string; restore?: Restore }) {
  const { moduleId, hash, restore } = target;
  const module = await requireModule(context, tx, moduleId);
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  await checkApproval(context, tx, action, module.id);
  if (module.activeHash === hash) return null;
  const version = await approvedVersion(tx, moduleId, hash, restore);
  const receipt = await approvedCandidate(context, tx, action, { module, version, restore });
  await assertDynamicModuleActivation(tx, context.workspaceId, moduleId);
  const manifest = moduleManifestSchema.parse(version.manifest), from = module.dataSchema, to = manifest.data.schema;
  if (restore && (restore.schema !== to || snapshotAt(context, moduleId,
    to) !== restore.snapshotAt)) throw new StewardError("conflict", "Module restore snapshot is missing or changed");
  if (restore || (from !== null && to > from && !await dataEmpty(join(context.platform, "data", moduleId)))) {
    await assertCompatible(tx, context.workspaceId, manifest.name, manifest);
    const startedAt = await startMigration(context, tx, moduleId, hash, { from, to });
    return { module, version, manifest, from, to, startedAt };
  }
  await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "approved" } });
  await tx.module.update({ where: { id: moduleId }, data: { dataSchema: to } });
  await activateIn(context, tx, { moduleId, hash, reason: "activate" });
  if (receipt) await setCandidateSetStateIn(context, tx, receipt, "approved", action.approvalId);
  return null;
}
export async function activateApprovedIn(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction) {
  const payload = action.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.kind !== "activate_module") return;
  if (action.workspaceId !== context.workspaceId || typeof payload.moduleId !== "string" ||
    typeof payload.hash !== "string") throw new StewardError("invalid", "Invalid module approval");
  const { moduleId, hash } = payload, restore = parseRestore(payload.restore);
  return prepareApproved(context, tx, action, { moduleId, hash, restore });
}
function approvalVersions(payload: ApprovedAction["payload"]) {
  const single = payload as { kind?: string; moduleId?: string; hash?: string } | null;
  return (single?.kind === "activate_module" && single.moduleId && single.hash ? [{ moduleId: single.moduleId, hash: single.hash }] : []);
}
export async function onApproved(context: ModuleContext, action: ApprovedAction) {
  const target = approvalVersions(action.payload).at(0);
  if (!target) return finishApproval(context, action);
  const key = JSON.stringify([action.workspaceId, action.approvalId, action.payload]);
  return shareActivation(context, target.moduleId, key, () => finishApproval(context, action));
}
async function finishApproval(context: ModuleContext, action: ApprovedAction) {
  const restore = parseRestore((action.payload as Prisma.JsonObject | null)?.restore);
  if (restore) await withMaterialPublication(context.platform, () => applyApproved(context, action));
  else await applyApproved(context, action);
  await completeApprovedOperations(context.ports, context.workspaceId, action.approvalId);
}
async function applyApproved(context: ModuleContext, action: ApprovedAction) {
  const approval = await context.db.approval.findFirst({ where: { id: action.approvalId, workspaceId: context.workspaceId, status: "approved" } });
  if (!approval || action.workspaceId !== context.workspaceId ||
    JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Module approval does not match");
  const versions = approvalVersions(action.payload);
  for (const target of versions) {
    const module = await requireModule(context, context.db, target.moduleId);
    await checkApproval(context, context.db, action, module.id);
    if (module.activeHash === target.hash) continue;
    const payload = action.payload as Prisma.JsonObject, restore = parseRestore(payload.restore);
    const version = await approvedVersion(context.db, module.id, target.hash, restore);
    await approvedCandidate(context, context.db, action, { module, version, restore });
    await ensureVersionMaterial(context, version);
    await fenceAgentVersionChange(context.ports, context.workspaceId, target.moduleId, target.hash,
      version.status === "pending_review"
        ? async (tx, current) => {
          const receipt = await assertCandidateVersionIn(context, tx, version);
          if (receipt && receipt.approvalId !== action.approvalId) throw new StewardError("conflict", "Approval does not bind this fixed receipt");
          await assertExactReleaseUpdateIn(context, tx, target.moduleId, version.report as BuildReport, current);
        }
        : undefined);
  }
  if (moduleRemovePayloadSchema.safeParse(action.payload).success) { await removeApproved(context, action); return; }
  const prepared = await context.db.$transaction(tx => activateApprovedIn(context, tx, action));
  if (!prepared) return;
  const payload = action.payload as Prisma.JsonObject, restore = parseRestore(payload.restore);
  await migrateData(context, prepared, restore ? "rollback" : "activate", restore, tx => completeApprovedOperationsIn(tx,
    context.workspaceId, action.approvalId));
}
async function prepareRollback(context: ModuleContext, tx: Prisma.TransactionClient, moduleId: string, hash: string) {
  const module = await assertExternalModule(tx, context.workspaceId, moduleId, "rollback");
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  const version = await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } } });
  if (!version || version.status !== "approved") throw new StewardError("conflict", "Module version is not approved");
  const manifest = moduleManifestSchema.parse(version.manifest), from = module.dataSchema, to = manifest.data.schema;
  if (await dataEmpty(join(context.platform, "data", moduleId)) || to === from) {
    await tx.module.update({ where: { id: moduleId }, data: { dataSchema: to } });
    return { activation: await activateIn(context, tx, { moduleId, hash, reason: "rollback" }) };
  }
  if (from !== null && to < from) {
    const at = snapshotAt(context, moduleId, to);
    if (!at) throw new StewardError("conflict", `没有 schema ${to} 的数据快照，无法回滚到该版本`);
    return { restore: { schema: to, snapshotAt: at }, module };
  }
  await assertCompatible(tx, context.workspaceId, manifest.name, manifest);
  const startedAt = await startMigration(context, tx, moduleId, hash, { from, to });
  return { migration: { module, version, manifest, from, to, startedAt } };
}
async function prepareRollbackRequest(context: ModuleContext, moduleId: string, hash: string) {
  await assertExternalModule(context.db, context.workspaceId, moduleId, "rollback");
  const version = await context.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } } });
  if (!version || version.status !== "approved") throw new StewardError("conflict", "Module version is not approved");
  await ensureVersionMaterial(context, version);
  await fenceAgentVersionChange(context.ports, context.workspaceId, moduleId, hash);
  const prepared = await context.db.$transaction(tx => prepareRollback(context, tx, moduleId, hash));
  if (prepared.restore) {
    await expireModuleApprovals(context, moduleId);
    const approval = await createApprovals(context).create({ moduleId: prepared.module.id, action: "activate_module",
      title: `回滚模块 ${prepared.module.name}`, detail: "恢复旧版本的数据快照", payload: { kind: "activate_module", moduleId, hash,
      restore: prepared.restore }, preview: `将恢复 ${prepared.restore.snapshotAt} 的数据，此后写入的数据会丢失；当前数据会另存为 before-rollback-<iso>。\nhash: ${hash}` });
    return { status: "pending_approval" as const, approvalId: approval.id };
  }
  return prepared;
}

export async function rollback(context: ModuleContext, moduleId: string, target: string | { commit: string }) {
  const hash = typeof target === "string" ? target : moduleGitHash(moduleId, target.commit);
  const prepared = await withMaterialPublication(context.platform, () => prepareRollbackRequest(context, moduleId, hash));
  if ("status" in prepared) return prepared;
  if (prepared.migration) await migrateData(context, prepared.migration, "rollback");
  return { status: "active" as const, moduleId, activeHash: hash };
}

async function approvedCandidate(context: ModuleContext, tx: Prisma.TransactionClient, action: ApprovedAction,
  { module, version, restore }: { module: Awaited<ReturnType<typeof requireModule>>; version: Awaited<ReturnType<typeof approvedVersion>>;
    restore?: Restore }) {
  const receipt = restore ? null : await assertCandidateVersionIn(context, tx, version);
  if (receipt && (receipt.state !== "pending_approval" || receipt.approvalId !== action.approvalId)) throw new StewardError("conflict",
    "Approval does not bind this fixed receipt");
  if (!restore) await assertExactReleaseUpdateIn(context, tx, module.id, version.report as BuildReport, module);
  return receipt;
}
