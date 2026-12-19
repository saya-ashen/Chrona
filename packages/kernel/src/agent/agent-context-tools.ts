import { z } from "zod";
import { confirmationTimeoutSecondsSchema, type AgentRunTool } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import type { Prisma } from "@chrona/db";
import { callSync, CallError, type Caller, type CallOrigin } from "../modules/module-calls";
import { runToolEntries, catalogEntry } from "../modules/module-tools";
import { acceptsCallKey, admitted, discoveryAdmission } from "../modules/module-call-admission";
import { assertApprovedAgentPrincipal, type ModulePrincipal } from "./agent-context-state";
import { runExpired } from "../execution/run-finish";

import { withAgentContextEntry } from "./agent-context-entry";
import { moduleCallbackContractHash, moduleToolContract } from "../modules/module-tool-contract";
import { validArgs } from "../modules/module-call-output";
import { assertExpectedTarget, resolveTarget } from "../modules/module-call-target";
import { confirmContextTool, type ToolConfirmation } from "./agent-tool-confirmation";

type ContextToolEntry = Awaited<ReturnType<typeof runToolEntries>>[number];

function matchesToolBinding(entry: ContextToolEntry, target: Exclude<AgentRunTool, string>) {
  return (target.expectedHash === undefined || target.expectedHash === entry.module.activeHash) &&
    (target.expectedContractHash === undefined || target.expectedContractHash === moduleCallbackContractHash(entry.tool));
}

function selectionPolicy(entry: ContextToolEntry, target: AgentRunTool) {
  if (typeof target !== "string" && !matchesToolBinding(entry, target)) {
    throw new CallError("conflict", "Selected Agent tool version or contract changed");
  }
  const { expectedHash, confirmation: requested } = typeof target === "string" ? {} : target;
  if (entry.tool.policy !== "ask") return { expectedHash, confirmation: requested || undefined };
  const previewFields = Object.keys(moduleToolContract(entry.tool).input.properties ?? {})
    .filter(field => field.length > 0 && field.length <= 100).slice(0, 16);
  return { expectedHash, confirmation: { previewFields } };
}

/** Bind explicitly requested tools under the originating module's authority, including tools hidden from user discovery. */
type ToolLookup = { db: Prisma.TransactionClient };
export async function selectContextTools(ports: ToolLookup, principal: ModulePrincipal, targets: AgentRunTool[]) {
  const module = await ports.db.module.findUniqueOrThrow({ where: { id: principal.caller.moduleId }, select: { name: true } });
  const caller = { ...principal.caller, module: module.name } satisfies Caller;
  const entries = await runToolEntries(ports, principal.workspaceId);
  const canCall = await discoveryAdmission(ports.db, caller, principal.workspaceId);
  const selectedByName = new Map<string, (typeof entries)[number] & { confirmation?: ToolConfirmation; expectedHash?: string }>();
  for (const target of targets) {
    const entry = entries.find(entry => typeof target === "string" ? `${entry.module.name}.${entry.tool.name}` === target : entry.module.id === target.moduleId && entry.tool.name === target.tool);
    if (!entry) {
      const label = typeof target === "string" ? target : `${target.moduleId}.${target.tool}`;
      throw new CallError("not_found", `Agent tool ${label} not found`);
    }
    if (entry.tool.agentCallable === false || !canCall(entry.tool, { ...entry.module, provides: entry.manifest.provides })) {
      throw new CallError("forbidden", `Agent caller cannot use ${entry.module.name}.${entry.tool.name}`);
    }
    const direct = typeof target !== "string" && target.direct === true;
    const prior = selectedByName.get(entry.name);
    if (!prior || (direct && prior.module.id === entry.module.id && prior.tool.name === entry.tool.name)) {
      selectedByName.set(entry.name, { ...entry, direct, ...selectionPolicy(entry, target) });
    }
  }
  const selected = [...selectedByName.values()];
  return { caller, entries: selected, catalog: selected.map(catalogEntry), runId: undefined as string | undefined, workspaceId: principal.workspaceId };
}
export async function contextRunTools(ports: ToolLookup, run: { id: string; sessionId: string | null; workspaceId: string }, name?: string) {
  if (!run.sessionId) return null;
  const context = await ports.db.agentContext.findFirst({ where: { id: run.sessionId, workspaceId: run.workspaceId } });
  if (!context) return null;
  const tools = await ports.db.agentRunAdmission.findUnique({ where: { runId: run.id } });
  if (!tools) return null;
  const { hash, moduleId } = tools;
  if (moduleId !== context.moduleId) throw new CallError("forbidden", "Agent Run owner does not match its context");
  const principal: ModulePrincipal = { workspaceId: run.workspaceId, ownerId: context.ownerId, caller: { kind: "module", moduleId, hash } };
  await assertApprovedAgentPrincipal(ports.db, principal, false);
  const { targets } = z.object({ targets: z.array(z.object({ target: z.string(), moduleId: z.string(),
    direct: z.boolean().optional(), contractHash: z.string().optional(), activeHash: z.string().nullable().optional(), expectedHash: z.string().optional(),
    launchHash: z.string().optional(),
    confirmation: z.object({ previewFields: z.array(z.string()), allowForContext: z.literal(true).optional(),
      timeoutSeconds: confirmationTimeoutSecondsSchema.optional() }).optional(),
  }).strict()) }).parse(tools);
  const selected = await selectContextTools(ports, principal, targets
    .filter(item => !name || `m_${item.target.replaceAll("-", "_").replace(".", "_")}` === name)
    .map(item => item.direct || item.confirmation || item.expectedHash ? { moduleId: item.moduleId, tool: item.target.split(".")[1]!,
      direct: item.direct, confirmation: item.confirmation ?? (item.expectedHash ? false : undefined) } : item.target));
  const entries = selected.entries.filter(entry => {
    const bound = targets.find(item => item.target === `${entry.module.name}.${entry.tool.name}`)!;
    const confirmationChanged = bound.confirmation && (entry.module.activeHash !== bound.activeHash ||
      moduleCallbackContractHash(entry.tool) !== bound.contractHash);
    const newlyProtected = !bound.confirmation && entry.tool.policy === "ask";
    if (entry.module.id !== bound.moduleId || confirmationChanged || newlyProtected || (bound.expectedHash && bound.expectedHash !== entry.module.activeHash)) {
      if (name) throw new CallError("conflict", "Admitted Run tool identity changed");
      return false;
    }
    entry.expectedHash = bound.expectedHash;
    if (bound.confirmation && entry.confirmation) entry.confirmation.timeoutSeconds = bound.confirmation.timeoutSeconds;
    return true;
  });
  return { ...selected, targets, entries, catalog: entries.map(catalogEntry), runId: run.id };
}
export type RunToolDelegate = { caller: Extract<Caller, { kind: "module" }>; hash: string; active(): boolean };

