import { randomUUID } from "node:crypto";
import type { Prisma } from "@chrona/db/generated/prisma/client";
import { RUN_LIMITS, type ModuleEvent, type RoutedTarget } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import type { Caller, Json, Invocation as Row } from "./module-call-types";
import type { SystemTool } from "./module-system-types";
import { CallError } from "./module-call-error";
import { targetFence, checkInvocationTarget, resolveTarget, routeAdmission, toolEvent, type Target } from "./module-call-target";
import { systemError, systemFailureData, checkSystemOutput, checkModuleOutput, moduleOutputError, stageOf, asyncArgs, message, hasStoredOutput } from "./module-call-output";
import { moduleSupervisor } from "./module-supervisor";
import { recordModuleOutputMismatch } from "./module-diagnostics";
import { currentModuleEvolution } from "./module-evolution";

/**
 * Thrown by a system tool that waits for the user (v2-16 `approvals.request`): the async call stays `waiting`, untouched
 * by leases and retries, until `settleWaiting` gives its result, which goes back to the caller as a `call_result`.
 */
export class AwaitUser extends Error {
  constructor(readonly output: Json) { super("Waiting for the user"); }
}
export function settleWaiting(db: Prisma.TransactionClient, callId: string, output: Json, now: Date) {
  return db.moduleInvocation.updateMany({ where: { id: callId, mode: "async", status: "waiting" }, data: { status: "succeeded",
    output: output as Prisma.InputJsonValue, finishedAt: now } });
}
const MAX_ATTEMPTS = 6;
const BATCH = 20;
const canReplay = (idempotent: boolean, attempts: number) => idempotent && attempts < MAX_ATTEMPTS;

function originOf(row: { workspaceId: string; caller: string; callerHash: string | null; chain: Prisma.JsonValue }, callerModule: {
  id: string; name: string } | null): Caller {
  if (row.caller.startsWith("module:") && callerModule) return { kind: "module", module: callerModule.name, moduleId: callerModule.id,
    hash: row.callerHash ?? "" };
  if (row.caller.startsWith("system:")) return { kind: "system", module: row.caller.slice("system:".length) };
  return row.caller === "owner" ? { kind: "owner", via: null } : { kind: "kernel" };
}
const backoff = (now: Date, attempts: number) => new Date(now.getTime() + Math.min(3600_000, 30_000 * 2 ** Math.max(0, attempts - 1)));

