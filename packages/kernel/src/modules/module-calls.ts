import { admitsCallback } from "./module-callback-admission";
import { requireRuntimeMember } from "./module-owner";
import { assertExpectedTarget, targetFence, bindInvocationTarget, checkInvocationTarget, routedTargetName, splitTarget, resolveTarget,
  assertRoutedIdentity, assertExpectedRequest, type Target } from "./module-call-target";
export { routedTargetName } from "./module-call-target";
import { systemError, systemFailureData, deliveryErrorCode, checkSystemOutput, checkModuleOutput, moduleOutputError, validArgs,
  stageOf, unrecorded, synchronousOnly, asyncArgs, message } from "./module-call-output";
export { checkSystemOutput } from "./module-call-output";
import { appendRunToolResultIn } from "../execution/run-events";
import { randomUUID } from "node:crypto";
import { moduleRequestDigest as requestDigest } from "./module-request-digest";
import { Prisma } from "@chrona/db/generated/prisma/client";
import { MAX_CALL_DEPTH, RUN_LIMITS, type ModuleEvent, expectedModuleTargetSchema, type ExpectedModuleTarget,
  type RoutedTarget } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { moduleSupervisor } from "./module-supervisor";
import { diagnosticText, recordModuleOutputMismatch } from "./module-diagnostics";
import { observeDelivery } from "./module-observations";
import { currentModuleEvolution } from "./module-evolution";
import { StewardError } from "../errors";
import type { SystemTool } from "./module-system-types";
export type { SystemTool, SystemModule } from "./module-system-types";
import { isAgentContextEntry } from "../agent/agent-context-entry";
import { acceptsCallKey, admitted } from "./module-call-admission";
export { admitted } from "./module-call-admission";
export { moduleCallbackContractHash, validateToolArgs, moduleToolExampleError } from "./module-tool-contract";
export { registerLocalModule, registerSystemModule, listSystemModules, listLocalModules } from "./module-registry";

import type { Caller, Json, CallOrigin } from "./module-call-types";
export type { Caller, Json, CallOrigin, Tool } from "./module-call-types";
type Db = StewardPorts["db"] | Prisma.TransactionClient;
import { CallError, publicCallError, publicCallReason } from "./module-call-error";
export { CallError } from "./module-call-error";
/**
 * Thrown by a system tool that waits for the user (v2-16 `approvals.request`): the async call stays `waiting`, untouched
 * by leases and retries, until `settleWaiting` gives its result, which goes back to the caller as a `call_result`.
 */
export class AwaitUser extends Error {
  constructor(readonly output: Json) { super("Waiting for the user"); }
}
export function settleWaiting(db: Db, callId: string, output: Json, now: Date) {
  return db.moduleInvocation.updateMany({ where: { id: callId, mode: "async", status: "waiting" }, data: { status: "succeeded",
    output: output as Prisma.InputJsonValue, finishedAt: now } });
}
const MAX_ATTEMPTS = 6;
const BATCH = 20;

const callerIdentity = (caller: Caller) => caller.kind === "module" ? { callerModuleId: caller.moduleId, callerHash: caller.hash } : {
  callerModuleId: null, callerHash: null };
export function callerKey(caller: Caller) {
  return caller.kind === "module" ? `module:${caller.moduleId}` : caller.kind === "system" ? `system:${caller.module}` : caller.kind;
}
const callerName = (caller: Caller) => caller.kind === "module" || caller.kind === "system" ? caller.module : null;
export const kernelOrigin = (workspaceId: string): CallOrigin => ({ workspaceId, caller: { kind: "kernel" }, chain: [], path: [] });

