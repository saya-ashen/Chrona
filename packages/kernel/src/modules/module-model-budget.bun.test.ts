import { afterEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { moduleManifestSchema, type ProviderAdapter } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import type { CallScope } from "./module-supervisor";
import { finishCompletionIn, refused, reserveCompletionIn } from "./module-model-budget";
import { createSettings, modelUsage } from "../settings";
import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { testProviderPorts } from "../__testing__/test-provider";
import { registerSystemModules } from "../system/system-modules";
import { callSync, kernelOrigin } from "./module-calls";
import { createTick } from "../runtime/tick";
import { moduleSupervisor } from "./module-supervisor";

function reserveCompletion(ports: StewardPorts, scope: CallScope, params: Parameters<typeof reserveCompletionIn>[2], now: Date,
  extra?: Parameters<typeof reserveCompletionIn>[4]) {
  return ports.db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${scope.workspaceId}`;
    return reserveCompletionIn(tx, scope, params, now, extra);
  });
}
function finishCompletion(ports: StewardPorts, workspaceId: string, completion: Parameters<typeof finishCompletionIn>[2], owner?: Parameters<typeof finishCompletionIn>[3]) {
  return ports.db.$transaction(tx => finishCompletionIn(tx, workspaceId, completion, owner));
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const limits = { maxCallsPerEvent: 2, maxOutputTokens: 20, dailyCalls: 10, eventTimeoutMs: 5000 };
const params = { prompt: "PRIVATE_PROMPT", maxOutputTokens: 20 };
async function temporaryDb(injectedAgent = false) {
  const db = testDb({ injectedAgent });
  const files = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  cleanups.push(async () => {
    await db.$disconnect();
    await rm(dirname(files.find(row => row.name === "main")!.file), { recursive: true, force: true });
  });
  return db;
}
async function fixture(overrides = {}, timezone: string | null = "UTC") {
  const db = await temporaryDb();
  const now = new Date("2026-10-21T00:00:00Z");
  const workspace = await db.workspace.create({ data: { name: "budget", settings: {
    ...(timezone === null ? {} : { timezone }), notifications: { timezone: "Pacific/Honolulu" }, moduleModel: { ...limits, ...overrides },
  } } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "budget-test", activeHash: "v1" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["agent.run"], model: { tier: "arbitrary-tier", maxCalls: 2, maxOutputTokens: 20 } });
  const run = await db.moduleRun.create({ data: { moduleId: module.id, hash: "v1", triggerId: "tool", firedAt: now, createdAt: now, exitCode: 0 } });
  const scope: CallScope = { workspaceId: workspace.id, moduleId: module.id, hash: "v1", manifest, moduleRunId: run.id, eventKey: "event" };
  const ports: StewardPorts = { db, dataDir: "/unused", now: () => now, publicUrl: null };
  const reserve = (maxOutputTokens = 20) => reserveCompletion(ports, scope, { ...params, maxOutputTokens }, now);
  const seed = (status: string, createdAt = now, method = "model") => db.moduleCall.create({ data: { moduleId: module.id, hash: "v1", moduleRunId: run.id, method, key: crypto.randomUUID(), status, createdAt } });
  return { db, now, workspace, module, manifest, run, scope, ports, reserve, seed };
}

test("reservation exposes only declared tier and minimum kernel/manifest limits without a provider", async () => {
  const f = await fixture({ maxCallsPerEvent: 1, maxOutputTokens: 10 });
  expect(await f.reserve(10)).toEqual({ id: expect.any(String), declaredTier: "arbitrary-tier", effectiveHardLimits: { maxCallsPerEvent: 1, maxOutputTokens: 10, eventTimeoutMs: 5000 }, error: null });
  expect((await f.reserve(10)).error).toBe("budget_exceeded");
  expect(JSON.stringify(await f.db.audit.findMany())).not.toContain(params.prompt);
});

test("unset model limits neither require a budget nor impose an event or output cap", async () => {
  const f = await fixture();
  f.scope.manifest.model = {};
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: { settings: { moduleModel: null } } });
  for (let i = 0; i < 3; i++) expect(await f.reserve(50000)).toMatchObject({ error: null, effectiveHardLimits: {} });
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: { settings: { moduleModel: { dailyCalls: 3 } } } });
  expect((await f.reserve()).error).toBe("budget_exceeded");
});

for (const reason of ["undeclared", "no-event", "manifest-tokens", "kernel-tokens"] as const) test(`reservation rejects ${reason}`, async () => {
  const f = await fixture(reason === "kernel-tokens" ? { maxOutputTokens: 10 } : {});
  if (reason === "undeclared") delete f.scope.manifest.model;
  if (reason === "no-event") delete f.scope.moduleRunId;
  const reservation = await f.reserve(reason === "manifest-tokens" ? 21 : 20);
  expect(reservation.error).toBe(reason === "undeclared" ? reason : "budget_exceeded");
  if (reason === "undeclared") expect(reservation.declaredTier).toBeNull();
  if (reason === "undeclared") expect(reservation.effectiveHardLimits).toBeNull();
  expect(await f.db.moduleCall.findUnique({ where: { id: reservation.id } })).toMatchObject({ status: "rejected" });
});

for (const cap of ["event", "daily"] as const) test(`concurrent reservations atomically enforce ${cap} cap and exclude rejected calls`, async () => {
  const f = await fixture(cap === "daily" ? { dailyCalls: 1 } : { maxCallsPerEvent: 1 });
  await f.seed("rejected");
  const results = await Promise.all(Array.from({ length: 8 }, () => f.reserve()));
  expect(results.filter(row => row.error === null)).toHaveLength(1);
  expect(results.filter(row => row.error === "budget_exceeded")).toHaveLength(7);
  expect(await f.db.moduleCall.count({ where: { status: "pending" } })).toBe(1);
});

for (const status of ["pending", "failed", "executed", "unknown"]) for (const cap of ["event", "daily"] as const) test(`${status} holds ${cap} capacity`, async () => {
  const f = await fixture(cap === "daily" ? { dailyCalls: 1 } : { maxCallsPerEvent: 1 });
  await f.seed(status);
  expect((await f.reserve()).error).toBe("budget_exceeded");
  expect((await modelUsage(f.db, f.workspace.id, (await f.db.workspace.findUniqueOrThrow({ where: { id: f.workspace.id } })).settings, f.ports.now()))).toMatchObject([{ module: f.module.name, calls: 1 }]);
});

test("other methods and other workspace calls do not consume model capacity", async () => {
  const f = await fixture({ dailyCalls: 1 });
  await f.seed("pending", f.now, "tool");
  const workspace = await f.db.workspace.create({ data: { name: "foreign" } });
  const module = await f.db.module.create({ data: { workspaceId: workspace.id, name: "foreign" } });
  await f.db.moduleCall.create({ data: { moduleId: module.id, hash: "v1", method: "model", key: "foreign", status: "unknown", createdAt: f.now } });
  expect((await f.reserve()).error).toBeNull();
});

test("module daily cap stops only that module and permits an explicit zero", async () => {
  const f = await fixture({ moduleDailyCalls: { "budget-test": 1 } });
  expect((await f.reserve()).error).toBeNull();
  expect((await f.reserve()).error).toBe("budget_exceeded");
  const module = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "other" } });
  const run = await f.db.moduleRun.create({ data: { moduleId: module.id, hash: "v1", triggerId: "tool", firedAt: f.now, exitCode: 0 } });
  const other = { ...f.scope, moduleId: module.id, moduleRunId: run.id, manifest: { ...f.manifest, name: module.name } };
  expect((await reserveCompletion(f.ports, other, params, f.now)).error).toBeNull();
  await createSettings({ ...f.ports, workspaceId: f.workspace.id }).update({ moduleModel: { ...limits, moduleDailyCalls: { other: 0 } } });
  expect((await reserveCompletion(f.ports, other, params, f.now)).error).toBe("budget_exceeded");
});

for (const timezone of ["UTC", "America/Los_Angeles"]) test(`daily boundary uses kernel timezone ${timezone}`, async () => {
  const f = await fixture({ dailyCalls: 1 });
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: { settings: { timezone, notifications: { timezone: "Asia/Shanghai" }, moduleModel: { ...limits, dailyCalls: 1 } } } });
  // One second before UTC midnight belongs to the same Los Angeles day, but yesterday in UTC.
  await f.seed("unknown", new Date("2026-10-20T23:59:59Z"));
  const reservation = await f.reserve();
  expect(reservation.error).toBe(timezone === "UTC" ? null : "budget_exceeded");
});

test("simultaneous settlement emits one audit and cannot overwrite the first outcome", async () => {
  const f = await fixture(), reservation = await f.reserve();
  const owner = { moduleId: f.module.id, hash: "v1" };
  await Promise.all(Array.from({ length: 6 }, () => finishCompletion(f.ports, f.workspace.id, { id: reservation.id, result: { inputTokens: 3, outputTokens: 4 }, error: null, model: "chosen-by-agent" }, owner)));
  await finishCompletion(f.ports, f.workspace.id, { id: reservation.id, error: "provider_error" }, owner);
  expect(await f.db.moduleCall.findUnique({ where: { id: reservation.id } })).toMatchObject({ status: "executed", error: null });
  const audits = await f.db.audit.findMany({ where: { kind: "module_model_call" } });
  expect(audits).toHaveLength(1);
  expect(audits[0]?.details).toEqual({ callId: reservation.id, model: "chosen-by-agent", inputTokens: 3, outputTokens: 4, error: null });
});

for (const status of ["failed", "unknown", "rejected", "executed"]) test(`settlement preserves ${status} without another audit`, async () => {
  const f = await fixture(), row = await f.seed(status);
  await finishCompletion(f.ports, f.workspace.id, { id: row.id, error: null });
  expect((await f.db.moduleCall.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(status);
  expect(await f.db.audit.count()).toBe(0);
});

test("failed settlement records bounded tokens once", async () => {
  const f = await fixture(), row = await f.reserve();
  await finishCompletion(f.ports, f.workspace.id, { id: row.id, error: "timeout" });
  await finishCompletion(f.ports, f.workspace.id, { id: row.id, error: null });
  expect(await f.db.moduleCall.findUnique({ where: { id: row.id } })).toMatchObject({ status: "failed", error: "timeout" });
  expect((await f.db.audit.findFirst())?.details).toEqual({ callId: row.id, inputTokens: null, outputTokens: null, error: "timeout" });
});

test("settlement rejects foreign workspace, wrong owner/hash, missing and non-model ids", async () => {
  const f = await fixture(), row = await f.reserve();
  const foreign = await f.db.workspace.create({ data: { name: "foreign" } });
  await expect(finishCompletion(f.ports, foreign.id, { id: row.id, error: null })).rejects.toMatchObject({ code: "not_found" });
  for (const owner of [{ moduleId: f.module.id, hash: "wrong" }, { moduleId: "wrong", hash: "v1" }]) {
    await expect(finishCompletion(f.ports, f.workspace.id, { id: row.id, error: null }, owner)).rejects.toMatchObject({ code: "not_found" });
  }
  const tool = await f.seed("pending", f.now, "tool");
  for (const id of ["missing", tool.id]) await expect(finishCompletion(f.ports, f.workspace.id, { id, error: null })).rejects.toMatchObject({ code: "not_found" });
  expect((await f.db.moduleCall.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("pending");
  expect(await f.db.audit.count()).toBe(0);
});

test("reservation rejects a module or event from another durable owner", async () => {
  const f = await fixture();
  const foreign = await f.db.workspace.create({ data: { name: "foreign" } });
  await expect(reserveCompletion(f.ports, { ...f.scope, workspaceId: foreign.id }, params, f.now)).rejects.toMatchObject({ code: "not_found" });
  await expect(reserveCompletion(f.ports, { ...f.scope, hash: "wrong" }, params, f.now)).rejects.toMatchObject({ code: "not_found" });
  expect(await f.db.moduleCall.count()).toBe(0);
});

test("unreported usage remains explicit while only first settlement counts", async () => {
  const f = await fixture();
  const reservation = await f.reserve();
  expect(await modelUsage(f.db, f.workspace.id, f.workspace.settings, f.now)).toMatchObject([{ calls: 1, unreportedCalls: 1 }]);
  await finishCompletion(f.ports, f.workspace.id, { id: reservation.id, result: { inputTokens: 0, outputTokens: 0 }, error: null });
  await finishCompletion(f.ports, f.workspace.id, { id: reservation.id, result: { inputTokens: 100, outputTokens: 100 }, error: null });
  expect(await modelUsage(f.db, f.workspace.id, f.workspace.settings, f.now)).toMatchObject([{ calls: 1, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 }]);
});

test("reported token usage survives audit retention", async () => {
  const f = await fixture();
  const reservation = await f.reserve();
  await finishCompletion(f.ports, f.workspace.id, { id: reservation.id, result: { inputTokens: 3, outputTokens: 4 }, error: null });
  await f.db.audit.deleteMany({ where: { workspaceId: f.workspace.id } });
  const workspace = await f.db.workspace.findUniqueOrThrow({ where: { id: f.workspace.id } });
  expect(await modelUsage(f.db, f.workspace.id, workspace.settings, f.ports.now())).toMatchObject([{ moduleId: f.module.id, calls: 1, inputTokens: 3, outputTokens: 4 }]);
});

test.each([
  ["undeclared", "forbidden"], ["unconfigured", "unavailable"], ["budget_exceeded", "failed"],
  ["provider_error", "failed"], ["timeout", "failed"],
] as const)("budget refusal %s preserves its SDK error prefix", (error, code) => {
  expect(refused(error)).toMatchObject({ code, message: `${error}: module model call` });
});

async function publicUsage(ports: StewardPorts, workspaceId: string, at = ports.now()) {
  registerSystemModules();
  const origin = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
  return (await callSync({ ...ports, now: () => at }, origin, "activity.usage", {})).output;
}

test.each([
  { day: "2026-10-21", nextDay: "2026-10-22", timezone: null, start: "2026-10-20T16:00:00.000Z", end: "2026-10-21T16:00:00.000Z" },
  { day: "2026-03-08", nextDay: "2026-03-09", timezone: "America/Los_Angeles", start: "2026-03-08T08:00:00.000Z", end: "2026-03-09T07:00:00.000Z" },
  { day: "2026-11-01", nextDay: "2026-11-02", timezone: "America/Los_Angeles", start: "2026-11-01T07:00:00.000Z", end: "2026-11-02T08:00:00.000Z" },
])("local day $day reserves across its full length and retains usage after midnight settlement", async ({ day, nextDay, timezone, start, end }) => {
  const f = await fixture({ dailyCalls: 1 }, timezone);
  const scope = { ...f.scope, moduleRunId: undefined, eventKey: "execution:cross-day" };
  const midnight = new Date(end), lastMillisecond = new Date(midnight.getTime() - 1);
  const prior = await reserveCompletion(f.ports, scope, params, new Date(start));
  expect(prior.error).toBeNull();
  expect((await reserveCompletion(f.ports, scope, params, lastMillisecond)).error).toBe("budget_exceeded");
  expect(await publicUsage(f.ports, f.workspace.id, midnight)).toEqual({ items: [], nextCursor: null });

  const current = await reserveCompletion(f.ports, scope, params, midnight);
  expect(current.error).toBeNull();
  await finishCompletion(f.ports, f.workspace.id, { id: prior.id, result: { inputTokens: 7, outputTokens: 12 }, error: null });
  const module = { module: f.module.name, moduleId: f.module.id, timezone: timezone ?? "Asia/Shanghai", calls: 1, wakes: 0 };
  expect(await publicUsage(f.ports, f.workspace.id, lastMillisecond)).toEqual({
    items: [{ ...module, date: day, inputTokens: 7, outputTokens: 12, unreportedCalls: 0 }], nextCursor: null,
  });
  expect(await publicUsage(f.ports, f.workspace.id, midnight)).toEqual({
    items: [{ ...module, date: nextDay, inputTokens: 0, outputTokens: 0, unreportedCalls: 1 }], nextCursor: null,
  });
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "module_model_call" } })).toBe(2);
});

test("execution event capacity follows the exact module and version and uses tighter supplied limits", async () => {
  const f = await fixture({ eventTimeoutMs: 10_000 });
  const manifest = { ...f.manifest, model: { maxCalls: 2, maxOutputTokens: 20 } };
  const scope = { ...f.scope, manifest, moduleRunId: undefined, eventKey: "execution:one" };
  const extra = { maxCalls: 1, maxOutputTokens: 8, timeoutMs: 7000 };
  const reserve = (atScope: CallScope, maxOutputTokens = 8) => reserveCompletion(f.ports, atScope, { ...params, maxOutputTokens }, f.now, extra);

  expect((await reserve(scope, 9)).error).toBe("budget_exceeded");
  expect(await reserve(scope)).toEqual({ id: expect.any(String), declaredTier: null, error: null,
    effectiveHardLimits: { maxCallsPerEvent: 1, maxOutputTokens: 8, eventTimeoutMs: 7000 } });
  expect((await reserve(scope)).error).toBe("budget_exceeded");
  expect((await reserve({ ...scope, hash: "v2" })).error).toBeNull();
  expect((await reserve({ ...scope, eventKey: "execution:two" })).error).toBeNull();
  const other = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "other", activeHash: "v1" } });
  expect((await reserve({ ...scope, moduleId: other.id, manifest: { ...manifest, name: other.name } })).error).toBeNull();
});

test("removed module usage keeps its original identity and still consumes the workspace budget", async () => {
  const f = await fixture({ dailyCalls: 2, moduleDailyCalls: { "budget-test": 1 } });
  const old = await f.reserve();
  expect(old.error).toBeNull();
  await finishCompletion(f.ports, f.workspace.id, { id: old.id, result: { inputTokens: 4, outputTokens: null }, error: null });
  await f.db.module.delete({ where: { id: f.module.id } });
  const replacement = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: f.module.name, activeHash: "v1" } });
  const scope = { ...f.scope, moduleId: replacement.id, moduleRunId: undefined, eventKey: "execution:replacement" };
  expect((await reserveCompletion(f.ports, scope, params, f.now)).error).toBeNull();
  const another = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "another", activeHash: "v1" } });
  expect((await reserveCompletion(f.ports, { ...scope, moduleId: another.id, manifest: { ...f.manifest, name: another.name } }, params, f.now)).error)
    .toBe("budget_exceeded");
  const rows = await modelUsage(f.db, f.workspace.id, f.workspace.settings, f.now);
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([
    { module: f.module.name, moduleId: f.module.id, calls: 1, inputTokens: 4, outputTokens: 0, unreportedCalls: 1 },
    { module: f.module.name, moduleId: replacement.id, calls: 1, inputTokens: 0, outputTokens: 0, unreportedCalls: 1 },
  ]));
});

async function completionFixture(dailyCalls?: number) {
  const requests: (number | undefined)[] = [];
  const start = mock(() => { throw new Error("Completion must not start a conversation"); });
  const provider: ProviderAdapter = {
    name: "fixture", async health() { return { available: true, sandboxed: false, error: null }; },
    start,
    async complete({ maxOutputTokens, timeoutMs }) {
      if (dailyCalls === undefined) expect(timeoutMs).toBeUndefined();
      requests.push(maxOutputTokens);
      return { text: "synthetic completion", inputTokens: 3, outputTokens: (maxOutputTokens ?? 50000) + requests.length - 1 };
    },
  };
  const db = await temporaryDb(true), dataDir = await mkdtemp(join(tmpdir(), "chrona-budget-provider-"));
  const ports = { db, dataDir, now: () => new Date("2026-10-21T12:00:00Z"), publicUrl: null, provider };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await rm(dataDir, { recursive: true, force: true }); });
  await testProviderPorts(ports);
  const workspace = await db.workspace.create({ data: { name: "completion budget", settings: {
    timezone: "UTC", moduleModel: dailyCalls === undefined ? null : { ...limits, dailyCalls, maxOutputTokens: 1024 },
  } } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "entry-app", activeHash: "v1", status: "active" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], effects: [],
    tools: [{ name: "noop", description: "Caller identity fixture", parameters: { type: "object", properties: {} }, output: {} }],
    uses: ["agent.run", "agent.read"], model: dailyCalls === undefined ? {} : { maxCalls: 2, maxOutputTokens: 1024 } });
  const hash = await installTestModuleVersion(ports, module, manifest);
  const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: module.name, moduleId: module.id, hash } };
  const call = (key: string, maxOutputTokens?: number) => callSync(ports, { ...origin, run: { eventKey: `execution:${key}` } },
    "agent.run", { kind: "completion", prompt: params.prompt, providerOptions: {
      model: "fixture/model", ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    } }, { key });
  const tick = createTick(ports);
  const drain = async () => {
    const { failures } = await tick();
    await tick.settled({ includeRuns: true });
    expect(failures).toEqual([]);
  };
  const execute = async (key: string) => {
    const { runId } = (await call(key)).output as { runId: string };
    await drain();
    return (await callSync(ports, origin, "agent.read", { runId })).output;
  };
  const usage = () => publicUsage(ports, workspace.id);
  return { db, module, requests, start, call, drain, execute, usage };
}

test("[KERNEL-077] unbounded completion omits both Provider limits and accounts for actual output", async () => {
  const f = await completionFixture();
  await f.execute("unbounded");
  expect(f.requests).toEqual([undefined]);
  expect(await f.usage()).toMatchObject({ items: [{ calls: 1, outputTokens: 50000 }] });
});

test("[KERNEL-076] a failed agent.run command receipt rolls back the completion reservation and allows the same request to retry", async () => {
  const f = await completionFixture(1);
  // Require a pending reservation when the receipt write fails so the rollback exercises both writes.
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_completion_receipt BEFORE INSERT ON "AgentCommand"
    WHEN NEW."operation" = 'run' AND EXISTS (SELECT 1 FROM "ModuleCall"
      WHERE "moduleId" = NEW."moduleId" AND "method" = 'model' AND "status" = 'pending')
    BEGIN SELECT RAISE(ABORT, 'injected completion command receipt failure'); END`);
  await expect(f.call("retry-completion")).rejects.toMatchObject({ code: "unknown" });
  await f.drain();
  expect(await f.usage()).toEqual({ items: [], nextCursor: null });
  expect(f.requests).toEqual([]);
  expect(f.start).not.toHaveBeenCalled();

  await f.db.$executeRawUnsafe("DROP TRIGGER fail_completion_receipt");
  expect(await f.execute("retry-completion")).toMatchObject({ run: { status: "finished", active: false }, ended: true });
  expect(await f.usage()).toMatchObject({ items: [{ calls: 1, inputTokens: 3, outputTokens: 1024, unreportedCalls: 0 }] });
  expect(f.requests).toEqual([1024]);
  expect(f.start).not.toHaveBeenCalled();
});

