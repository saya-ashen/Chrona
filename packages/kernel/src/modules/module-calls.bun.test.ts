import { installTestModuleVersion, selectTestVersion } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import "./module-effects";
import { mkdtemp, rm } from "node:fs/promises";
import { createScriptSandbox } from "../../../host/src/runtime/script-sandbox";
import { moduleManifestSchema, moduleCallSchema, type ModuleEvent } from "@chrona/contracts/steward";
import { moduleSupervisor } from "./module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import { admitted, CallError, callStatus, callSync, callsSettled, enqueueCall, kernelOrigin, moduleToolExampleError, runDueCalls, validateToolArgs } from "./module-calls";
import { callModuleTool, moduleToolCatalog } from "./module-tools";
import { createModules } from "./modules";
import { moduleIncidents, recordModuleFailure } from "./module-diagnostics";
import { registerSystemModules } from "../system/system-modules";
const pausedNames = ["paused-entry"];
import type { StewardPorts } from "../ports";
import { pruneHistory } from "../retention";
import { assertPoisonedHeadDoesNotStarveTail } from "../__testing__/state-machine-invariants";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
type Handler = Parameters<typeof testModuleProcess>[0];
const tool = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: name, output: {}, parameters: { type: "object", properties: { text: { type: "string" } } }, visibility: ["modules"], ...extra });
const startEvent = { trigger: { id: "pong", kind: "tool", args: {}, caller: { kind: "kernel" }, firedAt: "2026-10-24T00:00:00Z" }, now: "2026-10-24T00:00:00Z", params: {} } satisfies ModuleEvent;

/** Two modules, alpha (the caller) and beta (the callee), on the real supervisor, socket and database. */
async function fixture(handlers: { alpha: Handler; beta: Handler }) {
  const db = testDb(), dataDir = await mkdtemp("/tmp/cmc-test-");
  const workspace = await db.workspace.create({ data: { name: "calls" } });
  const manifests = {
    alpha: { manifestVersion: 1, version: "0.1.0", name: "alpha", entry: "index.ts", tests: ["test.ts"], effects: [],
      uses: ["beta.echo", "beta.look", "beta.handoff", "beta.private", "beta.hidden", "beta.bounce", "beta.crash", "beta.again", "modules.contributions", "modules.tools"], tools: [tool("pong"), tool("start")] },
    beta: { manifestVersion: 1, version: "0.1.0", name: "beta", entry: "index.ts", tests: ["test.ts"], effects: [], uses: ["alpha.pong"],
      tools: [tool("echo", { visibility: ["modules", "kernel"] }), tool("look", { idempotent: true, readOnly: true }), tool("handoff", { retainInput: false, visibility: ["kernel"] }), tool("private", { visibility: ["kernel"] }), tool("hidden", { visibility: ["owner"] }), tool("bounce", { visibility: ["modules", "kernel"] }), tool("crash", { visibility: ["modules", "kernel"] }), tool("again", { idempotent: true, visibility: ["modules", "kernel"] }), tool("unlisted")],
    },
  };
  const modules: Record<string, { id: string }> = {};
  const hashes: Record<string, string> = {};
  for (const [name, manifest] of Object.entries(manifests)) {
    const module = await db.module.create({ data: { workspaceId: workspace.id, name, status: "active", activeHash: `${name}-v1` } });
    hashes[name] = await installTestModuleVersion({ db, dataDir }, module, moduleManifestSchema.parse(manifest));
    modules[name] = module;
  }
  const peer = testModuleProcess((event, call, input) => (input.codeDir.endsWith(hashes.alpha!) ? handlers.alpha : handlers.beta)(event, call, input));
  let time = Date.parse("2026-10-24T00:00:00Z");
  const ports: StewardPorts = { db, dataDir, now: () => new Date(time), publicUrl: null, sandbox: { available: true, startModule: peer.startModule } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  async function publish(manifest: ReturnType<typeof moduleManifestSchema.parse>) {
    const { name } = manifest;
    const hash = await installTestModuleVersion(ports, { ...modules[name]!, activeHash: hashes[name]! }, manifest);
    return hashes[name] = hash;
  }
  return { db, ports, workspace, hashes, publish, alpha: modules.alpha!, beta: modules.beta!, ...peer, advance: (ms: number) => { time += ms; },
    fire: (id = "pong") => moduleSupervisor(ports).deliver(modules.alpha!.id, hashes.alpha!, { ...startEvent, trigger: { ...startEvent.trigger, id } }) };
}
const output = (reply: unknown) => (reply as { result: { result: unknown } }).result.result;

test("synchronous handoff delivers input and stores only its request digest", async () => {
  let received: unknown;
  const f = await fixture({ alpha: async () => ({}), beta: async event => {
    if (event.trigger.kind === "tool") received = event.trigger.args;
    return { result: { accepted: true } };
  } });
  const origin = kernelOrigin(f.workspace.id), args = { text: "conversation body" };
  const receipt = await callSync(f.ports, origin, "beta.handoff", args, { key: "handoff" });
  expect(received).toEqual(args);
  expect(receipt.output).toEqual({ accepted: true });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: receipt.callId } })).toMatchObject({ args: {}, requestDigest: expect.any(String) });
  await expect(callSync(f.ports, origin, "beta.handoff", { text: "different" }, { key: "handoff" })).rejects.toMatchObject({ code: "conflict" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.handoff", raw: args }, { key: "async-handoff" })).rejects.toMatchObject({ code: "invalid" });
});

test("keyless unrecorded system reads return results and failures without touching invocation storage", async () => {
  registerSystemModules();
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  const guarded = new Proxy(f.db, { get(db, property, receiver) {
    if (property === "moduleInvocation") throw new Error("Keyless read touched invocation storage");
    return Reflect.get(db, property, receiver);
  } });
  const ports = { ...f.ports, db: guarded }, origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "owner" as const, via: null } };
  const first = await callSync(ports, origin, "modules.list", {});
  expect(first).toMatchObject({ callId: expect.any(String), output: { items: expect.arrayContaining([expect.objectContaining({ id: f.alpha.id })]) } });
  expect((await callSync(ports, origin, "modules.list", {})).callId).not.toBe(first.callId);
  await expect(callSync(ports, origin, "modules.health", { moduleId: "missing" })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(ports, origin, "modules.list", { unexpected: true })).rejects.toMatchObject({ code: "invalid" });
  await expect(callSync(ports, origin, "modules.list", {}, { expectedTarget: { moduleId: "reinstalled" } })).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(await f.db.runEvent.count({ where: { kind: "tool-result" } })).toBe(0);
});

test("keyed unrecorded system reads retain finished receipts and deduplicate", async () => {
  registerSystemModules();
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "owner" as const, via: null } };
  const first = await callSync(f.ports, origin, "modules.list", {}, { key: "read-once" });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: first.callId } })).toMatchObject({ targetIdentity: "system:modules", tool: "list", mode: "sync", key: "read-once", status: "succeeded", finishedAt: f.ports.now() });
  await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "later" } });
  expect(await callSync(f.ports, origin, "modules.list", {}, { key: "read-once" })).toEqual(first);
  await expect(callSync(f.ports, origin, "modules.list", { limit: 1 }, { key: "read-once" })).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.moduleInvocation.count()).toBe(1);
});

test("expired application receipt refuses original and changed requests without another dispatch", async () => {
  let deliveries = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { deliveries++; return { result: { text: "exact first reply" } }; } });
  const origin = kernelOrigin(f.workspace.id), args = { text: "old request" }, options = { key: "consumed-forever" };
  const first = await callSync(f.ports, origin, "beta.echo", args, options);
  expect(await callSync(f.ports, origin, "beta.echo", args, options)).toEqual(first);
  f.advance(91 * 86400_000);
  await pruneHistory(f.db, f.ports.now());
  for (const request of [args, { text: "changed request" }]) await expect(callSync(f.ports, origin, "beta.echo", request, options)).rejects.toMatchObject({ code: "conflict" });
  expect(deliveries).toBe(1);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: first.callId } })).toMatchObject({ key: options.key, output: null, status: "failed" });
});

test("routed argument validation rejects non-JSON numbers and preserves open nested object keys", () => {
  const schema = { name: "input", description: "input", visibility: ["modules"], policy: "allow", idempotent: false, parameters: {
    type: "object" as const, properties: { value: { type: "number" as const }, metadata: { type: "object" as const, properties: {}, required: [], additionalProperties: true } }, required: ["value", "metadata"],
  },
      output: {}
} as Parameters<typeof validateToolArgs>[0];
  for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(() => validateToolArgs(schema, { value, metadata: { arbitrary_key: [1, null] } })).toThrow();
  }
  expect(validateToolArgs(schema, { value: 1, metadata: { arbitrary_key: [1, null] } })).toEqual({ value: 1, metadata: { arbitrary_key: [1, null] } });
});

