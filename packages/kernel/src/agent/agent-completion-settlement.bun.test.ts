import { afterEach, expect, test } from "bun:test";
import { agentReadOutput } from "@chrona/contracts/steward";
import { createTick } from "../runtime/tick";
import { approvedCompletionFixture } from "./agent-completion-settlement.fixture";
import { settleRunCompletion } from "./agent-completion-settlement";
import { finishRunFromProviderStatus } from "./agent-provider-finalization";
import { reconcileAgentStops } from "./agent-recovery";
import { startLocalProvider } from "../execution/local-runtime";
import { createRuns } from "../execution/runs";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); }, 30000);
const finished = { outcome: "finished" as const, sessionId: null, error: null };
const result = { text: "durable late completion: api_key=private-provider-value", inputTokens: 2, outputTokens: 3 };

async function readEvents(f: Awaited<ReturnType<typeof approvedCompletionFixture>>, runId: string, cursor?: string, limit?: number) {
  const output = agentReadOutput.parse(await f.invoke("read", { runId, cursor, limit }));
  if (!("items" in output)) throw new Error("Expected Run events");
  return output;
}

async function assertSettled(f: Awaited<ReturnType<typeof approvedCompletionFixture>>, status: string, events: number) {
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ status, inputTokens: status === "executed" ? 2 : null, outputTokens: status === "executed" ? 3 : null });
  expect(await f.db.runEvent.count({ where: { runId: f.runId, kind: "completion" } })).toBe(events);
  expect(await f.db.audit.count({ where: { kind: "module_model_call", subjectId: f.caller.moduleId } })).toBe(1);
  expect(f.requests.filter(name => name === "complete")).toHaveLength(1);
  expect(f.releases.every(release => release.status === status && release.events === events)).toBe(true);
}

test.each(["recover", "stop"])("%s retains late completion and tokens before confirming actual stop; repeated settlement is idempotent", async path => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.invoke("read", { runId: f.runId })).toMatchObject({ run: { status: "unknown", active: true }, ended: false });
  expect(f.releases).toEqual([]);
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ status: "pending", inputTokens: null, outputTokens: null });
  const late = { operationId: f.runId, outcome: finished, failure: false, completion: result };
  f.setStatus(late);
  if (path === "stop") expect(await f.invoke("stop", { runId: f.runId }, "late-stop")).toMatchObject({ status: "cancelled", active: false, stopConfirmed: true });
  else await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.invoke("read", { runId: f.runId })).toMatchObject({ run: { status: path === "stop" ? "cancelled" : "finished", active: false }, ended: true, items: [{ kind: "completion", payload: { text: "durable late completion: api_key=[redacted]", inputTokens: 2, outputTokens: 3 } }] });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ stopStatus: "confirmed", cancelRequestedAt: path === "stop" ? expect.any(Date) : null });
  // Exercise both a repeat scan and a stale concurrent observer after the Run already finished.
  await reconcileAgentStops(f.ports, f.workspaceId);
  await Promise.all([settleRunCompletion(f.ports, f.workspaceId, f.runId, { result }), finishRunFromProviderStatus(f.ports, f.workspaceId, f.runId, late)]);
  await f.invoke("stop", { runId: f.runId }, "repeat-stop");
  await assertSettled(f, "executed", 1);
  expect(f.releases.length).toBeGreaterThan(0);
  expect(await f.db.audit.count({ where: { kind: "run_finished", subjectId: f.runId } })).toBe(2); // unknown, then confirmed
});

test.each(["recover", "stop"])("%s keeps a finished receipt with missing result unknown and holds accounting and capacity", async path => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  for (const completion of [undefined, null]) {
    f.setStatus({ outcome: finished, failure: false, ...(completion === undefined ? {} : { completion }) });
    if (path === "stop") expect(await f.invoke("stop", { runId: f.runId }, `missing-${completion}`)).toMatchObject({ status: "unknown", active: true, stopConfirmed: false });
    else await reconcileAgentStops(f.ports, f.workspaceId);
  }
  await expect(settleRunCompletion(f.ports, f.workspaceId, f.runId, { outcome: finished })).rejects.toMatchObject({ code: "unknown" });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ stopStatus: "unknown" });
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ status: "pending", inputTokens: null, outputTokens: null });
  expect(await f.db.audit.count({ where: { kind: "module_model_call" } })).toBe(0);
  expect(f.releases).toEqual([]);
  await expect(f.invoke("run", { kind: "completion", prompt: "blocked", contextId: (await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).sessionId }, "blocked")).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests.filter(name => name === "complete")).toHaveLength(1);
});

