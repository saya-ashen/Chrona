import { randomUUID } from "node:crypto";
import type { ModuleEvent } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { diagnosticText, recordModuleFailure } from "./module-diagnostics";
import { currentModuleEvolution } from "./module-evolution";
import { moduleFailurePolicy } from "./module-failure-policy";
import { failureDetail, keyOf, moduleEffects, restartDelay, triggerKey, type DeliveryStage, type Instance } from "./module-supervisor-state";

/** One incident per exit, even when the channel, process and a delivery all report it. */
export class ModuleFailures {
  private readonly backoffFailures = new Map<string, number>();
  constructor(private readonly ports: StewardPorts, private readonly stopped: () => boolean) {}

  reset(instance: Instance) {
    this.backoffFailures.delete(keyOf(instance.moduleId, instance.hash, instance.activationId));
  }
  async retryDelay(instance: Instance, baseMs: number) {
    const policy = await moduleFailurePolicy(this.ports.db, { workspaceId: instance.scope.workspaceId, ...instance });
    // Preserve the local restart execution limit even if evidence could not be persisted/attributed.
    const localFailures = this.backoffFailures.get(keyOf(instance.moduleId, instance.hash, instance.activationId)) ?? 0;
    if (policy?.shouldPause || localFailures >= 3) return;
    return restartDelay(baseMs, policy?.consecutiveFailures ?? 0, localFailures);
  }
  private async currentFailure(instance: Instance) {
    if (!instance.activationId) return true;
    try { return (await currentModuleEvolution(this.ports.db, instance.scope.workspaceId, instance.moduleId,
      instance.hash))?.activationId === instance.activationId; }
    catch (error) {
      console.error(JSON.stringify({ component: "module-supervisor", event: "stale_failure_check.persist_failed",
        moduleId: instance.moduleId, hash: instance.hash, error: diagnosticText(String(error), 300) }));
      return false;
    }
  }
  private canRetry(instance: Instance, module: { status: string; activeHash: string | null } | null) {
    return !instance.stopUnknown && !this.stopped() && !instance.retiring && instance.manifest.keepAlive &&
      module?.status === "active" && module.activeHash === instance.hash;
  }
  private async persistFailure(instance: Instance, input: { first: boolean; execution: { workspaceId: string; triggerId: string; firedAt: Date };
    detail: ReturnType<typeof failureDetail>; runId: string | undefined; now: Date }) {
    const { execution, detail, runId, now } = input;
    let failureRunId = runId ?? "";
    try { await this.ports.db.$transaction(async tx => {
      const data = { error: diagnosticText(detail.reason, 2000), exitCode: detail.exitCode ?? -1 };
      if (runId) await tx.moduleRun.update({ where: { id: runId }, data });
      else if (input.first) {
        const run = await tx.moduleRun.create({ data: { id: instance.failureRunId, moduleId: instance.moduleId, hash: instance.hash,
          triggerId: execution.triggerId, firedAt: execution.firedAt, ...data, createdAt: now } });
        failureRunId = run.id;
      }
      const module = await tx.module.findUnique({ where: { id: instance.moduleId } });
      await recordModuleFailure(tx, { failureRunId: instance.failureRunId, workspaceId: execution.workspaceId,
        moduleId: instance.moduleId, hash: instance.hash, now,
        retry: this.canRetry(instance, module), activationId: instance.activationId, evidence: { ...detail, runId: failureRunId || null } });
    }); } catch (error) {
      console.error(JSON.stringify({ component: "module-supervisor", event: "module.failure.persist_failed", moduleId: instance.moduleId,
        hash: instance.hash, error: diagnosticText(String(error), 300) }));
    }
    return failureRunId;
  }
  async record(instance: Instance, error: string, runId?: string, event?: ModuleEvent, delivery?: DeliveryStage) {
    const { ports } = this;
    // The socket and process can report the same exit; a failed event may observe it too.
    const first = !instance.failureRunId;
    if (!first && !event) return;
    instance.failureRunId ??= runId ?? randomUUID();
    if (!await this.currentFailure(instance)) return;
    if (first) this.incrementBackoff(instance);
    const now = ports.now(), execution = { workspaceId: instance.scope.workspaceId, moduleId: instance.moduleId, hash: instance.hash,
      activationId: instance.activationId, triggerId: event ? triggerKey(event) : "process", firedAt: event ? new Date(event.trigger.firedAt) : now };
    const detail = failureDetail(instance, { error, runId, event, delivery, triggerId: execution.triggerId });
    // Journal still has attributed evidence if SQLite itself cannot record the incident.
    console.error(JSON.stringify({ component: "module-supervisor", event: "module.failure", moduleId: instance.moduleId,
      module: instance.manifest.name, hash: instance.hash, ...detail }));
    const failureRunId = await this.persistFailure(instance, { first, execution, detail, runId, now });
    if (!first) return;
    if (failureRunId) await moduleEffects().pauseFailedModule(ports, execution,
      failureRunId).catch(pauseError => console.error(JSON.stringify({ component: "module-supervisor", event: "module.pause.persist_failed",
      moduleId: instance.moduleId, hash: instance.hash, error: diagnosticText(String(pauseError), 300) })));
  }
  private incrementBackoff(instance: Instance) {
    const key = keyOf(instance.moduleId, instance.hash, instance.activationId);
    this.backoffFailures.set(key, (this.backoffFailures.get(key) ?? 0) + 1);
  }
}