async function deliverModuleRow({ ports, row, resolved, args, caller, path, now, settle, retryOrFail }: { ports: StewardPorts; row: Row;
  resolved: Target; args: Record<string, unknown>; caller: Caller; path: string[]; now: Date;
  settle: (data: Prisma.ModuleInvocationUpdateManyMutationInput) => Promise<unknown>; retryOrFail: (error: string) => Promise<unknown> }) {
  try {
    const activationId = (await currentModuleEvolution(ports.db, row.workspaceId, resolved.module.id, resolved.module.activeHash))?.activationId ?? null;
    const reply = await moduleSupervisor(ports).deliver(resolved.module.id, resolved.module.activeHash, toolEvent(resolved, args, now,
      caller, { id: row.id, key: row.key, attempt: row.attempts, chain: path, ...(row.runId ? {executionRunId:row.runId} : {}) }), {
      chain: [], path, activationId, beforeDelivery: targetFence(ports, resolved, { workspaceId: row.workspaceId, caller, callbackId: row.callbackId,
          beforeDelivery: () => recordDispatch(ports, row, resolved) }),
      validateResult: output => moduleOutputError(`${resolved.module.name}.${resolved.tool.name}`, resolved.tool, output) });
    return settleModuleOutput({ ports, row, resolved, activationId, reply, settle });
  } catch (error) {
    const stage = stageOf(error);
    if (stage === "unavailable") {
      const changed = await queuedTargetChanged(ports, row);
      if (!changed && !(error instanceof CallError && error.code === "conflict")) return retryOrFail(message(error));
      return settle({ status: "failed", errorCode: "conflict", finishedAt: ports.now(),
        error: changed ? "conflict: queued target version changed before delivery" : `conflict: ${message(error)}` });
    }
    if (stage === "handler") return settle({ status: "failed", error: message(error), finishedAt: ports.now() });
    // Sent but no answer: the target may have acted. Only an idempotent target is asked again.
    if (canReplay(resolved.tool.idempotent, row.attempts)) return settle({ status: "queued", idempotent: true, errorCode: "unknown",
      nextAttemptAt: backoff(now, row.attempts), error: message(error) });
    return settle({ status: "unknown", error: `Outcome unknown: ${message(error)}`, finishedAt: ports.now() });
  }
}
async function deliverSystemRow(ports: StewardPorts, row: Row, input: { resolved: Target; caller: Caller; args: Record<string, unknown>;
  settle: (data: Prisma.ModuleInvocationUpdateManyMutationInput) => Promise<unknown> }) {
  const { resolved, caller, args, settle } = input;
  try {
    await recordDispatch(ports, row, resolved);
    const output = await resolved.system!.handle({ ports, workspaceId: row.workspaceId, caller, call: { id: row.id, key: row.key,
      mode: "async" } }, resolved.tool.name, args);
    checkSystemOutput(`${row.target}.${row.tool}`, resolved.tool as SystemTool, output);
    return settle({ status: "succeeded", output: output as Prisma.InputJsonValue, error: null, finishedAt: ports.now() });
  } catch (error) {
    if (error instanceof AwaitUser) return settle({ status: "waiting", output: error.output as Prisma.InputJsonValue, error: null });
    return settle({ ...systemFailureData(systemError(error)), finishedAt: ports.now() });
  }
}
const missingCaller = (row: Row, module: { workspaceId: string } | null) => row.caller.startsWith("module:") &&
  (!module || module.workspaceId !== row.workspaceId || row.caller !== "module:" + row.callerModuleId || !row.callerHash);
