import { installTestModuleVersion, seedTestGeneration } from "../__testing__/module-release-test-fixture";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { admitContextPrimitive, ownedRun, view, type ModulePrincipal } from "../agent/agent-context";
import { createRuns, liveRuns } from "./runs";
import { admissionProvider, testProviderPorts } from "../__testing__/test-provider";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { notices } from "../__testing__/test-notices";
import { assertTerminalRecordsReleaseQuota, assertExplicitRetryIssuesFreshAttempt, assertInterleavedSettlementConverges } from "../__testing__/state-machine-invariants";
let db: ReturnType<typeof testDb>, ports: StewardPorts, workspaceId: string, time: Date, principal: ModulePrincipal;
let sessionId: string | undefined;
beforeEach(async () => {
  sessionId = undefined;
  db = testDb(); time = new Date("2026-10-15T04:00:00Z");
  workspaceId = (await db.workspace.create({ data: { name: "recovery" } })).id;
  ports = await testProviderPorts({ db, dataDir: await mkdtemp(join(tmpdir(), "chrona-recovery-")), now: () => time, publicUrl: null, provider: admissionProvider });
  const module = await db.module.create({ data: { workspaceId, name: "recovery-app" } });
  const hash = await installTestModuleVersion(ports, module, { manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", keepAlive: true, effects: [], uses: ["agent.run", "agent.stop"], tests: ["test.ts"] });
  principal = { workspaceId, ownerId: "owner", caller: { kind: "module", moduleId: module.id, hash } };
});
afterEach(async () => {
  liveRuns.clear();
  await moduleSupervisor(ports).stop();
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  await db.$disconnect();
  await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true });
  await rm(ports.dataDir, { recursive: true, force: true });
});
async function queueContext(requestKey = "run") {
  const admitted = await admitContextPrimitive(ports, principal, "run", { contextId: sessionId, requestKey, lane: "foreground",
    prompt: "Keep this", tools: [], attachments: [] }) as { runId: string; contextId: string };
  sessionId ??= admitted.contextId;
  return admitted;
}
test("a context retains one execution identity and rejects another owner or detached module", async () => {
  const { runId, contextId } = await queueContext();
  expect(await db.agentContext.findUniqueOrThrow({ where: { id: contextId } })).toMatchObject({ workspaceId, ownerId: principal.ownerId,
    moduleId: principal.caller.moduleId, hash: principal.caller.hash, status: "active", cwd: join(ports.dataDir, "sessions", contextId) });
  await expect(ownedRun(db, { ...principal, ownerId: "another-owner" }, runId)).rejects.toMatchObject({ code: "not_found" });
  expect(await db.agentContext.count({ where: { workspaceId } })).toBe(1);
  await db.agentContext.update({ where: { id: contextId }, data: { moduleId: null } });
  await expect(ownedRun(db, principal, runId)).rejects.toMatchObject({ code: "not_found" });
  await expect(createRuns(ports, workspaceId).enqueue({ sessionId: contextId, lane: "foreground", trigger: "source", prompt: "Detached module" })).rejects.toMatchObject({ code: "forbidden" });
});

