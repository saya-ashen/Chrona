import { createHash } from "node:crypto";
import type { Prisma } from "@chrona/db";
import { requireRuntimeMember } from "../modules/module-owner";
import { CallError } from "../modules/module-call-error";
import { moduleRequestDigest } from "../modules/module-request-digest";

export type AgentPrincipal = {
  workspaceId: string;
  ownerId: string;
  caller: { kind: "owner" } | { kind: "module"; moduleId: string; hash: string };
};
export type ModulePrincipal = AgentPrincipal & { caller: { kind: "module"; moduleId: string; hash: string } };

export function assertApprovedAgentPrincipal(tx: Prisma.TransactionClient, principal: ModulePrincipal, allowFenced = true) {
  return requireRuntimeMember(tx, principal.workspaceId, principal.caller, allowFenced);
}

export function agentCommandId(principal: ModulePrincipal, operation: string, requestKey: unknown) {
  const identity = [principal.workspaceId, principal.caller.moduleId, operation, requestKey];
  return `agent-command:${createHash("sha256").update(JSON.stringify(identity)).digest("hex")}`;
}
/** Delivery-local accounting scope is charged only on first admission, not part of the caller's durable request. */
export function contextRequestDigest(name: string, args: Record<string, unknown>) {
  const { callScope: _callScope, attachments, ...request } = args;
  // Preserve the original Run receipt format after removing the registration switch and renaming content.
  return moduleRequestDigest(name === "run" ? { ...request, providerRegistration: true, content: attachments } : request);
}
export function modulePrincipal(principal: AgentPrincipal): ModulePrincipal {
  if (principal.caller.kind !== "module") throw new CallError("forbidden", "Agent context requires a module caller");
  return principal as ModulePrincipal;
}
export async function ownedContext(tx: Prisma.TransactionClient, principal: ModulePrincipal, contextId: string) {
  const context = await tx.agentContext.findFirst({ where: { id: contextId, workspaceId: principal.workspaceId, ownerId: principal.ownerId,
    moduleId: principal.caller.moduleId, hash: principal.caller.hash } });
  if (!context) throw new CallError("not_found", "Agent context not found");
  return context;
}
export async function continuationContext(tx: Prisma.TransactionClient, principal: ModulePrincipal, contextId: string) {
  const context = await tx.agentContext.findFirst({ where: { id: contextId, workspaceId: principal.workspaceId,
    ownerId: principal.ownerId, moduleId: principal.caller.moduleId } });
  if (!context) throw new CallError("not_found", "Agent context not found");
  return context;
}
export async function ownedRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, runId: string) {
  const row = await tx.run.findFirst({ where: { id: runId, workspaceId: principal.workspaceId,
    session: { ownerId: principal.ownerId, moduleId: principal.caller.moduleId, workspaceId: principal.workspaceId },
    OR: [{ agentAdmission: { moduleId: principal.caller.moduleId, hash: principal.caller.hash } },
      { agentAdmission: null, session: { hash: principal.caller.hash } }] } });
  if (!row?.sessionId) throw new CallError("not_found", "Agent run not found");
  return row;
}
export async function assertRunReceiptOwner(tx: Prisma.TransactionClient, principal: ModulePrincipal, output: Prisma.JsonValue) {
  if (!output || typeof output !== "object" || !("runId" in output) || typeof output.runId !== "string") {
    throw new CallError("not_found", "Agent run not found");
  }
  await ownedRun(tx, principal, output.runId);
}
export function view(run: { id: string; sessionId: string | null; status: string; stopStatus: string }) {
  const uncertain = run.stopStatus === "unknown";
  return { runId: run.id, contextId: run.sessionId!, status: uncertain ? "unknown" : run.status, active: uncertain ||
    run.status === "queued" || run.status === "running" };
}