export async function previousCall(db: Db, origin: CallOrigin, target: RoutedTarget, key: string) {
  const identity = typeof target === "string" ? await resolveTarget(db, origin.workspaceId, target) : null;
  const previous = await db.moduleInvocation.findFirst({ where: { workspaceId: origin.workspaceId, caller: callerKey(origin.caller), key,
    ...(typeof target === "string" ? { targetIdentity: identity &&
    !(identity instanceof CallError) ? identity.module.id : splitTarget(target).module, tool: splitTarget(target).tool } : {
    targetModuleId: target.moduleId, tool: target.tool }) } });
  if (previous && origin.caller.kind === "module") await requireRuntimeMember(db, origin.workspaceId, origin.caller, true);
  return previous;
}
const retainedAgentResults = new Set(["register", "run", "write", "stop"]);
const retainsAgentResult = (tool: string) => retainedAgentResults.has(tool);
function privateResult(row: Pick<Row, "target" | "targetIdentity" | "tool">) {
  if (row.target === "agent") return !retainsAgentResult(row.tool);
  if (row.target === "secrets") return ["get", "token", "authorize"].includes(row.tool);
  if (row.target === "activity") return ["facts", "ack", "withdrawals"].includes(row.tool);
  return row.targetIdentity.startsWith("local:");
}
const hasStoredOutput = (row: Row) => row.output !== null || row.status === "succeeded" && !privateResult(row);
function checkDuplicateCall(row: Row, origin: CallOrigin, digest: string, expected?: ExpectedModuleTarget) {
  if (origin.caller.kind === "module" && row.callerHash !== origin.caller.hash) throw new CallError("forbidden", "Call belongs to another application version");
  if (row.requestDigest !== digest) throw new CallError("conflict", "Call key was already used with different arguments");
  checkDuplicateTarget(row, expected);
}
export function duplicateReply(row: Row, origin: CallOrigin, digest: string, expected?: ExpectedModuleTarget, privateTransport = false) {
  checkDuplicateCall(row, origin, digest, expected);
  if (privateTransport) throw new CallError("unknown", "Private Provider call was already offered; reconcile the original operation");
  if (row.status === "succeeded" && hasStoredOutput(row)) return { callId: row.id, output: row.output as Json };
  throw new CallError(row.status === "failed" ? publicCallError(row.errorCode ?? "failed") : "unknown",
    row.error ?? "Original call has not produced a confirmed result", publicCallReason(row.errorReason ?? ""));
}
function nextPath(origin: CallOrigin) {
  const name = callerName(origin.delegate ?? origin.caller);
  return { chain: name ? [...origin.chain, name] : origin.chain, path: name ? [...origin.path, name] : origin.path };
}
function toolEvent(target: Target, args: Record<string, unknown>, now: Date, caller: Caller, call: { id: string; key: string | null;
  attempt: number; chain: string[]; delegate?: Caller; executionRunId?: string }): ModuleEvent {
  return { trigger: { id: target.tool.name, kind: "tool", firedAt: now.toISOString(), args, caller, call }, now: now.toISOString(), params: {} };
}
/** Synchronous routed calls wait for their exact reply; unknown outcomes are never retried. */
type SyncInvocation = { ports: StewardPorts; origin: CallOrigin; resolved: Target; target: string; args: Record<string, unknown>;
  chain: string[]; path: string[]; now: Date; key?: string; activationId?: string | null; privateTransport?: boolean; callbackId?: string };
