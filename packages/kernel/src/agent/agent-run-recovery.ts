import { agentRunViewSchema, type kernelAgentInputs, type kernelAgentOutputs } from "@chrona/contracts/steward";
import { CallError } from "../modules/module-call-error";
import type { StewardPorts } from "../ports";
import type { Prisma } from "@chrona/db";
import { agentCommandId, applicationRun, assertApprovedAgentPrincipal, confirmedHistory, type ModulePrincipal } from "./agent-context-state";

async function originalRun(tx: Prisma.TransactionClient, principal: ModulePrincipal, args: ReturnType<typeof kernelAgentInputs.recover.parse>) {
  if ("runId" in args) return { ...args, sourceHash: undefined };
  const receipt = await tx.agentCommand.findUnique({ where: { id: agentCommandId(principal, "run", args.requestKey) } });
  if (!receipt) return;
  if (receipt.workspaceId !== principal.workspaceId || receipt.moduleId !== principal.caller.moduleId || receipt.operation !== "run" ||
    args.sourceHash !== undefined && receipt.hash !== args.sourceHash) throw new CallError("not_found", "Agent run receipt not found for the source version");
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
    const run = await applicationRun(tx, principal, runId);
    if (run.sessionId !== contextId || sourceHash !== undefined && run.admissionHash !== sourceHash) {
      throw new CallError("not_found", "Agent run not found for this application");
    }
    if (run.admissionHash === principal.caller.hash) return { state: "current", runId, contextId };
    if (!confirmedHistory(run)) return { state: "pending", runId, contextId };

    const unresolved = await tx.moduleInvocation.findFirst({
      where: { runId, OR: [{ status: { notIn: ["succeeded", "failed"] } }, { leaseToken: { not: null } },
        { leaseUntil: { not: null } }, { reply: true, repliedAt: null }] },
      select: { id: true },
    });
    return { state: "stopped", runId, contextId, effectsPending: !!unresolved };
  });
}
