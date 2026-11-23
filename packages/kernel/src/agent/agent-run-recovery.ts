import { agentRunViewSchema, type kernelAgentInputs, type kernelAgentOutputs } from "@chrona/contracts/steward";
import { CallError } from "../modules/module-call-error";
import type { StewardPorts } from "../ports";
import type { Prisma } from "@chrona/db";
import { agentCommandId, assertApprovedAgentPrincipal, view, type ModulePrincipal } from "./agent-context-state";

async function originalRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, args: ReturnType<typeof kernelAgentInputs.recover.parse>) {
  if ("runId" in args) return { ...args, sourceHash: undefined };
  const receipt = await tx.agentCommand.findUnique({ where: { id: agentCommandId(principal, "run", args.requestKey) } });
  if (!receipt) return;
  if (args.sourceHash !== undefined && receipt.hash !== args.sourceHash) throw new CallError("not_found", "Agent run receipt not found for the source version");
  const { runId, contextId } = agentRunViewSchema.parse(receipt.output);
  return { runId, contextId, sourceHash: receipt.hash };
}

export function recoverAgentRun(ports: StewardPorts, principal: ModulePrincipal,
  args: ReturnType<typeof kernelAgentInputs.recover.parse>,
): Promise<ReturnType<typeof kernelAgentOutputs.recover.parse>> {
  return ports.db.$transaction(async tx => {
    await assertApprovedAgentPrincipal(tx, principal);
    const original = await originalRun(tx, principal, args);
    if (!original) return { state: "unadmitted" };
    const { runId, contextId, sourceHash } = original;
    const run = await tx.run.findFirst({ where: { id: runId, workspaceId: principal.workspaceId, sessionId: contextId,
      session: { workspaceId: principal.workspaceId, ownerId: principal.ownerId, moduleId: principal.caller.moduleId, hash: sourceHash } },
      include: { session: { select: { hash: true } } } });
    if (!run) throw new CallError("not_found", "Agent run not found for this application");
    if (run.session?.hash === principal.caller.hash) return { state: "current", runId, contextId };
    if (run.stopStatus !== "confirmed" || !run.endedAt || view(run).active) return { state: "pending", runId, contextId };

    const unresolved = await tx.moduleInvocation.findFirst({
      where: { runId, OR: [{ status: { notIn: ["succeeded", "failed"] } }, { leaseToken: { not: null } }] },
      select: { id: true },
    });
    return { state: "stopped", runId, contextId, effectsPending: !!unresolved };
  });
}
