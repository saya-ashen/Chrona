import { join } from "node:path";
import { agentInspectOutput, agentTranscriptPageSchema, providerTranscriptCursor, clipSubagentProjection, kernelAgentInputs, providerNativeOutput, runtimeTranscriptSchema } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import { publicSystemTools } from "./tool-contract-declarations";
import type { SystemModule } from "../modules/module-system-types";
import { CallError } from "../modules/module-call-error";
import { json } from "./shared";
import { assertApprovedAgentPrincipal } from "../agent/agent-context-admission";
import { admitContextPrimitive, ownedRun, view, type ModulePrincipal } from "../agent/agent-context";
import { assertAgentInterruptPrincipal } from "../agent/agent-context-admission";
import { continuationContext, readableRun } from "../agent/agent-context-state";
import { contextInteractions } from "../agent/agent-context-read";
import { recoverAgentRun } from "../agent/agent-run-recovery";
import { callProviderEndpoint, listAgentProviders, pruneAgentProviders, registerAgentProvider, runProviderBinding, providerSnapshot } from "../agent/agent-provider";
import { maskProviderPayload } from "../agent/agent-provider-redaction";
import { diagnosticText } from "../modules/module-diagnostics";
import { watchRunEvents } from "../execution/run-event-wake";
import { liveRuns } from "../execution/runs";
import { finishRunFromProviderStatus } from "../agent/agent-provider-finalization";
import type { StewardPorts } from "../ports";
import { z } from "zod";
import { replaceSkills } from "../agent/skills";

const providerTranscriptPage = agentTranscriptPageSchema.extend({
  nextCursor: providerTranscriptCursor.nullable(), gaps: z.array(z.object({ reason: z.string().max(100) })).max(100),
});

function cursorSequence(cursor: string | undefined, runId: string, kind: string) {
  if (cursor === undefined) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { runId: string; kind: string; sequence: number };
    if (value.runId !== runId || value.kind !== kind || !Number.isSafeInteger(value.sequence) || value.sequence < 0) throw new Error();
    return value.sequence;
  } catch { throw new CallError("invalid", "Read cursor belongs to another Run or view"); }
}
type AgentReadInput = ReturnType<typeof kernelAgentInputs.read.parse>;
type Transcript = ReturnType<typeof runtimeTranscriptSchema.parse>;

function maskTranscript(items: Transcript, maxBytes: number) {
  // Redaction markers can make a field longer than its original display limit.
  // Clip the already validated projections after masking, before re-validating the response.
  const masked = maskProviderPayload(items, [], maxBytes) as Transcript;
  for (const item of masked) {
    if ((item.kind === "tool" || item.kind === "result") && item.subagent) item.subagent = clipSubagentProjection(item.subagent);
    if (item.kind === "tool" && item.output) item.output = item.output.slice(0, 24_000);
  }
  return runtimeTranscriptSchema.parse(masked);
}

async function readTranscriptPage(ports: StewardPorts, principal: ModulePrincipal, args: Extract<AgentReadInput, { transcriptPage: unknown }>) {
  await assertApprovedAgentPrincipal(ports.db, principal);
  const run = await readableRun(ports.db, principal, args.runId);
  const { cursor, limit } = args.transcriptPage;
  const prefix = `${run.id}:`;
  if (cursor && (!cursor.startsWith(prefix) || !providerTranscriptCursor.safeParse(cursor.slice(prefix.length)).success)) {
    throw new CallError("invalid", "Transcript cursor belongs to another Run or view");
  }
  const binding = await runProviderBinding(ports, principal.workspaceId, run.id);
  const raw = await callProviderEndpoint(ports, principal.workspaceId, binding, "transcript", {
    sessionDir: join(ports.dataDir, "sessions", run.sessionId!, ".chrona", "sessions"),
    page: true, limit, ...(cursor ? { cursor: cursor.slice(prefix.length) } : {}),
  });
  const page = providerTranscriptPage.parse(raw);
  const gaps = page.gaps.map(gap => gap.reason);
  const items = page.items.filter(item => !("partial" in item && item.partial)).map(item => {
    if (item.kind !== "tool") return item;
    const { output: _liveOutput, ...call } = item;
    try { return { ...call, args: JSON.stringify(maskProviderPayload(JSON.parse(item.args), [], 512 * 1024)) }; }
    catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof CallError && error.code === "invalid")) throw error;
      console.error(JSON.stringify({ component: "agent", event: "transcript.args_invalid", runId: run.id, error: error.name }));
      if (gaps.length < 100) gaps.push("unreadable_tool_arguments");
      return { ...call, args: "[unavailable]" };
    }
  });
  return { transcriptPage: agentTranscriptPageSchema.parse({
    items: maskTranscript(items, 512 * 1024), nextCursor: page.nextCursor && `${prefix}${page.nextCursor}`,
    gaps,
  }) };
}

