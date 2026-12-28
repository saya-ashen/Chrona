import { finishRunIn, runExpired, type StopEvidence } from "./run-finish";
import { liveRuns } from "./run-live";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Prisma } from "@chrona/db";
import type { ProviderAdapter, RunLane, RunTrigger } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { currentRelease } from "../modules/generation-runtime";
import { audit } from "../audit";
import { StewardError } from "../errors";
import { requireRuntimeMember } from "../modules/module-owner";
import { CallError } from "../modules/module-call-error";
import { assertRunOwner, authenticateRun } from "./run-auth";
import { assertProviderBinding, bindQueuedProviderIn, providerCompletionBudgetSchema } from "../agent/agent-provider";

export { liveRuns } from "./run-live";

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export { authenticateRun } from "./run-auth";
type EnqueueRun = { sessionId?: string; lane: RunLane; trigger: RunTrigger; prompt: string; label?: string | null; cwd?: string;
  providerId?: string; providerOptions?: Prisma.InputJsonObject; deadlineAt?: Date };
type RunRow = Prisma.RunGetPayload<{ include: { session: true } }>;
type RunOutcome = Awaited<ReturnType<ProviderAdapter["start"]>["done"]>;

async function claimTimeout(tx: Prisma.TransactionClient, run: RunRow, minutes: number | null) {

  await assertRunOwner(tx, run);
  const binding = await tx.agentRunProvider.findUnique({ where: { runId: run.id } });
  if (binding) await assertProviderBinding(tx, run.workspaceId, binding);
  let timeoutMs = minutes === null ? null : minutes * 60_000;
  if (binding?.kind === "completion") {
    const budget = providerCompletionBudgetSchema.parse(binding.completion);
    if (budget.limits.eventTimeoutMs !== undefined) timeoutMs = Math.min(timeoutMs ?? Infinity, budget.limits.eventTimeoutMs);
  }
  return timeoutMs;
}