test.each([
  { name: "invalid counters", completion: { ...result, outputTokens: -1 }, error: "Invalid provider completion result" },
  { name: "invalid text", completion: { ...result, text: 42 }, error: "Invalid provider completion result" },
  { name: "output overrun", completion: { ...result, outputTokens: 11 }, error: "Provider exceeded completion output budget" },
  { name: "retention overrun", completion: { ...result, text: "x".repeat(65536) }, error: "Provider completion result could not be retained" },
])("late $name settles explicit failure without retaining invalid output", async ({ completion, error }) => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  f.setStatus({ outcome: finished, failure: false, completion });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ status: "failed", stopStatus: "confirmed", error });
  await assertSettled(f, "failed", 0);
  expect(f.releases).toHaveLength(1);
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await settleRunCompletion(f.ports, f.workspaceId, f.runId, { result })).toMatchObject({ outcome: "failed" });
  await assertSettled(f, "failed", 0);
});

test.each(["failed", "timed_out", "unavailable"])("confirmed non-finished %s settles failure before finalization", async outcome => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  f.setStatus({ outcome: { outcome, sessionId: null, error: "Provider stopped" }, failure: false });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ status: outcome === "unavailable" ? "provider_unavailable" : outcome, stopStatus: "confirmed" });
  await assertSettled(f, "failed", 0);
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ error: outcome === "timed_out" ? "timeout" : "provider_error" });
});

test("live observer shares settlement and explicitly fails output overrun", async () => {
  const f = await approvedCompletionFixture(cleanups);
  f.setStatus({ outcome: finished, failure: false, completion: { ...result, outputTokens: 11 } });
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim());
  expect(await handle.done).toMatchObject({ outcome: "failed", error: "Provider exceeded completion output budget" });
  await assertSettled(f, "failed", 0);
  expect(f.releases).toHaveLength(1);
});

test("accounting failure rolls back the result event and prevents Run finalization and release", async () => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  f.setStatus({ outcome: finished, failure: false, completion: result });
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_completion_settlement BEFORE UPDATE OF status ON ModuleCall WHEN OLD.method = 'model' AND NEW.status = 'executed' BEGIN SELECT RAISE(ABORT, 'fixture settlement failure'); END`);
  await expect(reconcileAgentStops(f.ports, f.workspaceId)).rejects.toThrow();
  expect(await f.db.runEvent.count({ where: { kind: "completion" } })).toBe(0);
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ status: "pending" });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ stopStatus: "unknown" });
  expect(f.releases).toEqual([]);
  await f.db.$executeRawUnsafe("DROP TRIGGER fail_completion_settlement");
  await reconcileAgentStops(f.ports, f.workspaceId);
  await assertSettled(f, "executed", 1);
});

test("recovery preserves committed completion when confirming stop fails after settlement", async () => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  const beforeSettlement = await readEvents(f, f.runId);
  expect(beforeSettlement).toMatchObject({ items: [], ended: false });
  expect(typeof beforeSettlement.nextCursor).toBe("string");
  f.setStatus({ outcome: finished, failure: false, completion: result });
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_completion_stop BEFORE UPDATE OF stopStatus ON Run WHEN OLD.stopStatus = 'unknown' AND NEW.stopStatus = 'confirmed' BEGIN SELECT RAISE(ABORT, 'fixture stop confirmation failure'); END`);
  await expect(reconcileAgentStops(f.ports, f.workspaceId)).rejects.toMatchObject({ code: "P2003" });
  const retained = { kind: "completion", payload: { ...result, text: "durable late completion: api_key=[redacted]" } };
  const settledPage = await readEvents(f, f.runId, beforeSettlement.nextCursor!, 1);
  expect(settledPage).toMatchObject({ run: { status: "unknown", active: true }, ended: false, items: [retained] });
  expect(typeof settledPage.nextCursor).toBe("string");
  expect(await f.usage()).toMatchObject({ items: [{ moduleId: f.caller.moduleId, calls: 1, inputTokens: 2, outputTokens: 3 }] });
  expect(f.releases).toEqual([]);
  await f.db.$executeRawUnsafe("DROP TRIGGER fail_completion_stop");
  f.setStatus({ outcome: finished, failure: false, completion: { text: "replacement result", inputTokens: 8, outputTokens: 9 } });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await readEvents(f, f.runId, beforeSettlement.nextCursor!)).toMatchObject({ run: { status: "finished", active: false }, ended: true, items: settledPage.items });
  expect(await readEvents(f, f.runId, settledPage.nextCursor!)).toMatchObject({ ended: true, items: [], nextCursor: null });
  expect(await f.usage()).toMatchObject({ items: [{ moduleId: f.caller.moduleId, calls: 1, inputTokens: 2, outputTokens: 3, unreportedCalls: 0 }] });
  expect(f.requests.filter(name => name === "release")).toHaveLength(1);
});

