import type { Prisma } from "@chrona/db/generated/prisma/client";
import { runtimeMember } from "./generation-runtime";
import { expectedModuleTargetSchema, type ExpectedModuleTarget, type ModuleEvent, type RoutedTarget } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import type { Caller, RoutedTool, CallOrigin } from "./module-call-types";
import type { SystemModule } from "./module-system-types";
import { CallError } from "./module-call-error";
import { admitsCallback } from "./module-callback-admission";
import { admitted } from "./module-call-admission";
import { injectedModules, localModules, systemModules } from "./module-registry";

type Db = StewardPorts["db"] | Prisma.TransactionClient;

export function routeAdmission(db: Db, { caller, workspaceId }: Pick<CallOrigin, "caller" | "workspaceId">, target: Target, callbackId?: string | null) {
  return callbackId ? admitsCallback(db, workspaceId, caller, callbackId, target) : admitted(db, caller, target.tool, workspaceId, target.module);
}
export function toolEvent(target: Target, args: Record<string, unknown>, now: Date, caller: Caller, call: { id: string; key: string | null;
  attempt: number; chain: string[]; delegate?: Caller; executionRunId?: string }): ModuleEvent {
  return { trigger: { id: target.tool.name, kind: "tool", firedAt: now.toISOString(), args, caller, call }, now: now.toISOString(), params: {} };
}

/** Target identity and delivery fences share one resolution policy. */
export type Target = {
  module: { id: string; name: string; activeHash: string; workspaceId: string; provides?: Record<string, string> };
  tool: RoutedTool; system?: SystemModule;
};
export function assertExpectedRequest(requested: RoutedTarget, expected?: ExpectedModuleTarget) {
  if (typeof requested !== "string" && expected && requested.moduleId !== expected.moduleId) {
    throw new CallError("conflict", "Target and expected identity differ");
  }
}
export function assertExpectedTarget(resolved: Target | CallError, expected?: ExpectedModuleTarget) {
  if (!expected) return;
  const parsed = expectedModuleTargetSchema.safeParse(expected);
  if (!parsed.success) throw new CallError("invalid", "Invalid expected target identity");
  if (resolved instanceof CallError || resolved.module.id !== parsed.data.moduleId ||
    parsed.data.hash !== undefined && resolved.module.activeHash !== parsed.data.hash) throw new CallError("conflict",
      "Registered target identity or version changed; register again");
}
/** Kernel-only closure used at the supervisor's final never-sent boundary. */
export function targetFence(ports: StewardPorts, resolved: Target, { workspaceId, caller, beforeDelivery, callbackId }: {
  workspaceId: string; caller: Caller; beforeDelivery?: () => Promise<void>; callbackId?: string | null;
}) {
  return async () => {
    const current = await resolveTarget(ports.db, workspaceId, `${resolved.module.name}.${resolved.tool.name}`);
    try {
      assertExpectedTarget(current, { moduleId: resolved.module.id, hash: resolved.module.activeHash });
      if (current instanceof CallError) throw current;
      if (!await routeAdmission(ports.db, { workspaceId, caller }, current, callbackId)) throw new CallError("forbidden", "Target no longer accepts this caller");
      await beforeDelivery?.();
    } catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { stage: "unavailable" }); }
  };
}
export async function bindInvocationTarget(tx: Db, input: { workspaceId: string; callId: string; resolved: Target | CallError; target: string }) {
  const { workspaceId, callId, resolved, target } = input;
  // An unavailable known app still has an identity. Bind it before a later same-name reinstall can take over.
  const module = resolved instanceof CallError ? await tx.module.findFirst({ where: { workspaceId, name: splitTarget(target).module } }) : resolved.module;
  // Explicit null identity authorizes only a never-sent missing target to bind later; an unbound row cannot be delivered.
  const binding = { moduleId: module?.id ?? null };
  await tx.moduleInvocation.update({ where: { id: callId }, data: { targetBound: true, targetModuleId: binding.moduleId } });
}
const differentBinding = (binding: { moduleId: string | null }, current: { moduleId: string }) =>
  binding.moduleId !== null && binding.moduleId !== current.moduleId;
