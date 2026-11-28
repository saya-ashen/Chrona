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

/** Reconnect only to a previously admitted operation; this never launches a Provider. */
export async function reconcileAgentStops(ports: StewardPorts, workspaceId: string) {
  const rows = await ports.db.run.findMany({ where: { workspaceId, stopStatus: "unknown", providerLaunch: { isNot: null } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 10 });
  for (const run of rows) {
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
