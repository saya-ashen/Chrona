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
export function contextRequestDigest(args: Record<string, unknown>) {
  const { callScope: _callScope, ...request } = args;
  return moduleRequestDigest(request);
}
export function modulePrincipal(principal: AgentPrincipal): ModulePrincipal {
  if (principal.caller.kind !== "module") throw new CallError("forbidden", "Agent context requires a module caller");
  return principal as ModulePrincipal;
}
// Stable context ownership permits lookup and revocation, not control of an admitted Run.
export async function continuationContext(tx: Prisma.TransactionClient, principal: ModulePrincipal, contextId: string) {
  const context = await tx.agentContext.findFirst({ where: { id: contextId, workspaceId: principal.workspaceId,
    ownerId: principal.ownerId, moduleId: principal.caller.moduleId } });
  if (!context) throw new CallError("not_found", "Agent context not found");
  return context;
}
export async function applicationRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, runId: string) {
  const { workspaceId, ownerId, caller: { moduleId } } = principal;
  const row = await tx.run.findFirst({ where: { id: runId, workspaceId,
    session: { ownerId, moduleId, workspaceId }, agentAdmission: { moduleId } },
    include: { agentAdmission: { select: { hash: true } } } });
  if (!row?.sessionId || !row.agentAdmission) throw new CallError("not_found", "Agent run not found");
  return { ...row, admissionHash: row.agentAdmission.hash };
}
export function confirmedHistory(run: { status: string; stopStatus: string; endedAt: Date | null }) {
  return run.stopStatus === "confirmed" && run.endedAt !== null && run.status !== "queued" && run.status !== "running";
}
export async function readableRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, runId: string) {
  const run = await applicationRun(tx, principal, runId);
  if (run.admissionHash !== principal.caller.hash && !confirmedHistory(run)) throw new CallError("not_found", "Agent run not found");
  return run;
}
export async function ownedRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, runId: string) {
  const run = await applicationRun(tx, principal, runId);
  if (run.admissionHash !== principal.caller.hash) throw new CallError("not_found", "Agent run not found");
  return run;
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