test("declared examples are checked against input and output contracts without invoking a module", () => {
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "example", entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "search", description: "Search", visibility: ["owner"],
    parameters: { type: "object", properties: { filters: { type: "array", items: { type: "object", properties: { state: { type: "string", enum: ["open", "closed"] } }, required: ["state"] } } }, required: ["filters"] },
    output: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false },
    examples: [{ args: { filters: [{ state: "open" }] }, result: { count: 1 } }] }] });
  const tool = manifest.tools[0]!;
  expect(moduleToolExampleError(tool)).toBeNull();
  expect(moduleToolExampleError({ ...tool, examples: [{ args: { filters: [{ state: "invalid" }] } }] })).toContain("arguments are invalid");
  expect(moduleToolExampleError({ ...tool, examples: [{ args: { filters: [{ state: "open" }] }, result: { count: "one" } }] })).toContain("result does not match output schema");
});

test("structured native arguments survive sync and async routed delivery", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async event => ({ result: (event.trigger as { args: unknown }).args }) });
  const row = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(row.manifest);
  manifest.tools[0]!.parameters = {
    type: "object", properties: { filters: { type: "array", items: {
      type: "object", properties: { states: { type: "array", items: { type: "string", enum: ["open", "closed"] } } }, required: ["states"]
    } } }, required: ["filters"]
  };
  await f.publish(manifest);
  const args = { filters: [{ states: ["open", "closed"] }] }, origin = { workspaceId: f.workspace.id, caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! }, chain: [], path: [] };
  expect((await callSync(f.ports, origin, "beta.echo", args)).output).toEqual(args);
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: args }, { key: "native-args", reply: false });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "succeeded", output: args });
});

test("expectedTarget is an optional strict routed identity contract", () => {
  const params = { target: { moduleId: "module-fixture", tool: "echo" }, args: {}, mode: "sync" };
  expect(moduleCallSchema.safeParse({ id: "fixture", method: "call", params }).success).toBe(true);
  const expectedTarget = { moduleId: "module-fixture" };
  expect(moduleCallSchema.safeParse({ id: "fixture", method: "call", params: { ...params, expectedTarget } }).success).toBe(true);
  expect(moduleCallSchema.safeParse({ id: "fixture", method: "call", params: { ...params, expectedTarget: { ...expectedTarget, hash: "v1" } } }).success).toBe(true);
  for (const expected of [{ ...expectedTarget, extra: true }, { ...expectedTarget, moduleId: "" }, { ...expectedTarget, hash: "" }, { ...expectedTarget, hash: null }, { ...expectedTarget, hash: 1 }, { hash: "v1" }, { ...expectedTarget, expectedHash: "v1" }]) {
    expect(moduleCallSchema.safeParse({ id: "fixture", method: "call", params: { ...params, expectedTarget: expected } }).success).toBe(false);
  }
});

test("saved target expectations fence sync, enqueue and duplicate keys without granting visibility", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "matched" }; } });
  const expectedTarget = { moduleId: f.beta.id };
  const origin = kernelOrigin(f.workspace.id);
  for (const expected of [{ ...expectedTarget, moduleId: "reinstalled-id" }]) {
    await expect(callSync(f.ports, origin, "beta.echo", {}, { expectedTarget: expected })).rejects.toMatchObject({ code: "conflict" });
    await expect(enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "expectation", expectedTarget: expected })).rejects.toMatchObject({ code: "conflict" });
  }
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(calls).toBe(0);
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "expectation", expectedTarget });
  expect(await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "expectation", expectedTarget })).toMatchObject({ callId: queued.callId, duplicate: true });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "expectation", expectedTarget: { ...expectedTarget, moduleId: "new-id" } })).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.moduleInvocation.count()).toBe(1);
  await expect(callSync(f.ports, { ...origin, caller: { kind: "owner", via: null } }, "beta.echo", {}, { expectedTarget })).rejects.toMatchObject({ code: "forbidden" });
  await runDueCalls(f.ports, f.workspace.id);
  expect((await callSync(f.ports, origin, "beta.echo", {}, { expectedTarget })).output).toBe("matched");
  expect(calls).toBe(2);
});

test("[KERNEL-019] a saved sync target survives a schema update while waiting in the supervisor queue", async () => {
  let calls = 0, release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; entered(); await blocked; return { result: 42 }; } });
  const origin = kernelOrigin(f.workspace.id);
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  const expectedTarget = { moduleId: f.beta.id };
  const first = callSync(f.ports, origin, "beta.echo", {}, { key: "first" });
  await started;
  const second = callSync(f.ports, origin, "beta.echo", {}, { key: "second", expectedTarget }).then(value => ({ value }), error => ({ error }));
  try {
    for (let i = 0; i < 100 && await f.db.moduleInvocation.count() < 2; i++) await Bun.sleep(1);
    expect(await f.db.moduleInvocation.count()).toBe(2);
    manifest.tools[0]!.output = { type: "number" };
    await f.db.moduleVersion.update({ where: { id: version.id }, data: { manifest } });
  } finally { release(); }
  await first;
  expect(await second).toMatchObject({ value: { output: 42 } });
  expect(calls).toBe(2);
  expect(await f.db.moduleInvocation.findMany({ orderBy: { createdAt: "asc" }, select: { status: true } })).toEqual([{ status: "succeeded" }, { status: "succeeded" }]);
});

test("[KERNEL-207] failed sync delivery is visible until the same caller and tool succeed, without recording payloads", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({ result: 42 }) });
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const api = createModules(f.ports, f.workspace.id);
  const failures = async () => (await api.diagnostics(f.beta.id))[0]!.recentCallFailures;
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = () => { throw new Error("failure detail"); };
  await expect(callSync(f.ports, origin, "beta.echo", { text: "payload" })).rejects.toMatchObject({ code: "unavailable" });
  f.ports.sandbox!.startModule = start;
  const failure = { hash: f.hashes.beta!, activationId: null, tool: "echo", code: "unavailable", at: f.ports.now().toISOString() };
  expect(await failures()).toEqual([failure]);
  f.advance(60_000);
  await callSync(f.ports, kernelOrigin(f.workspace.id), "beta.echo", {});
  await callSync(f.ports, origin, "beta.look", {});
  expect(await failures()).toEqual([failure]);
  await callSync(f.ports, origin, "beta.echo", {});
  expect(await failures()).toEqual([{ ...failure, succeededAt: f.ports.now().toISOString() }]);
});

test("new unsent sync calls persist and replay proof without granting it to duplicate conflicts", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  let starts = 0;
  const startModule = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = () => { starts++; throw new Error("runtime unavailable"); };
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const target = { moduleId: f.beta.id, tool: "echo" }, options = { key: "unsent", expectedTarget: { moduleId: f.beta.id, hash: f.hashes.beta! } };
  await expect(callSync(f.ports, origin, target, {}, options)).rejects.toMatchObject({ code: "unavailable", reason: "not_dispatched" });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { key: "unsent" } })).toMatchObject({ status: "failed", errorCode: "unavailable", errorReason: "not_dispatched", attempts: 1 });
  f.ports.sandbox!.startModule = startModule;
  await expect(callSync(f.ports, origin, target, {}, options)).rejects.toMatchObject({ code: "unavailable", reason: "not_dispatched" });
  await expect(callSync(f.ports, origin, target, { text: "changed" }, options)).rejects.toMatchObject({ code: "conflict", reason: undefined });
  await expect(callSync(f.ports, origin, target, {}, { ...options, expectedTarget: { moduleId: "another" } })).rejects.toMatchObject({ code: "conflict", reason: undefined });
  await expect(callSync(f.ports, origin, target, {}, { ...options, expectedTarget: { moduleId: f.beta.id, hash: "beta-v2" } })).rejects.toMatchObject({ code: "conflict", reason: undefined });
  await expect(callSync(f.ports, { ...origin, caller: { ...origin.caller, hash: "alpha-v2" } }, target, {}, options)).rejects.toMatchObject({ code: "forbidden", reason: undefined });
  expect(starts).toBe(1);
  expect(await f.db.moduleInvocation.count()).toBe(1);
  expect(f.processes).toHaveLength(0);
});

test("pre-claim routing failures carry no dispatch proof", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  const origin = kernelOrigin(f.workspace.id);
  await expect(callSync(f.ports, origin, "beta.echo", {}, { expectedTarget: { moduleId: "reinstalled" } })).rejects.toMatchObject({ code: "conflict", reason: undefined });
  await f.db.module.update({ where: { id: f.beta.id }, data: { status: "paused" } });
  await expect(callSync(f.ports, origin, "beta.echo", {}, { key: "not-claimed" })).rejects.toMatchObject({ code: "unavailable", reason: undefined });
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(f.processes).toHaveLength(0);
});

test("claimed activation conflicts stay unmarked on failure and replay", async () => {
  let release!: () => void, entered!: () => void, calls = 0;
  const blocked = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; entered(); await blocked; return { result: 42 }; } });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  await f.publish({ ...moduleManifestSchema.parse(version.manifest), requires: { "kernel.lifecycle": "^1.1.0" }, register: true, activated: true });
  const origin = kernelOrigin(f.workspace.id), now = f.ports.now().toISOString();
  const first = moduleSupervisor(f.ports).deliver(f.beta.id, f.hashes.beta!, {
    trigger: { kind: "activated", id: "activated", firedAt: now }, now, params: {},
  });
  await started;
  const second = callSync(f.ports, origin, "beta.echo", {}, { key: "activation-conflict" }).then(value => ({ value }), error => ({ error }));
  try {
    for (let i = 0; i < 100 && await f.db.moduleInvocation.count() < 1; i++) await Bun.sleep(1);
    expect(await f.db.moduleInvocation.count()).toBe(1);
    await f.db.module.update({ where: { id: f.beta.id }, data: { activeHash: "beta-v2" } });
  } finally { release(); }
  await first;
  expect(await second).toMatchObject({ error: { code: "conflict", reason: undefined } });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { key: "activation-conflict" } })).toMatchObject({ status: "failed", errorCode: "conflict", errorReason: null });
  await expect(callSync(f.ports, origin, { moduleId: f.beta.id, tool: "echo" }, {}, { key: "activation-conflict" })).rejects.toMatchObject({ code: "conflict", reason: undefined });
  expect(calls).toBe(1);
});

