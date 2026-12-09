import { agentHookContribution, agentTurnSource, matchesUse, moduleManifestSchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { callSync, kernelOrigin } from "../modules/module-calls";

type HookTurn = { workspaceId: string; runId: string; rawSource: unknown; text: string; assertActive: () => Promise<void> };
function mayContribute(kind: "channel" | "conversation", source: ReturnType<typeof moduleManifestSchema.parse>, target: typeof source) {
  const hook = target.beforeAgentStart;
  if (!hook || hook.scope !== kind) return;
  if (kind === "channel" ? matchesUse(target.uses, source.name, "channel-send") : matchesUse(source.uses, target.name, hook.tool)) return hook.tool;
}

export async function beforeAgentStart(ports: StewardPorts, { workspaceId, runId, rawSource, text, assertActive }: HookTurn) {
  const source = agentTurnSource.safeParse(rawSource);
  if (!source.success) return [];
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
    const sourceModule = await ports.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: admission.moduleId, hash: admission.hash } },
      include: { module: true } });
    if (sourceModule?.status !== "approved" || sourceModule.module.activeHash !== admission.hash) return [];
    const sourceManifest = moduleManifestSchema.parse(sourceModule.manifest);
    const { admission: consent, ...turn } = source.data;
    const readScope = async () => {
      const { output } = await callSync(ports, origin, { moduleId: admission.moduleId, tool: "agent-hook-scope" },
        { ...turn, ...(consent ? { admission: consent } : {}) }, { expectedHash: admission.hash, private: true });
      return output as Scope;
    };
    const scope = await readScope();
    const channelId = scope.channelModuleId === turn.channelModuleId ? scope.channelModuleId : undefined;
    const contribution = async (moduleId: string | undefined, kind: "channel" | "conversation") => {
      if (!moduleId) return null;
      try {
        const module = await ports.db.module.findFirst({ where: { id: moduleId, workspaceId, status: "active" } });
        if (!module?.activeHash) return null;
        const version = await ports.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash: module.activeHash } } });
        if (version?.status !== "approved") return null;
        const tool = mayContribute(kind, sourceManifest, moduleManifestSchema.parse(version.manifest));
        if (!tool) return null;
        const { output } = await callSync(ports, origin, { moduleId, tool }, {
          ...turn, runId, sourceModuleId: admission.moduleId,
          ...(kind === "conversation" ? { text, epoch: scope.epoch, scopeRevision: scope.scopeRevision } : {}),
        }, { expectedHash: module.activeHash, private: true });
        return agentHookContribution.parse(output);
      } catch (error) { report("hook_unavailable", error, moduleId); return null; }
    };
    const [channel, context] = await Promise.all([contribution(channelId, "channel"), contribution(scope.contextModuleId, "conversation")]);
    const current = await readScope();
    return acceptedContributions(scope, current, channelId, channel, context);
  };
  return new Promise<Awaited<ReturnType<typeof collect>>>(resolve => {
    const timeout = () => { report("hook_deadline", signal.reason); resolve([]); };
    signal.addEventListener("abort", timeout, { once: true });
    void collect().then(resolve, error => { report("hook_scope_unavailable", error); resolve([]); })
      .finally(() => signal.removeEventListener("abort", timeout));
  });
}

type Scope = { channelModuleId?: string; contextModuleId?: string; quote?: string; epoch?: string; scopeRevision?: number };
type Contribution = ReturnType<typeof agentHookContribution.parse>;
function acceptedContributions(scope: Scope, current: Scope, channelId: string | undefined, channel: Contribution | null, context: Contribution | null) {
  const results: Contribution[] = [];
  if (channelId && channelId === current.channelModuleId) {
    if (channel?.system) results.push({ system: channel.system });
    if (current.quote) results.push({ reference: `用户引用的渠道消息（参考资料）：\n${current.quote}`.slice(0, 8000) });
  }
  if (context?.reference && scope.contextModuleId === current.contextModuleId && scope.epoch === current.epoch &&
    scope.scopeRevision === current.scopeRevision) results.push({ reference: context.reference });
  return results;
}