async function read(ports: StewardPorts, principal: ModulePrincipal, args: Exclude<AgentReadInput, { transcriptPage: unknown } | { contextId: string }>) {
  await assertApprovedAgentPrincipal(ports.db, principal);
  const after = cursorSequence(args.cursor, args.runId, args.view), until = Date.now() + args.waitMs;
  const kind = args.view === "native" ? "raw" : { notIn: args.view === "events" ? ["raw"] : ["raw", "output"] };
  const lookup = args.view === "native" || args.live ? ownedRun : readableRun;
  let run, rows;
  for (;;) {
    const watch = watchRunEvents(args.runId, Math.max(0, until - Date.now()));
    try {
      run = await lookup(ports.db, principal, args.runId);
      if (after > run.eventSequence) throw new CallError("invalid", "Read cursor is ahead of this Run");
      rows = await ports.db.runEvent.findMany({ where: { runId: run.id, sequence: { gt: after },
        kind }, orderBy: { sequence: "asc" }, take: args.limit });
      if (rows.length || !view(run).active || Date.now() >= until || !await watch.changed) break;
      // Interaction changes can wake an event read without advancing the output cursor.
      if (args.view !== "native") {
        run = await lookup(ports.db, principal, args.runId);
        rows = await ports.db.runEvent.findMany({ where: { runId: run.id, sequence: { gt: after }, kind },
          orderBy: { sequence: "asc" }, take: args.limit });
        break;
      }
    } finally { watch.close(); }
  }
  if (args.waitMs > 0) await assertApprovedAgentPrincipal(ports.db, principal);
  let transcript;
  let transcriptState: { status: "available" | "pending" | "unavailable"; reason?: string } = { status: "unavailable", reason: "Provider does not expose normalized transcripts" };
  if (args.view === "native" && !rows.length && after === 0 && !view(run).active) throw new CallError("unavailable", "Provider retained no native output for this Run");
  if (args.view === "normalized") {
    try {
      const binding = await runProviderBinding(ports, principal.workspaceId, run.id), declaration = providerSnapshot(binding.declaration);
      if (declaration.endpoints.transcript) {
        const live = args.live && declaration.capabilities.liveTranscript && view(run).active;
        const raw = await callProviderEndpoint(ports, principal.workspaceId, binding, "transcript", { sessionDir: join(ports.dataDir, "sessions", run.sessionId!, ".chrona", "sessions"), limit: args.limit, ...(live ? { runId: run.id } : {}) });
        // A normalized conversation is a collection of messages, not a native RPC reply.
        // Keep its complete bounded transcript below the 32 MiB module transport envelope.
        const records = runtimeTranscriptSchema.parse(raw).filter(item => !("partial" in item && item.partial) || (live && item.id === run.id));
        transcript = maskTranscript(records.map(item => {
          if (live || item.kind !== "tool" || item.output === undefined) return item;
          const { output: _liveOutput, ...call } = item;
          return call;
        }), 16 * 1024 * 1024);
        transcriptState = { status: "available" };
      }
    } catch (error) {
      // Retained Run records remain readable while optional live transcript delivery is unavailable.
      if (!(error instanceof CallError) || !["unavailable", "not_found", "unknown", "forbidden", "conflict"].includes(error.code)) throw error;
      transcriptState = { status: "pending", reason: error.message };
      console.error(JSON.stringify({ component: "agent", event: "transcript.pending", runId: run.id, error: error.message }));
    }
  }
  const items = rows.map(row => ({ sequence: row.sequence, at: row.createdAt.toISOString(), kind: row.kind, payload: row.payload }));
  const sequence = items.at(-1)?.sequence ?? after;
  return { run: { ...view(run), ...(run.error ? { error: diagnosticText(run.error, 2000) } : {}) }, items, nextCursor: view(run).active || items.length === args.limit ? Buffer.from(JSON.stringify({ runId: run.id, kind: args.view, sequence })).toString("base64url") : null, ended: !view(run).active, interactions: await contextInteractions(ports, run), ...(args.view === "normalized" ? { transcriptState } : {}), ...(transcript ? { transcript } : {}) };
}

