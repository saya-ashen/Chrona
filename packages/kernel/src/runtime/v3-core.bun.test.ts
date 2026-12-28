import { seedTestGeneration } from "../__testing__/module-release-test-fixture";
import { createTestAgentContext } from "../__testing__/test-provider";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStewardService } from "./service";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";

let db: ReturnType<typeof testDb>, ports: StewardPorts, service: ReturnType<typeof createStewardService>;
let api: ReturnType<typeof service.forWorkspace>, workspaceId: string, sessionId: string, now: Date;
const finished = { outcome: "finished", sessionId: null, error: null } as const;
beforeEach(async () => {
  db = testDb();
  workspaceId = (await db.workspace.create({ data: { name: "run-governance", settings: { timezone: "Asia/Shanghai" } } })).id;

  now = new Date("2026-10-15T15:59:00Z");
  ports = { db, dataDir: await mkdtemp(join(tmpdir(), "chrona-core-")), now: () => now, publicUrl: null };
  sessionId = (await createTestAgentContext(ports, workspaceId)).id;
  service = createStewardService(ports);
  api = service.forWorkspace(workspaceId);
});
afterEach(async () => {
  await db.$disconnect();
  await rm(ports.dataDir, { recursive: true, force: true });
});
const enqueue = (id = sessionId, lane: "foreground" | "background" = "foreground") => api.runs.enqueue({ sessionId: id, lane, trigger: "message", prompt: "Bounded work" });
async function cancel(runId: string) {
  await db.run.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } });
}

test("the service admits only active workspace Agent contexts and stores their private cwd", async () => {
  const foreignWorkspace = await db.workspace.create({ data: { name: "foreign" } });
  const foreign = await createTestAgentContext(ports, foreignWorkspace.id);
  await expect(enqueue(foreign.id)).rejects.toMatchObject({ code: "not_found" });
  await expect(api.runs.enqueue({ lane: "foreground", trigger: "message", prompt: "No session" })).rejects.toMatchObject({ code: "invalid" });
  await db.agentContext.update({ where: { id: sessionId }, data: { status: "ended" } });
  await expect(enqueue()).rejects.toMatchObject({ code: "not_found" });
  expect(await db.run.count()).toBe(0);
  await db.agentContext.update({ where: { id: sessionId }, data: { status: "active" } });
  const queued = await enqueue();
  expect(queued).toMatchObject({ workspaceId, sessionId, status: "queued", cwd: join(ports.dataDir, "sessions", sessionId) });
  expect((await stat(queued.cwd)).isDirectory()).toBe(true);
  expect(api).not.toHaveProperty("schedules");
  await expect(service.forWorkspace(foreignWorkspace.id).runs.finish(queued.id, finished, { stopEvidence: "provider_exited" })).rejects.toMatchObject({ code: "not_found" });
  expect((await db.run.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("queued");
});

test("claim rotates the stored capability and finishing revokes it before another claim", async () => {
  const queued = await enqueue();
  const run = (await api.runs.claimNext("foreground"))!;
  expect(run.id).toBe(queued.id);
  const stored = await db.run.findUniqueOrThrow({ where: { id: run.id } });
  expect(stored.tokenHash).toBe(createHash("sha256").update(run.token).digest("hex"));
  expect(stored.tokenHash).not.toBe(queued.tokenHash);
  expect(stored.tokenHash).not.toBe(run.token);
  expect(await api.runs.authenticate(run.token)).toMatchObject({ workspaceId, run: { id: run.id }, session: { id: sessionId } });
  const next = await enqueue();
  expect(await api.runs.claimNext("foreground")).toBeNull();
  await api.runs.finish(run.id, finished, { stopEvidence: "provider_exited" });
  await expect(api.runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
  await expect(service.tools.catalog(run.token)).rejects.toMatchObject({ code: "forbidden" });
  expect((await api.runs.claimNext("foreground"))?.id).toBe(next.id);
});

test.each(["deadline", "lease", "cancel"] as const)("%s invalidates a capability and takes precedence over successful completion", async reason => {
  await enqueue();
  const run = (await api.runs.claimNext("foreground"))!;
  if (reason === "cancel") await cancel(run.id);
  else {
    const boundary = new Date(now.getTime() + 1000);
    await db.run.update({ where: { id: run.id }, data: reason === "deadline" ? { deadlineAt: boundary } : { leaseUntil: boundary } });
    now = new Date(boundary.getTime() - 1);
    expect((await api.runs.authenticate(run.token)).run.id).toBe(run.id);
    now = boundary;
  }
  await expect(api.runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
  await expect(service.tools.call(run.token, "chrona_reply", { text: "Too late" })).rejects.toMatchObject({ code: "forbidden" });
  expect((await db.run.findUniqueOrThrow({ where: { id: run.id } })).toolCalls).toEqual([]);
  await api.runs.finish(run.id, finished, { stopEvidence: "provider_exited" });
  expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: reason === "cancel" ? "cancelled" : "timed_out", leaseUntil: null, endedAt: now });
});

test("lease expiry blocks only the affected foreground session until actual stop", async () => {
  await seedTestGeneration(ports, workspaceId, ["context-test-owner"], [], { runTimeoutMinutes: 1 });
  await enqueue();
  const running = (await api.runs.claimNext("foreground"))!;
  const background = await enqueue(sessionId, "background");
  expect(await api.runs.claimNext("background")).toBeNull();
  now = new Date(running.leaseUntil!.getTime() - 1);
  expect(await api.runs.expireLeases()).toBe(0);
  now = running.leaseUntil!;
  expect(await api.runs.expireLeases()).toBe(1);
  expect(await api.runs.expireLeases()).toBe(0);
  expect(await db.run.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({ status: "failed", stopStatus: "unknown", leaseUntil: running.leaseUntil });
  expect(await api.runs.claimNext("background")).toBeNull();
  const independentBackground = await enqueue((await createTestAgentContext(ports, workspaceId)).id, "background");
  expect((await api.runs.claimNext("background"))?.id).toBe(independentBackground.id);
  const sameSession = await enqueue();
  now = new Date(now.getTime() + 1);
  const otherSession = await enqueue((await createTestAgentContext(ports, workspaceId)).id);
  expect((await api.runs.claimNext("foreground"))?.id).toBe(otherSession.id);
  expect(await api.runs.claimNext("foreground")).toBeNull();
  await api.runs.finish(running.id, finished, { stopEvidence: "provider_exited" });
  expect(await db.run.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({ status: "timed_out", stopStatus: "confirmed", leaseUntil: null });
  expect((await api.runs.claimNext("foreground"))?.id).toBe(sameSession.id);
  await api.runs.finish(sameSession.id, finished, { stopEvidence: "provider_exited" });
  expect((await api.runs.claimNext("background"))?.id).toBe(background.id);
  expect(await db.audit.count({ where: { subjectId: running.id, kind: "run_finished" } })).toBe(2);
});

test.each(["inactive", "cancelled"] as const)("claim rechecks a queued run's %s admission and continues to eligible work", async reason => {
  const stale = await enqueue();
  const other = await createTestAgentContext(ports, workspaceId);
  now = new Date(now.getTime() + 1);
  const eligible = await enqueue(other.id);
  if (reason === "inactive") await db.agentContext.update({ where: { id: sessionId }, data: { status: "ended" } });
  else await cancel(stale.id);
  expect((await api.runs.claimNext("foreground"))?.id).toBe(eligible.id);
  expect(await db.run.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ status: reason === "inactive" ? "failed" : "cancelled", startedAt: null, endedAt: now });
});
