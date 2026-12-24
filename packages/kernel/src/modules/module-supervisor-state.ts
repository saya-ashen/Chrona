import type { Prisma } from "@chrona/db";
import { moduleRuntimeParams, resolveSettings, RUN_LIMITS } from "@chrona/contracts/steward";
import { moduleModelSettings } from "../settings";
import { CallError } from "./module-call-error";
import type { ModuleCall, moduleCallReplySchema, ModuleEvent, ModuleManifest, moduleEventReplySchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { ModuleEventTimeout, type createModuleChannel } from "./module-channel";
import type { moduleHttpReady } from "./module-http-ready";
import { diagnosticText, recordModuleRecovery, type ModuleFailureEvidence } from "./module-diagnostics";

// Services wrap ports to add callbacks; process ownership belongs to the runtime's DB/data pair.
export const moduleSupervisors = new WeakMap<StewardPorts["db"], Map<string, { hasProcessUsing(hash: string): boolean }>>();
export function processUsesModule(ports: StewardPorts, hash: string) {
  return moduleSupervisors.get(ports.db)?.get(ports.dataDir)?.hasProcessUsing(hash) ?? false;
}

export type Reply = ReturnType<typeof moduleEventReplySchema.parse>;
/** `chain`/`path`: the routed call path of the event being handled (see module-calls). */
export type CallScope = { workspaceId: string; moduleId: string; hash: string; receiverActivationId?: string; manifest: ModuleManifest;
  waitingModuleRunId?: string;
  moduleRunId?: string; eventKey?: string; chain?: string[]; path?: string[]; deadline?: number; beforeDelivery?: () => Promise<void> };
/** Where a failed delivery stopped: never reached the module, the module answered with an error, or lost after sending. */
export type DeliveryStage = "unavailable" | "handler" | "lost";
export function staged(error: unknown, stage: DeliveryStage) {
  const base: Error & { stage?: DeliveryStage } = error instanceof Error ? error : new Error(String(error));
  return Object.assign(base, { stage: base.stage ?? stage });
}
export function isHandlerRejection(error: unknown, event: ModuleEvent) {
  const rejection = error as { stage?: DeliveryStage; code?: string };
  if (rejection.stage !== "handler") return false;
  return event.trigger.kind === "register" || !!rejection.code && !["internal", "failed", "unknown"].includes(rejection.code);
}
export type Process = ReturnType<NonNullable<NonNullable<StewardPorts["sandbox"]>["startModule"]>>;
export type Timers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
export type Options = { timers?: Timers; idleMs?: number; backoffMs?: number };
export type DeliveryOptions = { private?: boolean; retainHistory?: boolean;
  chain?: string[]; path?: string[]; timeoutMs?: number; deadline?: number;
  activationId?: string | null; beforeDelivery?: () => Promise<void>; dispatch?: (send: () => void) => Promise<void>;
  validateResult?: (result: unknown) => string | null; callerRunId?: string };
function withRunDeadline(event: ModuleEvent, deadline: number): ModuleEvent {
  const { trigger } = event;
  if (trigger.kind !== "tool" || !trigger.call?.executionRunId) return event;
  return { ...event, trigger: { ...trigger, call: { ...trigger.call, deadlineAt: new Date(deadline).toISOString() } } };
}
function unsent(error: unknown) { return Object.assign(staged(error, "unavailable"), { deliveryRejected: true }); }
function notSentTimeout(error: unknown) { return error instanceof ModuleEventTimeout && (error as { written?: boolean }).written === false; }
function fencedDispatch(ports: StewardPorts, deadline: number | undefined, beforeDelivery: DeliveryOptions["beforeDelivery"],
  dispatch: DeliveryOptions["dispatch"]) {
  if (deadline === undefined) return dispatch;
  return async (send: () => void) => {
    try { await beforeDelivery?.(); }
    catch (error) { throw unsent(error); }
    if (deadline <= ports.now().getTime()) throw unsent(new ModuleEventTimeout());
    const boundedSend = () => {
      if (deadline <= ports.now().getTime()) throw unsent(new ModuleEventTimeout());
      send();
    };
    if (dispatch) await dispatch(boundedSend);
    else boundedSend();
  };
}
export async function sendModuleEvent(ports: StewardPorts, instance: Instance, event: ModuleEvent, timeoutMs: number,
  { deadline, beforeDelivery, dispatch, scope }: Pick<DeliveryOptions, "deadline" | "beforeDelivery" | "dispatch"> & { scope?: CallScope }) {
  const remaining = deadline === undefined ? timeoutMs : Math.min(timeoutMs, deadline - ports.now().getTime());
  if (remaining <= 0) throw unsent(new ModuleEventTimeout());
  const fenced = fencedDispatch(ports, deadline, beforeDelivery, dispatch);
  let reply: Reply;
  if (scope) scope = { ...scope, beforeDelivery, deadline: deadline === undefined ? undefined : ports.now().getTime() + remaining };
  if (deadline !== undefined) event = withRunDeadline(event, scope?.deadline ?? deadline);
  try { reply = await instance.channel!.send(event, remaining, fenced, scope); }
  catch (error) {
    if (notSentTimeout(error)) throw unsent(error);
    throw staged(error, (error as { written?: boolean }).written === false ? "unavailable" : "lost");
  }
  if ("error" in reply) throw staged(Object.assign(new Error(reply.error), { code: reply.errorCode, reason: reply.errorReason }), "handler");
  return reply;
}
export type WaitNode = { waits: Set<WaitNode> };
export type Delivery = WaitNode & { promise: Promise<Reply>; runId?: string };
const waitReferences = new WeakMap<WaitNode, Map<WaitNode, number>>();
function retainWait(from: WaitNode, to: WaitNode) {
  const references = waitReferences.get(from) ?? new Map<Delivery, number>();
  references.set(to, (references.get(to) ?? 0) + 1);
  waitReferences.set(from, references);
  from.waits.add(to);
}
function releaseWait(from: WaitNode, to: WaitNode) {
  const references = waitReferences.get(from), count = references?.get(to) ?? 0;
  if (count <= 1) { references?.delete(to); from.waits.delete(to); }
  else references!.set(to, count - 1);
}
export type Instance = {
  moduleId: string; hash: string; activationId: string | null; manifest: ModuleManifest; scope: CallScope; observedPublication?: string;
  independentCalls: Set<WaitNode>;
  barrier?: Delivery; deliveries: Map<Promise<Reply>, Delivery>; start?: Promise<void>; httpReady?: ReturnType<typeof moduleHttpReady>;
  process?: Process; channel?: Awaited<ReturnType<typeof createModuleChannel>>;
  idle?: ReturnType<typeof setTimeout>; retiring: boolean; closing: boolean; busy: boolean; activeEvents: number; connected?: boolean;
  exit?: { code: number | null; signal: string | null };
  failureEvidence?: ModuleFailureEvidence; failureRunId?: string;
  privateTransport?: boolean;
  stopUnknown?: Error; closePromise?: Promise<void>; retirement?: Promise<void>;
};
/** Lifecycle events drain prior calls; later tools wait for that lifecycle barrier. */
export function trackDelivery(instance: Instance, event: ModuleEvent, runs: Map<string, WaitNode>,
  callerRunId: string | undefined, work: (delivery: Delivery) => Promise<Reply>): Promise<Reply> {
  const prior = event.trigger.kind === "tool" ? (instance.barrier ? [instance.barrier] : []) : [...instance.deliveries.values()];
  const parent = callerRunId ? runs.get(callerRunId) : undefined;
  if (parent && prior.some(delivery => waitsFor(delivery, parent))) {
    throw staged(new CallError("cycle", "Call would wait on its own lifecycle barrier"), "unavailable");
  }
  const delivery: Delivery = { promise: undefined!, waits: new Set() };
  for (const item of prior) retainWait(delivery, item);
  const result = Promise.allSettled(prior.map(item => item.promise)).then(() => {
    for (const item of prior) releaseWait(delivery, item);
    if (instance.closing) throw staged(new Error("Module is closing"), "unavailable");
    return work(delivery);
  });
  delivery.promise = result;
  if (parent) retainWait(parent, delivery);
  instance.deliveries.set(result, delivery);
  if (event.trigger.kind !== "tool") instance.barrier = delivery;
  return result.finally(() => {
    instance.deliveries.delete(result);
    if (parent) releaseWait(parent, delivery);
    if (delivery.runId) runs.delete(delivery.runId);
    if (instance.barrier === delivery) delete instance.barrier;
  });
}
function waitsFor(from: WaitNode, target: WaitNode, seen = new Set<WaitNode>()): boolean {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return [...from.waits].some(next => waitsFor(next, target, seen));
}
export function deliveryWaitsFor(from: Delivery, target: Delivery) { return waitsFor(from, target); }
export function linkRetirementWait(parent: WaitNode | undefined, retiring: WaitNode[]) {
  if (!parent) return () => {};
  if (retiring.some(delivery => waitsFor(delivery, parent))) {
    throw staged(new CallError("cycle", "Call would wait on a retiring module event that is waiting on this caller"), "unavailable");
  }
  for (const delivery of retiring) retainWait(parent, delivery);
  return () => { for (const delivery of retiring) releaseWait(parent, delivery); };
}
export function triggerKey({ trigger }: ModuleEvent) {
  switch (trigger.kind) {
    case "tool": return `tool:${trigger.id}`;
    case "call_result": return `call_result:${trigger.callId}`;
    case "timer": return trigger.eventId;
    default: return trigger.id;
  }
}
export const keyOf = (moduleId: string, hash: string, activationId: string | null) => `${moduleId}:${hash}:${activationId ?? "untracked"}`;
function failurePhase(event: ModuleEvent | undefined, connected: boolean | undefined) { return event ? "event" : connected ? "process" : "start"; }
function processEvidence(instance: Partial<Pick<Instance, "process" | "exit" | "privateTransport">>) {
  const process = instance.process, exit = instance.exit;
  return { pid: process?.pid ?? null, exitCode: exit?.code ?? null, signal: exit?.signal ?? null,
    stderr: instance.privateTransport ? "[private process output omitted]" : diagnosticText(process?.stderr() ?? "", 4000, true) };
}
export function evidence(instance: Partial<Pick<Instance, "connected" | "process" | "exit" | "privateTransport">>, error: string,
  runId?: string, event?: ModuleEvent): ModuleFailureEvidence {
  return { phase: failurePhase(event, instance.connected), reason: instance.privateTransport ? "Private operation failed" : diagnosticText(error, 1000),
    runId: runId ?? null, triggerId: event ? triggerKey(event) : "process", delivery: null, ...processEvidence(instance) };
}

export function failureDetail(instance: Instance, input: { error: string; runId?: string; event?: ModuleEvent; delivery?: DeliveryStage; triggerId: string }) {
  const { error, runId, event, delivery, triggerId } = input;
  const observed = instance.privateTransport ? evidence(instance, error, runId, event) : instance.failureEvidence ?? evidence(instance, error, runId, event);
  return { ...observed, reason: instance.privateTransport ? "Private operation failed" : diagnosticText(error, 1000), runId: runId ?? null,
    triggerId, delivery: delivery ?? null };
}
export function deliveryFailure(error: unknown, privateTransport?: boolean) {
  if (!privateTransport) return error;
  const failure = error as { code?: string; stage?: DeliveryStage };
  return Object.assign(new Error("Private operation failed"), { code: failure.code, stage: failure.stage });
}
export function handlerFailureData(error: unknown, event: ModuleEvent, privateTransport?: boolean) {
  const failure = error as { deliveryRejected?: boolean };
  const reason = error instanceof Error ? error.message : String(error);
  return { exitCode: 1, error: privateTransport ? "Private operation failed" : diagnosticText(reason, 1000),
    ...(event.trigger.kind === "timer" && failure.deliveryRejected ? { output: { delivery: "not_sent" } } : {}) };
}

/** A retired or closing owner cannot serve a new delivery. */
export function availableInstance(instance: Instance | undefined) {
  return instance?.retiring || instance?.closing ? undefined : instance;
}

export function activationChanged(instance: Instance, hash: string, activationId: string | null) {
  return hash !== instance.hash || activationId !== instance.activationId;
}

export function restartDelay(backoffMs: number, persistedFailures: number, localFailures: number) {
  return Math.min(60_000, backoffMs * 2 ** Math.max(0, Math.max(persistedFailures, localFailures) - 1));
}

/** Observed process state after the supervisor's ownership/backoff checks. */
export function instanceStatus(instance: Instance | undefined, hash: string | null, keepAlive: boolean) {
  if (instance && instance.hash === hash && !instance.closing) return {
    state: instance.connected ? "running" as const : "starting" as const, pid: instance.process?.pid ?? null };
  return { state: keepAlive ? "unavailable" as const : "idle" as const, pid: null };
}

type ModuleEffects = {
  handleModuleCall(ports: StewardPorts, scope: CallScope, call: ModuleCall): Promise<ReturnType<typeof moduleCallReplySchema.parse>>;
  pauseFailedModule(ports: StewardPorts, execution: { workspaceId: string; moduleId: string; hash: string; activationId: string | null;
    triggerId: string; firedAt: Date }, runId: string): Promise<void>;
};
// module-effects routes a module's calls through module-calls, which delivers through this supervisor: it registers here instead of being imported.
let effects: ModuleEffects | undefined;
export function registerModuleEffects(value: ModuleEffects) { effects = value; }
export function moduleEffects() {
  if (!effects) throw new Error("Module effects are not registered: import ./module-effects");
  return effects;
}

/** Kernel ceilings bound requested event timeouts. */
export async function eventLimits(ports: StewardPorts, manifest: ModuleManifest, workspaceId: string, requested?: number) {
  const rows = await ports.db.$queryRaw<{ id: string; settings: string }[]>`
    SELECT p.id, json_set(coalesce(p.details->'$.applied.manifest.kernel', g.manifest->'kernel'), '$.moduleSettings',
      coalesce(p.details->'$.applied.manifest.settings', g.manifest->'settings')) AS settings
      FROM Workspace w JOIN Publication p ON p.workspaceId=w.id AND p.id=w.publicationId
      JOIN Generation g ON g.workspaceId=w.id AND g.id=p.generationId WHERE w.id=${workspaceId}`;
  const selected = rows.at(0);
  if (!selected) throw new Error("No current generation");
  const settings: unknown = JSON.parse(selected.settings);
  const ceiling = manifest.model ? moduleModelSettings(settings)?.eventTimeoutMs ?? RUN_LIMITS.jobTimeoutMs : RUN_LIMITS.jobTimeoutMs;
  return { timeoutMs: Math.min(requested ?? ceiling, ceiling), params: eventParameters(manifest, settings), publicationId: selected.id };
}
function eventParameters(manifest: ModuleManifest, settings: unknown) {
  const saved = (settings as { moduleSettings?: Record<string, Record<string, unknown>> } | undefined)?.moduleSettings;
  const params = moduleRuntimeParams(manifest);
  if (manifest.settingsSchema) Object.assign(params, resolveSettings(manifest.settingsSchema, saved?.[manifest.name] ?? {}));
  return params;
}

export async function validateTrigger(ports: StewardPorts, instance: Instance, event: ModuleEvent) {
  const { trigger } = event, { manifest, moduleId } = instance;
  switch (trigger.kind) {
    case "timer":
      if (!await ports.db.moduleInvocation.findFirst({ where: { id: trigger.eventId, workspaceId: instance.scope.workspaceId,
        targetModuleId: moduleId, targetHash: instance.hash, mode: "timer",
        status: "running" } })) throw staged(new Error("Timer event lacks its exact delivery claim"), "unavailable");
      return;
    case "tool":
      if (!manifest.tools.some(tool => tool.name === trigger.id)) throw staged(new Error("Module trigger missing"), "unavailable");
      return;
    case "register":
      if (!manifest.register) throw staged(new Error("Module has no register handler"), "unavailable");
      return;
    case "activated":
      if (!manifest.activated) throw staged(new Error("Module has no activated handler"), "unavailable");
      return;
    case "call_result": return;
    default: throw staged(new Error("Unsupported module event kind"), "unavailable");
  }
}

/** Only evidence belonging to the selected publication can promote it. */
export async function promoteStable(tx: Prisma.TransactionClient, workspaceId: string) {
  await tx.$executeRaw`UPDATE Workspace AS w SET stableGenerationId=p.generationId
    FROM Publication p JOIN Generation g ON g.workspaceId=p.workspaceId AND g.id=p.generationId
    WHERE w.id=${workspaceId} AND w.id=p.workspaceId AND w.publicationId=p.id
      AND w.stableGenerationId IS NOT p.generationId
      AND EXISTS (SELECT 1 FROM json_each(coalesce(p.details->'$.applied.manifest',g.manifest), '$.selected') s WHERE s.value->>'enabled')
      AND NOT EXISTS (
        SELECT 1 FROM json_each(coalesce(p.details->'$.applied.manifest',g.manifest), '$.selected') s
        LEFT JOIN Module m ON m.workspaceId=p.workspaceId AND m.name=s.value->>'name'
        LEFT JOIN ModuleActivation a ON a.activationId=(SELECT activationId FROM ModuleActivation
          WHERE moduleId=m.id AND candidateHash=m.activeHash ORDER BY createdAt DESC, activationId DESC LIMIT 1)
        WHERE s.value->>'enabled' AND (m.status IS NOT 'active' OR m.runtimeHold IS NOT NULL OR m.dataSchema IS NOT (s.value->>'schema')
          OR NOT EXISTS (SELECT 1 FROM ModuleVersion v WHERE v.moduleId=m.id AND v.hash=m.activeHash AND v.status='approved') OR m.activeHash IS NOT (s.value->>'hash')
          OR json_extract(p.observed, '$.' || m.name) IS NOT m.activeHash OR a.status='failed'
          OR ((s.value->>'registration') AND json_extract(a.checks, '$.registration.state') IS NOT 'ready'))
      )`;
}

async function observePublication(ports: StewardPorts, instance: Instance, event: ModuleEvent, id: string) {
  if (instance.observedPublication === id || event.trigger.kind !== "tool" ||
    (instance.manifest.name === "web" && event.trigger.id === "page-set")) return;
  await ports.db.$transaction(async tx => {
    const changed = await tx.$executeRaw`UPDATE Publication SET observed=json_set(observed, ${"$." + instance.manifest.name}, ${instance.hash})
      WHERE id=${id} AND id=(SELECT publicationId FROM Workspace WHERE id=${instance.scope.workspaceId})
        AND EXISTS (SELECT 1 FROM Module WHERE id=${instance.moduleId} AND activeHash=${instance.hash} AND status='active'
          AND runtimeHold IS NULL AND activationId=${instance.scope.receiverActivationId})
        AND (SELECT activationId FROM ModuleActivation WHERE moduleId=${instance.moduleId} AND candidateHash=${instance.hash}
          ORDER BY createdAt DESC, activationId DESC LIMIT 1) IS ${instance.activationId}`;
    if (changed) await promoteStable(tx, instance.scope.workspaceId);
  });
  instance.observedPublication = id;
}
export async function recordEventResult(ports: StewardPorts, input: { instance: Instance; event: ModuleEvent; workspaceId: string; runId: string; reply: Reply;
  publicationId?: string | null; private?: boolean; retainHistory?: boolean; validateResult?: DeliveryOptions["validateResult"] }) {
  const { instance, event, workspaceId, runId, reply, validateResult } = input;
  if ("error" in reply) throw staged(Object.assign(new Error(reply.error), { code: reply.errorCode, reason: reply.errorReason }), "handler");
  const outputError = validateResult?.(reply.result.result ?? null) ?? null;
  if (outputError) {
    if (input.retainHistory !== false) await ports.db.moduleRun.update({ where: { id: runId }, data: { exitCode: 1,
      error: input.private ? "Private operation returned an invalid result" : outputError.slice(0, 1000) } });
    return false;
  }
  if (input.retainHistory !== false) await ports.db.moduleRun.update({ where: { id: runId }, data: { exitCode: 0 } });
  if (input.publicationId) await observePublication(ports, instance, event, input.publicationId).catch(() =>
    console.error(JSON.stringify({ component: "module-supervisor", event: "publication_observation_failed", moduleId: instance.moduleId })));
  await recordModuleRecovery(ports, { workspaceId, moduleId: instance.moduleId, hash: instance.hash,
    activationId: instance.activationId, triggerId: triggerKey(event), runId }).catch(error => console.error(JSON.stringify({
    component: "module-supervisor", event: "recovery_diagnostic.persist_failed", moduleId: instance.moduleId, hash: instance.hash,
    error: diagnosticText(String(error), 300) })));
  return true;
}

export const isClosing = (instance: Instance) => instance.closing;
