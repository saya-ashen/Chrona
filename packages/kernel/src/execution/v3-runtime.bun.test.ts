import { seedTestGeneration } from "../__testing__/module-release-test-fixture";
import { createTestAgentContext } from "../__testing__/test-provider";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertPoisonedHeadDoesNotStarveTail } from "../__testing__/state-machine-invariants";
import { createRuns } from "./runs";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
let db: ReturnType<typeof testDb>, ports: StewardPorts, workspaceId: string, sessionId: string;
beforeEach(async () => {
  db = testDb(); workspaceId = (await db.workspace.create({ data: { name: "runtime" } })).id;

  ports = { db, dataDir: await mkdtemp(join(tmpdir(), "chrona-runtime-")), now: () => new Date("2026-10-15T04:00:00Z"), publicUrl: null };
  sessionId = (await createTestAgentContext(ports, workspaceId)).id;
});
afterEach(async () => {
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  await db.$disconnect();
  await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true });
  await rm(ports.dataDir, { recursive: true, force: true });
});
test("[KERNEL-230] lease deadlines ignore changes to the settings projection", async () => {
  const runs = createRuns(ports, workspaceId);
  await runs.enqueue({ sessionId, lane: "foreground", trigger: "message", prompt: "Work" });
  await db.workspace.update({ where: { id: workspaceId }, data: { settings: { runTimeoutMinutes: 5 } } });
  expect(await runs.claimNext("foreground")).toMatchObject({ deadlineAt: null, leaseUntil: null });
});
test("run cwd and context belong to the session", async () => {
  const run = await createRuns(ports, workspaceId).enqueue({ sessionId, lane: "foreground", trigger: "message", prompt: "Work" });
  expect(run.cwd).toBe(join(ports.dataDir, "sessions", sessionId));
});
test.each(["foreground", "background"] as const)("%s defaults to no deadline past the former limits", async lane => {
  const runs = createRuns(ports, workspaceId), started = ports.now();
  await runs.enqueue({ sessionId, lane, trigger: "message", prompt: "Long work" });
  const run = (await runs.claimNext(lane))!;
  expect(run).toMatchObject({ deadlineAt: null, leaseUntil: null });
  ports.now = () => new Date(started.getTime() + 21 * 60_000);
  expect(await runs.expireLeases()).toBe(0);
  expect((await runs.authenticate(run.token)).run.id).toBe(run.id);
  expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "running", deadlineAt: null, leaseUntil: null });
});
test.each(["foreground", "background"] as const)("%s uses the setting at claim; clearing only affects new claims", async lane => {
  const runs = createRuns(ports, workspaceId), started = ports.now();
  await runs.enqueue({ sessionId, lane, trigger: "message", prompt: "Configured work" });
  await seedTestGeneration(ports, workspaceId, ["context-test-owner"], [], { runTimeoutMinutes: 2 });
  const bounded = (await runs.claimNext(lane))!;
  const boundary = new Date(started.getTime() + 2 * 60_000);
  expect(bounded).toMatchObject({ deadlineAt: boundary, leaseUntil: boundary });
  await seedTestGeneration(ports, workspaceId, ["context-test-owner"]);
  expect(await db.run.findUniqueOrThrow({ where: { id: bounded.id } })).toMatchObject({ deadlineAt: boundary, leaseUntil: boundary });
  ports.now = () => new Date(boundary.getTime() - 1);
  expect((await runs.authenticate(bounded.token)).run.id).toBe(bounded.id);
  expect(await runs.expireLeases()).toBe(0);
  ports.now = () => boundary;
  await expect(runs.authenticate(bounded.token)).rejects.toMatchObject({ code: "forbidden" });
  expect(await runs.expireLeases()).toBe(1);
  expect(await db.run.findUniqueOrThrow({ where: { id: bounded.id } })).toMatchObject({ status: "failed", stopStatus: "unknown" });
  expect(await runs.claimNext(lane)).toBeNull();
  await runs.finish(bounded.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  expect((await db.run.findUniqueOrThrow({ where: { id: bounded.id } })).status).toBe("timed_out");
  await runs.enqueue({ sessionId, lane, trigger: "message", prompt: "Unlimited work" });
  const unlimited = (await runs.claimNext(lane))!;
  expect(unlimited).toMatchObject({ deadlineAt: null, leaseUntil: null });
  await seedTestGeneration(ports, workspaceId, ["context-test-owner"], [], { runTimeoutMinutes: 1 });
  ports.now = () => new Date(boundary.getTime() + 21 * 60_000);
  expect(await runs.expireLeases()).toBe(0);
  expect((await runs.authenticate(unlimited.token)).run.id).toBe(unlimited.id);
});
test("one session never runs two lanes concurrently; other sessions remain independent", async () => {
  const runs = createRuns(ports, workspaceId);
  await runs.enqueue({ sessionId, lane: "foreground", trigger: "message", prompt: "One" });
  await runs.enqueue({ sessionId, lane: "background", trigger: "schedule", prompt: "Two" });
  expect(await runs.claimNext("foreground")).not.toBeNull();
  expect(await runs.claimNext("background")).toBeNull();
  const other = await createTestAgentContext(ports, workspaceId);
  await runs.enqueue({ sessionId: other.id, lane: "background", trigger: "schedule", prompt: "Separate" });
  expect((await runs.claimNext("background"))?.sessionId).toBe(other.id);
});
test("old daily quotas and a deferred queued lease do not delay a Run", async () => {
  const runs = createRuns(ports, workspaceId);
  const startedAt = ports.now();
  await db.workspace.update({ where: { id: workspaceId }, data: { settings: { runLimits: { maxRunsPerSessionPerDay: 24, maxRunsPerDay: 200 } } } });
  await db.run.createMany({ data: Array.from({ length: 201 }, (_, index) => ({ workspaceId, sessionId, lane: "foreground",
    trigger: "message", status: "finished", provider: "fixture", tokenHash: `history-${index}`, cwd: "unused", prompt: "", startedAt, endedAt: startedAt })) });
  const queued = await runs.enqueue({ sessionId, lane: "foreground", trigger: "message", prompt: "Continue" });
  await db.run.update({ where: { id: queued.id }, data: { leaseUntil: new Date(startedAt.getTime() + 86_400_000) } });
  expect(await runs.claimNext("foreground")).toMatchObject({ id: queued.id, startedAt, leaseUntil: null });
});

for (const cwd of [undefined, "prepared"] as const) test(`Run binds ${cwd ?? "default session"} cwd independently of Provider options`, async () => {
  const runs = createRuns(ports, workspaceId);
  const directory = cwd ? join(ports.dataDir, cwd) : undefined;
  const queued = await runs.enqueue({ sessionId, lane: "background", trigger: "source", prompt: "Work", cwd: directory, providerOptions: { cwd: "/provider-option", runId: "forged" } });
  const claimed = (await runs.claimNext("background"))!;
  expect(claimed.id).toBe(queued.id);
  expect(claimed.cwd).toBe(directory ?? join(ports.dataDir, "sessions", sessionId));
  expect((await runs.authenticate(claimed.token)).run.cwd).toBe(claimed.cwd);
});

test("a long queue blocked by running and unknown Runs still admits its tail", async () => {
  const runs = createRuns(ports, workspaceId);
  const unknown = await createTestAgentContext(ports, workspaceId);
  const active = await runs.enqueue({ sessionId, lane: "foreground", trigger: "source", prompt: "Active" });
  const lost = await runs.enqueue({ sessionId: unknown.id, lane: "background", trigger: "source", prompt: "Lost observer" });
  expect((await runs.claimNext("foreground"))?.id).toBe(active.id);
  const lostClaim = await runs.claimNext("background");
  expect(lostClaim?.id).toBe(lost.id);
  await runs.finish(lost.id, { outcome: "failed", sessionId: null, error: "Lost observer" });
  await expect(runs.authenticate(lostClaim!.token)).rejects.toMatchObject({ code: "forbidden" });

  const blocked: string[] = [];
  let healthyId = "", claimedId: string | undefined;
  const started = ports.now().getTime();
  await assertPoisonedHeadDoesNotStarveTail({
    windowSize: 40,
    maxTicks: 1,
    async seedBlockedHead(count) {
      ports.now = () => new Date(started + 1000);
      for (let index = 0; index < count; index++) {
        const run = await runs.enqueue({ sessionId: index % 2 ? sessionId : unknown.id, lane: "background", trigger: "source", prompt: "Blocked" });
        blocked.push(run.id);
      }
    },
    async seedHealthyTail() {
      ports.now = () => new Date(started + 2000);
      const session = await createTestAgentContext(ports, workspaceId);
      healthyId = (await runs.enqueue({ sessionId: session.id, lane: "background", trigger: "source", prompt: "Healthy" })).id;
    },
    async tick() { claimedId = (await runs.claimNext("background"))?.id; },
    isTailProcessed: () => claimedId === healthyId,
  });
  expect(await runs.claimNext("background")).toBeNull();
  await runs.finish(lost.id, { outcome: "failed", sessionId: null, error: "Provider exited" }, { stopEvidence: "provider_exited" });
  expect((await runs.claimNext("background"))?.id).toBe(blocked.filter((_, index) => index % 2 === 0).sort()[0]);
  expect(await runs.claimNext("background")).toBeNull();
});

test("lane claim races preserve one active Run per Context even when Contexts share cwd", async () => {
  const runs = createRuns(ports, workspaceId);
  const lanes = ["foreground", "background"] as const;
  const schedule = fc.array(fc.constantFrom(...lanes), { minLength: 1, maxLength: 6 });
  const invalidCapability = fc.string({ maxLength: 64 }).map(suffix => `invalid:${suffix}`);
  const cwd = join(ports.dataDir, "shared");
  const outcome = { outcome: "finished", sessionId: null, error: null } as const;

  await fc.assert(fc.asyncProperty(schedule, schedule, invalidCapability, async (first, second, invalidToken) => {
    const contexts = await Promise.all([createTestAgentContext(ports, workspaceId), createTestAgentContext(ports, workspaceId)]);
    const queued = [];
    for (const [index, sequence] of [first, second].entries()) {
      for (const lane of sequence) {
        queued.push(await runs.enqueue({ sessionId: contexts[index]!.id, cwd, lane, trigger: "source", prompt: "Work" }));
      }
    }
    const pending = new Set(queued.map(run => run.id));
    await expect(runs.authenticate(invalidToken)).rejects.toMatchObject({ code: "forbidden" });
    while (pending.size) {
      const claims = (await Promise.all([...lanes, ...lanes].map(lane => runs.claimNext(lane)))).filter(run => run !== null);
      expect(claims).toHaveLength(new Set(queued.filter(run => pending.has(run.id)).map(run => run.sessionId)).size);
      expect(new Set(claims.map(run => run.sessionId)).size).toBe(claims.length);
      for (const claim of claims) {
        expect(pending.delete(claim.id)).toBe(true);
        expect((await runs.authenticate(claim.token)).run).toMatchObject({ cwd, sessionId: claim.sessionId });
      }
      for (const claim of claims) {
        await runs.finish(claim.id, outcome, { stopEvidence: "provider_exited" });
        await expect(runs.authenticate(claim.token)).rejects.toMatchObject({ code: "forbidden" });
      }
    }
    expect(await Promise.all(lanes.map(lane => runs.claimNext(lane)))).toEqual([null, null]);
  }), {
    numRuns: 16,
    examples: [
      [["foreground", "background"], ["foreground"], "invalid:"],
      [["background"], ["foreground"], "invalid:x"],
    ],
  });
});