type SyncResult = { status: string; output?: Json; error?: string; errorCode?: string; errorReason?: string | null };
type FinishSync = (data: SyncResult) => Promise<unknown>;
async function invokeSystemSync({ ports, origin, resolved, args, rowId, key, finish, quiet }: SyncInvocation & { rowId: string;
  finish: FinishSync; quiet: boolean }) {
  let output: Json;
  try {
    await origin.beforeDelivery?.();
    output = await resolved.system!.handle({ ports, workspaceId: origin.workspaceId, caller: origin.caller,
      origin, run: origin.run, deadline: origin.deadline, call: { id: rowId, key, mode: "sync" } }, resolved.tool.name, args);
    const schema = (resolved.tool as SystemTool).output;
    if (resolved.module.id.startsWith("local:") && schema && !schema.safeParse(output).success) throw new CallError("failed",
      "Local capability output contract mismatch");
    checkSystemOutput(`${resolved.module.name}.${resolved.tool.name}`, resolved.tool as SystemTool, output);
  } catch (error) {
    const failure = resolved.module.id.startsWith("local:") && !(error instanceof CallError) && !(error instanceof StewardError)
      ? new CallError("failed", "Local capability failed") : systemError(error);
    await finish(systemFailureData(failure, quiet));
    throw failure;
  }
  await finish({ status: "succeeded", output });
  return { callId: rowId, output };
}
type SyncModuleDelivery = SyncInvocation & { timeoutMs?: number; rowId: string; finish: FinishSync };
async function dispatchSyncModule({ ports, origin, resolved, target, args, chain, path, now, key, timeoutMs, activationId, rowId,
  privateTransport, callbackId }: SyncModuleDelivery) {
  const executionRunId = isAgentContextEntry(ports, origin) ? origin.run!.executionRunId : undefined;
  const event = toolEvent(resolved, args, now, origin.caller, {
    id: rowId, key: key ?? null, attempt: 1, chain: path, delegate: origin.delegate, executionRunId });
  return moduleSupervisor(ports).deliver(resolved.module.id, resolved.module.activeHash, event, {
    chain, path, callerRunId: origin.waitingModuleRunId ?? origin.run?.moduleRunId, private: privateTransport,
    retainHistory: !!key && !resolved.tool.readOnly, activationId, timeoutMs, deadline: origin.deadline,
    beforeDelivery: targetFence(ports, resolved, { ...origin, callbackId }),
    validateResult: output => moduleOutputError(target, resolved.tool, output),
  });
}
function observeSyncDelivery({ ports, origin, resolved, activationId, privateTransport }: SyncInvocation, code?: string) {
  if (privateTransport || code === "invalid" || resolved.tool.retainInput === false) return;
  observeDelivery(ports, resolved.module.id, { caller: callerKey(origin.caller), activationId: activationId ?? null,
    hash: resolved.module.activeHash, tool: resolved.tool.name }, code);
}
async function deliverSyncModule(input: SyncModuleDelivery) {
  const { ports, origin, resolved, target, finish, privateTransport } = input;
  try {
    return await dispatchSyncModule(input);
  } catch (caught) {
    let error = caught;
    // Supervisor activation checks can reject before its callback fence runs. Classify a version switch as conflict too.
    if (stageOf(error) === "unavailable") {
      const current = await ports.db.module.findFirst({ where: { workspaceId: origin.workspaceId, name: resolved.module.name }, select: {
        id: true, activeHash: true } });
      if (!current || current.id !== resolved.module.id || current.activeHash !== resolved.module.activeHash) {
        error = Object.assign(new CallError("conflict", "Target activation changed before delivery"), { stage: "unavailable" });
      }
    }
    const deliveryCode = deliveryErrorCode(error), code = publicCallError(deliveryCode);
    observeSyncDelivery(input, error instanceof CallError && error.code === "forbidden" ? "forbidden" : code);
    const detail = privateTransport ? "Private operation failed" : message(error);
    const reason = deliveryReason(error, deliveryCode, code);
    await finish({ status: code === "unknown" ? "unknown" : "failed", error: `${code}: ${detail}`, errorCode: code, errorReason: reason ?? null });
    throw new CallError(code, code === "unknown" ? `${target}: outcome unknown (${detail})` : `${target}: ${detail}`, reason);
  }
}
async function invokeModuleSync(delivery: SyncModuleDelivery) {
  const { ports, origin, resolved, target, activationId, rowId, finish } = delivery;
  const reply = await deliverSyncModule(delivery);
  const output = "result" in reply ? reply.result.result ?? null : null;
  try { checkModuleOutput(target, resolved.tool, output); }
  catch (error) {
    await finish({ status: "failed", error: message(error), errorCode: "failed" });
    const issues = (error as { diagnosticIssues?: string[] }).diagnosticIssues;
    if (issues) await recordModuleOutputMismatch(ports.db, { workspaceId: origin.workspaceId, moduleId: resolved.module.id, activationId,
      hash: resolved.module.activeHash, tool: resolved.tool.name, callId: rowId, issues, now: ports.now() });
    throw error;
  }
  observeSyncDelivery(delivery);
  await finish({ status: "succeeded", output: output as Json });
  return { callId: rowId, output: output as Json };
}
type SyncRouteOptions = { expectedTarget?: ExpectedModuleTarget; key?: string; callbackId?: string };
async function validateSyncRoute(ports: StewardPorts, origin: CallOrigin, target: string, { expectedTarget, key, callbackId }: SyncRouteOptions) {
  const canonical = target.split(".", 2).join(".");
  if (key && !acceptsCallKey(canonical)) throw new CallError("invalid", "This tool does not accept a call key");
  const resolved = await resolveCallTarget(ports.db, origin, target);
  if (expectedTarget?.hash !== undefined) assertExpectedTarget(resolved, expectedTarget);
  if (resolved instanceof CallError) throw resolved;
  if (!await routeAdmission(ports.db, origin, resolved, callbackId)) throw new CallError("forbidden",
    `${target} does not accept calls from this caller`);
  assertExpectedTarget(resolved, expectedTarget);
  const route = isAgentContextEntry(ports, origin) ? { chain: [], path: [] } : nextPath(origin);
  if (route.chain.includes(resolved.module.name)) throw new CallError("cycle",
    `${target}: ${resolved.module.name} is waiting on this call path (${route.chain.join(" → ")})`);
  if (route.path.length > MAX_CALL_DEPTH) throw new CallError("invalid", `Call path too deep (${route.path.join(" → ")})`);
  return { resolved, route };
}
function syncIdentity({ origin, resolved, now }: SyncInvocation, id: string) {
  return { id, workspaceId: origin.workspaceId, caller: callerKey(origin.caller), ...callerIdentity(origin.caller),
    target: resolved.module.name, targetIdentity: resolved.module.id, tool: resolved.tool.name, targetBound: true,
    targetModuleId: resolved.module.id, targetHash: resolved.module.activeHash, mode: "sync", attempts: 1, createdAt: now };
}
function syncFinish(input: SyncInvocation, id: string, tracked: boolean): FinishSync {
  const { ports, resolved, privateTransport, key } = input;
  const sensitive = privateTransport || unrecorded(resolved);
  const hidden = privateTransport || sensitive && privateResult({ target: resolved.module.name,
    targetIdentity: resolved.module.id, tool: resolved.tool.name });
  const omitEventOutput = sensitive || resolved.module.name === "secrets";
  return async ({ output, ...data }) => {
    if (!tracked) {
      if (data.status === "succeeded" || unrecorded(resolved)) return;
      console.error(JSON.stringify({ component: "module-calls", event: "sync_failed", target: input.target, callId: id, error: data.errorCode }));
      // Removal and store GC must still see an uncertain effect. No digest, payload or replay key is exposed.
      if (data.status !== "unknown" || resolved.tool.readOnly) return;
      return ports.db.moduleInvocation.create({ data: { ...syncIdentity(input, id), key: id, args: {}, status: "unknown",
        errorCode: "unknown", finishedAt: ports.now() } });
    }
    return ports.db.$transaction(async tx => {
      const at = ports.now();
      // A keyless Agent call needs interruption evidence only until its bounded RunEvent commits.
      if (!key && data.status !== "unknown") {
        const row = await tx.moduleInvocation.delete({ where: { id, status: "running" } });
        return appendRunToolResultIn(tx, { ...row, status: data.status, output: output ?? null }, at, omitEventOutput);
      }
      const row = await tx.moduleInvocation.update({ where: { id }, data: { ...data, finishedAt: at,
        output: hidden || output === undefined ? Prisma.DbNull : output ?? Prisma.JsonNull,
        ...(hidden && data.error ? { error: "Private operation failed" } : {}) } });
      await appendRunToolResultIn(tx, row, at, omitEventOutput);
    });
  };
}
function createSyncInvocation(input: SyncInvocation, requestedTarget: RoutedTarget, digest: string | null) {
  const { ports, origin, resolved, key, args } = input;
  return ports.db.$transaction(async tx => {
    if (key) {
      await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${origin.workspaceId}`;
      const existing = await previousCall(tx, origin, requestedTarget, key);
      if (existing) return { existing, digest: digest! };
    }
    const id = randomUUID();
    const operation = resolved.module.id === "system:modules" && ["enable", "disable", "remove"].includes(resolved.tool.name);
    return { created: await tx.moduleInvocation.create({ data: { ...syncIdentity(input, id),
      ...(isAgentContextEntry(ports, origin) ? { runId: origin.run!.executionRunId } : {}),
      args: operation ? { moduleId: String(args.moduleId) } : {}, key: key ?? id, requestDigest: digest,
      chain: input.path, idempotent: resolved.tool.idempotent, status: "running" } }) };
  });
}
async function executeSyncInvocation(input: SyncInvocation & { quiet: boolean; timeoutMs?: number }, rowId?: string) {
  const { ports, origin, resolved } = input;
  const id = rowId ?? randomUUID();
  const settle = syncFinish(input, id, !!rowId);
  const finish: FinishSync = data => settle(data).catch(error => {
    console.error(JSON.stringify({ component: "module-calls", event: "receipt.commit_failed", callId: id, error: diagnosticText(String(error), 2000) }));
    throw new CallError("unknown", `Tool receipt could not be committed; reconcile call ${id}`);
  });
  if (resolved.system) return invokeSystemSync({ ...input, rowId: id, finish });
  const activationId = (await currentModuleEvolution(ports.db, origin.workspaceId, resolved.module.id, resolved.module.activeHash))?.activationId ?? null;
  return invokeModuleSync({ ...input, activationId, rowId: id, finish });
}
function assertPrivateTransport(origin: CallOrigin, privateTransport: boolean, expectedHash?: string) {
  if ((privateTransport || expectedHash !== undefined) && origin.caller.kind !== "kernel") throw new CallError("forbidden",
    "Private Provider transport requires the kernel caller");
}
function assertProviderHash(actual: string | null, expectedHash?: string) {
  if (expectedHash !== undefined && actual !== expectedHash) throw new CallError("conflict", "Provider source version changed before delivery");
}
type SyncCallOptions = SyncRouteOptions & { timeoutMs?: number; private?: boolean; expectedHash?: string;
  delegationRequest?: { args: unknown; targets: Record<string, RoutedTarget> } };

async function replaySyncCall(ports: StewardPorts, origin: CallOrigin, requestedTarget: RoutedTarget, digest: string | null,
  { key, expectedTarget, expectedHash, private: privateTransport }: SyncCallOptions) {
  if (!key || !digest) return;
  const previous = await previousCall(ports.db, origin, requestedTarget, key);
  if (!previous) return;
  assertProviderHash(previous.targetHash, expectedHash);
  if (previous.target !== "agent") return duplicateReply(previous, origin, digest, expectedTarget, privateTransport);
  // Agent commands reconcile their own durable receipts; reads and stop views remain live.
  checkDuplicateCall(previous, origin, digest, expectedTarget);
}

/** Private Provider transport/expectedHash remain kernel-only; routed expectedTarget is public. */
export async function callSync(ports: StewardPorts, origin: CallOrigin, requestedTarget: RoutedTarget, raw: unknown, options: SyncCallOptions = {}) {
  const { timeoutMs, expectedTarget, key, private: privateTransport = false, expectedHash, delegationRequest, callbackId } = options;
  assertPrivateTransport(origin, privateTransport, expectedHash);
  const digest = key ? requestDigest({ args: raw, mode: "sync", ...delegationRequest, ...(callbackId ? { callbackId } : {}) }) : null;
  const replay = await replaySyncCall(ports, origin, requestedTarget, digest, options);
  if (replay) return replay;
  const target = await routedTargetName(ports.db, origin.workspaceId, requestedTarget);
  assertExpectedRequest(requestedTarget, expectedTarget);
  const { resolved, route: { chain, path } } = await validateSyncRoute(ports, origin, target, options);
  assertRoutedIdentity(requestedTarget, resolved);
  assertProviderHash(resolved.module.activeHash, expectedHash);
  const args = validArgs(resolved.tool, raw), now = ports.now(), quiet = privateTransport || unrecorded(resolved);
  const invocation = { ports, origin, resolved, target, args, chain, path, now, key, quiet, timeoutMs, privateTransport, callbackId };
  if (!key && (!isAgentContextEntry(ports, origin) || quiet)) return executeSyncInvocation(invocation);
  const row = await createSyncInvocation(invocation, requestedTarget, digest);
  if (row.existing) {
    if (resolved.module.name !== "agent") return duplicateReply(row.existing, origin, row.digest, expectedTarget, privateTransport);
    checkDuplicateCall(row.existing, origin, row.digest, expectedTarget);
    return executeSyncInvocation(invocation, row.existing.id);
  }
  return executeSyncInvocation(invocation, row.created.id);
}

async function resolveCallTarget(db: Db, origin: CallOrigin, target: string) {
  const result = await resolveTarget(db, origin.workspaceId, target);
  // A missing target has no tool on which to run normal caller admission.
  if (result instanceof CallError && origin.caller.kind === "module") await requireRuntimeMember(db, origin.workspaceId, origin.caller, true);
  return result;
}

/**
 * Stores an async call in the caller's transaction (an outbox): it commits with the caller's own writes.
 * A repeated `key` from the same caller returns the stored call. Internal kernel/system calls may name an inactive target for delivery-time resolution.
 * Other module calls must name an active, admitting target.
 */
function routeAdmission(db: Db, { caller, workspaceId }: Pick<CallOrigin, "caller" | "workspaceId">, target: Target, callbackId?: string | null) {
  return callbackId ? admitsCallback(db, workspaceId, caller, callbackId, target) : admitted(db, caller, target.tool, workspaceId, target.module);
}
async function resolveEnqueueTarget(tx: Db, origin: CallOrigin, target: string, callbackId?: string) {
  const resolved = await resolveCallTarget(tx, origin, target);
  if (resolved instanceof CallError) {
    if (origin.caller.kind !== "kernel" && origin.caller.kind !== "system") throw resolved;
  } else if (!await routeAdmission(tx, origin, resolved, callbackId)) throw new CallError("forbidden",
    `${target} does not accept calls from this caller`);
  else if (synchronousOnly(resolved)) throw new CallError("invalid",
    `${target} is called synchronously (its arguments are never stored)`);
  return resolved;
}
type EnqueueInput = { tx: Db; ports: StewardPorts; origin: CallOrigin; target: RoutedTarget; raw: unknown };
type EnqueueOptions = { callbackId?: string; key: string; reply?: boolean; expectedTarget?: ExpectedModuleTarget };
type EnqueuedCall = { callId: string; status: "queued"; duplicate: boolean };
export async function enqueueCall(input: EnqueueInput, options: EnqueueOptions): Promise<EnqueuedCall> {
  // Prisma transaction proxies may expose $transaction too. Enter at most once; never redispatch recursively.
  const client = input.tx as StewardPorts["db"];
  return typeof client.$transaction === "function"
    ? client.$transaction(tx => enqueueIn({ ...input, tx }, options))
    : enqueueIn(input, options);
}
function checkDuplicateTarget(binding: { targetModuleId: string | null; targetHash: string | null }, expectedTarget?: ExpectedModuleTarget) {
  if (!expectedTarget) return;
  const parsed = expectedModuleTargetSchema.safeParse(expectedTarget);
  if (!parsed.success) throw new CallError("invalid", "Invalid expected target identity");
  if (binding.targetModuleId !== parsed.data.moduleId || parsed.data.hash !== undefined &&
    binding.targetHash !== parsed.data.hash) throw new CallError("conflict", "Duplicate key belongs to a different registered target or version");
}
function duplicateEnqueuedCall(existing: Row, origin: CallOrigin, digest: string, expectedTarget?: ExpectedModuleTarget): EnqueuedCall {
  if (existing.requestDigest !== digest) throw new CallError("conflict", "Call key was already used with different arguments");
  if (origin.caller.kind === "module" && existing.callerHash !== origin.caller.hash) throw new CallError("forbidden",
    "Call belongs to another application version");
  checkDuplicateTarget(existing, expectedTarget);
  return { callId: existing.id, status: existing.status as "queued", duplicate: true };
}
async function enqueueIn({ tx, ports, origin, target: requestedTarget, raw }: EnqueueInput, { key, reply = false,
  expectedTarget, callbackId }: EnqueueOptions): Promise<EnqueuedCall> {
  const digest = requestDigest({ args: raw, mode: "async", reply, ...(callbackId ? { callbackId } : {}) }), existing = await previousCall(tx, origin, requestedTarget, key);
  if (existing) return duplicateEnqueuedCall(existing, origin, digest, expectedTarget);
  const target = await routedTargetName(tx, origin.workspaceId, requestedTarget), name = splitTarget(target), caller = callerKey(origin.caller);
  const resolved = await resolveEnqueueTarget(tx, origin, target, callbackId);
  assertExpectedTarget(resolved, expectedTarget);
  assertRoutedIdentity(requestedTarget, resolved);
  const { path } = nextPath(origin);
  if (path.length > MAX_CALL_DEPTH) throw new CallError("invalid", `Call path too deep (${path.join(" → ")})`);
  const args = resolved instanceof CallError ? raw : validArgs(resolved.tool, raw), now = ports.now();
  const row = await tx.moduleInvocation.create({ data: { workspaceId: origin.workspaceId, caller, ...callerIdentity(origin.caller),
    target: name.module, targetIdentity: resolved instanceof CallError ? name.module : resolved.module.id,
      targetHash: expectedTarget?.hash ?? null, callbackId, tool: name.tool, args: (args ?? {}) as Prisma.InputJsonValue, key, requestDigest: digest,
      chain: path, mode: "async", idempotent: resolved instanceof CallError ? false : resolved.tool.idempotent,
    reply: reply && origin.caller.kind === "module", nextAttemptAt: now, createdAt: now } });
  await bindInvocationTarget(tx, { workspaceId: origin.workspaceId, callId: row.id, resolved, target });
  return { callId: row.id, status: "queued" as const, duplicate: false };
}

/** An async call's state, readable only by the caller that made it. */
export async function callStatus(ports: StewardPorts, origin: CallOrigin, selector: string | { callId: string } | { target: RoutedTarget; key: string }) {
  const byKey = typeof selector === "object" && "target" in selector;
  if (!byKey && origin.caller.kind === "module") await requireRuntimeMember(ports.db, origin.workspaceId, origin.caller, true);
  const row = byKey ? await previousCall(ports.db, origin, selector.target, selector.key) :
    await ports.db.moduleInvocation.findFirst({ where: { id: typeof selector === "string" ? selector : selector.callId,
      workspaceId: origin.workspaceId, caller: callerKey(origin.caller) } });
  if (!row) throw new CallError("not_found", "Call not found");
  if (origin.caller.kind === "module" && row.callerHash !== origin.caller.hash) throw new CallError("forbidden", "Call belongs to another application version");
  return { callId: row.id, status: row.status as "queued", ...(hasStoredOutput(row) ? { output: row.output as Json } : {}),
    ...(row.error ? { error: row.error } : {}) };
}

function originOf(row: { workspaceId: string; caller: string; callerHash: string | null; chain: Prisma.JsonValue }, callerModule: {
  id: string; name: string } | null): Caller {
  if (row.caller.startsWith("module:") && callerModule) return { kind: "module", module: callerModule.name, moduleId: callerModule.id,
    hash: row.callerHash ?? "" };
  if (row.caller.startsWith("system:")) return { kind: "system", module: row.caller.slice("system:".length) };
  return row.caller === "owner" ? { kind: "owner", via: null } : { kind: "kernel" };
}
type Row = Awaited<ReturnType<StewardPorts["db"]["moduleInvocation"]["findFirstOrThrow"]>>;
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
    const conflict = await queuedDeliveryConflict(ports, row, error);
    if (conflict) return settle({ status: "failed", error: conflict, errorCode: "conflict", finishedAt: ports.now() });
    if (stage === "unavailable") return retryOrFail(message(error));
    if (stage === "handler") return settle({ status: "failed", error: message(error), finishedAt: ports.now() });
    // Sent but no answer: the target may have acted. Only an idempotent target is asked again.
    if (resolved.tool.idempotent && row.attempts < MAX_ATTEMPTS) return settle({ status: "queued", idempotent: true, errorCode: "unknown",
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
async function deliverRow(ports: StewardPorts, row: Row, token: string) {
  const { db } = ports, now = ports.now();
  const settle = (data: Prisma.ModuleInvocationUpdateManyMutationInput) => db.moduleInvocation.updateMany({ where: { id: row.id,
    status: "running", leaseToken: token }, data: { leaseToken: null, leaseUntil: null, ...data,
      ...(row.errorCode === "unknown" && data.status === "failed" ? { status: "unknown", errorCode: "unknown" } : {}),
      ...(data.status === "succeeded" ? { errorCode: null } : {}) } });
  const retryOrFail = (error: string) => settle(row.attempts < MAX_ATTEMPTS ? { status: "queued", nextAttemptAt: backoff(now, row.attempts),
    error } : { status: "failed", error, finishedAt: now });
  let resolved: Target, caller: Caller, args: Record<string, unknown>;
  try {
    const target = `${row.target}.${row.tool}`, candidate = await resolveTarget(db, row.workspaceId, target);
    // A removed tool must not hide a changed pinned activation behind not_found/unavailable retries.
    if (await queuedTargetChanged(ports, row, candidate)) return settle({ status: "failed", error: "conflict: queued target version changed", errorCode: "conflict", finishedAt: now });
    // Not there yet (e.g. a built-in still building) or paused: it never got the call, so trying later is safe.
    if (candidate instanceof CallError) return ["unavailable", "not_found"].includes(candidate.code) ? retryOrFail(candidate.message) : settle({ status: "failed", error: candidate.message, finishedAt: now });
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
      row.idempotent && row.attempts < MAX_ATTEMPTS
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
    await deliverRow(ports, { ...row, status: "running", leaseToken: token, attempts: row.attempts + 1 }, token);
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

function deliveryReason(error: unknown, deliveryCode: Parameters<typeof publicCallError>[0], code: ReturnType<typeof publicCallError>) {
  const stage = stageOf(error);
  let reason = publicCallReason((error as { reason?: string }).reason ?? deliveryCode);
  // Only this newly claimed invocation's supervisor can prove it was never sent.
  if (stage === "unavailable") reason = code === "conflict" ? undefined : "not_dispatched";
  // A handler may rethrow an unrelated nested call's not_dispatched after acting itself.
  // submission_refused instead relies on the trusted application forwarding the same submission's refusal.
  else if (reason === "not_dispatched" || reason === "submission_refused" && (stage !== "handler" || code === "unknown")) reason = undefined;
  return reason;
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

async function queuedTargetChanged(ports: StewardPorts, row: Row, candidate: Target | CallError) {
  if (!(candidate instanceof CallError) || row.targetHash === null) return false;
  const current = await ports.db.module.findFirst({ where: { workspaceId: row.workspaceId, name: row.target }, select: { id: true, activeHash: true } });
  return !current || current.id !== row.targetModuleId || current.activeHash !== row.targetHash;
}

async function queuedDeliveryConflict(ports: StewardPorts, row: Row, error: unknown) {
  const stage = stageOf(error);
  if (stage === "unavailable" && row.targetHash !== null) {
    const current = await ports.db.module.findFirst({ where: { workspaceId: row.workspaceId, name: row.target }, select: { id: true, activeHash: true } });
    if (!current || current.id !== row.targetModuleId || current.activeHash !== row.targetHash) return "conflict: queued target version changed before delivery";
  }
  if (stage === "unavailable" && error instanceof CallError && error.code === "conflict") return `conflict: ${message(error)}`;
  return null;
}
