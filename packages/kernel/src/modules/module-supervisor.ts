import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ModuleActivationAnnouncements } from "./module-supervisor-activation";
import { approvedModuleListener, moduleHttpReady } from "./module-http-ready";
import { moduleManifestSchema, RUN_LIMITS, type ModuleEvent } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { createModuleChannel, ModuleEventTimeout } from "./module-channel";
import { diagnosticText, recordModuleFailure, recordModuleRecovery, type ModuleFailureEvidence } from "./module-diagnostics";
import { currentModuleEvolution } from "./module-evolution";
import { moduleFailurePolicy } from "./module-failure-policy";
import { moduleContext } from "./module-context";
import { ensureVersionMaterial } from "./module-source";
import { assertModuleOperation } from "./module-identity";
import { recordEventResult, validateTrigger, trackDelivery, eventLimits, sendModuleEvent, activationChanged, availableInstance, evidence,
  failureDetail, deliveryFailure, handlerFailureData, isClosing,
  instanceStatus, isHandlerRejection, keyOf, moduleEffects, restartDelay, staged, triggerKey, type CallScope, type Delivery,
  moduleSupervisors, type DeliveryOptions, type DeliveryStage, type Instance, type Options, type Process, type Reply, type Timers } from "./module-supervisor-state";
export { registerModuleEffects, type CallScope, type DeliveryStage } from "./module-supervisor-state";

const RETIRE_GRACE_MS = 1000;
export function moduleSupervisor(ports: StewardPorts) {
  let runtimes = moduleSupervisors.get(ports.db);
  if (!runtimes) { runtimes = new Map(); moduleSupervisors.set(ports.db, runtimes); }
  let supervisor = runtimes.get(ports.dataDir) as ReturnType<typeof createModuleSupervisor> | undefined;
  if (!supervisor) { supervisor = createModuleSupervisor(ports); runtimes.set(ports.dataDir, supervisor); }
  return supervisor;
}

