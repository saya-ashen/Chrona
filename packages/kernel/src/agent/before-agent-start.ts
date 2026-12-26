import { agentHookContribution, agentTurnSource, matchesUse, moduleManifestSchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { callSync, kernelOrigin, CallError } from "../modules/module-calls";
import { requireRuntimeMember } from "../modules/module-owner";
import { runtimeMembers } from "../modules/generation-runtime";

type HookTurn = { workspaceId: string; runId: string; rawSource: unknown; text: string; assertActive: () => Promise<void> };
function mayContribute(kind: "channel" | "conversation", source: ReturnType<typeof moduleManifestSchema.parse>, target: typeof source) {
  const hook = target.beforeAgentStart;
  if (!hook || hook.scope !== kind) return;
  if (kind === "channel" ? matchesUse(target.uses, source.name, "channel-send") : matchesUse(source.uses, target.name, hook.tool)) return hook.tool;
}

export async function beforeAgentStart(ports: StewardPorts, { workspaceId, runId, rawSource, text, assertActive }: HookTurn) {
  const source = agentTurnSource.safeParse(rawSource);
  if (!source.success || !source.data.channelModuleId && !source.data.admission) return [];
  const signal = AbortSignal.timeout(1400);
  const origin = { ...kernelOrigin(workspaceId), deadline: ports.now().getTime() + 1400, async beforeDelivery() {
    signal.throwIfAborted();
    await assertActive();
    signal.throwIfAborted();
  } };
  function report(event: string, error: unknown, moduleId?: string) {
    const reason = (error as { code?: string }).code ?? (error as Error).name;
    console.error(JSON.stringify({ component: "agent", event, runId, moduleId, reason }));
  }
  const collect = async () => {
    const admission = await ports.db.agentRunAdmission.findUnique({ where: { runId } });
    if (!admission) return [];
    const { manifest: sourceManifest } = await requireRuntimeMember(ports.db, workspaceId, admission, true);
    const { admission: consent, ...turn } = source.data;
    const readScope = async () => {
      const { output } = await callSync(ports, origin, { moduleId: admission.moduleId, tool: "agent-hook-scope" },
        { ...turn, ...(consent ? { admission: consent } : {}) }, { expectedHash: admission.hash, private: true });
      return output as Scope;
    };
    const scope = await readScope();
    const channelId = scope.channelModuleId === turn.channelModuleId ? scope.channelModuleId : undefined;
    const members = await runtimeMembers(ports.db, { workspaceId });
    const contribution = async (moduleId: string | undefined, kind: "channel" | "conversation") => {
      if (!moduleId) return null;
      try {
        const member = members.find(item => item.id === moduleId);
        if (!member) return null;
        const tool = mayContribute(kind, sourceManifest, member.manifest);
        if (!tool) return null;
        const { output } = await callSync(ports, origin, { moduleId, tool }, {
          ...turn, runId, sourceModuleId: admission.moduleId,
          ...(kind === "conversation" ? { text, epoch: scope.epoch, scopeRevision: scope.scopeRevision } : {}),
        }, { expectedHash: member.hash, private: true });
        return { moduleId, hash: member.hash, value: agentHookContribution.parse(output) };
      } catch (error) { report("hook_unavailable", error, moduleId); return null; }
    };
    const [channel, context] = await Promise.all([contribution(channelId, "channel"), contribution(scope.contextModuleId, "conversation")]);
    const current = context?.value.reference ? await readScope() : scope;
    return acceptedContributions(scope, current, channelId, channel, context);
  };
  return new Promise<Awaited<ReturnType<typeof collect>>>(resolve => {
    const timeout = () => { report("hook_deadline", signal.reason); resolve([]); };
    signal.addEventListener("abort", timeout, { once: true });
    void collect().then(resolve, error => { report("hook_scope_unavailable", error); resolve([]); })
      .finally(() => signal.removeEventListener("abort", timeout));
  });
}

type Scope = { channelModuleId?: string; contextModuleId?: string; epoch?: string; scopeRevision?: number };
type Contribution = ReturnType<typeof agentHookContribution.parse>;
type BoundContribution = { moduleId: string; hash: string; value: Contribution };
function acceptedContributions(scope: Scope, current: Scope, channelId: string | undefined,
  channel: BoundContribution | null, context: BoundContribution | null) {
  const results: BoundContribution[] = [];
  if (channelId && channelId === current.channelModuleId && channel?.value.system) results.push({ ...channel, value: { system: channel.value.system } });
  if (context?.value.reference && scope.contextModuleId === current.contextModuleId && scope.epoch === current.epoch &&
    scope.scopeRevision === current.scopeRevision) results.push({ ...context, value: { reference: context.value.reference } });
  return results;
}

export async function currentContributions(ports: StewardPorts, workspaceId: string, collected: BoundContribution[]) {
  const result: Contribution[] = [];
  for (const item of collected) {
    try { await requireRuntimeMember(ports.db, workspaceId, item); }
    catch (error) {
      if (error instanceof CallError && error.code === "forbidden") continue;
      throw error;
    }
    result.push(item.value);
  }
  return result;
}