test("receipt commit failure logs its cause and preserves the original consumed key", async () => {
  let deliveries = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { deliveries++; return { result: { applied: true } }; } });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  cleanups.push(async () => { errors.mockRestore(); });
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_call_receipt BEFORE UPDATE OF status ON "ModuleInvocation"
    BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
  const origin = kernelOrigin(f.workspace.id), options = { key: "failed-receipt" };
  await expect(callSync(f.ports, origin, "beta.echo", {}, options)).rejects.toMatchObject({ code: "unknown", message: expect.stringContaining("Tool receipt could not be committed") });
  const call = await callStatus(f.ports, origin, { target: "beta.echo", key: options.key });
  expect(call).toMatchObject({ status: "running" });
  expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
    component: "module-calls", event: "receipt.commit_failed", callId: call.callId, error: expect.stringContaining("Foreign key constraint violated"),
  }));
  await f.db.$executeRawUnsafe("DROP TRIGGER fail_call_receipt");
  await expect(callSync(f.ports, origin, "beta.echo", {}, options)).rejects.toMatchObject({ code: "unknown" });
  expect(deliveries).toBe(1);
});

test("sync lost replies persist unknown without proof and never redispatch on replay", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => {
    calls++;
    f.processes.find(process => process.input === input)!.kill();
    await new Promise(() => {});
  } });
  const origin = kernelOrigin(f.workspace.id), options = { key: "lost-reply" };
  await expect(callSync(f.ports, origin, "beta.echo", {}, options)).rejects.toMatchObject({ code: "unknown", reason: undefined });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { key: options.key } })).toMatchObject({ status: "unknown", errorCode: "unknown", errorReason: null });
  await expect(callSync(f.ports, origin, "beta.echo", {}, options)).rejects.toMatchObject({ code: "unknown", reason: undefined });
  expect(calls).toBe(1);
});

test.each([
  { code: "unavailable", reason: "not_dispatched", expected: undefined },
  { code: "unavailable", reason: "submission_refused", expected: "submission_refused" },
  { code: "unknown", reason: "submission_refused", expected: undefined },
  { code: "timeout", reason: "submission_refused", expected: undefined },
  { code: "unavailable", reason: "unconfigured", expected: "unconfigured" },
] as const)("handler $code/$reason persists and replays only valid reasons", async ({ code, reason, expected }) => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; throw new CallError(code, "Structured handler failure", reason); } });
  const origin = kernelOrigin(f.workspace.id), options = { key: "handler-proof" }, expectedCode = code === "timeout" ? "unknown" : code;
  for (let attempt = 0; attempt < 2; attempt++) await expect(callSync(f.ports, origin, "beta.echo", {}, options)).rejects.toMatchObject({ code: expectedCode, reason: expected });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { key: options.key } })).toMatchObject({ status: expectedCode === "unknown" ? "unknown" : "failed", errorCode: expectedCode, errorReason: expected ?? null });
  expect(calls).toBe(1);
});

test.each(["not_dispatched", "submission_refused"] as const)("[KERNEL-248] real SDK receives inner %s and scopes its rethrow at the outer handler", async reason => {
  let innerCalls = 0;
  const f = await fixture({ alpha: async () => { innerCalls++; throw new CallError("unavailable", "Inner refusal", "submission_refused"); }, beta: async () => ({}) });
  const runtime = createScriptSandbox({ executionMode: "trusted-local", dataDir: f.ports.dataDir });
  const peerStart = f.ports.sandbox!.startModule!;
  f.ports.sandbox = { ...runtime.health, startModule: input => {
    if (input.codeDir.endsWith(f.hashes.alpha!)) {
      if (reason === "not_dispatched") throw new Error("Inner runtime unavailable");
      return peerStart(input);
    }
    return runtime.startModule(input);
  } };
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  f.hashes.beta = await installTestModuleVersion(f.ports, { ...f.beta, activeHash: null }, moduleManifestSchema.parse(version.manifest), "beta-sdk", `import { on, chrona, ModelError } from "chrona";
    on("tool", async event => {
      try { await chrona.call({ moduleId: chrona.dependencies.alpha, tool: "pong" }, {}, { mode: "sync", key: event.args.text }); }
      catch (error) {
        if (!(error instanceof ModelError)) throw error;
        if (event.args.text === "observe") return { result: { code: error.code, reason: error.reason } };
        throw error;
      }
    });`);
  const origin = kernelOrigin(f.workspace.id);
  expect((await callSync(f.ports, origin, "beta.echo", { text: "observe" })).output).toEqual({ code: "unavailable", reason });
  const expected = reason === "submission_refused" ? reason : undefined, options = { key: "outer-forward" };
  for (let attempt = 0; attempt < 2; attempt++) await expect(callSync(f.ports, origin, "beta.echo", { text: "forward" }, options)).rejects.toMatchObject({ code: "unavailable", reason: expected });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { target: "beta", key: options.key } })).toMatchObject({ status: "failed", errorReason: expected ?? null });
  expect(await f.db.moduleInvocation.findMany({ where: { target: "alpha" }, select: { errorReason: true } })).toEqual([{ errorReason: reason }, { errorReason: reason }]);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(1);
  expect(innerCalls).toBe(reason === "submission_refused" ? 2 : 0);
});

test("missing callbacks keep explicit never-sent attribution across several unavailable retries", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "late-bound" }; } });
  const original = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  await f.db.module.delete({ where: { id: f.beta.id } });
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: "missing-target" });
  expect(await f.db.moduleInvocation.findUnique({ where: { id: queued.callId } })).toMatchObject({ targetModuleId: null });
  for (let i = 0; i < 2; i++) { await runDueCalls(f.ports, f.workspace.id); f.advance(120_000); }
  expect(calls).toBe(0);
  const replacement = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "beta", activeHash: f.hashes.beta!, dataSchema: 1 } });
  await f.db.moduleVersion.create({ data: { moduleId: replacement.id, hash: f.hashes.beta!, manifest: moduleManifestSchema.parse(original.manifest), source: "user", intent: {}, report: {}, status: "approved" } });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "succeeded", attempts: 3, output: "late-bound" });
  expect(await f.db.moduleInvocation.findUnique({ where: { id: queued.callId } })).toMatchObject({ targetModuleId: replacement.id });
  expect(calls).toBe(1);
});

test("legacy unattributed callbacks fail closed on their first or recovered delivery", async () => {
  for (const attempts of [0, 2]) {
    let calls = 0;
    const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "unexpected" }; } });
    const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: `legacy-${attempts}` });
    await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { targetBound: false } });
    await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { attempts } });
    await runDueCalls(f.ports, f.workspace.id);
    expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "failed", error: expect.stringContaining("target identity or contract changed") });
    expect(calls).toBe(0);
    expect(await f.db.moduleInvocation.findUnique({ where: { id: queued.callId } })).toMatchObject({ targetBound: false });
  }
});

test("paused callbacks retain their app identity across a tool schema update", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: 42 }; } });
  await f.db.module.update({ where: { id: f.beta.id }, data: { status: "paused" } });
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: "paused-target" });
  expect(await f.db.moduleInvocation.findUnique({ where: { id: queued.callId } })).toMatchObject({ targetModuleId: f.beta.id });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.output = { type: "number" };
  await f.publish(manifest);
  await f.db.module.update({ where: { id: f.beta.id }, data: { status: "active" } });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "succeeded", output: 42 });
  expect(calls).toBe(1);
});

test("callback delivery survives a schema update between resolution and binding", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: 42 }; } });
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: "racing-contract" });
  let armed = true;
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  f.ports.db = f.db.$extends({ query: { async $queryRaw({ args, query }) {
    const result = await query(args);
    if (armed && Array.isArray(result) && result[0]?.id === f.beta.id) {
      armed = false;
      const manifest = moduleManifestSchema.parse(version.manifest);
      manifest.tools[0]!.output = { type: "number" };
      await f.publish(manifest);
    }
    return result;
  } } }) as typeof f.db;
  await runDueCalls(f.ports, f.workspace.id);
  expect(armed).toBe(false);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "succeeded", output: 42 });
  expect(calls).toBe(1);
});

