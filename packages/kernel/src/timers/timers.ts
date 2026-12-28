import { timerWakeSettings } from "../settings";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { moduleManifestSchema, timerSetInput, type ModuleEvent } from "@chrona/contracts/steward";
import { Prisma } from "@chrona/db/generated/prisma/client";
import type { StewardPorts } from "../ports";
import type { Caller } from "../modules/module-call-types";
import { CallError } from "../modules/module-call-error";
import { moduleSupervisor } from "../modules/module-supervisor";
import { diagnosticText } from "../modules/module-diagnostics";
import { withTimerLock } from "./timer-lock";
import { apiPage } from "../api-page";

import { storedTimerRule as storedRule, nextTimerAt, wakeAllowance, dispatchTimer, recoverTimers, settleTimerSchedule } from "./timer-delivery";
const timerIdentity = (workspaceId: string, moduleId: string,
  id: string) => `timer:${createHash("sha256").update(JSON.stringify([workspaceId, moduleId, id])).digest("hex")}`;
async function owner(db: Prisma.TransactionClient, workspaceId: string, caller: Caller) {
  if (caller.kind !== "module") throw new CallError("forbidden", "Timers require an active application");
  const module = await db.module.findFirst({ where: { workspaceId, id: caller.moduleId, activeHash: caller.hash, status: "active" } });
  const version = module && await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: module.id, hash: caller.hash } } });
  if (!module || version?.status !== "approved" ||
    moduleManifestSchema.parse(version.manifest).name !== caller.module) throw new CallError("forbidden", "Timer caller changed");
  return module;
}
const view = (row: { timerId: string; rule: Prisma.JsonValue; status: string; nextAt: Date | null; lastResult: string | null }) => {
  const rule = storedRule.parse(row.rule);
  const status = row.status === "cancelling" ? "cancelled" : row.status;
  return { id: row.timerId, revision: rule.revision, schedule: rule.schedule, status, nextAt: row.nextAt?.toISOString() ?? null,
    lastResult: row.lastResult };
};
async function listTimers(tx: Prisma.TransactionClient, workspaceId: string, moduleId: string, hash: string, args: Record<string, unknown>) {
  const rows = await tx.timer.findMany({ where: { workspaceId, moduleId, status: { notIn: ["retiring", "stale"] } },
    select: { timerId: true, rule: true, status: true, nextAt: true, lastResult: true } });
  const visible = rows.filter(row => row.status === "unknown" || storedRule.parse(row.rule).hash === hash);
  return apiPage(visible.map(view), args, `timers:${workspaceId}:${moduleId}`, row => row.id);
}
function retainTimer(row: Parameters<typeof view>[0] & { payload: Prisma.JsonValue }, hash: string, input: z.infer<typeof timerSetInput>, keyed: boolean) {
  if (["retiring", "cancelling"].includes(row.status)) throw new CallError("conflict", "Previous timer delivery is still settling");
  if (!keyed && row.status === "unknown") return true;
  if (!["active", "running", "paused"].includes(row.status)) return false;
  const previous = storedRule.safeParse(row.rule);
  return previous.success && previous.data.hash === hash && isDeepStrictEqual(previous.data.schedule, input.schedule) &&
    isDeepStrictEqual(row.payload, input.payload ?? null);
}
function firstWake(schedule: z.infer<typeof timerSetInput>["schedule"], now: Date, minIntervalMs: number) {
  if (schedule.kind === "every" && schedule.milliseconds < minIntervalMs) throw new CallError("invalid", "Timer interval is below the kernel minimum");
  const nextAt = schedule.kind === "at" ? new Date(schedule.at) : new Date(now.getTime() + schedule.milliseconds);
  if (nextAt <= now) throw new CallError("invalid", "Timer time must be in the future");
  return nextAt;
}
async function setTimer(tx: Prisma.TransactionClient, module: { id: string; workspaceId: string; activeHash: string | null },
  input: z.infer<typeof timerSetInput>, now: Date, keyed: boolean) {
  const { id: moduleId, workspaceId, activeHash } = module;
  const id = timerIdentity(workspaceId, moduleId, input.id);
  const existing = await tx.timer.findUnique({ where: { id } });
  if (existing && retainTimer(existing, activeHash!, input, keyed)) return view(existing);
  const workspace = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const wake = timerWakeSettings(workspace.settings);
  const nextAt = firstWake(input.schedule, now, wake.minIntervalMs);
  // Prisma rebuilds JSON objects on input, losing own __proto__ members.
  const serialized = JSON.stringify(input.payload ?? null);
  const literal = serialized.includes('"__proto__":');
  const data = { rule: { revision: randomUUID(), hash: activeHash!, schedule: input.schedule },
    payload: literal ? Prisma.JsonNull : input.payload ?? Prisma.JsonNull, status: "active", nextAt, lastResult: null };
  const row = await tx.timer.upsert({ where: { id }, create: { id, workspaceId, moduleId, timerId: input.id, ...data }, update: data });
  if (literal) await tx.$executeRaw`UPDATE "Timer" SET payload = ${serialized} WHERE id = ${id}`;
  return view(row);
}
export async function timerTool(ports: StewardPorts, workspaceId: string, caller: Caller,
  { name, args, keyed }: { name: string; args: Record<string, unknown>; keyed: boolean }) {
  if (name === "list") return ports.db.$transaction(async tx => {
    const module = await owner(tx, workspaceId, caller);
    return listTimers(tx, workspaceId, module.id, module.activeHash!, args);
  });
  return withTimerLock(ports, workspaceId, () => ports.db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
    const module = await owner(tx, workspaceId, caller);
    if (name === "cancel") {
      const id = timerIdentity(workspaceId, module.id, String(args.id));
      await tx.timer.updateMany({ where: { id, status: { notIn: ["running", "retiring", "cancelling", "unknown"] } },
        data: { status: "cancelled", nextAt: null } });
      await tx.timer.updateMany({ where: { id, status: "running" }, data: { status: "cancelling", nextAt: null } });
      return { id: String(args.id), status: "cancelled" };
    }
    return setTimer(tx, module, timerSetInput.parse(args), ports.now(), keyed);
  }));
}

