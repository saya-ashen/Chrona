import { activateGenerationIn } from "./module-generation";
import { buildManagedChange } from "./generation-store";
import { assertCanDisable } from "./module-compatibility";
import { fenceAgentModule } from "../agent/module-drain";
import { cp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Prisma } from "@chrona/db";
import { audit } from "../audit";
import { createApprovals } from "../approvals";
import { moduleRemovePayloadSchema } from "./module-remove-payload";
import { StewardError } from "../errors";
import { requireModule, type ModuleContext } from "./module-context";
import { moduleSupervisor } from "./module-supervisor";
import { setStatusIn } from "./module-status";
import type { ApprovedAction } from "../ports";
import { assertNoPendingWork, assertModuleOperation, assertExternalModule } from "./module-identity";
import { readVersionMaterial } from "./module-source";
import { moduleRepository } from "./module-git";
import { checkoutModule, moduleRelativePath } from "./module-files";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";

type Db = Prisma.TransactionClient | ModuleContext["db"];
type Row = Awaited<ReturnType<typeof requireModule>>;

async function assertRemovable(db: Db, module: Row) {
  assertModuleOperation(module, "remove");
  await assertExecutionModuleIdle(db, module.id);
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  await assertCanDisable(db, module.workspaceId, module.id);
  await assertNoPendingWork(db, module);
}

export async function detachModule(context: ModuleContext, moduleId: string) {
  return context.db.$transaction(async tx => {
    const current = await assertExternalModule(tx, context.workspaceId, moduleId, "remove");
    if (!current.activeHash) throw new StewardError("conflict", "Module has no active version");
    const target = await buildManagedChange(context, tx, current.name, null);
    await activateGenerationIn(context, tx, target.id, { managed: "user", removing: current.name });
    return { moduleId, status: "removed" as const };
  });
}

/** Only an explicit request to destroy application data enters the approval flow. */
export async function requestRemove(context: ModuleContext, moduleId: string, reason: string) {
  const module = await requireModule(context, context.db, moduleId);
  if (!module.activeHash) throw new StewardError("conflict", "Module has no active version");
  assertModuleOperation(module, "remove");
  await fenceAgentModule(context.ports, context.workspaceId, moduleId);
  await assertRemovable(context.db, module);
  const approval = await createApprovals(context).create({ action: "delete_data", title: `删除应用 ${module.name}`.slice(0, 200), detail: reason.slice(0, 4000),
    payload: { kind: "module_remove", moduleId, hash: module.activeHash, name: module.name },
    preview: `删除 ${module.name}：它的数据、文件、定时、授权、设置和版本记录。删除前把数据、文件和当前代码备份到 Chrona 数据目录的 platform/removed/ 下；之后不能在 Chrona 内恢复，只能据备份重建。` });
  return { status: "pending_approval" as const, approvalId: approval.id };
}

const exists = (path: string) => stat(path).then(() => true, () => false);
export async function removeApproved(context: ModuleContext, action: ApprovedAction) {
  const { workspaceId, ports, platform } = context, { moduleId, hash, name } = moduleRemovePayloadSchema.parse(action.payload);
  const approved = await context.db.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "delete_data", status: "approved" } });
  if (!approved || JSON.stringify(approved.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Removal approval does not match");
  const initial = await requireModule(context, context.db, moduleId);
  assertModuleOperation(initial, "remove");
  if (initial.activeHash !== hash) throw new StewardError("conflict", "Application version changed before removal");
  await fenceAgentModule(ports, workspaceId, moduleId);
  await context.db.$transaction(async tx => {
    const approval = await tx.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "delete_data", status: "approved" } });
    if (!approval || JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Removal approval does not match");
    const module = await requireModule(context, tx, moduleId);
    if (module.activeHash !== hash) throw new StewardError("conflict", "应用已更新，请重新申请");
    await assertRemovable(tx, module);
    await setStatusIn(context, tx, moduleId, "paused", "remove");
  });
  await moduleSupervisor(ports).reconcile();
  await moduleSupervisor(ports).settleModule(moduleId);
  const backup = join(platform, "removed", `${name}-${ports.now().toISOString().replace(/[:.]/g, "-")}`);
  const parts = [[join(platform, "data", moduleId), "data"], [join(platform, "content", moduleId), "content"], [moduleRepository(platform, moduleId), "repository"], [join(platform, "store", hash), "code"]] as const;
  const material = await readVersionMaterial(context, moduleId, hash, { runtime: true });
  await mkdir(backup, { recursive: true });
  await checkoutModule(platform, moduleRelativePath(platform, join(backup, "material")), material);
  for (const [from, to] of parts) if (await exists(from)) await cp(from, join(backup, to), { recursive: true });
  await context.db.$transaction(async tx => {
    const current = await requireModule(context, tx, moduleId);
    if (current.activeHash !== hash || current.name !== name || current.status !== "paused") throw new StewardError("conflict", "应用在备份期间发生变化，请重新申请删除");
    await assertRemovable(tx, current);
    const target = await buildManagedChange(context, tx, name, null);
    await activateGenerationIn(context, tx, target.id, { managed: "user", removing: name });
    await tx.moduleRemoval.create({ data: { moduleId, workspaceId, name, hash, createdAt: ports.now() } });
    await tx.module.delete({ where: { id: moduleId } });
    await audit(tx, { workspaceId, actor: "user", kind: "module_removed", subjectId: moduleId, details: { name, hash, backup } });
  });
  for (const [from] of parts.slice(0, 3)) await rm(from, { recursive: true, force: true });
}