export function createRuns(ports: StewardPorts, workspaceId: string) {
  const runs = new RunService(ports, workspaceId);
  return { enqueue: runs.enqueue.bind(runs), claimNext: runs.claimNext.bind(runs), finish: runs.finish.bind(runs),
    finishRunIn: runs.finishRunIn.bind(runs), expireLeases: runs.expireLeases.bind(runs),
    authenticate: (token: string) => authenticateRun(ports.db, token, ports.now()) };
}
class RunService {
  constructor(private readonly ports: StewardPorts, private readonly workspaceId: string) {}
  private async enqueueContext(tx: Prisma.TransactionClient, sessionId: string | undefined) {
    const { workspaceId } = this;
    const context = sessionId ? await tx.agentContext.findFirst({ where: { id: sessionId, workspaceId, status: "active" } }) : null;
    if (!context) throw new StewardError(sessionId ? "not_found" : "invalid", "Active Agent context not found");
    if (!context.moduleId) throw new StewardError("forbidden", "Agent context owner is missing");
    await requireRuntimeMember(tx, workspaceId, { moduleId: context.moduleId, hash: context.hash });
    return context;
  }
  async enqueue(input: EnqueueRun, tx?: Prisma.TransactionClient): Promise<Prisma.RunGetPayload<Record<string, never>>> {
    const { ports, workspaceId } = this;
    if (!tx) {
      const context = await this.enqueueContext(ports.db, input.sessionId);
      const cwd = input.cwd ?? join(ports.dataDir, "sessions", context.id);
      await mkdir(cwd, { recursive: true });
      return ports.db.$transaction(writer => this.enqueue({ ...input, cwd }, writer));
    }
    await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
    const context = await this.enqueueContext(tx, input.sessionId);
    if (ports.restarting?.has("*") || ports.restarting?.has(context.moduleId!)) throw new StewardError("conflict", "Application restarting");
    const cwd = input.cwd ?? join(ports.dataDir, "sessions", context.id);
    const { providerId, providerOptions, ...record } = input;
    const run = await tx.run.create({ data: { ...record, workspaceId, provider: "unconfigured",
      tokenHash: hash(randomBytes(32).toString("hex")), cwd, createdAt: ports.now() } });
    // Public Agent admission writes its explicitly selected binding in this same transaction.
    if (!context.providerId) {
      await bindQueuedProviderIn(tx, workspaceId, run.id, providerId, providerOptions);
      if (ports.restarting && await tx.agentRunProvider.count({ where: { runId: run.id, moduleId: { in: [...ports.restarting] } } })) {
        throw new StewardError("conflict", "Provider restarting");
      }
    }
    return run;
  }
  private async claimQueued(tx: Prisma.TransactionClient, run: RunRow, now: Date, timeoutMinutes: number | null) {
    let timeoutMs;
    try { timeoutMs = await claimTimeout(tx, run, timeoutMinutes); }
    catch (error) {
      if (!(error instanceof CallError)) throw error;
      await this.finishRunIn(tx, run.id, { outcome: "failed", sessionId: null, error: error.message }, now, "never_started");
      return null;
    }
    const token = randomBytes(32).toString("hex");
    const expires = Math.min(run.deadlineAt?.getTime() ?? Infinity, timeoutMs === null ? Infinity : now.getTime() + timeoutMs);
    const deadlineAt = Number.isFinite(expires) ? new Date(expires) : null;
    if (!(await tx.run.updateMany({ where: { id: run.id, status: "queued" }, data: { status: "running", tokenHash: hash(token),
      startedAt: now, deadlineAt, leaseUntil: deadlineAt } })).count) return null;
    await audit(tx, { workspaceId: this.workspaceId, actor: "chrona", kind: "run_claimed", subjectId: run.id, details: { lane: run.lane } });
    return { ...run, status: "running", startedAt: now, deadlineAt, leaseUntil: deadlineAt, token, runId: run.id };
  }
  async claimNext(lane: RunLane, now = this.ports.now()): Promise<(RunRow & { token: string; runId: string; startedAt: Date;
    deadlineAt: Date | null; leaseUntil: Date | null }) | null> {
    return this.ports.db.$transaction(async tx => {
      const { workspaceId } = this;
      await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
      const timeoutMinutes = (await currentRelease(tx, workspaceId))?.manifest.kernel.runTimeoutMinutes ?? null;
      // A queued lease from the former daily quota must not delay a Run.
      const waiting = { workspaceId, lane, status: "queued" };
      for (const run of await tx.run.findMany({ where: waiting, include: { session: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })) {
        if (runExpired(run, now)) {
          await this.finishRunIn(tx, run.id, { outcome: "timed_out", sessionId: null, error: "Run deadline expired before start" }, now, "never_started");
          continue;
        }
        if ((run.session && run.session.status !== "active") || run.cancelRequestedAt) {
          await this.finishRunIn(tx, run.id, { outcome: "failed", sessionId: null, error: "Run session ended or owner cancelled" }, now, "never_started");
          continue;
        }
        if (run.sessionId && await tx.run.count({ where: { workspaceId, sessionId: run.sessionId, OR: [{ status: "running" }, {
          stopStatus: "unknown" }] } })) continue;
        const claimed = await this.claimQueued(tx, run, now, timeoutMinutes);
        if (claimed) return claimed;
      }
      return null;
    });
  }
  async finish(runId: string, outcome: RunOutcome, options: { stopEvidence?: StopEvidence } = {}) {
    const finalized = await this.ports.db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${this.workspaceId}`;
      return this.finishRunIn(tx, runId, outcome, this.ports.now(), options.stopEvidence);
    });
    if (!finalized) return false;
    liveRuns.delete(runId);
    await this.ports.onRunFinished?.(this.workspaceId, runId);
    return true;
  }
  async finishRunIn(tx: Prisma.TransactionClient, runId: string, outcome: RunOutcome, now: Date, evidence?: StopEvidence): Promise<boolean> {
    return finishRunIn(tx, this.workspaceId, runId, outcome, { now, evidence });
  }
  async expireLeases(now = this.ports.now()) {
    const rows = await this.ports.db.run.findMany({ where: { workspaceId: this.workspaceId, status: "running", OR: [{ leaseUntil: {
      lte: now } }, { deadlineAt: { lte: now } }] } });
    for (const row of rows) {
      const expired = await this.ports.db.$transaction(async tx => {
        await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${this.workspaceId}`;
        const current = await tx.run.findFirst({ where: { id: row.id, workspaceId: this.workspaceId, status: "running" } });
        return !!current && runExpired(current, now);
      });
      if (!expired) continue;
      try { await liveRuns.get(row.id)?.abort(); }
      catch (error) { console.error(JSON.stringify({ component: "runs", event: "expired_run_abort.failed", runId: row.id, error: String(error) })); }
      await this.finish(row.id, { outcome: "timed_out", sessionId: null, error: "Run lease expired" });
    }
    return rows.length;
  }
}