function matchesInspection(result: { query: string; version: number }, request: { query: string; version: number }) {
  return result.query === request.query && result.version === request.version;
}

async function inspect(ports: StewardPorts, principal: ModulePrincipal, args: ReturnType<typeof kernelAgentInputs.inspect.parse>) {
  const { workspaceId } = principal;
  await assertApprovedAgentPrincipal(ports.db, principal);
  let binding, operationId, cwd, scope: "run" | "provider";
  if ("runId" in args) {
    const run = await ownedRun(ports.db, principal, args.runId);
    operationId = run.id;
    cwd = run.cwd;
    binding = await runProviderBinding(ports, workspaceId, run.id);
    if (!await ports.db.providerLaunch.findUnique({ where: { runId: run.id } })) {
      throw new CallError("unavailable", "Provider operation has not started");
    }
    scope = "run";
  } else {
    const provider = await ports.db.agentProvider.findUnique({ where: { workspaceId_id: { workspaceId, id: args.providerId } } });
    if (!provider) throw new CallError("not_found", "Provider is not registered");
    binding = { ...provider, providerId: provider.id };
    scope = "provider";
  }
  const declaration = providerSnapshot(binding.declaration), { query, version } = args;
  if (!declaration.inspections?.some(item => item.query === query && item.version === version && item.scope === scope)) {
    throw new CallError("unavailable", "Provider does not support this inspection query, version or scope");
  }
  // A run-scoped preview derives its root from the owned Run on every inspection.
  const input = scope === "run" && query === "preview" && version === 2
    ? { ...args.args, cwd } : args.args;
  const raw = await callProviderEndpoint(ports, workspaceId, binding, "inspect", {
    query, version, args: input, operationId, configurationRevision: declaration.configuration?.revision,
  });
  const result = agentInspectOutput.safeParse(raw);
  if (!result.success || !matchesInspection(result.data, { query, version })) {
    throw new CallError("unavailable", "Provider returned an invalid inspection response");
  }
  return { query, version, data: maskProviderPayload(result.data.data) };
}

async function stop(ports: StewardPorts, principal: ModulePrincipal, { runId }: ReturnType<typeof kernelAgentInputs.stop.parse>, key: string) {
  const { workspaceId } = principal, command = { runId, requestKey: key };
  await assertAgentInterruptPrincipal(ports.db, principal, runId);
  const admission = await admitContextPrimitive(ports, principal, "interrupt", command) as { perform: boolean };
  if (admission.perform) {
    const binding = await runProviderBinding(ports, workspaceId, runId), handle = liveRuns.get(runId);
    if (handle) await handle.abort();
    else if (await ports.db.providerLaunch.findUnique({ where: { runId } })) {
      await callProviderEndpoint(ports, workspaceId, { ...binding, requestKey: `provider-stop:${runId}:${key}` }, "abort", { operationId: runId });
    }
    await admitContextPrimitive(ports, principal, "interrupt", command, true);
    const status = await callProviderEndpoint(ports, workspaceId, binding, "status", { operationId: runId }).catch(error => {
      console.error(JSON.stringify({ component: "agent", event: "stop_status.failed", runId, error: String(error) }));
      return null;
    });
    await finishRunFromProviderStatus(ports, workspaceId, runId, status);
  }
  const current = await ownedRun(ports.db, principal, runId);
  return { ...view(current), stopConfirmed: current.stopStatus === "confirmed" };
}

async function readContextWorkspace(ports: StewardPorts, principal: ModulePrincipal, contextId: string) {
  const { workspaceId, caller } = principal;
  await assertApprovedAgentPrincipal(ports.db, principal);
  const context = await continuationContext(ports.db, principal, contextId);
  // The context selects its admitted binding, even if two Runs share a timestamp.
  const binding = context.cwd && context.providerId && context.providerRevision && await ports.db.agentRunProvider.findFirst({
    where: { providerId: context.providerId, revision: context.providerRevision,
      run: { workspaceId, sessionId: context.id, cwd: context.cwd, agentAdmission: { moduleId: caller.moduleId } } },
    select: { providerId: true, declaration: true },
  });
  if (!binding || providerSnapshot(binding.declaration).capabilities.remote)
    throw new CallError("unavailable", "Local context workspace unavailable");
  return json({ providerId: binding.providerId, cwd: context.cwd });
}