async function recordDispatch(ports: StewardPorts, row: Row, target: Target) {
  const claim = await ports.db.moduleInvocation.updateMany({ where: { id: row.id, status: "running", leaseToken: row.leaseToken },
    data: { targetHash: target.module.activeHash } });
  if (!claim.count) throw new CallError("conflict", "Call lease expired before dispatch");
}
const forbiddenCallback = (row: Row, error: unknown) => row.callbackId && error instanceof CallError && error.code === "forbidden" ? error : null;
const storedCallPath = (chain: Row["chain"]) => Array.isArray(chain) ? chain.filter((name): name is string => typeof name === "string") : [];
async function deliverRow(ports: StewardPorts, row: Row) {
  const { db } = ports, now = ports.now();
  const settle = (data: Prisma.ModuleInvocationUpdateManyMutationInput) => db.moduleInvocation.updateMany({ where: { id: row.id,
    status: "running", leaseToken: row.leaseToken }, data: { leaseToken: null, leaseUntil: null, ...data,
      ...(row.errorCode === "unknown" && data.status === "failed" ? { status: "unknown", errorCode: "unknown" } : {}),
      ...(data.status === "succeeded" ? { errorCode: null } : {}) } });
  const retryOrFail = (error: string) => settle(row.attempts < MAX_ATTEMPTS ? { status: "queued", nextAttemptAt: backoff(now, row.attempts),
    error } : { status: "failed", error, finishedAt: now });
  let resolved: Target, caller: Caller, args: Record<string, unknown>;
  try {
    const candidate = await resolveTarget(db, row.workspaceId, `${row.target}.${row.tool}`);
    if (candidate instanceof CallError) {
      // A removed tool must not hide a changed pinned activation behind unavailable retries.
      if (await queuedTargetChanged(ports, row)) return settle({ status: "failed",
        error: "conflict: queued target version changed", errorCode: "conflict", finishedAt: now });
      return ["unavailable", "not_found"].includes(candidate.code) ? retryOrFail(candidate.message)
        : settle({ status: "failed", error: candidate.message, finishedAt: now });
    }
    const bound = await checkInvocationTarget(ports, row, candidate);
    if (!bound) return settle({ status: "failed",
      error: "conflict: queued callback target identity or contract changed; register again", errorCode: "conflict", finishedAt: now });
    resolved = bound;
    const callerModule = row.callerModuleId ? await db.module.findUnique({ where: { id: row.callerModuleId } }) : null;
    if (missingCaller(row, callerModule)) return settle({ status: "failed", error: "forbidden: original caller no longer exists", finishedAt: now });
    caller = originOf(row, callerModule);
    if (!await routeAdmission(db, { caller, workspaceId: row.workspaceId }, resolved, row.callbackId)) return settle({ status: "failed",
      error: "forbidden: the target no longer accepts this caller", finishedAt: now });
    try { args = asyncArgs(resolved, row.args); }
    catch (error) { return settle({ status: "failed", error: message(error), finishedAt: now }); }
  } catch (error) {
    const forbidden = forbiddenCallback(row, error);
    if (forbidden) return settle({ status: "failed", error: forbidden.message, errorCode: forbidden.code, finishedAt: now });
    console.error(JSON.stringify({ component: "module-calls", event: "call.pre_delivery_failed",
      callId: row.id, workspaceId: row.workspaceId, error: String(error).slice(0, 2000) }));
    return retryOrFail(`pre-delivery: ${String(error).slice(0, 500)}`);
  }
  if (resolved.system) return deliverSystemRow(ports, row, { resolved, caller, args, settle });
  const path = storedCallPath(row.chain);
  return deliverModuleRow({ ports, row, resolved, args, caller, path, now, settle, retryOrFail });
}
function replyTarget(row: Row): RoutedTarget {
  return row.targetModuleId && !row.targetModuleId.startsWith("system:") ? { moduleId: row.targetModuleId, tool: row.tool } : `${row.target}.${row.tool}`;
}
async function replyRow(ports: StewardPorts, row: Row) {
  const { db } = ports;
  const original = await db.module.findFirst({ where: { id: row.callerModuleId ?? "", activeHash: row.callerHash } });
  if (original && original.status !== "active") return;
  const claimed = await db.moduleInvocation.updateMany({ where: { id: row.id, repliedAt: null, replyAttempts: row.replyAttempts }, data: {
    replyAttempts: original ? { increment: 1 } : 3 } });
  if (!claimed.count || !original?.activeHash) return;
  const now = ports.now();
  const event: ModuleEvent = { trigger: { kind: "call_result", id: "call", firedAt: now.toISOString(), callId: row.id,
    target: replyTarget(row), key: row.key, status: row.status as "succeeded",
    ...(hasStoredOutput(row) ? { output: row.output as Json } : {}), ...(row.error ? { error: row.error.slice(0, 2000) } : {}) },
      now: now.toISOString(), params: {} };
  const path = storedCallPath(row.chain);
  try {
    await moduleSupervisor(ports).deliver(original.id, original.activeHash, event, { chain: [], path });
    await db.moduleInvocation.update({ where: { id: row.id }, data: { repliedAt: ports.now() } });
  } catch (error) {
    // The caller can still read the result with callStatus; replies are retried a few times.
    console.error(JSON.stringify({ component: "module-calls", event: "call_result.delivery_failed",
      callId: row.id, callerModuleId: row.callerModuleId, error: String(error).slice(0, 2000) }));
  }
}