/** Claim and advance before I/O. A process loss is unknown and never automatically redelivered. */
async function claimTimer(ports: StewardPorts, workspaceId: string, timerId: string, now: Date) {
  return ports.db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
    const row = await tx.timer.findFirst({ where: { id: timerId, workspaceId, status: "active", nextAt: { lte: now } } });
    if (!row?.moduleId || !row.nextAt) return null;
    const module = await tx.module.findFirst({ where: { id: row.moduleId, workspaceId, status: "active" } });
    if (!module?.activeHash) return null;
    const rule = storedRule.parse(row.rule);
    if (rule.hash !== module.activeHash) {
      await tx.timer.delete({ where: { id: row.id } });
      return null;
    }
    if (!(await wakeAllowance(tx, workspaceId, now))(module.id)) return null;
    const eventId = `timer-event:${createHash("sha256").update(JSON.stringify([row.id, rule.revision, row.nextAt.toISOString()])).digest("hex")}`;
    const nextAt = nextTimerAt(rule.schedule, row.nextAt, now);
    const event: ModuleEvent = { trigger: { kind: "timer", id: row.timerId, timerId: row.timerId, timerRevision: rule.revision, eventId,
      scheduledAt: row.nextAt.toISOString(), firedAt: now.toISOString(),
      payload: timerSetInput.shape.payload.unwrap().parse(row.payload) }, now: now.toISOString(), params: {} };
    await tx.timer.update({ where: { id: row.id }, data: { nextAt, lastAt: now, status: "running" } });
    await tx.moduleInvocation.upsert({ where: { id: eventId }, create: { id: eventId, workspaceId, caller: "kernel", target: module.name,
      targetIdentity: module.id, targetBound: true, targetModuleId: module.id, targetHash: module.activeHash, tool: "timer", args: {
      timerId: row.id, revision: rule.revision }, key: eventId, mode: "timer", status: "running", attempts: 1, createdAt: now }, update: {
      status: "running", error: null, finishedAt: null, createdAt: now, attempts: { increment: 1 } } });
    return { row, module, event, eventId, nextAt };
  });
}
const drains = new WeakMap<StewardPorts["db"], Map<string, Promise<void>>>();
export function drainTimers(ports: StewardPorts, workspaceId: string, now = ports.now()) {
  let workspaceDrains = drains.get(ports.db);
  if (!workspaceDrains) { workspaceDrains = new Map(); drains.set(ports.db, workspaceDrains); }
  const previous = workspaceDrains.get(workspaceId);
  if (previous) return previous;
  const work = (async () => {
    let recovered = timerRecovered.get(ports.db);
    if (!recovered) { recovered = new Set(); timerRecovered.set(ports.db, recovered); }
    if (!recovered.has(workspaceId)) {
      await recoverTimers(ports, workspaceId);
      recovered.add(workspaceId);
    }
    const allowed = await wakeAllowance(ports.db, workspaceId, now);
    const active = await ports.db.module.findMany({ where: { workspaceId, status: "active", activeHash: { not: null } }, select: { id: true, name: true } });
    const eligible = active.filter(module => allowed(module.id)).map(module => module.id);
    const due = await ports.db.timer.findMany({ where: { workspaceId, moduleId: { in: eligible }, status: "active", nextAt: { lte: now } },
      orderBy: [{ nextAt: "asc" }, { id: "asc" }], take: 100 });
    for (const timer of due) {
      const claim = await claimTimer(ports, workspaceId, timer.id, ports.now());
      if (!claim) continue;
      let status = "succeeded", error: string | null = null, deferred = false;
      try {
        await moduleSupervisor(ports).deliver(claim.module.id, claim.module.activeHash!, claim.event, {
          dispatch: send => dispatchTimer(ports, workspaceId, { timerId: timer.id, revision: storedRule.parse(claim.row.rule).revision,
          eventId: claim.eventId, scheduledAt: claim.row.nextAt! }, send) });
      } catch (cause) {
        deferred = !!(cause as { timerDeferred?: boolean }).timerDeferred;
        const stage = (cause as { stage?: string }).stage;
        status = stage === "handler" || stage === "unavailable" ? "failed" : "unknown";
        error = status === "unknown" ? "Timer delivery outcome unknown" : "Timer delivery failed";
        if (!deferred) console.error(JSON.stringify({ component: "timers", event: "delivery.failed", eventId: claim.eventId,
          moduleId: claim.module.id, error: diagnosticText(String(cause), 300) }));
      }
      await ports.db.$transaction(async tx => {
        await tx.moduleInvocation.update({ where: { id: claim.eventId }, data: { status: deferred ? "deferred" : status, error, finishedAt: ports.now() } });
        await settleTimerSchedule(tx, timer.id, storedRule.parse(claim.row.rule).revision, {
          status: deferred ? "active" : status, deferredAt: deferred ? claim.row.nextAt : null, lastResult: error ?? "delivered",
        });
      });
    }
  })().catch(error => { timerRecovered.get(ports.db)?.delete(workspaceId); throw error; }).finally(() => workspaceDrains.delete(workspaceId));
  workspaceDrains.set(workspaceId, work);
  return work;
}
const timerRecovered = new WeakMap<StewardPorts["db"], Set<string>>();

export async function timersSettled(ports: StewardPorts) { await Promise.all(drains.get(ports.db)?.values() ?? []); }
