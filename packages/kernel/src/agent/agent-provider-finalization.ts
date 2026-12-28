import type { StewardPorts } from "../ports";
import { callProviderEndpoint, runProviderBinding } from "./agent-provider";
import { settleRunProviderStatus } from "./agent-completion-settlement";
import { createRuns } from "../execution/runs";
import { liveRuns } from "../execution/run-live";
import { releaseRegisteredCompletion } from "./provider-completion";

export async function releaseIdleProviderRun(ports: StewardPorts, workspaceId: string, runId: string) {
  const run = await ports.db.run.findUnique({ where: { id: runId }, select: { stopStatus: true } });
  if (run?.stopStatus !== "confirmed") return;
  const binding = await runProviderBinding(ports, workspaceId, runId);
  await releaseRegisteredCompletion((name, args, key) => callProviderEndpoint(ports, workspaceId, { ...binding, requestKey: key }, name, args), runId);
}

/** Stop evidence may close a completion Run only after its durable settlement. */
export async function finishRunFromProviderStatus(ports: StewardPorts, workspaceId: string, runId: string, raw: unknown, wasIdle = false) {
  const outcome = await settleRunProviderStatus(ports, workspaceId, runId, raw);
  if (!outcome) return;
  const observedLive = liveRuns.has(runId);
  const changed = await createRuns(ports, workspaceId).finish(runId, outcome, { stopEvidence: outcome.stopEvidence ?? "provider_exited" });
  if (!changed) return;
  // A live completion observer owns its own release.
  const { kind } = await runProviderBinding(ports, workspaceId, runId);
  if (kind === "completion" ? !observedLive : wasIdle || outcome.stopEvidence === "provider_idle") {
    await releaseIdleProviderRun(ports, workspaceId, runId);
  }
}
