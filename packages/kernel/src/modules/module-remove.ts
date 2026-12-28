import { activateGenerationIn } from "./module-generation";
import { buildManagedChange } from "./generation-store";
import { fenceAgentModule } from "../agent/module-drain";
import { cp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { audit } from "../audit";
import { assertRemovable, moduleRemovePayloadSchema } from "./module-remove-payload";
import { StewardError } from "../errors";
import { requireModule, type ModuleContext } from "./module-context";
import { moduleSupervisor } from "./module-supervisor";
import { setStatusIn } from "./module-status";
import type { ApprovedAction } from "../ports";
import { assertModuleOperation } from "./module-identity";
import { readVersionMaterial } from "./module-source";
import { moduleRepository } from "./module-git";
import { checkoutModule, moduleRelativePath } from "./module-files";

async function exists(path: string) {
  try { await stat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
export async function removeApproved(context: ModuleContext, action: ApprovedAction) {
  const { workspaceId, ports, platform } = context, { moduleId, hash, name } = moduleRemovePayloadSchema.parse(action.payload);
  const approved = await context.db.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "delete_data", status: "approved" } });
  if (!approved || JSON.stringify(approved.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Removal approval does not match");
  const initial = await requireModule(context, context.db, moduleId);
  assertModuleOperation(initial, "remove");
  if (initial.activeHash !== hash || initial.name !== name) throw new StewardError("conflict", "Application version changed before removal");
  await fenceAgentModule(ports, workspaceId, moduleId);
  await context.db.$transaction(async tx => {
    const approval = await tx.approval.findFirst({ where: { id: action.approvalId, workspaceId, action: "delete_data", status: "approved" } });
    if (!approval || JSON.stringify(approval.payload) !== JSON.stringify(action.payload)) throw new StewardError("conflict", "Removal approval does not match");
    const module = await requireModule(context, tx, moduleId);
    await assertRemovable(tx, module, { name, hash });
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
    if (current.status !== "paused") throw new StewardError("conflict", "应用在备份期间发生变化，请重新申请删除");
    await assertRemovable(tx, current, { name, hash });
    const target = await buildManagedChange(context, tx, name, null);
    await activateGenerationIn(context, tx, target.id, { managed: "user", removing: name });
    await tx.moduleRemoval.create({ data: { moduleId, workspaceId, name, hash, createdAt: ports.now() } });
    await tx.module.delete({ where: { id: moduleId } });
    await audit(tx, { workspaceId, actor: "user", kind: "module_removed", subjectId: moduleId, details: { name, hash, backup } });
  });
  for (const [from] of parts.slice(0, 3)) await rm(from, { recursive: true, force: true });
}