class ModuleSupervisor {
  private readonly deliveryRuns = new Map<string, Delivery>();
  private readonly instances = new Map<string, Instance>();
  private readonly current = new Map<string, string>();
  private readonly backoffFailures = new Map<string, number>();
  private readonly restarts = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  private started = false;
  private poll?: ReturnType<typeof setTimeout>;
  private readonly announcements: ModuleActivationAnnouncements;
  constructor(private readonly ports: StewardPorts, private readonly timers: Timers, private readonly idleMs: number, private readonly backoffMs: number) {
    this.announcements = new ModuleActivationAnnouncements(ports, this.deliver.bind(this), () => this.stopped);
  }
  /** Code directories a running or retiring process still executes from. */
  liveHashes() { return new Set([...this.instances.values()].map(instance => instance.hash)); }
  hasProcessUsing(hash: string) {
    return [...this.instances.values()].some(instance => instance.hash === hash && (instance.process || instance.stopUnknown));
  }
  private isStopped() { return this.stopped; }
  private close(instance: Instance): Promise<void> {
    if (instance.closePromise) return instance.closePromise;
    instance.closing = true;
    if (instance.idle) this.timers.clearTimeout(instance.idle);
    instance.closePromise = (async () => {
      try {
        instance.process?.kill();
        try { await instance.channel?.close(); }
        finally { await instance.process?.exited; }
      } catch (error) {
        this.holdUnknown(instance, error);
        throw instance.stopUnknown;
      }
      const key = keyOf(instance.moduleId, instance.hash, instance.activationId);
      if (this.instances.get(key) === instance) this.instances.delete(key);
    })();
    return instance.closePromise;
  }
  private holdUnknown(instance: Instance, error: unknown) {
    instance.stopUnknown ??= error instanceof Error ? error : new Error(String(error));
    const restart = this.restarts.get(instance.moduleId);
    if (restart) this.timers.clearTimeout(restart);
    this.restarts.delete(instance.moduleId);
  }
  private retire(instance: Instance) {
    if (instance.retirement) return;
    instance.retiring = true;
    // A web page approving its own module's version waits on that call: answer it, then give the reply time to reach the browser.
    const answered = async () => { if (await instance.channel?.drained()) await new Promise(resolve => this.timers.setTimeout(resolve, RETIRE_GRACE_MS)); };
    instance.retirement = Promise.allSettled([...instance.deliveries.keys()])
      .then(answered).finally(() => this.close(instance)).then(() => this.ensureActive(instance.moduleId));
    void instance.retirement.catch(error => this.failure(instance, String(error))).catch(error => { console.error(JSON.stringify({
      component: "module-supervisor", event: "operation.failed", error: String(error) }));  });
  }
  private assertOwnershipAvailable(moduleId: string, key: string) {
    for (const instance of this.instances.values()) {
      if (instance.moduleId !== moduleId) continue;
      if (instance.stopUnknown) throw new Error(instance.stopUnknown.message, { cause: instance.stopUnknown });
      if (keyOf(moduleId, instance.hash, instance.activationId) !== key || instance.closing || instance.retiring) {
        this.retire(instance);
        throw new Error("Module process retirement has not confirmed descendant stop");
      }
    }
  }
  private async currentFailure(instance: { moduleId: string; hash: string; activationId?: string | null; scope: Pick<CallScope, "workspaceId"> }) {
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
    return !instance.stopUnknown && !this.stopped && !instance.retiring && instance.manifest.keepAlive &&
      module?.status === "active" && module.activeHash === instance.hash;
  }
  private async persistFailure(instance: Instance, input: { first: boolean; execution: { workspaceId: string; triggerId: string; firedAt: Date };
    detail: ModuleFailureEvidence & { runId: string | null; delivery: DeliveryStage | null }; runId: string | undefined; now: Date }) {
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
  private async rollbackFailedStart(instance: { moduleId: string; hash: string; activationId?: string | null; connected?: boolean;
    stopUnknown?: Error; failureEvidence?: ModuleFailureEvidence }, workspaceId: string, event: ModuleEvent | undefined,
    delivery: DeliveryStage | undefined) {
    if (instance.stopUnknown || instance.connected || instance.failureEvidence?.phase !== "start" || (event &&
      delivery !== "unavailable") || !instance.activationId) return false;
    try { return (await moduleEffects().rollbackFailedStart(moduleContext(this.ports, workspaceId), instance.moduleId, instance.hash,
      instance.activationId)).rolledBack; }
    catch (error) { console.error(JSON.stringify({ component: "module-supervisor", event: "module.rollback.failed",
      moduleId: instance.moduleId, hash: instance.hash, error: diagnosticText(String(error), 300) })); return false; }
  }
  private async failure(instance: Instance, error: string, runId?: string, event?: ModuleEvent, delivery?: DeliveryStage) {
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
    const rolledBack = await this.rollbackFailedStart(instance, execution.workspaceId, event, delivery);
    if (!rolledBack && failureRunId) await moduleEffects().pauseFailedModule(ports, execution,
      failureRunId).catch(pauseError => console.error(JSON.stringify({ component: "module-supervisor", event: "module.pause.persist_failed",
      moduleId: instance.moduleId, hash: instance.hash, error: diagnosticText(String(pauseError), 300) })));
  }
  private incrementBackoff(instance: Instance) {
    const key = keyOf(instance.moduleId, instance.hash, instance.activationId);
    this.backoffFailures.set(key, (this.backoffFailures.get(key) ?? 0) + 1);
  }
  private async restart(instance: Instance) {
    if (instance.stopUnknown || this.stopped || instance.retiring || !instance.manifest.keepAlive || this.restarts.has(instance.moduleId)) return;
    const policy = await moduleFailurePolicy(this.ports.db, { workspaceId: instance.scope.workspaceId, ...instance });
    // Preserve the local restart execution limit even if evidence could not be persisted/attributed.
    const localFailures = this.backoffFailures.get(keyOf(instance.moduleId, instance.hash, instance.activationId)) ?? 0;
    if (policy?.shouldPause || localFailures >= 3) return;
    const timer = this.timers.setTimeout(() => {
      this.restarts.delete(instance.moduleId);
      void this.ensureActive(instance.moduleId).catch(error => { console.error(JSON.stringify({ component: "module-supervisor",
        event: "operation.failed", error: String(error) }));  });
    }, restartDelay(this.backoffMs, policy?.consecutiveFailures ?? 0, localFailures));
    this.restarts.set(instance.moduleId, timer);
  }
  private async restartCurrent(instance: Instance) {
    if (instance.stopUnknown) return;
    const module = await this.ports.db.module.findUnique({ where: { id: instance.moduleId } });
    const current = module?.activeHash ? await currentModuleEvolution(this.ports.db, instance.scope.workspaceId, instance.moduleId, module.activeHash) : null;
    if (module?.status === "active" && module.activeHash && activationChanged(instance, module.activeHash, current?.activationId ?? null)) {
      this.backoffFailures.delete(keyOf(instance.moduleId, instance.hash, instance.activationId));
      await this.ensureActive(instance.moduleId);
    } else if (module?.status === "active") await this.restart(instance);
  }
  private async unexpectedExit(instance: Instance, reason = "Module process exited") {
    if (instance.closing || instance.busy) return;
    instance.busy = true;
    await this.collectExit(instance, reason);
    // Stopped with Chrona (systemd signals the whole control group) or by the supervisor itself: not a module fault.
    const stopped = this.stopped || ["SIGTERM", "SIGINT"].includes(instance.exit?.signal ?? "");
    try {
      await this.close(instance).catch(error => { console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed",
        error: String(error) }));  });
      if (!stopped || instance.stopUnknown) await this.failure(instance, instance.stopUnknown ? String(instance.stopUnknown) : reason);
      if (!instance.stopUnknown) await this.restartCurrent(instance);
    } finally { instance.busy = false; }
  }
  private async collectExit(instance: Instance, reason: string) {
    // Socket close can precede the child's exit notification; collect evidence, never replay the event.
    if (reason === "Module disconnected" && instance.process) await Promise.race([instance.process.exited.catch(error => {
      console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed", error: String(error) }));  }),
      new Promise(resolve => setTimeout(resolve, 50))]);
  }
  private async codeDir(instance: Instance) {
    const { ports } = this;
    const module = await ports.db.module.findUniqueOrThrow({ where: { id: instance.moduleId } });
    if (module.activeHash !== instance.hash || module.status !== "active") throw new Error("Module identity changed before start");

    const codeDir = join(ports.dataDir, "platform/store", instance.hash);
    assertModuleOperation(module, "enable");
    const version = await ports.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: module.id, hash: instance.hash } } });
    if (version.status !== "approved") throw new Error("Module version is not approved");
    await ensureVersionMaterial(moduleContext(ports, instance.scope.workspaceId), version);
    return codeDir;
  }
  private async bindings(workspaceId: string) {
    return Object.fromEntries((await this.ports.db.module.findMany({ where: { workspaceId, status: "active", activeHash: { not: null } },
      select: { id: true, name: true } })).map(row => [row.name, row.id]));
  }
  private async spawn(instance: Instance, sandbox: NonNullable<StewardPorts["sandbox"]>) {
    const { ports, timers } = this, codeDir = await this.codeDir(instance);
    instance.channel = await createModuleChannel<CallScope>({ onCall: (call, scope) => moduleEffects().handleModuleCall(ports, scope ?? {
      ...instance.scope }, call), timers });
    if (this.isStopped() || isClosing(instance)) throw new Error("Module supervisor stopped");
    const dataDir = join(ports.dataDir, "platform/data", instance.moduleId);
    await mkdir(dataDir, { recursive: true });
    const contentDir = instance.manifest.content ? join(ports.dataDir, "platform/content", instance.moduleId) : undefined;
    if (contentDir) await mkdir(contentDir, { recursive: true });
    const bindings = JSON.stringify(await this.bindings(instance.scope.workspaceId));
    const current = await this.getActiveModule(instance.moduleId, instance.hash);
    if (current.workspaceId !== instance.scope.workspaceId || current.name !== instance.manifest.name) throw new Error("Module identity changed before start");
    if (isClosing(instance)) throw new Error("Module instance closed before start");
    const process = sandbox.startModule!({ codeDir, dataDir, contentDir, env: { CHRONA_PUBLIC_URL: ports.publicUrl ?? "",
      CHRONA_KERNEL_URL: ports.kernelUrl ?? "", CHRONA_MODULE_BINDINGS: bindings }, entry: instance.manifest.entry,
      ipcEndpoint: instance.channel.endpoint, ipcToken: instance.channel.token, workspaceId: instance.scope.workspaceId,
      identity: { moduleId: instance.moduleId, name: instance.manifest.name, hash: instance.hash }, network: instance.manifest.effects.includes("network") });
    instance.process = process;
    // Install exit observers before yielding after startModule returns.
    return this.connect(instance, process);
  }
  private async connect(instance: Instance, process: Process) {
    const exited = process.exited.then(exit => { if (!instance.closing) instance.exit = exit; throw new Error("Module process exited"); },
      error => { this.holdUnknown(instance, error); throw error; });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([instance.channel!.ready, exited, new Promise<never>((_, reject) => {
        timeout = this.timers.setTimeout(() => reject(new Error("Module start timeout")), RUN_LIMITS.jobTimeoutMs); })]);
    } finally { if (timeout) this.timers.clearTimeout(timeout); }
    instance.connected = true;
    await recordModuleRecovery(this.ports, { workspaceId: instance.scope.workspaceId, moduleId: instance.moduleId, hash: instance.hash,
      activationId: instance.activationId }).catch(error => console.error(JSON.stringify({ component: "module-supervisor",
      event: "recovery_diagnostic.persist_failed", moduleId: instance.moduleId, hash: instance.hash, error: diagnosticText(String(error), 300) })));
    if (instance.stopUnknown) throw instance.stopUnknown;
    if (instance.exit) throw new Error("Module process exited");
    if (!instance.channel!.connected()) throw new Error("Module disconnected");
    void process.exited.then(() => this.unexpectedExit(instance), error => this.unexpectedExit(instance, String(error))).catch(error => {
      console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed", error: String(error) }));  });
    void instance.channel!.closedWithError.then(error => this.unexpectedExit(instance, error.message)).catch(error => {
      console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed", error: String(error) }));  });
  }
  private async startInstance(instance: Instance) {
    try {
      if (this.stopped || instance.closing) throw new Error("Module supervisor stopped");
      const sandbox = this.ports.sandbox;
      if (!sandbox?.available || !sandbox.startModule) throw new Error("Module sandbox unavailable");
      await this.spawn(instance, sandbox);
    } catch (error) {
      instance.failureEvidence = evidence(instance, String(error));
      await this.close(instance);
      throw error;
    }
  }
  private async getActiveModule(moduleId: string, hash: string) {
    if (this.isStopped()) throw new Error("Module supervisor stopped");
    const module = await this.ports.db.module.findUniqueOrThrow({ where: { id: moduleId } });
    if (this.isStopped()) throw new Error("Module supervisor stopped");

    if (module.status !== "active" || module.activeHash !== hash) throw new Error("Module version is not active");
    return module;
  }
  private async get(moduleId: string, hash: string) {
    const module = await this.getActiveModule(moduleId, hash);
    const evolution = await currentModuleEvolution(this.ports.db, module.workspaceId, moduleId, hash);
    const activationId = evolution?.activationId ?? null;
    const key = keyOf(moduleId, hash, activationId);
    this.assertOwnershipAvailable(moduleId, key);
    this.current.set(moduleId, key);
    const instance = this.instances.get(key);
    if (instance && instance.scope.receiverActivationId !== module.activationId) {
      this.retire(instance);
      throw new Error("Module activation retirement has not confirmed descendant stop");
    }
    return availableInstance(instance) ?? this.createInstance(module, hash, activationId, key);
  }
  private async createInstance(module: { id: string; workspaceId: string; activationId: string }, hash: string, activationId: string | null, key: string) {
    const moduleId = module.id;
    const version = await this.ports.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId, hash } } });
    // Another caller may have finished the same asynchronous lookup.
    if (this.isStopped()) throw new Error("Module supervisor stopped");
    this.assertOwnershipAvailable(moduleId, key);
    const existing = availableInstance(this.instances.get(key));
    if (existing) return existing;
    const manifest = moduleManifestSchema.parse(version.manifest);
    const instance: Instance = { moduleId, hash, activationId, manifest, scope: { workspaceId: module.workspaceId, moduleId, hash,
      receiverActivationId: module.activationId, manifest }, deliveries: new Map(), retiring: false, closing: false, busy: false, activeEvents: 0 };
    this.instances.set(key, instance);
    return instance;
  }
  private async finishBusy(instance: Instance) {
    instance.busy = false;
    if (!isClosing(instance) && (instance.exit || instance.connected && !instance.channel?.connected())) await this.unexpectedExit(instance,
      instance.exit ? "Module process exited" : "Module disconnected");
  }
  private async ensureActive(moduleId: string) {
    const module = await this.ports.db.module.findUnique({ where: { id: moduleId } });
    if (this.stopped || this.restarts.has(moduleId) || module?.status !== "active" || !module.activeHash) return;
    const version = await this.ports.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash: module.activeHash } } });
    if (!moduleManifestSchema.safeParse(version?.manifest).data?.keepAlive) return;
    // Reconciliation defers replacement while the previous owner drains. Direct
    // deliveries still reject until its descendant-stop proof releases ownership.
    const owners = [...this.instances.values()].filter(instance => instance.moduleId === moduleId);
    const unknown = owners.find(instance => instance.stopUnknown);
    if (unknown) throw new Error(unknown.stopUnknown!.message, { cause: unknown.stopUnknown });
    if (owners.some(instance => instance.retiring || instance.closing)) return;
    await this.startKeepAlive(await this.get(moduleId, module.activeHash));
  }
  private async startKeepAlive(instance: Instance) {
    if (instance.start) return;
    instance.busy = true;
    try { await (instance.start = this.startInstance(instance)); }
    catch (error) {
      // A replaced version closed while starting is not a module fault.
      if (instance.retiring) return;
      await this.failure(instance, String(error).slice(0, 2000)); await this.restartCurrent(instance);
    }
    finally { await this.finishBusy(instance); }
  }
  async reconcile() {
    if (this.stopped) return;
    const modules = (await this.ports.db.module.findMany({ where: { status: "active", activeHash: { not: null } } }));
    const active = new Map(modules.map(module => [module.id, module]));
    for (const instance of this.instances.values()) {
      const current = active.get(instance.moduleId);
      if (current?.activeHash !== instance.hash || current.activationId !== instance.scope.receiverActivationId) this.retire(instance);
    }
    for (const module of modules) {
      try { await this.ensureActive(module.id); }
      catch (error) {
        console.error(JSON.stringify({ component: "module-supervisor", event: "reconcile.module_failed",
          moduleId: module.id, module: module.name, error: String(error).slice(0, 2000) }));
      }
    }
    void this.announcements.announce(modules).catch(error => console.error(JSON.stringify({ component: "module-supervisor", event: "activation.failed",
      error: diagnosticText(String(error), 1000) })));
  }
  private async sendEvent(instance: Instance, event: ModuleEvent, workspaceId: string,
    { requested, ...options }: Pick<DeliveryOptions, "dispatch" | "deadline" | "beforeDelivery"> & { requested?: number; scope?: CallScope }) {
    const { manifest } = instance;
    try { await (instance.start ??= this.startInstance(instance)); }
    catch (error) { throw staged(error, "unavailable"); }
    const { timeoutMs, params } = await eventLimits(this.ports, manifest, workspaceId, requested);
    const bindings = await this.bindings(workspaceId);
    return sendModuleEvent(this.ports, instance, { ...event, params, bindings }, timeoutMs, options);
  }
  private async failedDelivery(instance: Instance, event: ModuleEvent, runId: string | undefined, error: unknown) {
    if (error instanceof Error) await this.collectExit(instance, error.message);
    await this.close(instance).catch(error => { console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed",
      error: String(error) }));  });
    await this.failure(instance,
      instance.stopUnknown ? String(instance.stopUnknown) : error instanceof Error ? error.message : String(error), runId, event,
      (error as { stage?: DeliveryStage }).stage);
    if (instance.stopUnknown) throw staged(instance.stopUnknown, (error as { stage?: DeliveryStage }).stage ?? "unavailable");
    await this.restartCurrent(instance);
  }
  private async finishEvent(instance: Instance) {
    if (--instance.activeEvents > 0) return;
    await this.finishBusy(instance);
    if (!isClosing(instance) && !instance.manifest.keepAlive) {
      if (instance.idle) this.timers.clearTimeout(instance.idle);
      instance.idle = this.timers.setTimeout(() => {
        if (instance.deliveries.size || instance.activeEvents) return;
        void this.close(instance).catch(error => this.failure(instance, String(error))).catch(error => {
          console.error(JSON.stringify({ component: "module-supervisor", event: "idle_close_failed", error: String(error) }));
        });
      }, this.idleMs);
    }
  }
  private async assertCurrentActivation(instance: Instance) {
    const { moduleId, hash } = instance;
    const module = await this.ports.db.module.findUniqueOrThrow({ where: { id: moduleId } });
    const evolution = await currentModuleEvolution(this.ports.db, module.workspaceId, moduleId, hash);
    if (this.stopped || instance.closing || module.status !== "active" || module.activeHash !== hash ||
      module.activationId !== instance.scope.receiverActivationId || (evolution?.activationId ?? null) !== instance.activationId) {
      await this.close(instance);
      throw Object.assign(staged(new Error("Module activation changed before event delivery"), "unavailable"), { staleActivation: true });
    }
    return module;
  }
  private async deliverEvent(instance: Instance, event: ModuleEvent, { chain = [], path = [], timeoutMs, deadline, validateResult, beforeDelivery,
    dispatch, private: privateTransport, retainOutput, retainHistory }: DeliveryOptions, delivery: Delivery): Promise<Reply> {
    if (instance.idle) this.timers.clearTimeout(instance.idle);
    const { moduleId, hash } = instance, module = await this.assertCurrentActivation(instance);
    // Admission/metadata rejection is not a real execution result.
    await validateTrigger(this.ports, instance, event);
    try { await beforeDelivery?.(); } catch (error) { throw staged(error, "unavailable"); }
    // Budget reservations require this exact event row; omit only its result body.
    if (retainHistory === false && instance.manifest.model) { retainHistory = true; retainOutput = false; }
    const run = retainHistory === false ? { id: randomUUID() } : await this.ports.db.moduleRun.create({ data: { moduleId, hash,
      triggerId: triggerKey(event), firedAt: new Date(event.trigger.firedAt), exitCode: -1, createdAt: this.ports.now() } });
    delivery.runId = run.id;
    this.deliveryRuns.set(run.id, delivery);
    instance.busy = true;
    instance.activeEvents++;
    const scope: CallScope = { ...instance.scope, moduleRunId: run.id,
      eventKey: `${event.trigger.id}:${event.trigger.firedAt}`, chain, path };
    try {
      const reply = await this.sendEvent(instance, event, module.workspaceId, { requested: timeoutMs, dispatch, scope, deadline, beforeDelivery });
      const succeeded = await recordEventResult(this.ports, { instance, event, workspaceId: module.workspaceId, runId: run.id, reply, validateResult,
        private: privateTransport, retainOutput, retainHistory });
      if (succeeded) this.backoffFailures.set(keyOf(instance.moduleId, instance.hash, instance.activationId), 0);
      return reply;
    } catch (error) {
      await this.handleDeliveryFailure({ instance, event, runId: run.id, error, retainHistory, privateTransport });
      throw deliveryFailure(error, privateTransport);
    } finally { await this.finishEvent(instance); }
  }
  private async handleDeliveryFailure({ instance, event, runId, error, retainHistory, privateTransport }: {
    instance: Instance; event: ModuleEvent; runId: string; error: unknown; retainHistory?: boolean; privateTransport?: boolean;
  }) {
      if ((error as { staleActivation?: boolean }).staleActivation) throw error;
      // A bounded private observation may abandon a result while the application serves other work.
      if (retainHistory === false && privateTransport && error instanceof ModuleEventTimeout) return;
      if (isHandlerRejection(error) || (error as { deliveryRejected?: boolean }).deliveryRejected) {
        // A validated application rejection (invalid input, conflict, permission, capacity)
        // completes this call; the SDK process remains healthy and can serve the next one.
        if (retainHistory !== false) await this.ports.db.moduleRun.update({ where: { id: runId }, data: handlerFailureData(error, privateTransport) });
      } else await this.failedDelivery(instance, event, retainHistory === false ? undefined : runId,
        privateTransport ? staged(new Error("Private operation failed"), (error as { stage?: DeliveryStage }).stage ?? "lost") : error);
  }
  /** Tool calls can overlap; lifecycle events wait for all previously admitted deliveries. */
  async deliver(moduleId: string, hash: string, event: ModuleEvent, options: DeliveryOptions = {}): Promise<Reply> {
    // A new request must not bypass recovery backoff or count as another failed execution.
    if (this.restarts.has(moduleId)) throw staged(new Error("模块正在等待恢复，请稍后查看诊断状态"), "unavailable");
    const instance = await this.get(moduleId, hash).catch(error => {
      throw staged(options.private ? new Error("Private operation unavailable") : error, "unavailable"); });
    // A long-lived provider can print a previously received token on a later exit.
    // Once it has handled private transport, suppress its process output for its lifetime.
    if (options.private) instance.privateTransport = true;
    if (instance.idle) this.timers.clearTimeout(instance.idle);
    if (options.activationId !== undefined &&
      options.activationId !== instance.activationId) throw staged(new Error("Module activation changed before event delivery"), "unavailable");
    return trackDelivery(instance, event, this.deliveryRuns, options.callerRunId, delivery => this.deliverEvent(instance, event, options, delivery));
  }
  /** Authenticated HTTP endpoint of the active module serving path; null when unavailable. */
  async listener(path: string) {
    const listener = await approvedModuleListener(this.ports.db, path);
    if (!listener || this.stopped || this.restarts.has(listener.moduleId)) return null;
    const { moduleId, hash, publicAccess } = listener;
    try {
      const instance = await this.get(moduleId, hash);
      if (instance.idle) this.timers.clearTimeout(instance.idle);
      await (instance.start ??= this.startInstance(instance));
      const endpoint = await (instance.httpReady ??= moduleHttpReady(instance.channel!, this.timers));
      await this.assertCurrentActivation(instance);
      return { ...endpoint, publicAccess };
    } catch (error) {
      console.error(JSON.stringify({ component: "module-supervisor", event: "listener.failed", moduleId, hash, path, error: diagnosticText(String(error), 1000) }));
      return null;
    }
  }
  status(moduleId: string, hash: string | null, keepAlive: boolean) {
    const held = [...this.instances.values()].find(instance => instance.moduleId === moduleId && instance.stopUnknown);
    if (held) return { state: "unknown" as const, pid: held.process?.pid ?? null, error: diagnosticText(String(held.stopUnknown), 1000) };
    const stopping = [...this.instances.values()].find(instance => instance.moduleId === moduleId && (instance.retiring || instance.closing));
    if (stopping) return { state: "stopping" as const, pid: stopping.process?.pid ?? null };
    if (!this.started || this.stopped) return { state: "unobserved" as const, pid: null };
    if (this.restarts.has(moduleId)) return { state: "backoff" as const, pid: null };
    const currentKey = this.current.get(moduleId), instance = currentKey ? this.instances.get(currentKey) : undefined;
    return instanceStatus(instance, hash, keepAlive);
  }
  async start() {
    if (this.started) return;
    this.stopped = false; this.started = true;
    const loop = async () => {
      try { await this.reconcile(); }
      finally {
        if (!this.stopped) this.poll = this.timers.setTimeout(() => {
          void loop().catch(error => console.error(JSON.stringify({ component: "module-supervisor",
            event: "reconcile.loop_failed", error: String(error).slice(0, 2000) })));
        }, 30_000);
      }
    };
    await loop();
  }
  /** Removal waits for this app's in-flight event and confirmed process exit before copying data. */
  async settleModule(moduleId: string) {
    const instances = [...this.instances.values()].filter(instance => instance.moduleId === moduleId);
    await Promise.all(instances.map(async instance => {
      instance.retiring = true;
      await instance.start?.catch(error => { console.error(JSON.stringify({ component: "module-supervisor", event: "operation.failed",
        error: String(error) }));  });
      await Promise.allSettled([...instance.deliveries.keys()]);
      await this.close(instance);
    }));
  }
  async stop() {
    this.stopped = true; this.started = false;
    if (this.poll) this.timers.clearTimeout(this.poll);
    for (const timer of this.restarts.values()) this.timers.clearTimeout(timer);
    this.restarts.clear();
    const results = await Promise.allSettled([...this.instances.values()].map(async instance => {
      try { await this.close(instance); }
      catch (error) {
        console.error(JSON.stringify({ component: "module-supervisor", event: "module.shutdown.failed",
          module: instance.manifest.name, moduleId: instance.moduleId, hash: instance.hash, pid: instance.process?.pid ?? null,
          error: diagnosticText(String(error), 2000) }));
        throw error;
      } finally { await instance.start?.catch(error => { console.error(JSON.stringify({ component: "module-supervisor",
        event: "operation.failed", error: String(error) }));  }); }
    }));
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Module shutdown could not confirm descendant stop");
    this.current.clear();
  }
}

export function createModuleSupervisor(ports: StewardPorts, { timers = globalThis, idleMs = 10 * 60_000, backoffMs = 1000 }: Options = {}) {
  const runtime = new ModuleSupervisor(ports, timers, idleMs, backoffMs);
  // Preserve the closure API: consumers may extract methods without a receiver.
  return { liveHashes: runtime.liveHashes.bind(runtime), hasProcessUsing: runtime.hasProcessUsing.bind(runtime), deliver: runtime.deliver.bind(runtime),
    reconcile: runtime.reconcile.bind(runtime), listener: runtime.listener.bind(runtime),
    status: runtime.status.bind(runtime), start: runtime.start.bind(runtime), stop: runtime.stop.bind(runtime),
      settleModule: runtime.settleModule.bind(runtime) };
}