test("[KERNEL-005] expired callbacks never repeat an uncertain delivery", async () => {
  for (const scenario of ["idempotent", "unknown", "legacy", "changed"] as const) {
    let calls = 0;
    const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "recovered" }; } });
    const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: scenario === "unknown" ? "beta.echo" : "beta.again", raw: {} }, { key: `recovery-${scenario}` });
    const deliveredHash = f.hashes.beta!;
    if (scenario === "legacy") await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { targetBound: false } });
    if (scenario === "changed") {
      const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
      const manifest = moduleManifestSchema.parse(version.manifest);
      manifest.tools.find(tool => tool.name === "again")!.output = { type: "number" };
      await f.publish(manifest);
    }
    await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { status: "running", attempts: 1, targetHash: deliveredHash, leaseToken: "expired", leaseUntil: new Date(f.ports.now().getTime() - 1) } });
    await runDueCalls(f.ports, f.workspace.id);
    expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "unknown", attempts: 1 });
    await runDueCalls(f.ports, f.workspace.id);
    expect(calls).toBe(0);
  }
});

test("a tool description change keeps registered callers working", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "compatible" }; } });
  const expectedTarget = { moduleId: f.beta.id }, origin = kernelOrigin(f.workspace.id);
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "compatible-code", expectedTarget });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.description = "Updated tool documentation";
  await installTestModuleVersion(f.ports, { ...f.beta, activeHash: null }, manifest, "beta-v2");
  expect(await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "compatible-code", expectedTarget })).toMatchObject({ callId: queued.callId, duplicate: true });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ status: "succeeded", output: "compatible" });
  expect((await callSync(f.ports, origin, "beta.echo", {}, { expectedTarget })).output).toBe("compatible");
  expect(calls).toBe(2);
});

test("an incompatible argument shape fails with invalid, not conflict", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async event => ({ result: (event.trigger as { args: unknown }).args }) });
  const expectedTarget = { moduleId: f.beta.id }, origin = kernelOrigin(f.workspace.id);
  expect((await callSync(f.ports, origin, "beta.echo", { text: "before" }, { expectedTarget })).output).toEqual({ text: "before" });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.parameters = { type: "object", properties: { message: { type: "string" } }, required: ["message"] };
  await installTestModuleVersion(f.ports, { ...f.beta, activeHash: null }, manifest, "beta-v2");
  await expect(callSync(f.ports, origin, "beta.echo", { text: "before" }, { expectedTarget })).rejects.toMatchObject({ code: "invalid" });
});

test("[KERNEL-186] approved uses match exact tools, module wildcards and global wildcards even for self calls", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  const row = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.alpha.id, hash: f.hashes.alpha! } } });
  const caller = { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! };
  const self = { id: f.alpha.id, name: "alpha" }, peer = { id: f.beta.id, name: "beta" };
  for (const [uses, canCallSelf, canCallPeer] of [[[], false, false], [["beta.echo"], false, true],
    [["beta.*"], false, true], [["alpha.*"], true, false], [["*"], true, true]] as const) {
    const manifest = moduleManifestSchema.parse({ ...row.manifest as object, uses });
    caller.hash = await f.publish(manifest);
    for (const [visibility, kernelOnly] of [[["modules"], false], [["owner"], false], [["modules", "kernel"], false], [["kernel"], true]] as const) {
      const target = moduleManifestSchema.parse({ ...manifest, tools: [tool("echo", { visibility })] }).tools[0]!;
      expect(await admitted(f.db, caller, target, f.workspace.id, self)).toBe(!kernelOnly && canCallSelf);
      expect(await admitted(f.db, caller, target, f.workspace.id, peer)).toBe(!kernelOnly && canCallPeer);
      expect(await admitted(f.db, { kind: "kernel" }, target, f.workspace.id, peer)).toBe(visibility.some(audience => audience === "kernel"));
    }
  }
});

test("[KERNEL-007] [KERNEL-248] A calls B through Chrona: B sees the real caller without keyless history", async () => {
  const f = await fixture({
    alpha: async (_event, call) => ({ result: await call("call", { target: "beta.echo", args: { text: "hi" } } as never) }),
    beta: async event => ({ result: { echo: (event.trigger as unknown as { args: { text: string } }).args.text, caller: (event.trigger as { caller?: unknown }).caller } }),
  });
  await f.db.$executeRawUnsafe(`CREATE TRIGGER no_keyless_receipt BEFORE INSERT ON ModuleInvocation
    BEGIN SELECT RAISE(FAIL, 'Unexpected keyless receipt'); END`);
  expect(output(await f.fire())).toMatchObject({ result: { output: { echo: "hi", caller: { kind: "module", module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } } } });
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(0);
  expect(await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.alpha.id } })).toMatchObject({ exitCode: 0, output: null });
  expect(await f.db.moduleCall.count({ where: { method: "call", status: { not: "rejected" } } })).toBe(0);
});

test.each(["look", "echo"])("[KERNEL-248] keyless %s leaves no history and a fixed key replays the exact result", async tool => {
  const body = "x".repeat(4096);
  let reads = 0;
  const f = await fixture({
    alpha: async (event, call) => ({ result: await call("call", { target: `beta.${tool}`, args: { text: "page" }, ...(event.trigger.id === "start" ? { key: "read-k1" } : {}) } as never) }),
    beta: async () => { reads++; return { result: { body } }; },
  });
  expect(output(await f.fire("pong"))).toMatchObject({ result: { output: { body } } });
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(0);
  expect(output(await f.fire("start"))).toMatchObject({ result: { output: { body } } });
  const calls = await f.db.moduleInvocation.findMany({ where: { tool } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ status: "succeeded", key: "read-k1", args: {}, output: { body } });
  const runs = await f.db.moduleRun.findMany({ where: { moduleId: f.beta.id }, select: { output: true } });
  expect(runs).toEqual(tool === "look" ? [] : [{ output: null }]);
  expect(await f.db.moduleExecutionResult.count({ where: { moduleId: f.beta.id } })).toBe(0);
  await f.fire("start");
  expect(reads).toBe(2);
});

test("[KERNEL-248] keyless model-capable events keep the budget identity without a response body", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({ result: "live output" }) });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  const hash = await f.publish({ ...manifest, uses: ["agent.run"], model: { maxCalls: 1, maxOutputTokens: 100 } });
  const response = await callSync(f.ports, kernelOrigin(f.workspace.id), "beta.echo", { text: "input" });
  expect(response.output).toBe("live output");
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.beta.id } })).toMatchObject({ hash, exitCode: 0, output: null });
});

test("[KERNEL-009] [KERNEL-248] declared app outputs fail synchronously with callee diagnostics and no lifecycle incident", async () => {
  const f = await fixture({ alpha: async (_event, call) => ({ result: await call("call", { target: "beta.echo", args: {} } as never) }), beta: async () => ({ result: { wrong: "secret payload" } }) });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.output = { type: "object", properties: { echo: { type: "string" } }, required: ["echo"], additionalProperties: false };
  await f.publish(manifest);
  const result = output(await f.fire());
  expect(result).toMatchObject({ error: { code: "failed", message: expect.stringContaining("beta.echo: output contract mismatch") } });
  expect(await f.db.moduleInvocation.count()).toBe(0);
  expect(JSON.stringify(result)).not.toContain("secret payload");
  expect(await f.db.audit.findFirstOrThrow({ where: { kind: "module_output_mismatch", subjectId: f.beta.id } })).toMatchObject({ details: { hash: f.hashes.beta!, tool: "echo", callId: expect.any(String), issues: ["echo (invalid_type)", "$ (unrecognized_keys)"] } });
  expect(await f.db.audit.count({ where: { kind: "module_runtime_incident", subjectId: f.beta.id } })).toBe(0);
});

test("[KERNEL-009] [KERNEL-248] a schema mismatch does not mark a prior callee failure recovered or restart transport", async () => {
  let wrong = false;
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({ result: wrong ? { wrong: "private" } : { echo: "ok" } }) });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.output = { type: "object", properties: { echo: { type: "string" } }, required: ["echo"], additionalProperties: false };
  await f.publish(manifest);
  expect((await callSync(f.ports, kernelOrigin(f.workspace.id), "beta.echo", {})).output).toEqual({ echo: "ok" });
  await recordModuleFailure(f.db, { workspaceId: f.workspace.id, moduleId: f.beta.id, hash: f.hashes.beta!, now: f.ports.now(), retry: false,
    evidence: { phase: "event", reason: "synthetic prior failure", runId: "prior", triggerId: "tool:echo", delivery: "handler", pid: null, exitCode: 1, signal: null, stderr: "" } });
  const before = await moduleIncidents(f.db, f.workspace.id, f.beta.id);
  wrong = true;
  await expect(callSync(f.ports, kernelOrigin(f.workspace.id), "beta.echo", {})).rejects.toMatchObject({ code: "failed" });
  expect(await moduleIncidents(f.db, f.workspace.id, f.beta.id)).toEqual(before);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(0);
});

test("async output mismatches fail once, persist a callee diagnostic, and do not become transport-unknown", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({ result: { wrong: "private-value" } }) });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.output = { type: "object", properties: { echo: { type: "string" } }, required: ["echo"], additionalProperties: false };
  await f.publish(manifest);
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: "bad-output", reply: false });
  await runDueCalls(f.ports, f.workspace.id);
  const call = await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } });
  expect(call).toMatchObject({ status: "failed", attempts: 1, error: expect.stringContaining("output contract mismatch") });
  expect(JSON.stringify(call)).not.toContain("private-value");
  expect(call.output).toBeNull();
  expect(await f.db.audit.findFirstOrThrow({ where: { kind: "module_output_mismatch", subjectId: f.beta.id } })).toMatchObject({ details: { hash: f.hashes.beta!, tool: "echo", callId: call.id } });
  expect(await f.db.moduleRun.findFirstOrThrow({ where: { moduleId: f.beta.id } })).toMatchObject({ exitCode: 1, error: expect.stringContaining("output contract mismatch"), output: null });
});

