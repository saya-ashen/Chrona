export { AwaitUser, settleWaiting, runDueCalls, drainCalls, callsSettled } from "./module-call-queue";
import { requireRuntimeMember } from "./module-owner";
import { assertExpectedTarget, targetFence, bindInvocationTarget, routeAdmission, toolEvent, routedTargetName, splitTarget, resolveTarget,
  assertRoutedIdentity, assertExpectedRequest, type Target } from "./module-call-target";
export { routedTargetName } from "./module-call-target";
import { systemError, systemFailureData, deliveryErrorCode, checkSystemOutput, checkModuleOutput, moduleOutputError, validArgs,
  stageOf, unrecorded, synchronousOnly, privateResult, hasStoredOutput, message } from "./module-call-output";
export { checkSystemOutput } from "./module-call-output";
import { appendRunToolResultIn } from "../execution/run-events";
import { randomUUID } from "node:crypto";
import { moduleRequestDigest as requestDigest } from "./module-request-digest";
import { Prisma } from "@chrona/db/generated/prisma/client";
import { MAX_CALL_DEPTH, expectedModuleTargetSchema, type ExpectedModuleTarget,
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
import { acceptsCallKey } from "./module-call-admission";
export { admitted } from "./module-call-admission";
export { moduleCallbackContractHash, validateToolArgs, moduleToolExampleError } from "./module-tool-contract";
export { registerLocalModule, registerSystemModule, listSystemModules, listLocalModules } from "./module-registry";

import type { Caller, Json, CallOrigin, Invocation as Row } from "./module-call-types";
export type { Caller, Json, CallOrigin, Tool } from "./module-call-types";
type Db = StewardPorts["db"] | Prisma.TransactionClient;
import { CallError, publicCallError, publicCallReason } from "./module-call-error";
export { CallError } from "./module-call-error";

const callerIdentity = (caller: Caller) => caller.kind === "module" ? { callerModuleId: caller.moduleId, callerHash: caller.hash } : {
  callerModuleId: null, callerHash: null };
export function callerKey(caller: Caller) {
  return caller.kind === "module" ? `module:${caller.moduleId}` : caller.kind === "system" ? `system:${caller.module}` : caller.kind;
}
const callerName = (caller: Caller) => caller.kind === "module" || caller.kind === "system" ? caller.module : null;
export const kernelOrigin = (workspaceId: string): CallOrigin => ({ workspaceId, caller: { kind: "kernel" }, chain: [], path: [] });

export async function previousCall(db: Db, origin: CallOrigin, target: RoutedTarget, key: string) {
  const selector = async () => {
    if (typeof target !== "string") return { targetModuleId: target.moduleId, tool: target.tool };
    const { module, tool } = splitTarget(target);
    const resolved = await resolveTarget(db, origin.workspaceId, target);
    return { targetIdentity: resolved instanceof CallError ? module : resolved.module.id, tool };
  };
  const previous = await db.moduleInvocation.findFirst({ where: {
    workspaceId: origin.workspaceId, caller: callerKey(origin.caller), key, ...await selector(),
  } });
  if (previous && origin.caller.kind === "module") await requireRuntimeMember(db, origin.workspaceId, origin.caller, true);
  return previous;
}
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