/** One pass over the workspace's async calls: recover expired leases, deliver due calls, send results back. */
export async function runDueCalls(ports: StewardPorts, workspaceId: string) {
  const { db } = ports, now = ports.now();
  for (const row of await db.moduleInvocation.findMany({ where: { workspaceId, mode: "async", status: "running", leaseUntil: { lte: now } } })) {
    // Chrona stopped or lost the delivery mid-flight: the target may have acted.
    const identityBound = row.targetBound && row.targetModuleId !== null && row.targetHash !== null;
    await db.moduleInvocation.updateMany({ where: { id: row.id, status: "running", leaseToken: row.leaseToken }, data: identityBound &&
      canReplay(row.idempotent, row.attempts)
      ? { status: "queued", leaseToken: null, leaseUntil: null, nextAttemptAt: now, errorCode: "unknown", error: "Delivery interrupted; retrying an idempotent call" }
      : { status: "unknown", leaseToken: null, leaseUntil: null, error: "Delivery interrupted; outcome unknown", finishedAt: now } });
  }
  let delivered = 0;
  for (const row of await db.moduleInvocation.findMany({ where: { workspaceId, mode: "async", status: "queued", nextAttemptAt: {
    lte: now } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: BATCH })) {
    const token = randomUUID();
    const claimed = await db.moduleInvocation.updateMany({ where: { id: row.id, status: "queued" }, data: { status: "running",
      leaseToken: token, leaseUntil: new Date(now.getTime() + RUN_LIMITS.jobTimeoutMs * 10 + 60_000), attempts: { increment: 1 } } });
    if (!claimed.count) continue;
    await deliverRow(ports, { ...row, status: "running", leaseToken: token, attempts: row.attempts + 1 });
    delivered++;
  }
  for (const row of await db.moduleInvocation.findMany({ where: { workspaceId, mode: "async", reply: true, repliedAt: null, status: {
    in: ["succeeded", "failed", "unknown"] }, replyAttempts: { lt: 3 } }, orderBy: { finishedAt: "asc" }, take: BATCH })) await replyRow(ports, row);
  return delivered;
}

// Deliveries run beside the tick: a slow target must not hold back schedules and runs.
const drains = new WeakMap<StewardPorts["db"], Map<string, { loop: Promise<void>; again: boolean }>>();
/** Starts delivering due calls unless already running (then it runs once more); repeats while calls keep becoming due. */
export function drainCalls(ports: StewardPorts, workspaceId: string) {
  let running = drains.get(ports.db);
  if (!running) { running = new Map(); drains.set(ports.db, running); }
  const current = running.get(workspaceId);
  if (current) { current.again = true; return current.loop; }
  const map = running, state = { loop: Promise.resolve(), again: false };
  const requestedAgain = () => state.again;
  state.loop = (async () => {
    try {
      do { state.again = false; while (await runDueCalls(ports, workspaceId) > 0); } while (requestedAgain());
    } finally { map.delete(workspaceId); }
  })();
  map.set(workspaceId, state);
  return state.loop;
}
/** Settles every running delivery loop (tests and shutdown). */
export async function callsSettled(ports: StewardPorts) {
  for (let i = 0; i < 100; i++) {
    const loops = [...(drains.get(ports.db)?.values() ?? [])];
    if (!loops.length) return;
    await Promise.all(loops.map(state => state.loop.catch(error => { console.error(JSON.stringify({ component: "module-calls",
      event: "operation.failed", error: String(error) }));  })));
  }
}

async function settleModuleOutput({ ports, row, resolved, activationId, reply, settle }: { ports: StewardPorts; row: Row;
  resolved: Target; activationId: string | null; reply: Awaited<ReturnType<ReturnType<typeof moduleSupervisor>["deliver"]>>;
  settle: (data: Prisma.ModuleInvocationUpdateManyMutationInput) => Promise<unknown> }) {
  const output = "result" in reply ? reply.result.result ?? null : null;
  try { checkModuleOutput(`${resolved.module.name}.${resolved.tool.name}`, resolved.tool, output); }
  catch (error) {
    const issues = (error as { diagnosticIssues?: string[] }).diagnosticIssues;
    if (issues) await recordModuleOutputMismatch(ports.db, { workspaceId: row.workspaceId, moduleId: resolved.module.id, activationId,
      hash: resolved.module.activeHash, tool: resolved.tool.name, callId: row.id, issues, now: ports.now() });
    return settle({ status: "failed", error: message(error), finishedAt: ports.now() });
  }
  return settle({ status: "succeeded", output: output as Prisma.InputJsonValue, error: null, finishedAt: ports.now() });
}

async function queuedTargetChanged(ports: StewardPorts, row: Row) {
  if (row.targetHash === null) return false;
  const current = await ports.db.module.findFirst({ where: { workspaceId: row.workspaceId, name: row.target }, select: { id: true, activeHash: true } });
  return !current || current.id !== row.targetModuleId || current.activeHash !== row.targetHash;
}