test("[KERNEL-077] completion admission uses the explicit 1024 token cap and usage keeps the overrun reservation without reporting excess tokens", async () => {
  const f = await completionFixture(2);
  await expect(f.call("request-over-limit", 1025)).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("budget_exceeded") });
  expect(f.requests).toEqual([]);
  expect(await f.usage()).toEqual({ items: [], nextCursor: null });
  expect(await f.execute("at-limit")).toMatchObject({ run: { status: "finished", active: false }, ended: true });
  expect(await f.usage()).toMatchObject({ items: [{ calls: 1, inputTokens: 3, outputTokens: 1024, unreportedCalls: 0 }] });
  expect(await f.execute("reported-over-limit")).toMatchObject({ run: {
    status: "failed", active: false, error: "Provider exceeded completion output budget",
  }, ended: true });
  await expect(f.call("daily-exhausted")).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("budget_exceeded") });
  expect(f.requests).toEqual([1024, 1024]);
  expect(await f.usage()).toEqual({ items: [{
    module: f.module.name, moduleId: f.module.id, calls: 2, inputTokens: 3, outputTokens: 1024, unreportedCalls: 1,
    wakes: 0, date: "2026-10-21", timezone: "UTC",
  }], nextCursor: null });
});

test("concurrent reservations preserve workspace, application and event capacity and settled usage", async () => {
  const budgets = fc.record({
    dailyCalls: fc.integer({ min: 1, max: 7 }),
    firstModuleCalls: fc.integer({ min: 0, max: 6 }),
    secondModuleCalls: fc.integer({ min: 0, max: 4 }),
    maxCallsPerEvent: fc.integer({ min: 1, max: 3 }),
    inputTokens: fc.integer({ min: 0, max: 64 }),
    outputTokens: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
  });
  await fc.assert(fc.asyncProperty(budgets, async ({ dailyCalls, firstModuleCalls, secondModuleCalls, maxCallsPerEvent, inputTokens, outputTokens }) => {
    const f = await fixture({ dailyCalls, maxCallsPerEvent, moduleDailyCalls: { "budget-test": firstModuleCalls, other: secondModuleCalls } });
    const other = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "other", activeHash: "v1" } });
    const model = { maxCalls: 3, maxOutputTokens: 20 };
    const first = { ...f.scope, moduleRunId: undefined, manifest: { ...f.manifest, model }, eventKey: "execution:first" };
    const groups = [first, { ...first, eventKey: "execution:second" }, { ...first, moduleId: other.id, manifest: { ...first.manifest, name: other.name } }];
    const attempts = await Promise.all(groups.flatMap((scope, event) => Array.from({ length: maxCallsPerEvent + 1 }, async () => ({
      event, moduleId: scope.moduleId, reservation: await reserveCompletion(f.ports, scope, params, f.now),
    }))));
    const accepted = attempts.filter(({ reservation }) => reservation.error === null);
    const refused = attempts.filter(({ reservation }) => reservation.error !== null);
    const expectedCapacity = Math.min(dailyCalls, Math.min(firstModuleCalls, 2 * maxCallsPerEvent) + Math.min(secondModuleCalls, maxCallsPerEvent));
    expect(accepted).toHaveLength(expectedCapacity);
    expect(refused.every(({ reservation }) => reservation.error === "budget_exceeded")).toBe(true);
    for (const event of groups.keys()) expect(accepted.filter(row => row.event === event).length).toBeLessThanOrEqual(maxCallsPerEvent);
    const modules = [{ ...f.module, cap: firstModuleCalls }, { ...other, cap: secondModuleCalls }];
    const expectedUsage = modules.flatMap(module => {
      const calls = accepted.filter(row => row.moduleId === module.id).length;
      expect(calls).toBeLessThanOrEqual(module.cap);
      return calls === 0 ? [] : [{ module: module.name, moduleId: module.id, calls, inputTokens: calls * inputTokens,
        outputTokens: calls * (outputTokens ?? 0), unreportedCalls: outputTokens === null ? calls : 0 }];
    });
    expect(await modelUsage(f.db, f.workspace.id, f.workspace.settings, f.now)).toEqual(expectedUsage.map(row => ({
      ...row, inputTokens: 0, outputTokens: 0, unreportedCalls: row.calls,
    })));

    await Promise.all(accepted.map(({ reservation }) => finishCompletion(f.ports, f.workspace.id, {
      id: reservation.id, result: { inputTokens, outputTokens }, error: null,
    })));
    await Promise.all(accepted.map(({ reservation }) => finishCompletion(f.ports, f.workspace.id, { id: reservation.id, error: "timeout" })));
    const retries = await Promise.all(groups.map(scope => reserveCompletion(f.ports, scope, params, f.now)));
    expect(retries.map(row => row.error)).toEqual(groups.map(() => "budget_exceeded"));
    expect(await modelUsage(f.db, f.workspace.id, f.workspace.settings, f.now)).toEqual(expectedUsage);
    const audits = await f.db.audit.findMany({ where: { workspaceId: f.workspace.id, kind: "module_model_call" } });
    expect(audits).toHaveLength(attempts.length + retries.length);
    expect(audits.map(entry => entry.details)).toEqual(expect.arrayContaining([
      ...accepted.map(({ reservation }) => ({ callId: reservation.id, inputTokens, outputTokens, error: null })),
      ...[...refused.map(({ reservation }) => reservation), ...retries].map(({ id }) => ({
        callId: id, inputTokens: null, outputTokens: null, error: "budget_exceeded",
      })),
    ]));
  }), { numRuns: 18 });
}, 20_000);