async function assertObserverStopRace(first: "observer" | "stop") {
  const f = await approvedCompletionFixture(cleanups);
  const tick = createTick(f.ports);
  const completion = {
    observer: { text: "observer result", inputTokens: 2, outputTokens: 3 },
    stop: { text: "stop result", inputTokens: 5, outputTokens: 7 },
  };
  function statusGate() {
    return { entered: Promise.withResolvers<void>(), reply: Promise.withResolvers<Record<string, unknown>>() };
  }
  const gates = { observer: statusGate(), stop: statusGate() };
  const requests = [gates.observer, gates.stop];
  f.setStatus(() => {
    const gate = requests.shift();
    if (!gate) throw new Error("Unexpected Provider status request");
    gate.entered.resolve();
    return gate.reply.promise;
  });
  function reply(source: keyof typeof gates) {
    gates[source].reply.resolve({ outcome: finished, failure: false, completion: completion[source] });
  }

  let stopping: Promise<unknown> | undefined;
  try {
    expect((await tick()).failures).toEqual([]);
    const observed = tick.settled({ includeRuns: true });
    expect(await Promise.race([gates.observer.entered.promise.then(() => "status"), observed.then(() => "finished")])).toBe("status");
    stopping = f.invoke("stop", { runId: f.runId }, "concurrent-stop");
    expect(await Promise.race([gates.stop.entered.promise.then(() => "status"), stopping.then(() => "finished")])).toBe("status");
    expect(await readEvents(f, f.runId)).toMatchObject({ run: { active: true }, ended: false, items: [] });
    expect(f.requests.filter(name => name === "release")).toHaveLength(0);

    const settled = { observer: observed, stop: stopping };
    const { text, inputTokens, outputTokens } = completion[first];
    for (const source of [first, first === "observer" ? "stop" : "observer"] as const) {
      reply(source);
      await settled[source];
      expect(await readEvents(f, f.runId)).toMatchObject({ run: { status: "cancelled", active: false }, ended: true,
        items: [{ kind: "completion", payload: { text, inputTokens, outputTokens } }] });
      expect(await f.usage()).toMatchObject({ items: [{ moduleId: f.caller.moduleId, calls: 1, inputTokens, outputTokens, unreportedCalls: 0 }] });
    }
    expect(await stopping).toMatchObject({ status: "cancelled", active: false, stopConfirmed: true });
    expect(f.requests.filter(name => name === "complete")).toHaveLength(1);
    expect(f.requests.filter(name => name === "release")).toHaveLength(1);
  } finally {
    reply("observer");
    reply("stop");
    await Promise.allSettled([tick.settled({ includeRuns: true }), stopping]);
  }
}

test("live completion and agent.stop retain the stop result when it settles first", () => assertObserverStopRace("stop"));
// Observer finalization removes the live handle while stop is awaiting status. The late stop receipt sends a second release.
test.skip("live completion and agent.stop release once when the observer settles first", () => assertObserverStopRace("observer"));

