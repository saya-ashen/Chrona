import type { StewardPorts } from "../ports";
import { StewardError } from "../errors";
import { finishRunIn } from "../execution/run-finish";
import { abortDrainedAgentRuns } from "../agent/module-drain";

type Plan = {
  changes: { name: string; wasEnabled: boolean }[];
  impacts: { module: string; apply: string }[];
};

export function restartModules(plan: Plan) {
  return [...new Set([...plan.changes.filter(item => item.wasEnabled).map(item => item.name),
    ...plan.impacts.filter(item => item.apply === "restart").map(item => item.module)])];
}

// null means a service restart, including work outside the initiating workspace.
async function selection(ports: StewardPorts, workspaceId: string, modules: string[] | null) {
  const ids = modules && (await ports.db.module.findMany({ where: { workspaceId, name: { in: modules } }, select: { id: true } })).map(row => row.id);
  return ids;
}
async function affected(db: import("@chrona/db").Prisma.TransactionClient, workspaceId: string, ids: string[] | null) {
  return ids?.length === 0 ? [] : await db.$queryRaw<{ id: string; workspaceId: string }[]>`
    SELECT r.id, r.workspaceId FROM Run r
    LEFT JOIN AgentContext c ON c.id = r.sessionId
    LEFT JOIN AgentRunAdmission a ON a.runId = r.id
    LEFT JOIN AgentRunProvider p ON p.runId = r.id
    WHERE r.status IN ('queued','running') AND (${ids === null ? 1 : 0} = 1 OR
      (r.workspaceId = ${workspaceId} AND EXISTS (SELECT 1 FROM json_each(${JSON.stringify(ids)}) m
        WHERE m.value IN (c.moduleId, a.moduleId, p.moduleId) OR EXISTS (
          SELECT 1 FROM json_each(a.targets) t WHERE json_extract(t.value, '$.moduleId') = m.value))))`;
}
export async function restartImpact(ports: StewardPorts, workspaceId: string, modules: string[] | null) {
  const ids = await selection(ports, workspaceId, modules);
  const runs = await affected(ports.db, workspaceId, ids);
  return { modules, tasks: runs.map(run => run.id) };
}

export async function withRestart<T>(ports: StewardPorts, workspaceId: string, modules: string[] | null,
  apply: () => Promise<T>, canInterrupt = true) {
  if (ports.restarting) throw new StewardError("conflict", "Configuration restart in progress");
  if (!modules?.length && modules !== null) return apply();
  const fence = new Set<string>();
  ports.restarting = fence;
  try {
    const ids = await selection(ports, workspaceId, modules);
    if (ids) for (const id of ids) fence.add(id);
    else fence.add("*");
    // Serialize with any admission that already passed the fence.
    const runs = await ports.db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
      return affected(tx, workspaceId, ids);
    });
    if (runs.length && !canInterrupt) throw new StewardError("forbidden", "Interrupting tasks requires administrator confirmation");
    if (runs.length) await interrupt(ports, runs);
    return await apply();
  } finally { delete ports.restarting; }
}

async function interrupt(ports: StewardPorts, runs: { id: string; workspaceId: string }[]) {
  const ids = runs.map(run => run.id), now = ports.now();
  const active = await ports.db.$transaction(async tx => {
    await tx.run.updateMany({ where: { id: { in: ids }, status: { in: ["queued", "running"] }, cancelRequestedAt: null }, data: { cancelRequestedAt: now } });
    const current = await tx.run.findMany({ where: { id: { in: ids }, status: { in: ["queued", "running"] } }, select: { workspaceId: true, id: true, status: true } });
    for (const run of current) if (run.status === "queued") await finishRunIn(tx, run.workspaceId, run.id,
      { outcome: "failed", sessionId: null, error: "Configuration restart" }, { now, evidence: "never_started" });
    return current.filter(run => run.status === "running");
  });
  if (!active.length) return;
  const deadline = Date.now() + 30_000;
  const aborts = Promise.all(active.map(run => abortDrainedAgentRuns(ports, run.workspaceId, [run.id])));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const failed = () => new StewardError("conflict", "Could not confirm task shutdown: " + active.map(run => run.id).join(", "));
  try {
    await Promise.race([aborts, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(failed()), 30_000); })]);
    while (await ports.db.run.count({ where: { id: { in: ids }, stopStatus: { not: "confirmed" } } })) {
      if (Date.now() >= deadline) throw failed();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally { clearTimeout(timeout); }
}