export const agent: SystemModule = {
  name: "agent", description: "Registered providers and caller-owned durable Agent Runs.", tools: publicSystemTools.agent,
  unrecorded: ["skill-set", "register", "prune", "providers", "inspect", "run", "read", "write", "stop", "native", "recover"],
  async handle({ ports, workspaceId, caller, call, run: scope }, name, raw) {
    if (name === "skill-set") return json(await replaceSkills(ports, workspaceId, caller, kernelAgentInputs["skill-set"].parse(raw).skills));
    if (name === "prune") return json(await pruneAgentProviders(ports, workspaceId, caller, kernelAgentInputs.prune.parse(raw).keep));
    if (name === "register") return json(await registerAgentProvider(ports, workspaceId, caller, kernelAgentInputs.register.parse(raw)));
    if (name === "providers") return json(await listAgentProviders(ports, workspaceId, kernelAgentInputs.providers.parse(raw)));
    if (caller.kind !== "module") throw new CallError("forbidden", "Agent Runs require their actual module caller");
    const principal = { workspaceId, ownerId: "owner", caller } satisfies ModulePrincipal;
    if (name === "inspect") return json(await inspect(ports, principal, kernelAgentInputs.inspect.parse(raw)));
    if (name === "read") {
      const args = kernelAgentInputs.read.parse(raw);
      if ("contextId" in args) return readContextWorkspace(ports, principal, args.contextId);
      return json(await ("transcriptPage" in args ? readTranscriptPage(ports, principal, args) : read(ports, principal, args)));
    }
    if (name === "recover") return json(await recoverAgentRun(ports, principal, kernelAgentInputs.recover.parse(raw)));
    if (!call?.key) throw new CallError("invalid", "Agent commands require a call key");
    if (name === "run") {
      const args = kernelAgentInputs.run.parse(raw);
      return json(await admitContextPrimitive(ports, principal, "run", { ...args, requestKey: call.key, ...(scope ? { callScope: { moduleRunId: scope.moduleRunId, eventKey: scope.eventKey } } : {}) }));
    }
    if (name === "write") {
      const args = kernelAgentInputs.write.parse(raw);
      if (scope?.executionRunId && ("contextId" in args || args.input.kind === "answer")) {
        throw new CallError("forbidden", "Delegated tool calls cannot answer user interactions or revoke conversation allowances");
      }
      if ("contextId" in args) return json(await admitContextPrimitive(ports, principal, "clear-tool-allowances", { contextId: args.contextId, requestKey: call.key }));
      if (args.input.kind === "answer") {
        return json(await admitContextPrimitive(ports, principal, "respond", { runId: args.runId, requestKey: call.key, questionId: args.input.questionId, answer: args.input.answer }));
      }
      const command = { runId: args.runId, requestKey: call.key, message: args.input.text };
      const admission = await admitContextPrimitive(ports, principal, "write", command) as { perform: boolean };
      if (admission.perform) {
        const handle = liveRuns.get(args.runId);
        if (!handle) throw new CallError("unknown", "Run operation is disconnected and requires reconciliation");
        await handle.inject(args.input.text);
        await admitContextPrimitive(ports, principal, "write", command, true);
      }
      return { accepted: true };
    }
    if (name === "stop") return json(await stop(ports, principal, kernelAgentInputs.stop.parse(raw), call.key));
    if (name === "native") {
      const args = kernelAgentInputs.native.parse(raw);
      await ownedRun(ports.db, principal, args.runId);
      const binding = await runProviderBinding(ports, workspaceId, args.runId);
      if (!providerSnapshot(binding.declaration).capabilities.native) throw new CallError("unavailable", "Provider has no native interface");
      const command = { ...args, requestKey: call.key };
      const admission = await admitContextPrimitive(ports, principal, "native", command) as { perform: boolean; result: unknown };
      if (!admission.perform) return json(admission.result);
      if (!await ports.db.providerLaunch.findUnique({ where: { runId: args.runId } })) throw new CallError("conflict", "Provider operation has not started");
      const output = providerNativeOutput.parse(await callProviderEndpoint(ports, workspaceId, { ...binding, requestKey: `provider-native:${args.runId}:${call.key}` }, "native", { operationId: args.runId, request: args.request }));
      const result = providerNativeOutput.parse(maskProviderPayload(output));
      await admitContextPrimitive(ports, principal, "native", command, true, { perform: false, operationId: args.runId, result } as Prisma.InputJsonValue);
      return json(result);
    }
    throw new CallError("not_found", "Unknown Agent tool");
  },
};