test("output mismatch audit persistence failure stays a call failure without transport retry", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({ result: { wrong: "private-value" } }) });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.output = { type: "object", properties: { echo: { type: "string" } }, required: ["echo"], additionalProperties: false };
  await f.publish(manifest);
  const db = f.db as unknown as { $transaction: (callback: (tx: any) => unknown) => unknown };
  const transaction = db.$transaction.bind(f.db);
  db.$transaction = callback => transaction((tx: any) => callback(new Proxy(tx, {
    get(target, property, receiver) {
      if (property !== "audit") return Reflect.get(target, property, receiver);
      return new Proxy(target.audit, { get(audit, key, auditReceiver) {
        if (key !== "create") return Reflect.get(audit, key, auditReceiver);
        return (args: { data?: { kind?: string } }) => args.data?.kind === "module_output_mismatch"
          ? Promise.reject(new Error("synthetic diagnostics storage failure")) : audit.create(args);
      } });
    },
  })));
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.echo", raw: {} }, { key: "bad-output-audit-failure", reply: false });
  await runDueCalls(f.ports, f.workspace.id);
  const call = await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } });
  expect(call).toMatchObject({ status: "failed", attempts: 1, error: expect.stringContaining("output contract mismatch") });
  expect(call.output).toBeNull();
  expect(await f.db.audit.count({ where: { kind: "module_output_mismatch", subjectId: f.beta.id } })).toBe(0);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(1);
});

test("[KERNEL-008] unknown targets, undeclared uses and module-only system tools are refused", async () => {
  const replies: unknown[] = [];
  const f = await fixture({
    alpha: async (_event, call) => {
      for (const target of ["beta.private", "beta.unlisted", "beta.missing"]) replies.push(await call("call", { target, args: {} } as never));
      return {};
    },
    beta: async () => { throw new Error("must not be reached"); },
  });
  await f.fire();
  expect(replies).toMatchObject([{ error: { code: "forbidden" } }, { error: { code: "forbidden" } }, { error: { code: "not_found" } }]);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(0);
  registerSystemModules();
  const owner = { ...kernelOrigin(f.workspace.id), caller: { kind: "owner" as const, via: null } };
  await expect(callSync(f.ports, owner, "timers.list", {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, owner, "agent.run", {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(callModuleTool(f.ports, { workspaceId: f.workspace.id, via: "mcp" }, "m_beta_echo", { text: "x" })).rejects.toMatchObject({ code: "not_found" });
});

test("a sync call back into a module that is waiting is refused as a cycle, not left to time out", async () => {
  const f = await fixture({
    alpha: async (event, call) => event.trigger.id === "pong" ? { result: "pong" } : { result: await call("call", { target: "beta.bounce", args: {} } as never) },
    beta: async (_event, call) => ({ result: await call("call", { target: "alpha.pong", args: {}, mode: "sync" } as never) }),
  });
  const started = Date.now();
  expect(output(await f.fire("start"))).toMatchObject({ result: { output: { error: { code: "cycle" } } } });
  expect(Date.now() - started).toBeLessThan(5000);
});

test("independent concurrent events can call in opposite directions", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let betaEntered!: () => void, echoQueued!: () => void;
  const betaReady = new Promise<void>(resolve => { betaEntered = resolve; });
  const echoReady = new Promise<void>(resolve => { echoQueued = resolve; });
  let betaReply: unknown;
  const f = await fixture({
    // alpha's tool event waits on beta.echo; beta answers only after its own other event called alpha.
    alpha: async (event, call) => event.trigger.id === "pong" ? { result: "pong" } : { result: await call("call", { target: "beta.echo", args: {} } as never) },
    beta: async (event, call) => {
      if (event.trigger.id === "bounce") { betaEntered(); await gate; betaReply = await call("call", { target: "alpha.pong", args: {} } as never); return { result: betaReply }; }
      return { result: "echo" };
    },
  });
  const supervisor = moduleSupervisor(f.ports), deliver = supervisor.deliver.bind(supervisor);
  const observed = spyOn(supervisor, "deliver").mockImplementation((moduleId, hash, event, options) => {
    if (moduleId === f.beta.id && event.trigger.id === "echo") echoQueued();
    return deliver(moduleId, hash, event, options);
  });
  cleanups.push(async () => { observed.mockRestore(); });
  // beta is busy in "bounce" (Chrona's async call) when alpha starts waiting on beta.echo; then bounce calls alpha.
  await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.bounce", raw: {} }, { key: "bounce" });
  const delivering = runDueCalls(f.ports, f.workspace.id);
  await betaReady;
  const alpha = f.fire("start");
  await echoReady;
  release(); await delivering;
  expect(output(await alpha)).toMatchObject({ result: { output: "echo" } });
  expect(betaReply).toMatchObject({ result: { output: "pong" } });
});

test("lifecycle barriers reject an actual cross-event wait cycle", async () => {
  let release!: () => void, entered!: () => void, queued!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const echo = new Promise<void>(resolve => { queued = resolve; });
  let nested: unknown;
  const f = await fixture({
    alpha: async (event, call) => event.trigger.id === "pong" ? { result: "pong" }
      : { result: await call("call", { target: "beta.echo", args: {} } as never) },
    beta: async (event, call) => {
      if (event.trigger.kind !== "activated") return { result: "echo" };
      entered(); await gate;
      nested = await call("call", { target: "alpha.pong", args: {} } as never);
      return { result: nested };
    },
  });
  for (const module of [f.alpha, f.beta]) {
    const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: module.id, hash: module.id === f.alpha.id ? f.hashes.alpha! : f.hashes.beta! } } });
    await f.publish({ ...moduleManifestSchema.parse(version.manifest), requires: { "kernel.lifecycle": "^1.1.0" }, register: true, activated: true });
  }
  const supervisor = moduleSupervisor(f.ports), deliver = supervisor.deliver.bind(supervisor);
  const observed = spyOn(supervisor, "deliver").mockImplementation((moduleId, hash, event, options) => {
    if (moduleId === f.beta.id && event.trigger.id === "echo") queued();
    return deliver(moduleId, hash, event, options);
  });
  cleanups.push(async () => { observed.mockRestore(); });
  const now = f.ports.now().toISOString();
  const activated: ModuleEvent = { trigger: { kind: "activated", id: "activated", firedAt: now }, now, params: {} };
  const beta = deliver(f.beta.id, f.hashes.beta!, activated);
  await started;
  const alpha = deliver(f.alpha.id, f.hashes.alpha!, activated);
  await echo;
  release();
  await Promise.all([alpha, beta]);
  expect(nested).toMatchObject({ error: { code: "cycle" } });
});

test("async calls are stored under the caller's key, delivered once and answered with call_result and callStatus", async () => {
  const results: unknown[] = [], deliveries: unknown[] = [];
  let callId = "";
  const f = await fixture({
    alpha: async (event, call) => {
      if (event.trigger.kind === "call_result") { results.push(event.trigger); return {}; }
      if (event.trigger.id === "pong") return { result: await call("callStatus", { callId } as never) };
      const first = await call("call", { target: "beta.echo", args: { text: "once" }, mode: "async", key: "k1", reply: true } as never) as { result: { callId: string } };
      callId = first.result.callId;
      return { result: [first, await call("call", { target: "beta.echo", args: { text: "once" }, mode: "async", key: "k1", reply: true } as never)] };
    },
    beta: async event => { deliveries.push(event.trigger); return { result: { echo: (event.trigger as unknown as { args: { text: string } }).args.text } }; },
  });
  expect(output(await f.fire("start"))).toMatchObject([{ result: { status: "queued", duplicate: false } }, { result: { callId: expect.any(String), duplicate: true } }]);
  // The call itself started a delivery loop; let it finish, then run once more (nothing is delivered twice).
  await callsSettled(f.ports); await runDueCalls(f.ports, f.workspace.id); await callsSettled(f.ports);
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0]).toMatchObject({ kind: "tool", id: "echo", caller: { kind: "module", module: "alpha" }, call: { id: callId, key: "k1", attempt: 1, chain: ["alpha"] } });
  expect(results).toMatchObject([{ kind: "call_result", callId, target: { moduleId: f.beta.id, tool: "echo" }, key: "k1", status: "succeeded", output: { echo: "once" } }]);
  const status = await moduleSupervisor(f.ports).deliver(f.alpha.id, f.hashes.alpha!, { trigger: { id: "pong", kind: "tool", firedAt: "2026-10-24T00:00:01Z", args: {} }, now: "2026-10-24T00:00:01Z", params: {} });
  expect(output(status)).toMatchObject({ result: { callId, status: "succeeded", output: { echo: "once" } } });
});

