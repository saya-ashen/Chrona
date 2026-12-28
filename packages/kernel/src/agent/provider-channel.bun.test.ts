import { createTestAgentContext } from "../__testing__/test-provider";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProviderChannel, withToolConfirmation } from "./provider-channel";
import { contextInteractions } from "./agent-context-read";
import { providerRuns } from "./provider-journal";
import { providerStartGate } from "./provider-start";
import { createStewardService } from "../runtime/service";
import { testDb } from "../__testing__/test-db";
import { liveRuns } from "../execution/runs";
import type { StewardPorts } from "../ports";
import type { ProviderQuestion, ProviderInteraction } from "@chrona/contracts/steward";
import { notice, notices } from "../__testing__/test-notices";
let db: ReturnType<typeof testDb>, ports: StewardPorts, workspaceId: string, time: Date;
let service: ReturnType<typeof createStewardService>, api: ReturnType<typeof service.forWorkspace>;
const channels: ReturnType<typeof createProviderChannel>[] = [];
beforeEach(async () => {
  db = testDb(); time = new Date("2026-10-17T04:00:00Z"); workspaceId = (await db.workspace.create({ data: { name: "provider" } })).id;
  ports = { db, now: () => time, dataDir: await mkdtemp(join(tmpdir(), "chrona-provider-channel-")), publicUrl: null };
  service = createStewardService(ports); api = service.forWorkspace(workspaceId);
});
afterEach(async () => { await Promise.all(channels.splice(0).map(channel => channel.close())); liveRuns.clear(); await db.$disconnect(); });
async function fixture(observer?: (request: ProviderInteraction) => Promise<void>) {
  const session = await createTestAgentContext(ports, workspaceId);
  await api.runs.enqueue({ sessionId: session.id, lane: "foreground", trigger: "message", prompt: "Work" });
  const run = (await api.runs.claimNext("foreground"))!, controller = new AbortController(), channel = createProviderChannel(ports, run, observer); channels.push(channel);
  liveRuns.set(run.id, { done: new Promise(() => {}), inject: async () => {}, abort: async () => { controller.abort(); await channel.close(); await api.runs.finish(run.id, { outcome: "failed", sessionId: null, error: "Abort" }); } });
  return { session, run, channel, controller };
}
const question = (method: ProviderQuestion["method"] = "confirm", timeoutMs = 1000): ProviderQuestion => ({ method, title: "Fixture question", message: "Only this run", options: method === "select" ? ["A", "B"] : [], timeoutMs });
async function waiting() {
  for (let i = 0; i < 100; i++) {
    const runs = await api.provider.list(); const request = runs.flatMap(run => run.interactions).find(item => item.status === "pending");
    if (request) return request; await Bun.sleep(5);
  }
  throw new Error("No pending fixture request");
}
for (const method of ["select", "confirm", "input", "editor"] as const) test(`${method}: explicit answer, no body persistence and no Chrona grants`, async () => {
  const f = await fixture(), result = f.channel.events.question(question(method), f.controller.signal), request = await waiting();
  const value = method === "select" ? 1 : method === "confirm" ? false : "PRIVATE_FIXTURE_ANSWER_DO_NOT_STORE";
  expect(await api.provider.answer(request.id, { decision: "submit", value })).toEqual({ ok: true });
  expect(await result).toEqual({ decision: "submit", value });
  expect((await api.provider.list())[0]!.interactions[0]!.status).toBe("answered");
  expect(JSON.stringify(await db.audit.findMany())).not.toContain("PRIVATE_FIXTURE_ANSWER_DO_NOT_STORE");
  expect(await db.approval.count()).toBe(0);
  await expect(api.provider.answer(request.id, { decision: "submit", value })).rejects.toMatchObject({ code: "conflict" });
});
test("[KERNEL-059] long provider prompts and options reach the user and remain selectable", async () => {
  const f = await fixture();
  const input = { ...question("select", 5000), title: "题".repeat(237), message: "文".repeat(2001), options: Array.from({ length: 31 }, (_, i) => "项".repeat(301) + i) };
  const result = f.channel.events.question(input, f.controller.signal);
  const request = await waiting();
  expect(request.question).toEqual(input);
  const answer = { decision: "submit" as const, value: 30 };
  expect(await api.provider.answer(request.id, answer)).toEqual({ ok: true });
  expect(await result).toEqual(answer);
});
test("[KERNEL-059] provider owns editor content and receives the exact reply", async () => {
  const f = await fixture(), text = "[redacted]\r\n\t" + "文".repeat(8001);
  const input = { ...question("editor", 5000), title: "[redacted]\nexample", prefill: text };
  const result = f.channel.events.question(input, f.controller.signal);
  const request = await waiting();
  expect(request.question).toEqual(input);
  const answer = { decision: "submit" as const, value: text };
  await api.provider.answer(request.id, answer);
  expect(await result).toEqual(answer);
});
test("interaction observer uses persisted public identity and retains answer authority after detail failure", async () => {
  const observed: ProviderInteraction[] = [];
  const f = await fixture(async request => { observed.push(structuredClone(request)); throw new Error("Detail full"); });
  const result = f.channel.events.question({ ...question("editor"), prefill: "PRIVATE_ORIGINAL" }, f.controller.signal);
  const request = await waiting();
  await api.provider.answer(request.id, { decision: "submit", value: "PRIVATE_ANSWER" });
  expect(await result).toEqual({ decision: "submit", value: "PRIVATE_ANSWER" });
  expect(observed.map(value => [value.id, value.status])).toEqual([[request.id, "pending"], [request.id, "answered"]]);
  expect(JSON.stringify(observed)).not.toContain("PRIVATE_");
  await expect(f.channel.close()).rejects.toThrow("Detail full");
  channels.splice(channels.indexOf(f.channel), 1);
});
test("editor originals are available only while live and never enter the journal", async () => {
  const f = await fixture(), original = "PRIVATE_PREFILL_DO_NOT_STORE\nSecond line";
  const result = f.channel.events.question({ ...question("editor"), prefill: original }, f.controller.signal), request = await waiting();
  expect(request.question.prefill).toBe(original);
  expect(JSON.stringify(await db.audit.findMany())).not.toContain("PRIVATE_PREFILL_DO_NOT_STORE");
  await api.provider.answer(request.id, { decision: "submit", value: "Replacement text" }); await result;
  expect((await api.provider.list())[0]!.interactions[0]!.question.prefill).toBeUndefined();
  expect(JSON.stringify(await db.audit.findMany())).not.toContain("Replacement text");
});
test("wrong workspace and duplicate answer never reach the Provider", async () => {
  const f = await fixture(), result = f.channel.events.question(question("select"), f.controller.signal), request = await waiting();
  const other = (await db.workspace.create({ data: { name: "other" } })).id;
  await expect(service.forWorkspace(other).provider.answer(request.id, { decision: "submit", value: 0 })).rejects.toMatchObject({ code: "not_found" });
  const replies = await Promise.allSettled([api.provider.answer(request.id, { decision: "submit", value: 1 }), api.provider.answer(request.id, { decision: "cancel" })]);
  expect(replies.filter(item => item.status === "fulfilled")).toHaveLength(1); expect(await result).toEqual({ decision: "submit", value: 1 });
});
test("[KERNEL-060] an answer in flight excludes duplicates and a failed lookup releases the question", async () => {
  const f = await fixture();
  const result = withToolConfirmation(ports, f.run.id, "approval", "digest", async ask => ({
    result: await ask(question("confirm", 10_000), time.getTime() + 10_000),
  }));
  const request = await waiting(), run = await db.run.findUniqueOrThrow({ where: { id: f.run.id } });
  const entered = Promise.withResolvers<void>(), lookup = Promise.withResolvers<void>();
  const findFirst = db.run.findFirst;
  Object.assign(db.run, { findFirst: async () => { entered.resolve(); await lookup.promise; throw new Error("lookup failed"); } });
  const answer = { decision: "submit", value: true } as const;
  const first = api.provider.answer(request.id, answer);
  await entered.promise;
  Object.assign(db.run, { findFirst });
  try {
    await expect(api.provider.answer(request.id, answer)).rejects.toMatchObject({ code: "conflict" });
    expect((await api.provider.list())[0]!.interactions[0]!.status).toBe("interrupted");
    expect((await contextInteractions(ports, run))[0]!.status).toBe("interrupted");
  } finally { lookup.resolve(); await expect(first).rejects.toThrow("lookup failed"); }
  expect((await contextInteractions(ports, run))[0]!.status).toBe("pending");
  expect((await waiting()).id).toBe(request.id);
  await api.provider.answer(request.id, answer);
  expect(await result).toEqual({ result: answer });
});
test.each([null, 1] as const)("question wait stays bounded with run timeout %s", async minutes => {
  await db.workspace.update({ where: { id: workspaceId }, data: { settings: { runTimeoutMinutes: minutes } } });
  const f = await fixture(), result = f.channel.events.question(question("confirm", 120_000), f.controller.signal), request = await waiting();
  expect(Date.parse(request.expiresAt) - time.getTime()).toBe(minutes === null ? 120_000 : 60_000);
  f.controller.abort();
  expect(await result).toEqual({ decision: "cancel" });
});
test("[KERNEL-060] expiry rejects late approval before the timer fires and suppresses the queued notice", async () => {
  const f = await fixture(), result = f.channel.events.question(question("confirm", 80), f.controller.signal), request = await waiting();
  time = new Date(Date.parse(request.expiresAt));
  await expect(api.provider.answer(request.id, { decision: "submit", value: true })).rejects.toMatchObject({ code: "conflict" });
  expect(await result).toEqual({ decision: "cancel" });
  expect((await api.provider.list())[0]!.interactions[0]!.status).toBe("expired");
  // A durable withdrawal exists even if no notification application is running.
  expect((await db.kernelFact.findMany({ where: { consumedAt: null } })).map(row => row.payload)).toContainEqual({ type: "withdraw", data: { key: `provider-input:${f.run.id}:${request.id}` } });
  expect(await db.moduleInvocation.count({ where: { target: "notify", tool: "withdraw" } })).toBe(0);
});
test("[KERNEL-060] [KERNEL-061] a later question on the same run has its own notice and withdrawal", async () => {
  const f = await fixture();
  for (const count of [1, 2]) {
    const answer = f.channel.events.question(question(), f.controller.signal);
    const request = await waiting();
    const key = `provider-input:${f.run.id}:${request.id}`;
    const facts = (await db.kernelFact.findMany()).map(row => row.payload);
    expect(facts).toContainEqual(expect.objectContaining({ type: "notice", data: expect.objectContaining({ key, questionId: request.id }) }));
    expect(facts).not.toContainEqual({ type: "withdraw", data: { key } });
    await api.provider.answer(request.id, { decision: "cancel" });
    await answer;
    expect(await db.kernelFact.count()).toBe(count * 2);
  }
});
test("Provider answers use the actual reply channel, not the Run status projection", async () => {
  const f = await fixture(), result = f.channel.events.question(question(), f.controller.signal), request = await waiting();
  liveRuns.delete(f.run.id);
  const views = await providerRuns({ db, workspaceId, now: ports.now }, {}, () => false, () => null);
  expect(views[0]!.interactions[0]!.status).toBe("interrupted");
  const answer = { decision: "submit", value: "Provider decides" } as const;
  await api.provider.answer(request.id, answer);
  expect(await result).toEqual(answer);
});
test("owner cancel blocks tools and holds unknown capacity until actual Provider exit", async () => {
  const f = await fixture(), result = f.channel.events.question(question(), f.controller.signal), request = await waiting();
  await api.provider.cancel(f.run.id);
  expect(await result).toEqual({ decision: "cancel" });
  expect(await db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "failed", stopStatus: "unknown" });
  const next = await api.runs.enqueue({ sessionId: f.session.id, lane: "foreground", trigger: "source", prompt: "Explicit next attempt" });
  expect(await api.runs.claimNext("foreground")).toBeNull();
  await api.runs.finish(f.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  expect(await db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
  expect((await api.runs.claimNext("foreground"))?.id).toBe(next.id);
  await expect(api.runs.authenticate(f.run.token)).rejects.toMatchObject({ code: "forbidden" });
  await expect(api.provider.answer(request.id, { decision: "submit", value: true })).rejects.toMatchObject({ code: "conflict" });
});
test("progress is safe and deduplicated without dropping later changes; requests publish durable notification facts", async () => {
  const f = await fixture();
  for (let i = 0; i < 350; i++) await f.channel.events.progress({ phase: i % 2 ? "reading" : "writing", tool: null });
  const result = f.channel.events.question(question(), f.controller.signal), request = await waiting();
  // Notification budgets belong to notify; the kernel publishes a normal request fact.
  expect(await notice(db)).toMatchObject({ kind: "provider-input-required", idempotencyKey: `provider-input:${f.run.id}:${request.id}` });
  await api.provider.answer(request.id, { decision: "cancel" }); expect(await result).toEqual({ decision: "cancel" });
  await f.channel.close();
  expect(await db.runEvent.count()).toBe(350);
});
test("telemetry cannot crowd a live question or the latest usage out of the projection", async () => {
  const f = await fixture(), result = f.channel.events.question(question(), f.controller.signal), request = await waiting();
  const usage = { scope: "session", input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30, cost: 0, contextTokens: null, contextWindow: null };
  await db.runEvent.createMany({ data: Array.from({ length: 450 }, (_, index) => ({ runId: f.run.id, sequence: index + 1, kind: "usage", payload: { type: "usage", value: { ...usage, total: index + 30 } } })) });
  await db.runEvent.createMany({ data: Array.from({ length: 401 }, (_, index) => ({ runId: f.run.id, sequence: index + 451, kind: "progress", payload: { type: "progress", value: { phase: "reading", tool: null } } })) });
  const projected = (await api.provider.list())[0]!;
  expect(projected.interactions[0]?.id).toBe(request.id); expect(projected.usage?.total).toBe(479);
  await api.provider.answer(request.id, { decision: "cancel" }); expect(await result).toEqual({ decision: "cancel" });
});
test("sensitive request context fails closed before publication", async () => {
  const f = await fixture();
  await expect(f.channel.events.question({ ...question(), message: `password=bad ${f.run.token}` }, f.controller.signal)).rejects.toMatchObject({ code: "invalid" });
  expect(await db.runInteraction.count()).toBe(0);
  expect((await notices(db)).length).toBe(0);
});
test("a pending launch publishes cancellation before it can start work", async () => {
  const gate = providerStartGate(), injection = gate.handle.inject("Persisted input").then(() => false, () => true);
  await gate.handle.abort(); expect(gate.stopped()).toBe(true); expect(await injection).toBe(true);
  expect((await gate.handle.done).outcome).toBe("failed");
});
test("a failed run creates no kernel retry and late cancellation leaves app timers and unrelated work alone", async () => {
  const f = await fixture(); await api.runs.finish(f.run.id, { outcome: "failed", sessionId: null, error: "Synthetic" });
  expect(await db.run.count({ where: { status: "queued" } })).toBe(0);
  const unrelated = await api.runs.enqueue({ sessionId: f.session.id, lane: "background", trigger: "schedule", prompt: "Separate work" });
  const module = await db.module.create({ data: { workspaceId, name: "timer-owner" } });
  // Private legacy row: cancellation must not mutate unrelated stored state.
  const schedule = await db.timer.create({ data: { workspaceId, moduleId: module.id, timerId: "legacy inert fixture", rule: { kind: "every", minutes: 60 }, payload: {}, nextAt: new Date("2030-01-01Z") } });
  await db.run.update({ where: { id: f.run.id }, data: { cancelRequestedAt: new Date() } });
  await api.provider.cancel(f.run.id);
  expect((await db.run.findUniqueOrThrow({ where: { id: unrelated.id } })).status).toBe("queued");
  expect((await db.timer.findUniqueOrThrow({ where: { id: schedule.id } })).status).toBe("active");
});
test("a failed reply receipt never releases a positive answer", async () => {
  const f = await fixture(), result = f.channel.events.question(question(), f.controller.signal), request = await waiting();
  await db.$executeRawUnsafe("CREATE TRIGGER fail_provider_receipt BEFORE UPDATE OF status ON RunInteraction WHEN NEW.status != 'pending' BEGIN SELECT RAISE(ABORT, 'Synthetic storage failure'); END");
  try {
    await expect(api.provider.answer(request.id, { decision: "submit", value: true })).rejects.toThrow();
    expect(await result).toEqual({ decision: "cancel" });
    expect(await db.runInteraction.count({ where: { status: { not: "pending" } } })).toBe(0);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER fail_provider_receipt"); }
});
test("a durable queued cancel is never claimed after restart", async () => {
  const session = await createTestAgentContext(ports, workspaceId);
  const run = await api.runs.enqueue({ sessionId: session.id, lane: "background", trigger: "schedule", prompt: "Keep" });
  await db.run.update({ where: { id: run.id }, data: { cancelRequestedAt: new Date() } });
  expect(await api.runs.claimNext("background")).toBeNull();
  expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed", startedAt: null });
});

test("[KERNEL-059] concurrent questions without a Pi timeout survive until interrupted", async () => {
  const seen = new Set<string>();
  const f = await fixture(async request => { if (request.status === 'pending') seen.add(request.id); });
  const answers = Array.from({ length: 5 }, () => f.channel.events.question({ ...question(), timeoutMs: undefined }, f.controller.signal));
  for (let i = 0; i < 100 && seen.size < answers.length; i++) await Bun.sleep(10);
  f.controller.abort();
  expect(await Promise.all(answers)).toEqual(answers.map(() => ({ decision: 'cancel' })));
  expect(seen.size).toBe(5);
});
test("a pending question after twelve resolved questions stays visible and answerable", async () => {
  const f = await fixture();
  await db.workspace.update({ where: { id: workspaceId }, data: { settings: { runLimits: { maxQuestionsPerRun: 12 } } } });
  for (let i = 0; i < 12; i++) {
    const answer = f.channel.events.question(question("confirm", 60_000), f.controller.signal), request = await waiting();
    await api.provider.answer(request.id, { decision: "cancel" });
    await answer;
  }
  const answer = f.channel.events.question(question("confirm", 60_000), f.controller.signal), request = await waiting();
  try {
    const { contextInteractions } = await import("./agent-context-read");
    const { visibleRunInteractions } = await import("./provider-journal");
    const rows = await visibleRunInteractions(db, f.run.id);
    expect(rows).toHaveLength(13);
    expect(rows).toContainEqual(expect.objectContaining({ id: request.id, status: "pending" }));
    expect((await contextInteractions(ports, f.run)).map(row => row.id)).toContain(request.id);
  } finally {
    await api.provider.answer(request.id, { decision: "cancel" });
    await answer;
  }
});