test.each(["failed", "unavailable"] as const)("Agent context %s preserves continuation but only its application can request another attempt", async outcome => {
  const runs = createRuns(ports, workspaceId);
  await queueContext();
  const run = (await runs.claimNext("foreground"))!;
  await writeFile(join(run.cwd, "draft.txt"), "kept");
  await runs.finish(run.id, { outcome, sessionId: "provider-context", error: "Synthetic" }, { stopEvidence: "provider_exited" });
  expect(view(await ownedRun(ports.db, principal, run.id))).toMatchObject({ status: outcome === "unavailable" ? "provider_unavailable" : outcome, active: false });
  expect((await db.agentContext.findUniqueOrThrow({ where: { id: sessionId } })).providerSessionId).toBe("provider-context");
  expect(await readFile(join(run.cwd, "draft.txt"), "utf8")).toBe("kept");
  time = new Date(time.getTime() + 86400_000);
  expect(await runs.claimNext("foreground")).toBeNull();
  expect(await db.audit.count({ where: { kind: "run_continuation" } })).toBe(0);
  expect(await notices(db)).toHaveLength(0);
  await expect(runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
  const retry = await queueContext("application-retry");
  const claimed = (await runs.claimNext("foreground"))!;
  expect(claimed).toMatchObject({ id: retry.runId, sessionId, cwd: run.cwd, prompt: "Keep this" });
});
test("unknown Agent stop holds the context until actual Provider exit, without automatic retry", async () => {
  const runs = createRuns(ports, workspaceId);
  await queueContext();
  const run = (await runs.claimNext("foreground"))!;
  expect(run).toMatchObject({ deadlineAt: null, leaseUntil: null });
  time = new Date(time.getTime() + 21 * 60_000);
  await runs.finish(run.id, { outcome: "failed", sessionId: null, error: "Interrupted" });
  expect(view(await ownedRun(ports.db, principal, run.id))).toMatchObject({ status: "unknown", active: true });
  await expect(queueContext("blocked-retry")).rejects.toMatchObject({ code: "conflict" });
  expect(await runs.claimNext("foreground")).toBeNull();
  await runs.finish(run.id, { outcome: "failed", sessionId: "provider-context", error: "Interrupted" }, { stopEvidence: "provider_exited" });
  expect(view(await ownedRun(ports.db, principal, run.id))).toMatchObject({ status: "failed", active: false });
  expect(await db.run.count({ where: { status: "queued" } })).toBe(0);
  await queueContext("confirmed-retry");
  expect(await runs.claimNext("foreground")).not.toBeNull();
});
test.each(["acknowledged", "failed"] as const)("expired Agent lease retains unknown stop after an %s abort until Provider exit", async abortResult => {
  await seedTestGeneration(ports, workspaceId, ["recovery-app", "test-provider"], [], { runTimeoutMinutes: 1 });
  const runs = createRuns(ports, workspaceId);
  await queueContext();
  const run = (await runs.claimNext("foreground"))!;
  const observed: string[] = [];
  ports.onRunFinished = async (_, id) => { observed.push(view(await ownedRun(db, principal, id)).status); };
  let aborts = 0;
  liveRuns.set(run.id, {
    done: new Promise(() => {}), inject: async () => {},
    async abort() {
      aborts++;
      if (abortResult === "failed") throw new Error("Provider abort acknowledgement lost");
    },
  });
  const deadline = run.deadlineAt!.getTime();
  time = new Date(deadline - 1);
  expect(await runs.expireLeases()).toBe(0);
  expect(aborts).toBe(0);
  expect((await runs.authenticate(run.token)).run.id).toBe(run.id);
  time = new Date(deadline);
  await expect(runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
  expect(await runs.expireLeases()).toBe(1);
  expect(view(await ownedRun(db, principal, run.id))).toMatchObject({ status: "unknown", active: true });
  await expect(queueContext("blocked-retry")).rejects.toMatchObject({ code: "conflict" });
  expect(await runs.claimNext("foreground")).toBeNull();
  time = new Date(deadline + 1);
  expect(await runs.expireLeases()).toBe(0);
  const outcome = { outcome: "finished", sessionId: null, error: null } as const;
  await runs.finish(run.id, outcome, { stopEvidence: "provider_exited" });
  await runs.finish(run.id, outcome, { stopEvidence: "provider_exited" });
  expect(view(await ownedRun(db, principal, run.id))).toMatchObject({ status: "timed_out", active: false });
  expect(observed).toEqual(["unknown", "timed_out"]);
  expect(aborts).toBe(1);
  expect(await runs.claimNext("foreground")).toBeNull();
});
test("stop authority survives diagnostic edits and audit deletion; error wording alone never occupies capacity", async () => {
  const runs = createRuns(ports, workspaceId);
  await queueContext();
  const run = (await runs.claimNext("foreground"))!;
  await runs.finish(run.id, { outcome: "failed", sessionId: null, error: "lost process" });
  await db.run.update({ where: { id: run.id }, data: { error: "different diagnostic" } });
  await db.audit.deleteMany();
  expect(view(await ownedRun(ports.db, principal, run.id))).toMatchObject({ status: "unknown", active: true });
  await expect(queueContext("still-blocked")).rejects.toMatchObject({ code: "conflict" });
  await runs.finish(run.id, { outcome: "failed", sessionId: null, error: "Execution stop is unconfirmed" }, { stopEvidence: "provider_exited" });
  expect(view(await ownedRun(ports.db, principal, run.id))).toMatchObject({ status: "failed", active: false });
  await queueContext("confirmed");
  expect(await runs.claimNext("foreground")).not.toBeNull();
});

test("confirmed terminal Runs release foreground capacity across repeated admissions", async () => {
  const runs = createRuns(ports, workspaceId);
  await assertTerminalRecordsReleaseQuota({
    quota: 1,
    extra: 2,
    async allocate(index) {
      const queued = await queueContext(`quota-${index}`);
      const claimed = await runs.claimNext("foreground");
      expect(claimed?.id).toBe(queued.runId);
      expect(await runs.claimNext("foreground")).toBeNull();
      return queued.runId;
    },
    async settleTerminal(runId) {
      await runs.finish(runId, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
      expect(view(await ownedRun(db, principal, runId))).toMatchObject({ status: "finished", active: false });
    },
  });
});

test("an explicit application retry claims a fresh Run and capability after failure", async () => {
  const runs = createRuns(ports, workspaceId), claims = new Set<string>();
  await assertExplicitRetryIssuesFreshAttempt({
    async runFailingAttempt() {
      const queued = await queueContext("first-failure");
      const claimed = (await runs.claimNext("foreground"))!;
      expect(claimed.id).toBe(queued.runId);
      claims.add(claimed.id);
      await runs.finish(claimed.id, { outcome: "failed", sessionId: null, error: "fixture failure" }, { stopEvidence: "provider_exited" });
      return claimed;
    },
    async retry(failed) {
      const queued = await queueContext("explicit-retry");
      const claimed = (await runs.claimNext("foreground"))!;
      expect(claimed.id).toBe(queued.runId);
      expect(claimed.id).not.toBe(failed.id);
      expect(claimed.token).not.toBe(failed.token);
      await expect(runs.authenticate(failed.token)).rejects.toMatchObject({ code: "forbidden" });
      expect(await runs.authenticate(claimed.token)).toMatchObject({ run: { id: claimed.id } });
      claims.add(claimed.id);
    },
    observedDownstreamAttempts: () => claims.size,
  });
});

test("an idle Provider cannot confirm a cancelled Run until its process stops", async () => {
  const runs = createRuns(ports, workspaceId);
  await queueContext("idle-cancelled");
  const run = (await runs.claimNext("foreground"))!;
  await db.run.update({ where: { id: run.id }, data: { cancelRequestedAt: ports.now() } });
  const outcome = { outcome: "finished" as const, sessionId: null, error: null };
  await runs.finish(run.id, outcome, { stopEvidence: "provider_idle" });
  expect(view(await ownedRun(db, principal, run.id))).toMatchObject({ status: "unknown", active: true });
  await runs.finish(run.id, outcome, { stopEvidence: "provider_exited" });
  expect(view(await ownedRun(db, principal, run.id))).toMatchObject({ status: "cancelled", active: false });
});

test.each(["unrequested", "expired", "requested"] as const)("[KERNEL-199] native turn settlement with %s cancellation", async state => {
  const runs = createRuns(ports, workspaceId);
  await queueContext(`native-cancel-${state}`);
  const run = (await runs.claimNext("foreground"))!;
  if (state !== "unrequested") await db.run.update({ where: { id: run.id }, data: { cancelRequestedAt: ports.now(),
    ...(state === "expired" ? { leaseUntil: ports.now() } : {}) } });
  const outcome = { outcome: "failed" as const, sessionId: "native-session", error: "Native turn stopped" };
  await runs.finish(run.id, outcome, { stopEvidence: "turn_cancelled" });
  const expectRun = () => ownedRun(db, principal, run.id).then(view);
  if (state === "requested") {
    expect(await expectRun()).toMatchObject({ status: "cancelled", active: false });
    return;
  }
  expect(await expectRun()).toMatchObject({ status: "unknown", active: true });
  await runs.finish(run.id, outcome, { stopEvidence: "turn_cancelled" });
  expect(await expectRun()).toMatchObject({ status: "unknown", active: true });
  await runs.finish(run.id, outcome, { stopEvidence: "provider_exited" });
  expect((await expectRun()).active).toBe(false);
});

test("cancellation and observer loss converge once the Provider exits", async () => {
  const runs = createRuns(ports, workspaceId);
  const result = await assertInterleavedSettlementConverges({
    async beginRequest(scenario) {
      await queueContext(`interleaved-${scenario}`);
      return (await runs.claimNext("foreground"))!;
    },
    async resolveExternally(run) {
      await runs.finish(run.id, { outcome: "failed", sessionId: null, error: "Observer disconnected" });
    },
    async enterWaiting(run, scenario) {
      expect(await admitContextPrimitive(ports, principal, "interrupt", { runId: run.id, requestKey: `stop-${scenario}` })).toMatchObject({ perform: true });
      await expect(runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
    },
    async readFinalState(run) {
      expect(view(await ownedRun(db, principal, run.id))).toMatchObject({ status: "unknown", active: true });
      await runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
      const current = view(await ownedRun(db, principal, run.id));
      return { status: current.status, active: current.active };
    },
    isStuckWaiting: state => state.active,
  });
  expect(result.ordered).toEqual({ status: "cancelled", active: false });
  expect(await runs.claimNext("foreground")).toBeNull();
});