test("call result waits while the caller is paused and is delivered after resume", async () => {
  const results: unknown[] = [];
  const f = await fixture({
    alpha: async event => { if (event.trigger.kind === "call_result") results.push(event.trigger); return {}; },
    beta: async () => ({ result: { echo: "once" } }),
  });
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "paused-result", reply: true });
  await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { status: "succeeded", output: {}, finishedAt: f.ports.now() } });
  await f.db.module.update({ where: { id: f.alpha.id }, data: { status: "paused" } });
  for (let i = 0; i < 5; i++) await runDueCalls(f.ports, f.workspace.id);
  expect(results).toEqual([]);
  await f.db.module.update({ where: { id: f.alpha.id }, data: { status: "active" } });
  await runDueCalls(f.ports, f.workspace.id);
  expect(results).toHaveLength(1);
  expect(results).toMatchObject([{ kind: "call_result", callId: queued.callId, status: "succeeded", output: {} }]);
});

test("pre-delivery failure releases the lease for retry", async () => {
  const received: unknown[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async event => { received.push(event.trigger); return { result: {} }; } });
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "pre-delivery", reply: false });
  let failLookup = true;
  const module = new Proxy(f.db.module, { get(delegate, property, receiver) {
    if (property === "findUnique") return (...args: Parameters<typeof delegate.findUnique>) => {
      if (failLookup) { failLookup = false; throw new Error("synthetic pre-delivery lookup failure"); }
      return delegate.findUnique(...args);
    };
    return Reflect.get(delegate, property, receiver);
  } });
  const db = new Proxy(f.db, { get(client, property, receiver) {
    return property === "module" ? module : Reflect.get(client, property, receiver);
  } });
  const ports = { ...f.ports, db };
  await runDueCalls(ports, f.workspace.id);
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "queued", error: "pre-delivery: Error: synthetic pre-delivery lookup failure" });
  expect(received).toEqual([]);
  f.advance(30_000);
  await runDueCalls(f.ports, f.workspace.id);
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "succeeded", output: {} });
  expect(received).toHaveLength(1);
});

test("[KERNEL-005] interrupted idempotent delivery never switches to a different target version", async () => {
  const received: string[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => {
    received.push(input.identity.hash);
    if (received.length === 1) {
      f.processes.find(process => process.input === input)!.kill();
      await new Promise(() => {});
    }
    return { result: "unexpected retry" };
  } });
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.again", raw: {} }, { key: "lost" });
  const row = () => f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await row()).toMatchObject({ status: "unknown", targetHash: f.hashes.beta });
  await betaV2(f);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  f.advance(60_000);
  await runDueCalls(f.ports, f.workspace.id);
  expect(await row()).toMatchObject({ status: "unknown", targetHash: f.hashes.beta });
  expect(received).toEqual([f.hashes.beta!]);
});

test("[KERNEL-013] async handler reporting unknown stays unknown without a second dispatch", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => {
    calls++; throw Object.assign(new Error("no receipt"), { code: "unknown" });
  } });
  const call = await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: "beta.again", raw: {} }, { key: "unknown" });
  await runDueCalls(f.ports, f.workspace.id);
  f.advance(60_000);
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: call.callId } })).toMatchObject({ status: "unknown", errorCode: "unknown" });
  expect(calls).toBe(1);
});

test("[KERNEL-013] delivery outcomes: never-delivered retries, lost after sending is unknown", async () => {
  const seen: string[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async (event, _call, input) => {
    seen.push(event.trigger.id);
    // Dies after receiving the event: Chrona cannot know whether the tool acted.
    if (event.trigger.id === "crash") { f.processes.find(process => process.input === input)!.kill(); await new Promise(() => {}); }
    return { result: { ok: event.trigger.id } };
  } });
  const origin = kernelOrigin(f.workspace.id), find = (key: string) => f.db.moduleInvocation.findFirstOrThrow({ where: { key } });
  // Paused target: the call waits and is delivered once the target is back.
  await f.db.module.update({ where: { id: f.beta.id }, data: { status: "paused" } });
  await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: { text: "later" } }, { key: "paused" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await find("paused")).toMatchObject({ status: "queued", attempts: 1, error: expect.stringContaining("not active") });
  await f.db.module.update({ where: { id: f.beta.id }, data: { status: "active" } });
  f.advance(60_000); await runDueCalls(f.ports, f.workspace.id);
  expect(await find("paused")).toMatchObject({ status: "succeeded", attempts: 2 });

  await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.crash", raw: {} }, { key: "crash" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await find("crash")).toMatchObject({ status: "unknown", error: expect.stringContaining("Outcome unknown") });

  // A lease expiring during delivery cannot prove the effect did not happen.
  for (const [target, key] of [["beta.echo", "interrupted"], ["beta.again", "interrupted-idempotent"]] as const) {
    const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target, raw: {} }, { key });
    await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { status: "running", attempts: 1, targetHash: f.hashes.beta!, leaseToken: "old", leaseUntil: new Date(f.ports.now().getTime() - 1) } });
  }
  seen.length = 0;
  await runDueCalls(f.ports, f.workspace.id);
  expect(await find("interrupted")).toMatchObject({ status: "unknown", error: "Delivery interrupted; outcome unknown" });
  expect(await find("interrupted-idempotent")).toMatchObject({ status: "unknown", attempts: 1 });
  expect(seen).toEqual([]);
});

test.each([undefined, "lost-reply"])("[KERNEL-012] [KERNEL-248] owner tool calls preserve unknown outcomes with key %s", async key => {
  const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => {
    f.processes.find(process => process.input === input)!.kill();
    await new Promise(() => {});
  } });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools[0]!.visibility = ["owner"];
  await f.publish(manifest);
  await expect(callModuleTool(f.ports, { workspaceId: f.workspace.id, key }, "m_beta_echo", { text: "sensitive" })).rejects.toMatchObject({ code: "unknown", message: expect.stringContaining("outcome unknown") });
  expect(await f.db.moduleInvocation.findFirstOrThrow({ where: { target: "beta" } })).toMatchObject({
    status: "unknown", attempts: 1, args: {}, output: null, requestDigest: key ? expect.any(String) : null, targetHash: f.hashes.beta });
  expect(await f.db.moduleRun.count({ where: { moduleId: f.beta.id } })).toBe(1);
});

test("[KERNEL-008] wildcard uses reach owner and module tools while kernel-only tools are refused", async () => {
  registerSystemModules();
  const f = await fixture({
    alpha: async (_event, call) => {
      const results: Record<string, unknown> = {};
      for (const target of ["beta.hidden", "beta.echo", "beta.private", "modules.tools"]) results[target] = await call("call", { target, args: target === "modules.tools" ? {} : { text: "x" } } as never);
      return { result: results };
    },
    beta: async event => ({ result: { tool: (event.trigger as { id: string }).id } }),
  });
  const alpha = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "alpha", entry: "index.ts", tests: ["test.ts"], effects: [], uses: ["*"], tools: [tool("pong")] });
  await f.publish(alpha);
  const results = output(await f.fire()) as Record<string, { result?: { output: unknown }; error?: { code: string } }>;
  expect(results["beta.hidden"]).toMatchObject({ result: { output: { tool: "hidden" } } });
  expect(results["beta.echo"]).toMatchObject({ result: { output: { tool: "echo" } } });
  expect(results["beta.private"]).toMatchObject({ error: { code: "forbidden" } });
  expect(await f.db.moduleCall.count({ where: { method: "call" } })).toBe(0);
  // Discovery applies the same uses and kernel-only admission as dispatch.
  expect((results["modules.tools"]!.result!.output as { items: { target: { moduleId: string; tool: string } | string }[] }).items.flatMap(entry => typeof entry.target !== "string" && entry.target.moduleId === f.beta.id ? [`beta.${entry.target.tool}`] : [])).toEqual(["beta.again", "beta.bounce", "beta.crash", "beta.echo", "beta.hidden", "beta.look", "beta.unlisted"]);
});

test("[KERNEL-186] undisclosed tools and retired contributions are refused at invocation", async () => {
  expect(moduleManifestSchema.safeParse({ manifestVersion: 1, version: "0.1.0", name: "beta", entry: "index.ts", tests: ["test.ts"], tools: [tool("echo")], contributes: { alpha: { hello: "from beta" } } }).success).toBe(false);
  const f = await fixture({
    alpha: async (event, call) => {
      const target = (event.trigger as { id: string }).id === "pong" ? "beta.unlisted" : "";
      return { result: { granted: await call("call", { target, args: { text: "hi" } } as never),
        mine: await call("call", { target: "modules.contributions", args: { section: "alpha" } } as never),
        theirs: await call("call", { target: "modules.contributions", args: { section: "gamma" } } as never) } };
    },
    beta: async event => ({ result: { caller: (event.trigger as { caller?: { module?: string } }).caller?.module } }),
  });
  const reply = output(await f.fire()) as { granted: unknown; mine: unknown; theirs: unknown };
  expect(reply.granted).toMatchObject({ error: { code: "forbidden" } });
  expect(reply.mine).toMatchObject({ error: { code: "not_found" } });
  expect(reply.theirs).toMatchObject({ error: { code: "not_found" } });
});