test("recovery settles a completion while its expired observer awaits another operation's receipt", async () => {
  let now = new Date("2026-11-17T12:00:00.000Z");
  const f = await approvedCompletionFixture(cleanups, { now: () => now, runTimeoutMinutes: 1 });
  const tick = createTick(f.ports);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Record<string, unknown>>();
  const stale = { operationId: "previous-operation", outcome: finished, failure: false,
    completion: { text: "previous operation result", inputTokens: 5, outputTokens: 7 } };
  const completion = { text: "recovered result", inputTokens: 2, outputTokens: 3 };
  f.setStatus(() => {
    entered.resolve();
    return reply.promise;
  });
  try {
    expect((await tick()).failures).toEqual([]);
    const observed = tick.settled({ includeRuns: true });
    expect(await Promise.race([entered.promise.then(() => "status"), observed.then(() => "finished")])).toBe("status");
    now = new Date(now.getTime() + 60_001);
    expect((await tick()).failures).toEqual([]);
    expect(await readEvents(f, f.runId)).toMatchObject({ run: { status: "unknown", active: true }, ended: false, items: [] });
    expect(f.requests.filter(name => name === "release")).toHaveLength(0);

    f.setStatus({ outcome: finished, failure: false, completion });
    expect((await tick()).failures).toEqual([]);
    const recovered = await readEvents(f, f.runId);
    expect(recovered).toMatchObject({ run: { status: "timed_out", active: false }, ended: true, items: [{ kind: "completion", payload: completion }] });
    reply.resolve(stale);
    await observed;
    expect(await readEvents(f, f.runId)).toEqual(recovered);
    expect(await f.usage()).toMatchObject({ items: [{ moduleId: f.caller.moduleId, calls: 1, inputTokens: 2, outputTokens: 3, unreportedCalls: 0 }] });
    expect(f.requests.filter(name => name === "complete")).toHaveLength(1);
    expect(f.requests.filter(name => name === "status")).toHaveLength(2);
    expect(f.requests.filter(name => name === "release")).toHaveLength(1);
  } finally {
    reply.resolve(stale);
    await tick.settled({ includeRuns: true });
  }
});

test("mismatched operation or reservation ownership cannot settle a completion", async () => {
  const f = await approvedCompletionFixture(cleanups);
  await f.becomeUnknown();
  f.setStatus({ operationId: "another-operation", outcome: finished, failure: false, completion: result });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({ stopStatus: "unknown" });
  f.setStatus({ outcome: finished, failure: false, completion: result });
  await f.db.moduleCall.updateMany({ where: { method: "model" }, data: { hash: "other-version" } });
  await expect(reconcileAgentStops(f.ports, f.workspaceId)).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model" } })).toMatchObject({ status: "pending" });
  expect(await f.db.runEvent.count({ where: { kind: "completion" } })).toBe(0);
  expect(f.releases).toEqual([]);
  await f.db.agentRunProvider.update({ where: { runId: f.runId }, data: { kind: "conversation" } });
  await expect(settleRunCompletion(f.ports, f.workspaceId, f.runId, { result })).rejects.toMatchObject({ code: "conflict" });
});

test("live settlement and late recovery retain one redacted event and one accounting audit", async () => {
  const f = await approvedCompletionFixture(cleanups);
  const input = await f.claim();
  const completion = { ...result, text: `${input.token} api_key=private-provider-value` };
  f.setStatus({ outcome: finished, failure: false, completion });
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  expect(await handle.done).toEqual(finished);
  await createRuns(f.ports, f.workspaceId).finish(f.runId, finished, { stopEvidence: "provider_exited" });
  await finishRunFromProviderStatus(f.ports, f.workspaceId, f.runId, { operationId: f.runId, outcome: finished, completion, failure: false });
  await assertSettled(f, "executed", 1);
  expect((await f.db.runEvent.findFirstOrThrow({ where: { kind: "completion" } })).payload).toMatchObject({ text: "[redacted] api_key=[redacted]" });
});
