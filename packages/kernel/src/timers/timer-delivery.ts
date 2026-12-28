import { withTimerLock } from "./timer-lock";
import { z } from "zod";
import { timerScheduleSchema } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "../ports";
import { CallError } from "../modules/module-call-error";
import { timerWakeSettings } from "../settings";

export const storedTimerRule = z.object({ revision: z.string(), hash: z.string(), schedule: timerScheduleSchema }).strict();
type Db = StewardPorts["db"] | Prisma.TransactionClient;
export async function removeObsoleteTimers(tx: Prisma.TransactionClient, workspaceId: string, moduleId: string, hash: string) {
  const timers = await tx.timer.findMany({ where: { workspaceId, moduleId, status: { notIn: ["retiring", "unknown"] } },
    select: { id: true, status: true, rule: true } });
  const obsolete = timers.filter(timer => {
    if (timer.status === "stale") return true;
    const binding = z.object({ hash: z.string() }).safeParse(timer.rule);
    return binding.success && binding.data.hash !== hash;
  });
  const inFlight = new Set(["running", "cancelling"]);
  const running = obsolete.filter(timer => inFlight.has(timer.status)).map(timer => timer.id);
  const settled = obsolete.filter(timer => !inFlight.has(timer.status)).map(timer => timer.id);
  if (running.length) await tx.timer.updateMany({ where: { id: { in: running } }, data: { status: "retiring", nextAt: null } });
  if (settled.length) await tx.timer.deleteMany({ where: { id: { in: settled } } });
}
export async function settleTimerSchedule(tx: Prisma.TransactionClient, id: string, revision: string,
  result: { status: string; lastResult: string; deferredAt: Date | null }) {
  const timer = await tx.timer.findUnique({ where: { id } });
  if (!timer || !["running", "retiring", "cancelling"].includes(timer.status) || storedTimerRule.parse(timer.rule).revision !== revision) return;
  if (timer.status === "retiring" && result.status !== "unknown") {
    await tx.timer.delete({ where: { id } });
    return;
  }
  if (timer.status === "cancelling" && result.status !== "unknown") {
    await tx.timer.update({ where: { id }, data: { status: "cancelled", nextAt: null } });
    return;
  }
  const nextAt = result.status === "succeeded" ? timer.nextAt : result.deferredAt;
  const status = result.status === "succeeded" ? (nextAt ? "active" : "done") : result.status;
  await tx.timer.update({ where: { id }, data: { status, nextAt, lastResult: result.lastResult } });
}
export function nextTimerAt(schedule: z.infer<typeof timerScheduleSchema>, scheduledAt: Date, now: Date) {
  if (schedule.kind !== "every") return null;
  // Dispatch consumes this occurrence even if the clock moved backwards during startup.
  const elapsed = Math.max(0, now.getTime() - scheduledAt.getTime());
  const intervals = Math.floor(elapsed / schedule.milliseconds) + 1;
  return new Date(scheduledAt.getTime() + intervals * schedule.milliseconds);
}
/** Count durable admissions, including interrupted deliveries; exclude known unsent deferrals and this claim. */
export async function wakeAllowance(db: Db, workspaceId: string, now: Date, claimId?: string) {
  const workspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const { minIntervalMs } = timerWakeSettings(workspace.settings);
  const recent = await db.moduleInvocation.findMany({ where: { workspaceId, mode: "timer", status: { not: "deferred" }, ...(claimId ? {
    id: { not: claimId } } : {}), createdAt: { gt: new Date(now.getTime() - minIntervalMs), lte: now } }, select: { targetModuleId: true } });
  const gated = new Set(recent.map(item => item.targetModuleId));
  return (moduleId: string) => !gated.has(moduleId);
}
/** Runtime serialization covers final validation, durable admission and synchronous transport write. */
export async function dispatchTimer(ports: StewardPorts, workspaceId: string, input: { timerId: string; revision: string; eventId: string;
  scheduledAt: Date }, send: () => void) {
  return withTimerLock(ports, workspaceId, async () => {
    try {
      await ports.db.$transaction(async tx => {
        await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
        const timer = await tx.timer.findUniqueOrThrow({ where: { id: input.timerId } });
        const rule = storedTimerRule.parse(timer.rule);
        if (["retiring", "cancelling"].includes(timer.status) && rule.revision === input.revision)
          throw Object.assign(new CallError("unavailable", "Timer application changed"), { timerDeferred: true });
        if (timer.status !== "running" || rule.revision !== input.revision) throw new CallError("conflict", "Timer cancelled or replaced");
        const module = await tx.module.findFirst({ where: { id: timer.moduleId!, workspaceId, status: "active", activeHash: rule.hash } });
        if (!module) throw Object.assign(new CallError("unavailable", "Timer application changed"), { timerDeferred: true });
        const now = ports.now();
        if (!(await wakeAllowance(tx, workspaceId, now, input.eventId))(module.id)) throw Object.assign(new CallError("conflict",
          "Module timer minimum interval has not elapsed"), { timerDeferred: true });
        await tx.moduleInvocation.update({ where: { id: input.eventId }, data: { createdAt: now } });
        await tx.timer.update({ where: { id: timer.id }, data: { lastAt: now, nextAt: nextTimerAt(rule.schedule, input.scheduledAt, now) } });
      });
      send();
    } catch (cause) {
      // Definite rejection is safe to stop; unclassified persistence/transport errors remain unknown.
      if (cause instanceof CallError) throw Object.assign(cause, { deliveryRejected: true });
      throw cause;
    }
  });
}
function recoveredOutcome(rows: { exitCode: number | null; output: Prisma.JsonValue }[], attempts: number) {
  const other = rows.filter(row => !(row.exitCode === 1 && (row.output as { delivery?: string } | null)?.delivery === "not_sent"));
  if (other.length === 1 && other[0]!.exitCode === 0) return { status: "succeeded", error: null };
  if (attempts === 1 && rows.length === 1 && other.length === 0) return { status: "deferred", error: "Timer delivery was not sent" };
  return { status: "unknown", error: "Timer delivery interrupted; outcome unknown" };
}
/** Completion evidence is bound to the unique event id, approved hash and application. Never replay. */
export async function recoverTimers(ports: StewardPorts, workspaceId: string) {
  const interrupted = await ports.db.moduleInvocation.findMany({ where: { workspaceId, mode: "timer", status: "running" } });
  for (const invocation of interrupted) await ports.db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
    const args = z.object({ timerId: z.string(), revision: z.string() }).parse(invocation.args);
    const completed = invocation.targetModuleId && invocation.targetHash ? await tx.moduleRun.findMany({ where: {
      moduleId: invocation.targetModuleId, hash: invocation.targetHash, triggerId: invocation.id }, select: { exitCode: true, output: true } }) : [];
    const { status, error } = recoveredOutcome(completed, invocation.attempts);
    const changed = await tx.moduleInvocation.updateMany({ where: { id: invocation.id, status: "running" }, data: {
      status, error, finishedAt: ports.now() } });
    if (!changed.count) return;
    await settleTimerSchedule(tx, args.timerId, args.revision, {
      status: status === "deferred" ? "failed" : status, deferredAt: null, lastResult: error ?? "delivered",
    });
  });
}