test("installed paused apps stay undiscoverable and never dispatch sync or queued calls", async () => {
  let executed = 0;
  const f = await fixture({ alpha: async () => { executed++; return {}; }, beta: async () => { executed++; return {}; } });
  registerSystemModules();
  const calls = [];
  for (const name of pausedNames) {
    const module = await f.db.module.create({ data: { workspaceId: f.workspace.id, name, status: name === "ordinary" ? "active" : "paused", activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [tool("echo", { visibility: ["modules", "owner", "kernel"] })] });
    await f.db.moduleVersion.create({ data: { moduleId: module.id, hash: `${name}-v1`, manifest, source: "user", status: "approved", intent: {}, report: {} } });
    await expect(callSync(f.ports, kernelOrigin(f.workspace.id), `${name}.echo`, {})).rejects.toMatchObject({ code: "unavailable" });
    calls.push(await enqueueCall({ tx: f.db, ports: f.ports, origin: kernelOrigin(f.workspace.id), target: `${name}.echo`, raw: {} }, { key: `paused-${name}` }));
  }
  const pausedIds = new Set((await f.db.module.findMany({ where: { workspaceId: f.workspace.id, name: { in: [...pausedNames] } } })).map(row => row.id));
  const found = (await callSync(f.ports, { ...kernelOrigin(f.workspace.id), caller: { kind: "owner", via: null } }, "modules.tools", { query: "echo" })).output as { items: { target: unknown }[] };
  expect(found.items.some(item => item.target === "beta.echo")).toBe(false); // beta.echo is not owner visible.
  expect(found.items.filter(item => typeof item.target === "object" && item.target && pausedIds.has((item.target as { moduleId: string }).moduleId))).toEqual([]);
  // A module audience still sees ordinary application tools.
  const visible = (await callSync(f.ports, { ...kernelOrigin(f.workspace.id), caller: { kind: "module", module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } }, "modules.tools", { query: "echo" })).output as { items: { target: unknown }[] };
  expect(visible.items.map(item => item.target)).toContainEqual({ moduleId: f.beta.id, tool: "echo" });
  expect(visible.items.filter(item => typeof item.target === "object" && item.target && pausedIds.has((item.target as { moduleId: string }).moduleId))).toEqual([]);
  for (let attempt = 1; attempt <= 6; attempt++) {
    await runDueCalls(f.ports, f.workspace.id);
    for (const call of calls) expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: call.callId } })).toMatchObject({ attempts: attempt, status: attempt < 6 ? "queued" : "failed", error: expect.stringContaining("not active") });
    f.advance(600_000);
  }
  expect(executed).toBe(0);
  expect(f.processes).toHaveLength(0);
  expect(await f.db.moduleRun.count()).toBe(0);
});

test("paused installed apps stay absent from owner and provider tool catalogs", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  for (const name of ["ordinary", ...pausedNames]) {
    const module = await f.db.module.create({ data: { workspaceId: f.workspace.id, name, status: name === "ordinary" ? "active" : "paused", activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [tool("echo", { visibility: ["owner"] })] });
    if (name === "ordinary") await installTestModuleVersion(f.ports, module, manifest);
    else await f.db.moduleVersion.create({ data: { moduleId: module.id, hash: name + "-v1", manifest, source: "user", status: "approved", intent: {}, report: {} } });
  }
  const catalog = await moduleToolCatalog(f.ports, { workspaceId: f.workspace.id });
  expect(catalog.map(item => item.name)).toContain("m_ordinary_echo");
  expect(catalog.filter(item => pausedNames.some(name => item.namespace.name === `module_${name}`))).toEqual([]);
  expect(f.processes).toHaveLength(0);
});

test("paused installed callers cannot invoke active tools or receive deferred results", async () => {
  const f = await fixture({ alpha: async () => ({}), beta: async () => ({}) });
  const origin = { ...kernelOrigin(f.workspace.id), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "old-callback", reply: true });
  await f.db.moduleInvocation.update({ where: { id: queued.callId }, data: { status: "succeeded", output: {}, finishedAt: f.ports.now() } });
  await f.db.module.update({ where: { id: f.alpha.id }, data: { status: "paused" } });
  const caller = origin;
  await expect(callSync(f.ports, caller, "beta.echo", {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin: caller, target: "beta.echo", raw: {} }, { key: "paused-caller" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin: caller, target: "missing.echo", raw: {} }, { key: "paused-missing" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin: caller, target: "beta.echo", raw: {} }, { key: "old-callback", reply: true })).rejects.toMatchObject({ code: "forbidden" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ repliedAt: null, replyAttempts: 0 });
  expect(await f.db.moduleInvocation.count()).toBe(1);
  expect(f.processes).toHaveLength(0);
  expect(await f.db.moduleRun.count()).toBe(0);
});

test("only the current approved caller version confers discovery and dispatch permissions", async () => {
  registerSystemModules();
  const deliveries: string[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async event => {
    if (event.trigger.kind === "tool") deliveries.push(event.trigger.id);
    return { result: { ok: true } };
  } });
  const workspaceId = f.workspace.id;
  const origin = { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
  const target = { moduleId: f.beta.id, tool: "hidden" };
  const manifest = (uses: string[]) => moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "alpha", entry: "index.ts", tests: ["test.ts"],
    effects: [], uses: ["modules.tools", ...uses], tools: [tool("pong")] });
  origin.caller.hash = await f.publish(manifest(["beta.hidden"]));
  const discover = async (caller: typeof origin | typeof owner) =>
    (await callSync(f.ports, caller, "modules.tools", { query: "  BETA.HIDDEN  " })).output;
  expect(await discover(origin)).toMatchObject({ items: [{ target }], nextCursor: null });
  expect(await discover(owner)).toMatchObject({ items: [{ target }], nextCursor: null });
  const receipt = await callSync(f.ports, origin, target, {}, { key: "visible-before-upgrade" });
  const command = { tx: f.db, ports: f.ports, origin, target, raw: {} };
  const queued = await enqueueCall(command, { key: "before-upgrade" });
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "queued" });

  const hash = await installTestModuleVersion(f.ports, { ...f.alpha, activeHash: null }, manifest([]), "alpha-v2");
  const current = { ...origin, caller: { ...origin.caller, hash } };
  await runDueCalls(f.ports, workspaceId);
  await expect(callStatus(f.ports, origin, queued.callId)).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } }))
    .toMatchObject({ status: "failed", error: expect.stringContaining("forbidden") });
  await expect(callStatus(f.ports, current, receipt.callId)).rejects.toMatchObject({ code: "forbidden" });
  await expect(callStatus(f.ports, owner, receipt.callId)).rejects.toMatchObject({ code: "not_found" });
  expect(await discover(current)).toEqual({ items: [], nextCursor: null });
  await expect(callSync(f.ports, current, "modules.tools", { target })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, current, target, {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, origin, "modules.tools", { query: "beta.hidden" })).rejects.toMatchObject({ code: "forbidden" });
  expect(await discover(owner)).toMatchObject({ items: [{ target }], nextCursor: null });
  await runDueCalls(f.ports, workspaceId);
  expect(deliveries).toEqual(["hidden"]);
});

test("[INV-003] an async reply to a superseded caller is withheld from its replacement", async () => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const replies: string[] = [];
  const f = await fixture({ alpha: async (event, _call, input) => {
    if (event.trigger.kind === "call_result") replies.push(input.codeDir.split("/").at(-1)!);
    return {};
  }, beta: async () => {
    entered.resolve();
    await finish.promise;
    return { result: { original: true } };
  } });
  const workspaceId = f.workspace.id;
  const origin = { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: "alpha", moduleId: f.alpha.id, hash: f.hashes.alpha! } };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "late-result", reply: true });
  const running = runDueCalls(f.ports, workspaceId);
  try {
    await Promise.race([entered.promise, running.then(() => { throw new Error("Call settled before reaching its handler"); })]);
    const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.alpha.id, hash: origin.caller.hash } } });
    const manifest = moduleManifestSchema.parse(version.manifest);
    f.hashes.alpha = await installTestModuleVersion(f.ports, { ...f.alpha, activeHash: null }, { ...manifest, uses: [] }, "alpha-v2");
  } finally {
    finish.resolve();
    await running;
  }
  await runDueCalls(f.ports, workspaceId);
  await expect(callStatus(f.ports, origin, queued.callId)).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } }))
    .toMatchObject({ status: "succeeded", output: { original: true } });
  expect(replies).toEqual([]);
});

test("a target ID and its keyed receipt are scoped to the caller's workspace", async () => {
  registerSystemModules();
  let deliveries = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { deliveries++; return { result: { original: true } }; } });
  const foreign = await f.db.workspace.create({ data: { name: "other calls workspace" } });
  const owner = { ...kernelOrigin(f.workspace.id), caller: { kind: "owner" as const, via: null } };
  const origin = { ...owner, workspaceId: foreign.id };
  const target = { moduleId: f.beta.id, tool: "hidden" }, key = "foreign";
  const receipt = await callSync(f.ports, owner, target, {}, { key });
  expect(receipt.output).toEqual({ original: true });
  await expect(callSync(f.ports, origin, "modules.tools", { target })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, origin, target, {}, { key })).rejects.toMatchObject({ code: "not_found" });
  await expect(callStatus(f.ports, origin, { target, key })).rejects.toMatchObject({ code: "not_found" });
  await expect(callStatus(f.ports, origin, receipt.callId)).rejects.toMatchObject({ code: "not_found" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin, target, raw: {} }, { key })).rejects.toMatchObject({ code: "not_found" });
  expect(deliveries).toBe(1);
});