export async function checkInvocationTarget(ports: StewardPorts, row: { id: string; workspaceId: string; leaseToken: string | null;
  target: string; tool: string }, resolved: Target) {
  return ports.db.$transaction(async tx => {
    const previous = await tx.moduleInvocation.findFirst({ where: { id: row.id, workspaceId: row.workspaceId, status: "running",
      leaseToken: row.leaseToken } });
    if (!previous?.targetBound) return null;
    // Unpinned, never-sent work may follow the same application. Never substitute another reviewed version.
    const active = await resolveTarget(tx, row.workspaceId, `${row.target}.${row.tool}`);
    if (active instanceof CallError || active.module.id !== resolved.module.id) return null;
    const current = { moduleId: active.module.id };
    if (differentBinding({ moduleId: previous.targetModuleId }, current) ||
      previous.targetHash !== null && previous.targetHash !== active.module.activeHash) return null;
    await tx.moduleInvocation.update({ where: { id: row.id }, data: { idempotent: active.tool.idempotent,
      targetModuleId: current.moduleId } });
    return active;
  });
}

export async function routedTargetName(db: Db, workspaceId: string, target: RoutedTarget) {
  if (typeof target === "string") return target;
  const module = await db.module.findFirst({ where: { id: target.moduleId, workspaceId }, select: { name: true } });
  if (!module) throw new CallError("not_found", "Application target not found");
  return `${module.name}.${target.tool}`;
}

export function splitTarget(target: string) {
  const [module, tool] = target.split(".");
  if (!module || !tool) throw new CallError("invalid", "Call target must be <module>.<tool>");
  return { module, tool };
}
async function localIdentityConflict(db: Db, workspaceId: string, name: string) {
  const installed = await db.module.findFirst({ where: { workspaceId, name }, select: { id: true } });
  if (!installed) return false;
  return true;
}
async function resolveReleaseTarget(db: Db, workspaceId: string, target: string, name: ReturnType<typeof splitTarget>): Promise<Target | CallError | null> {
  const injected = injectedModules.get(db)?.get(name.module);
  const local = injected ?? localModules.get(name.module), system = local ?? systemModules.get(name.module);
  if (!system) return null;
  if (local) {
    const conflict = await localIdentityConflict(db, workspaceId, name.module);
    if (conflict) return new CallError("conflict", `Local capability ${name.module} conflicts with an installed application`);
  }
  const tool = system.tools.find(candidate => candidate.name === name.tool);
  return tool ? { module: { id: `${local ? "local" : "system"}:${system.name}`, name: system.name, activeHash: "system", workspaceId },
    tool, system } : new CallError("not_found", `Tool ${target} not found`);
}
export async function resolveTarget(db: Db, workspaceId: string, target: string): Promise<Target | CallError> {
  const name = splitTarget(target);

  const release = await resolveReleaseTarget(db, workspaceId, target, name);
  if (release) return release;
  const module = await db.module.findFirst({ where: { workspaceId, name: name.module } });
  if (!module) return new CallError("not_found", `Module ${name.module} not found`);
  if (module.status !== "active" || !module.activeHash) return new CallError("unavailable", `Module ${name.module} is not active`);
  const member = await runtimeMember(db, module.id, module.activeHash);
  if (!member) return new CallError("unavailable", "Module " + name.module + " is not active");
  const { manifest } = member;
  const tool = manifest.tools.find(candidate => candidate.name === name.tool);
  if (!tool) return new CallError("not_found", `Tool ${target} not found`);
  return { module: { ...module, activeHash: module.activeHash, provides: manifest.provides }, tool };
}

/** An id-based route must still resolve to that exact application. */
export function assertRoutedIdentity(requested: RoutedTarget, resolved: Target | CallError) {
  if (typeof requested !== "string" && (resolved instanceof CallError ||
    requested.moduleId !== resolved.module.id)) throw new CallError("conflict", "Resolved target identity changed");
}
