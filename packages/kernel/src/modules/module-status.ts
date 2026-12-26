import { buildManagedChange, currentRelease } from "./generation-store";
import { applySettingsIn } from "./module-generation";
import { assertCanDisable } from "./module-compatibility";
import { runtimeMembers } from "./generation-runtime";
import { ensureVersionMaterial } from "./module-source";
import { randomUUID } from "node:crypto";
import { fenceAgentModule } from "../agent/module-drain";
import { Prisma } from "@chrona/db";
import { audit } from "../audit";
import { StewardError } from "../errors";
import { requireModule, type ModuleContext } from "./module-context";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { assertModuleOperation } from "./module-identity";

/** Pausing or resuming an app keeps its data and versions. */
export type ModuleStatus = "paused" | "active";
type PauseCause = { source: string; reason?: string; incidentId?: string };

/** Status transitions never create or resume calendar work. */
export async function setStatusIn(context: ModuleContext, tx: Prisma.TransactionClient, moduleId: string, status: ModuleStatus, cause: string |
  PauseCause): Promise<{ moduleId: string; status: ModuleStatus }> {
  const input = typeof cause === "string" ? { source: cause } : cause;
  if (["automatic", "remove"].includes(input.source)) return pauseIn(context, tx, moduleId, input);
  const before = await requireModule(context, tx, moduleId);
  if (!before.activeHash) throw new StewardError("conflict", "Module has no active version");
  const enabled = status === "active";
  await assertResumeAllowed(tx, before, enabled);
  const selected = (await currentRelease(tx, context.workspaceId))?.manifest.selected.find(item => item.name === before.name);
  if (!selected || selected.hash !== before.activeHash || selected.schema !== before.dataSchema) {
    throw new StewardError("conflict", "Application does not match the current generation");
  }
  if (selected.enabled === enabled) return enabled ? resumeIn(context, tx, before, input.source) : { moduleId, status };
  const target = await buildManagedChange(context, tx, before.name, { enabled });
  await applySettingsIn(context, tx, target, { managed: input.source });
  await recordStatus(context, tx, moduleId, enabled ? "module_enabled" : "module_disabled",
    enabled ? { source: input.source } : pauseDetails(input));
  return { moduleId, status };
}
async function assertResumeAllowed(tx: Prisma.TransactionClient, module: { id: string; executionFenceAt: Date | null }, enabled: boolean) {
  if (!enabled || !module.executionFenceAt) return;
  const pending = await tx.approval.count({ where: { moduleId: module.id, status: "open", action: "activate_module",
    payload: { path: "$.restore", not: Prisma.AnyNull } } });
  if (pending) throw new StewardError("conflict", "Approve or reject pending data recovery before resuming");
}
function pauseDetails(input: PauseCause) { return { ...input, reason: input.reason ?? input.source }; }
const statusKinds = ["module_disabled", "module_enabled"];
function latestStatus(tx: Prisma.TransactionClient, workspaceId: string, moduleId: string) {
  return tx.audit.findFirst({ where: { workspaceId, subjectId: moduleId, kind: { in: statusKinds } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
}
async function recordStatus(context: ModuleContext, tx: Prisma.TransactionClient, moduleId: string, kind: string,
  details: Prisma.InputJsonObject & { source: string }) {
  const previous = await latestStatus(tx, context.workspaceId, moduleId);
  // Preserve pause/resume order even when transitions share a millisecond or the clock moves back.
  const createdAt = new Date(Math.max(context.now().getTime(), (previous?.createdAt.getTime() ?? -Infinity) + 1));
  await tx.audit.create({ data: { workspaceId: context.workspaceId, subjectId: moduleId, actorKey: details.source === "automatic" ||
    details.source === "chrona" ? "chrona" : "user", kind, details, createdAt } });
}
export async function pauseIn(context: ModuleContext, tx: Prisma.TransactionClient, moduleId: string, { source, reason = source, incidentId }: PauseCause) {
  const module = await requireModule(context, tx, moduleId), result = { moduleId, status: "paused" as const };
  if (module.status === "paused") return result;
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  if (source !== "automatic") await assertCanDisable(tx, context.workspaceId, moduleId);
  await assertExecutionModuleIdle(tx, moduleId);
  await tx.module.update({ where: { id: moduleId }, data: { status: "paused", runtimeHold: source === "automatic" ? "fault" : source } });
  await recordStatus(context, tx, moduleId, "module_disabled", { source, reason, ...(incidentId ? { incidentId } : {}) });
  return result;
}
async function resumeIn(context: ModuleContext, tx: Prisma.TransactionClient, module: Awaited<ReturnType<typeof requireModule>>, source: string) {
  const moduleId = module.id, result = { moduleId, status: "active" as const };
  assertModuleOperation(module, "enable");
  if (module.status === "active" && !module.runtimeHold && !module.executionFenceAt) return result;
  if ((module.status !== "paused" && module.status !== "active") || !module.activeHash) throw new StewardError("conflict", "Module is not paused");
  const current = await tx.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId, hash: module.activeHash } } });
  if (current.status !== "approved") throw new StewardError("conflict", "Module version is not approved");
  const member = (await runtimeMembers(tx, { moduleId, hash: current.hash }, true)).at(0);
  if (!member?.enabled) throw new StewardError("conflict", "Module is not enabled in the current generation");
  await ensureVersionMaterial(context, current, { prepare: false });
  if (module.executionFenceAt) {
    // A failed pause can leave an active module fenced. Only confirmed drain permits reopening it.
    await assertExecutionModuleIdle(tx, moduleId);
  }
  await tx.module.update({ where: { id: moduleId }, data: { status: "active", runtimeHold: null, ...(module.status === "paused" ? {
    activationId: randomUUID() } : {}), executionFenceAt: null } });
  await recordStatus(context, tx, moduleId, "module_enabled", { source });
  return result;
}

/** Chrona pauses or resumes directly, recording its reason in the audit. */
export async function requestStatus(context: ModuleContext, moduleId: string, status: ModuleStatus, reason: string) {
  const module = await requireModule(context, context.db, moduleId);
  if (status === "active") assertModuleOperation(module, "enable");
  if (!module.activeHash) throw new StewardError("conflict", "Module has no active version");
  if (status === "active" && module.status !== "paused" && module.status !== "active") throw new StewardError("conflict", "Module is not paused");
  if (status === "paused") await fenceAgentModule(context.ports, context.workspaceId, moduleId);
  return context.db.$transaction(async tx => {
    const result = await setStatusIn(context, tx, moduleId, status, { source: "chrona", reason });
    await audit(tx, { workspaceId: context.workspaceId, actor: "chrona", kind: "module_status_changed", subjectId: moduleId, details: { status, reason } });
    return result;
  });
}