function sameContextCaller(left: Extract<Caller, { kind: "module" }>, right: Extract<Caller, { kind: "module" }>) {
  return left.moduleId === right.moduleId && left.hash === right.hash && left.module === right.module;
}
export async function callContextTool(ports: StewardPorts, context: NonNullable<Awaited<ReturnType<typeof contextRunTools>>>, name: string,
  raw: unknown, { deadline, key, delegate }: { deadline: number; key?: string; delegate?: RunToolDelegate }) {
  async function liveRun() {
    const run = context.runId && context.workspaceId ? await ports.db.run.findFirst({ where: { id: context.runId,
      workspaceId: context.workspaceId, status: "running" }, include: { session: { select: { toolAllowances: true } } } }) : null;
    if (!run || runExpired(run, ports.now()) || run.cancelRequestedAt) throw new CallError("forbidden", "Agent run is no longer active");
    if (delegate && !delegate.active()) throw new CallError("forbidden", "Agent tool delegation is no longer active");
    return run;
  }
  const run = await liveRun();
  const current = await contextRunTools(ports, run, name);
  if (!current || !sameContextCaller(current.caller, context.caller)) throw new CallError("forbidden", "Agent context caller changed");
  const entry = current.entries.find(entry => entry.name === name);
  if (!entry) throw new CallError("forbidden", "Tool is outside the module's Agent run selection");
  if (delegate && entry.module.activeHash !== delegate.hash) throw new CallError("conflict",
    "Admitted Run tool version changed. Start a new Run to use the current tool version. " +
    "For example, send a new message in the same conversation after this Run ends. Retrying this Run keeps its original tool binding.");
  const workspaceId = current.workspaceId;
  async function checkDelegate() {
    if (delegate) await assertApprovedAgentPrincipal(ports.db, { workspaceId, ownerId: "owner", caller: delegate.caller }, false);
  }
  const origin: CallOrigin = { workspaceId: current.workspaceId, caller: current.caller, chain: [], path: [],
    deadline: run.deadlineAt ? Math.min(deadline, run.deadlineAt.getTime()) : deadline, run: { executionRunId: run.id },
    beforeDelivery: async () => {
      await checkDelegate();
      await liveRun();
      if (deadline <= ports.now().getTime()) throw new CallError("unavailable", "Tool call deadline ended");
    } };
  if (delegate) origin.delegate = delegate.caller;
  const target = `${entry.module.name}.${entry.tool.name}`;
  // Pin this invocation to the version that passed the Agent tool policy.
  const expectedTarget = { moduleId: entry.module.id, hash: entry.module.activeHash! };
  const deliver = (checkAllowance?: () => Promise<void>) => {
    const delivery = checkAllowance ? { ...origin, beforeDelivery: async () => {
      await checkDelegate();
      await checkAllowance();
      if (origin.deadline! <= ports.now().getTime()) throw new CallError("unavailable", "Tool call deadline ended");
    } } : origin;
    return withAgentContextEntry(ports, delivery, async () => {
      const result = await callSync(ports, delivery, target, raw, { key: acceptsCallKey(target) ? key : undefined, expectedTarget,
        timeoutMs: Math.max(1, (origin.deadline ?? deadline) - ports.now().getTime()) });
      return { result: result.output };
    });
  };
  if (!entry.confirmation) return deliver();
  if (!key) throw new CallError("invalid", "Confirmed tools require a call key");
  const contractHash = moduleCallbackContractHash(entry.tool);
  const candidateSubmission = target === "author.submit";
  return confirmContextTool(ports, { runId: run.id, contextId: run.sessionId!, key, deadline: origin.deadline!, target,
    targetId: entry.module.id, targetHash: entry.module.activeHash!, contractHash,
    confirmation: entry.confirmation, candidateSubmission, privateInput: entry.tool.retainInput === false || target === "secrets.set",
    args: validArgs(entry.tool, raw), async checkRun(scope) {
      const resolved = await resolveTarget(ports.db, origin.workspaceId, target);
      assertExpectedTarget(resolved, expectedTarget);
      if (resolved instanceof CallError || resolved.tool.agentCallable === false ||
        moduleCallbackContractHash(resolved.tool as typeof entry.tool) !== contractHash ||
        !await admitted(ports.db, origin.caller, resolved.tool, origin.workspaceId, resolved.module)) {
        throw new CallError("conflict", "Confirmed tool contract or admission changed");
      }
      const { session } = await liveRun();
      return !!scope && Array.isArray(session?.toolAllowances) && session.toolAllowances.includes(scope);
    }, deliver });
}
