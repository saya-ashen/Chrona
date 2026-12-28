import type { Prisma } from "@chrona/db";
import { StewardError } from "../errors";

export class ExecutionModuleBusyError extends StewardError {
  constructor(message: string) { super("conflict", message); }
}

export async function assertExecutionModuleIdle(tx: Prisma.TransactionClient, moduleId: string) {
  if (await tx.agentRunProvider.findFirst({ where: { moduleId, run: { OR: [{ status: { in: ["queued", "running"] } }, { stopStatus: "unknown" }] } }, select: { runId: true } })) throw new ExecutionModuleBusyError("Provider 仍有排队、运行或停止待确认的执行，请先停止并核对结果");
  if (await tx.run.findFirst({ where: { AND: [{ OR: [{ agentAdmission: { moduleId } }, { session: { moduleId } }] }, { OR: [{ status: { in: ["queued", "running"] } }, { stopStatus: "unknown" }] }] }, select: { id: true } })) throw new ExecutionModuleBusyError("应用仍有排队、运行或停止待确认的 Agent 执行，请先停止并核对结果");
  const toolRuns = await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM "Run" r JOIN "AgentRunAdmission" a ON a.runId = r.id, json_each(a.targets) t
    WHERE (r.status IN ('queued', 'running') OR r.stopStatus = 'unknown') AND json_extract(t.value, '$.moduleId') = ${moduleId}
    LIMIT 1
  `;
  if (toolRuns.length) throw new ExecutionModuleBusyError("工具仍由未结算的 Agent 任务使用，请等待任务结束");
  if (await tx.agentCommand.findFirst({ where: { moduleId, settled: false }, select: { id: true } })) throw new ExecutionModuleBusyError("Application has an unsettled Agent command");
  // operationId is kernel receipt output, never native request data. Bind it to the
  // admitted caller hash and retained provider, even after confirmed Run stop.
  const pendingProviderCommands = await tx.$queryRaw<{ id: string }[]>`
    SELECT c."id" FROM "AgentCommand" c
    JOIN "Run" r ON r."id" = json_extract(c."output", '$.operationId') AND r."workspaceId" = c."workspaceId"
    JOIN "AgentRunAdmission" a ON a."runId" = r."id" AND a."moduleId" = c."moduleId" AND a."hash" = c."hash"
    JOIN "AgentRunProvider" p ON p."runId" = r."id"
    WHERE c."settled" = false AND p."moduleId" = ${moduleId}
    LIMIT 1
  `;
  if (pendingProviderCommands.length) throw new ExecutionModuleBusyError("Provider has an unsettled Agent command");
}