test("ordinary async calls reject absent Notify and other absent apps before queuing", async () => {
  const f = await fixture({ alpha: async (_event, call) => {
    const errors = [];
    for (const target of ["notify.send", "missing.echo"]) {
      const reply = await call("call", { target: { moduleId: target.split(".")[0]!, tool: target.split(".")[1]! }, args: {}, mode: "async", key: target, reply: false }) as { error?: { code: string } };
      errors.push(reply.error?.code);
    }
    return { result: { errors } };
  }, beta: async () => ({}) });
  expect(output(await f.fire())).toEqual({ errors: ["not_found", "not_found"] });
  expect(await f.db.moduleInvocation.count()).toBe(0);
});

async function betaV2(f: Awaited<ReturnType<typeof fixture>>) {
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  f.hashes.betaV2 = await installTestModuleVersion(f.ports, { ...f.beta, activeHash: null }, moduleManifestSchema.parse(version.manifest), "beta-v2");
  await selectTestVersion(f.ports, f.beta.id, f.hashes.beta!);
}

test("reviewed hash rejects a version changed since the prior read before any tool dispatch", async () => {
  const hashes: string[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => { hashes.push(input.codeDir.split("/").at(-1)!); return { result: "approved" }; } });
  const reviewed = await f.db.module.findUniqueOrThrow({ where: { id: f.beta.id } });
  const expectedTarget = { moduleId: reviewed.id, hash: reviewed.activeHash! }, origin = kernelOrigin(f.workspace.id);
  await betaV2(f);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  await expect(callSync(f.ports, origin, { moduleId: f.beta.id, tool: "echo" }, {}, { expectedTarget })).rejects.toMatchObject({ code: "conflict" });
  await expect(enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "reviewed", expectedTarget })).rejects.toMatchObject({ code: "conflict" });
  expect(hashes).toEqual([]);
  expect(await f.db.moduleInvocation.count()).toBe(0);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.beta!);
  const result = await callSync(f.ports, origin, "beta.echo", {}, { expectedTarget, key: "reviewed-sync" });
  expect(result.output).toBe("approved");
  expect(hashes).toEqual([f.hashes.beta!]);
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: result.callId } })).toMatchObject({ targetModuleId: reviewed.id, targetHash: f.hashes.beta! });
});

test("[KERNEL-019] [KERNEL-248] dispatch fence rejects a hash switch after resolution and allows A to B to A only on resolved A", async () => {
  for (const restore of [false, true]) {
    const hashes: string[] = [];
    const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => { hashes.push(input.codeDir.split("/").at(-1)!); return { result: "A" }; } });
    await betaV2(f);
    // Warm the real supervisor so the hook below occurs in beforeDelivery, after its activation check.
    await moduleSupervisor(f.ports).deliver(f.beta.id, f.hashes.beta!, { ...startEvent, trigger: { ...startEvent.trigger, id: "echo" } });
    hashes.length = 0;
    let reads = 0;
    f.ports.db = f.db.$extends({ query: { module: { async findFirst({ args, query }) {
      // Keyless route resolution is the first name read. The second is the real beforeDelivery fence.
      // Change activation BEFORE the query so the fence observes the new state, not an old snapshot.
      if (args.where?.name === "beta" && ++reads === 2) {
        await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
        if (restore) await selectTestVersion(f.ports, f.beta.id, f.hashes.beta!);
      }
      return query(args);
    } } } }) as typeof f.db;
    const result = callSync(f.ports, kernelOrigin(f.workspace.id), "beta.echo", {}, { expectedTarget: { moduleId: f.beta.id, hash: f.hashes.beta! } });
    if (restore) {
      const receipt = await result;
      expect(receipt.output).toBe("A");
      expect(await f.db.moduleInvocation.findUnique({ where: { id: receipt.callId } })).toBeNull();
      expect(hashes).toEqual([f.hashes.beta!]);
    } else {
      await expect(result).rejects.toMatchObject({ code: "conflict" });
      expect(hashes).toEqual([]);
    }
    expect(reads).toBeGreaterThanOrEqual(2);
  }
});

test("async pinned command preserves its hash and original replay across activation changes", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "original" }; } });
  await betaV2(f);
  const origin = kernelOrigin(f.workspace.id), expectedTarget = { moduleId: f.beta.id, hash: f.hashes.beta! };
  const input = { tx: f.db, ports: f.ports, origin, target: "beta.again", raw: { text: "original" } };
  const options = { key: "pinned-replay", expectedTarget };
  const queued = await enqueueCall(input, options);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  expect(await enqueueCall(input, options)).toMatchObject({ callId: queued.callId, duplicate: true });
  await expect(enqueueCall(input, { ...options, expectedTarget: { ...expectedTarget, hash: "beta-v2" } })).rejects.toMatchObject({ code: "conflict" });
  await expect(enqueueCall({ ...input, raw: { text: "changed" } }, options)).rejects.toMatchObject({ code: "conflict" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "failed", error: expect.stringContaining("conflict") });
  expect(calls).toBe(0);
  // A fresh command may execute once A returns; later replay returns its original result even with B active.
  await selectTestVersion(f.ports, f.beta.id, f.hashes.beta!);
  const second = await enqueueCall(input, { ...options, key: "pinned-success" });
  await runDueCalls(f.ports, f.workspace.id);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  expect(await enqueueCall(input, { ...options, key: "pinned-success" })).toMatchObject({ callId: second.callId, duplicate: true });
  expect(await callStatus(f.ports, origin, second.callId)).toMatchObject({ status: "succeeded", output: "original" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(calls).toBe(1);
});

test("pinned calls report conflict when the replacement version removes the tool", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "A" }; } });
  const origin = kernelOrigin(f.workspace.id), expectedTarget = { moduleId: f.beta.id, hash: f.hashes.beta! };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "removed-tool", expectedTarget });
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.beta.id, hash: f.hashes.beta! } } });
  const manifest = moduleManifestSchema.parse(version.manifest);
  manifest.tools = manifest.tools.filter(tool => tool.name !== "echo");
  await installTestModuleVersion(f.ports, { ...f.beta, activeHash: null }, manifest, "beta-v2");
  await expect(callSync(f.ports, origin, "beta.echo", {}, { expectedTarget })).rejects.toMatchObject({ code: "conflict" });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "failed", error: expect.stringContaining("conflict") });
  expect(calls).toBe(0);
});

test("pinned sync replay keeps the original result after upgrade and rejects rebinding its key", async () => {
  let calls = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { calls++; return { result: "A" }; } });
  const origin = kernelOrigin(f.workspace.id), expectedTarget = { moduleId: f.beta.id, hash: f.hashes.beta! };
  const options = { key: "original-sync", expectedTarget };
  const original = await callSync(f.ports, origin, "beta.echo", {}, options);
  await betaV2(f);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  expect(await callSync(f.ports, origin, "beta.echo", {}, options)).toEqual(original);
  await expect(callSync(f.ports, origin, "beta.echo", {}, { ...options, expectedTarget: { ...expectedTarget, hash: "beta-v2" } })).rejects.toMatchObject({ code: "conflict" });
  expect(calls).toBe(1);
});

test("moduleId-only commands remain unpinned and can use a newer active version", async () => {
  const hashes: string[] = [];
  const f = await fixture({ alpha: async () => ({}), beta: async (_event, _call, input) => { hashes.push(input.codeDir.split("/").at(-1)!); return { result: "compatible" }; } });
  const origin = kernelOrigin(f.workspace.id), expectedTarget = { moduleId: f.beta.id };
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "identity-only", expectedTarget });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: queued.callId } })).toMatchObject({ targetHash: null });
  await betaV2(f);
  await selectTestVersion(f.ports, f.beta.id, f.hashes.betaV2!);
  await runDueCalls(f.ports, f.workspace.id);
  expect(await callStatus(f.ports, origin, queued.callId)).toMatchObject({ status: "succeeded", output: "compatible" });
  expect((await callSync(f.ports, origin, "beta.echo", {}, { expectedTarget })).output).toBe("compatible");
  expect(hashes).toEqual([f.hashes.betaV2!, f.hashes.betaV2!]);
});

test("unavailable async calls beyond a delivery batch cannot starve a healthy tail", async () => {
  let delivered = 0;
  const f = await fixture({ alpha: async () => ({}), beta: async () => { delivered++; return { result: {} }; } });
  const origin = kernelOrigin(f.workspace.id);
  await assertPoisonedHeadDoesNotStarveTail({
    windowSize: 20,
    async seedBlockedHead(count) {
      for (let index = 0; index < count; index++) {
        await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "unavailable.echo", raw: {} }, { key: `blocked-${index}` });
        f.advance(1);
      }
    },
    async seedHealthyTail() {
      await enqueueCall({ tx: f.db, ports: f.ports, origin, target: "beta.echo", raw: {} }, { key: "healthy-tail" });
    },
    async tick() { await runDueCalls(f.ports, f.workspace.id); },
    isTailProcessed: () => delivered === 1,
  });
});
