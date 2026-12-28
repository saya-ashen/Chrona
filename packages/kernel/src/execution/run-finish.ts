import type { Prisma } from "@chrona/db";
import type { ProviderAdapter } from "@chrona/contracts/steward";
import { StewardError } from "../errors";
import { wakeRunReaders } from "./run-event-wake";
import { interruptRunCallsIn } from "./run-events";
import { audit } from "../audit";
import { providerCompletionBudgetSchema } from "../agent/agent-provider";
import { finishCompletionIn } from "../modules/module-model-budget";
type RunOutcome = Awaited<ReturnType<ProviderAdapter["start"]>["done"]>;
export type StopEvidence = "provider_exited" | "provider_idle" | "turn_cancelled" | "never_started";

/** Stop uncertainty and owner cancellation take precedence over Provider output. */
function finalRunOutcome(outcome: RunOutcome, state: { evidence?: StopEvidence; cancelled: boolean; expired: boolean }) {
  if (!state.evidence || state.evidence === "provider_idle" && (state.cancelled || state.expired) ||
    state.evidence === "turn_cancelled" && (!state.cancelled || state.expired)) {
    return { status: "failed", stopStatus: "unknown", error: "Execution stop is unconfirmed" };
  }
  if (state.cancelled) return { status: "cancelled", stopStatus: "confirmed", error: "Cancelled by owner" };
  if (state.expired) return { status: "timed_out", stopStatus: "confirmed", error: "Run lease expired" };
  return { status: outcome.outcome === "unavailable" ? "provider_unavailable" : outcome.outcome, stopStatus: "confirmed", error: outcome.error };
}

export function runExpired(run: { deadlineAt: Date | null; leaseUntil: Date | null }, now: Date) {
  return !!((run.deadlineAt && run.deadlineAt <= now) || (run.leaseUntil && run.leaseUntil <= now));
}
function canFinishRun({ status, stopStatus }: { status: string; stopStatus: string }, evidence?: StopEvidence) {
  return status === "running" || evidence !== undefined && stopStatus === "unknown" || status === "queued" && evidence === "never_started";
}

export async function finishRunIn(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  outcome: RunOutcome, { now, evidence }: { now: Date; evidence?: StopEvidence }): Promise<boolean> {
  const run = await tx.run.findFirst({ where: { id: runId, workspaceId } });
  if (!run) throw new StewardError("not_found", "Run not found");
  if (!canFinishRun(run, evidence)) return false;
  const { status, stopStatus, error } = finalRunOutcome(outcome, { evidence, cancelled: !!run.cancelRequestedAt, expired: runExpired(run, now) });
  if (run.stopStatus === "unknown" && stopStatus === "unknown") return false;
  if (evidence === "never_started") await releaseUnstartedCompletion(tx, workspaceId, runId);
  await tx.run.update({ where: { id: runId }, data: { status, stopStatus, error: error?.slice(0, 1000) ?? null, endedAt: now,
    ...(stopStatus === "confirmed" ? { leaseUntil: null } : {}) } });
  await interruptRunCallsIn(tx, runId, now);
  // Only the live Run can reuse Provider keys. Classify against the exact delivered version, never today's tool.
  if (stopStatus === "confirmed") await tx.$executeRaw`DELETE FROM "ModuleInvocation" AS i
    WHERE i."runId" = ${runId} AND i."mode" = 'sync' AND i."status" IN ('succeeded', 'failed')
      AND i."finishedAt" IS NOT NULL AND i."key" GLOB 'provider:' || i."runId" || ':*'
      AND i."leaseToken" IS NULL AND i."leaseUntil" IS NULL AND NOT i."reply" AND i."callbackId" IS NULL
      AND EXISTS (
        SELECT 1 FROM "AgentRunAdmission" a, json_each(a."targets") b
        WHERE a."runId" = i."runId" AND json_extract(b.value, '$.target') = i."target" || '.' || i."tool"
          AND json_extract(b.value, '$.confirmation') IS NULL
      ) AND EXISTS (
        SELECT 1 FROM "ModuleVersion" v, json_each(v."manifest", '$.tools') t
        WHERE v."moduleId" = i."targetModuleId" AND v."hash" = i."targetHash"
          AND json_extract(t.value, '$.name') = i."tool" AND json_extract(t.value, '$.readOnly') = 1
      )`;
  if (run.sessionId) await tx.agentContext.update({ where: { id: run.sessionId }, data: { lastActivityAt: now, ...(outcome.sessionId ? {
    providerSessionId: outcome.sessionId } : {}) } });
  await audit(tx, { workspaceId, actor: "chrona", kind: "run_finished", subjectId: runId, details: { status } });
  wakeRunReaders(runId);
  return true;
}

async function releaseUnstartedCompletion(tx: Prisma.TransactionClient, workspaceId: string, runId: string) {
    const binding = await tx.agentRunProvider.findUnique({ where: { runId } });
    if (binding?.kind === "completion") {
      const owner = await tx.agentRunAdmission.findUniqueOrThrow({ where: { runId } });
      const budget = providerCompletionBudgetSchema.parse(binding.completion);
      await finishCompletionIn(tx, workspaceId, { id: budget.reservationId, error: "provider_error" }, { moduleId: owner.moduleId, hash: owner.hash });
    }
}
