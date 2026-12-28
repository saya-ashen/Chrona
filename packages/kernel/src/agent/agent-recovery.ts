import type { StewardPorts } from "../ports";
import { finishRunFromProviderStatus } from "./agent-provider-finalization";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CallError } from "../modules/module-call-error";
import { callProviderEndpoint, runProviderBinding } from "./agent-provider";
import { liveRuns } from "../execution/runs";

function hasIdleEvidence(status: unknown) {
  return status !== null && typeof status === "object" && "outcome" in status &&
    status.outcome !== null && typeof status.outcome === "object" && "stopEvidence" in status.outcome &&
    status.outcome.stopEvidence === "provider_idle";
}

// The cursor only orders probes. A lost or stale file cannot authorize a stop.
async function nextStopBatch({ db, dataDir }: StewardPorts, workspaceId: string) {
  const path = join(dataDir, `stop-scan-${encodeURIComponent(workspaceId)}.cursor`);
  const cursor = await readFile(path, "utf8").catch(error => {
    if (error.code !== "ENOENT") console.error("agent-recovery: cursor read failed", error.code);
    return "";
  });
  const scan = (after: string) => db.run.findMany({
    where: { workspaceId, stopStatus: "unknown", providerLaunch: { isNot: null }, id: { gt: after } },
    select: { id: true }, orderBy: { id: "asc" }, take: 10,
  });
  let rows = await scan(cursor);
  if (cursor && !rows.length) rows = await scan("");
  const next = rows.length === 10 ? rows.at(-1)!.id : "";
  if (next !== cursor) await writeFile(path, next, { mode: 0o600 }).catch(error => {
    console.error("agent-recovery: cursor write failed", error.code);
  });
  return rows;
}

/** Reconnect only to a previously admitted operation; this never launches a Provider. */
export async function reconcileAgentStops(ports: StewardPorts, workspaceId: string) {
  for (const run of await nextStopBatch(ports, workspaceId)) {
    if (liveRuns.has(run.id)) continue;
    let status: unknown;
    let wasIdle: boolean;
    try {
      const binding = await runProviderBinding(ports, workspaceId, run.id);
      const args = { operationId: run.id };
      status = await callProviderEndpoint(ports, workspaceId, binding, "status", args);
      wasIdle = (status as { operationId?: unknown } | null)?.operationId === run.id && hasIdleEvidence(status);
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
    await finishRunFromProviderStatus(ports, workspaceId, run.id, status, wasIdle);
  }
}
