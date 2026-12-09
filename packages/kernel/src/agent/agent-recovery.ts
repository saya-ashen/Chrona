import type { StewardPorts } from "../ports";
import { finishRunFromProviderStatus, releaseIdleProviderRun } from "./agent-provider-finalization";
import { CallError } from "../modules/module-call-error";
import { callProviderEndpoint, runProviderBinding } from "./agent-provider";
import { liveRuns } from "../execution/runs";

function hasIdleEvidence(status: unknown) {
  return status !== null && typeof status === "object" && "outcome" in status &&
    status.outcome !== null && typeof status.outcome === "object" && "stopEvidence" in status.outcome &&
    status.outcome.stopEvidence === "provider_idle";
}

const stopCursors = new WeakMap<StewardPorts["db"], Map<string, { createdAt: Date; id: string }>>();

async function nextStopBatch(db: StewardPorts["db"], workspaceId: string) {
  let cursors = stopCursors.get(db);
  if (!cursors) stopCursors.set(db, cursors = new Map());
  const cursor = cursors.get(workspaceId);
  const query = { where: { workspaceId, stopStatus: "unknown", providerLaunch: { isNot: null } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10 } as const;
  let rows = await db.run.findMany({ ...query, orderBy: [...query.orderBy], where: { ...query.where, ...(cursor ? {
    OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }],
  } : {}) } });
  if (cursor && !rows.length) rows = await db.run.findMany({ ...query, orderBy: [...query.orderBy] });
  if (!rows.length) cursors.delete(workspaceId);
  return { rows, cursors };
}

/** Reconnect only to a previously admitted operation; this never launches a Provider. */
export async function reconcileAgentStops(ports: StewardPorts, workspaceId: string) {
  const { rows, cursors } = await nextStopBatch(ports.db, workspaceId);
  for (const run of rows) {
    cursors.set(workspaceId, { createdAt: run.createdAt, id: run.id });
    if (liveRuns.has(run.id)) continue;
    let status: unknown;
    let wasIdle: boolean;
    try {
      const binding = await runProviderBinding(ports, workspaceId, run.id);
      const args = { operationId: run.id };
      status = await callProviderEndpoint(ports, workspaceId, binding, "status", args);
      wasIdle = hasIdleEvidence(status);
      if (wasIdle) {
        await callProviderEndpoint(ports, workspaceId, binding, "abort", args);
        status = await callProviderEndpoint(ports, workspaceId, binding, "status", args);
      }
    }
    catch (error) {
      if (error instanceof CallError && ["not_found", "unavailable", "unknown", "forbidden", "conflict"].includes(error.code)) {
        console.error(JSON.stringify({ component: "agent-recovery", event: "status.unavailable", runId: run.id, error: String(error) }));
        continue;
      }
      throw error;
    }
    // Missing/uncertain receipts are not stop evidence and cannot release capacity.
    await finishRunFromProviderStatus(ports, workspaceId, run.id, status);
    if (wasIdle) await releaseIdleProviderRun(ports, workspaceId, run.id);
  }
}
