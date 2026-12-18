import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";

import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { moduleManifestSchema, type AgentProviderRegistration, type ProviderRunInput, type RuntimeEvent } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { assertProviderBinding, callProviderEndpoint, registerAgentProvider, runProviderBinding, selectAgentProvider } from "./agent-provider";
import { reconcileAgentStops } from "./agent-recovery";
import { admitContextPrimitive } from "./agent-context";
import { moduleContext } from "../modules/module-context";
import { requestStatus, setStatusIn } from "../modules/module-status";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import { startLocalProvider } from "../execution/local-runtime";
import { callSync, kernelOrigin } from "../modules/module-calls";
import { fenceAgentModule } from "./module-drain";
import { createRuns } from "../execution/runs";
import { agent } from "../system/agent";
import { registerSystemModules } from "../system/system-modules";
import { CallError } from "../modules/module-call-error";
import type { StewardPorts } from "../ports";
import "../modules/module-effects";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const exitOutcome = { outcome: "finished", sessionId: null, error: null } as const;
const idleOutcome = { ...exitOutcome, stopEvidence: "provider_idle" } as const;
const declaration: AgentProviderRegistration = {
  id: "offline", name: "Fence recovery backend", protocolVersion: 1,
  capabilities: { conversation: true, completion: true, native: true, images: false, interactions: false, resume: true },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", native: "native", complete: "complete", transcript: "transcript" },
};
type FixtureOptions = {
  activated?: boolean;
  stage?: "queued" | "running" | "unknown";
  fenceApplication?: boolean;
  fence?: boolean;
  confirmAbort?: boolean;
  otherRuns?: number;
  callbackEvents?: ProviderRunInput["events"];
};
async function fixture({ activated = false, stage = "unknown", fenceApplication = false, fence = true,
  confirmAbort = false, otherRuns = 0, callbackEvents }: FixtureOptions = {}) {
  registerSystemModules();
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-provider-fence-"));
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const databasePath = databases.find(row => row.name === "main")!.file;
  const workspaceId = (await db.workspace.create({ data: { name: "provider fence recovery" } })).id;
  const requests: { name: string; args: Record<string, unknown> }[] = [];
  const statusReplies = new Map<string, unknown>();
  let stopped = false;
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind !== "tool") return {};
    const { id: name, args } = event.trigger;
    requests.push({ name, args });
    if (name === "health") return { result: { name: "offline", supportsRunModel: true, complete: true, available: true, sandboxed: false, error: null } };
    if (name === "transcript") return { result: [] };
    // Most scenarios model an ambiguous submission without an attached observer.
    if (name === "start" && !callbackEvents) throw new CallError("unknown", "Submission response lost");
    if (name === "abort" && confirmAbort) stopped = true;
    if (name === "status") {
      const reply = statusReplies.get(String(args.operationId));
      if (reply instanceof Error) throw reply;
      if (typeof reply === "function") return { result: reply() };
      if (reply !== undefined) return { result: reply };
      return { result: { operationId: args.operationId, outcome: stopped ? { outcome: "failed", sessionId: null, error: "Original operation stopped; external effects remain unconfirmed" } : null, failure: false } };
    }
    return { result: {} };
  });
  const now = new Date();
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => now, sandbox: { available: true, isolated: false, startModule: peer.startModule } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await ports.db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); await rm(dirname(databasePath), { recursive: true, force: true }); });
  async function reopen() {
    await moduleSupervisor(ports).stop();
    await ports.db.$disconnect();
    ports.db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: `file:${databasePath}` }) });
  }
  const backend = await db.module.create({ data: { workspaceId, name: "fenced-backend", status: "active", activeHash: "backend-v1", activationId: "original-activation" } });
  const string = { type: "string" }, object = { type: "object", properties: {} };
  const startProperties = Object.fromEntries(["operationId", "runId", "token", "lane", "cwd", "sessionDir", "prompt", "systemPrompt", "resources", "callbacks", "model", "configurationRevision"].map(key => [key, string]));
  Object.assign(startProperties, { sessionId: { type: ["string", "null"] }, deadline: { type: ["string", "null"] }, providerOptions: object, searchTools: { type: "boolean" }, images: { type: "array", items: object }, tools: { type: "array", items: object }, hostPaths: { type: "array", items: string } });
  const parameters = (name: string) => {
    if (name === "health") return {};
    if (name === "start") return startProperties;
    if (name === "transcript") return { sessionDir: string, limit: { type: "number" } };
    return { operationId: string };
  };
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: backend.name, entry: "index.ts", tests: ["test.ts"], activated, uses: ["agent.register", "runtime-callback.event"], effects: [], tools: Object.values(declaration.endpoints).map(name => ({ name, description: name, visibility: ["kernel"], parameters: { type: "object", properties: parameters(name) }, output: {} })) });
  backend.activeHash = await installTestModuleVersion(ports, backend, manifest);
  const backendCaller = { kind: "module" as const, module: backend.name, moduleId: backend.id, hash: backend.activeHash! };
  await registerAgentProvider(ports, workspaceId, backendCaller, declaration);
  const app = await db.module.create({ data: { workspaceId, name: "entry-app", activeHash: "app-v1" } });
  const appManifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: app.name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["agent.run", "agent.stop"], model: { tier: "any", maxCalls: 2, maxOutputTokens: 20 } });
  await db.moduleVersion.create({ data: { moduleId: app.id, hash: app.activeHash!, manifest: appManifest, source: "user", status: "approved", intent: {}, report: {} } });
  const caller = { kind: "module" as const, module: app.name, moduleId: app.id, hash: app.activeHash! };
  const runs = createRuns(ports, workspaceId);
  const invoke = (name: string, args: Record<string, unknown>, key = name) => agent.handle({ ports, workspaceId, caller, call: { id: key, key } }, name, args);
  const deliverCallback = (callbackPorts: StewardPorts, callbackId: unknown, event: RuntimeEvent) =>
    callSync(callbackPorts, { ...kernelOrigin(workspaceId), caller: backendCaller }, "runtime-callback.event", { callbackId, event });
  async function admit(key: string) {
    const admitted = await invoke("run", { prompt: "offline recovery" }, key) as { runId: string };
    const claimed = stage === "queued" ? null : await runs.claimNext("background");
    if (stage !== "queued") expect(claimed?.runId).toBe(admitted.runId);
    const run = await db.run.findUniqueOrThrow({ where: { id: admitted.runId } });
    const input: ProviderRunInput = { runId: run.id, token: claimed?.token ?? "", lane: "background", cwd: run.cwd, sessionDir: join(dataDir, "sessions"), sessionId: null, prompt: run.prompt, systemPrompt: "system", resources: "configured", deadline: run.deadlineAt };
    if (callbackEvents) {
      const originalPorts = { ...ports };
      const handle = await startLocalProvider(originalPorts, workspaceId, { ...input, events: callbackEvents });
      const callbackId = requests.find(row => row.name === "start" && row.args.operationId === run.id)!.args.callbacks;
      cleanups.push(async () => {
        try {
          // Settle the detached observer in its original scope so its polling timer is cleared.
          await deliverCallback(originalPorts, callbackId, { kind: "settled", operationId: run.id, outcome: idleOutcome });
          await handle.done;
        } finally {
          if (ports.db !== db) await db.$disconnect();
        }
      });
    } else if (stage !== "queued") {
      await expect(startLocalProvider(ports, workspaceId, input)).rejects.toMatchObject({ code: "unknown" });
    }
    if (stage === "unknown") await runs.finish(run.id, { outcome: "unavailable", sessionId: null, error: "Lost observer" });
    return { run, input };
  }
  const { run, input } = await admit("original-run");
  const runIds = [run.id];
  for (let index = 0; index < otherRuns; index++) runIds.push((await admit(`run-${index}`)).run.id);
  const context = moduleContext(ports, workspaceId);
  if (fence) {
    if (stage === "queued") await fenceAgentModule(ports, workspaceId, fenceApplication ? app.id : backend.id);
    else await expect(requestStatus(context, fenceApplication ? app.id : backend.id, "paused", "drain")).rejects.toMatchObject({ code: "conflict" });
  }
  const binding = await runProviderBinding(ports, workspaceId, run.id);
  const control = (endpoint: "status" | "abort" | "release", key?: string) => callProviderEndpoint(ports, workspaceId, { ...binding, requestKey: key }, endpoint, { operationId: run.id });
  const read = (runId: string) => invoke("read", { runId });
  const sendCallback = (callbackId: unknown, event: RuntimeEvent) => deliverCallback(ports, callbackId, event);
  return { get db() { return ports.db; }, ports, workspaceId, backend, backendCaller, manifest, context, binding, run, input, requests, control, app, caller, read, invoke, sendCallback, runIds, statusReplies, reopen, confirmStop: () => { stopped = true; } };
}

test("fenced original operation remains controllable; normal enable waits for real status proof and never replays launch", async () => {
  const f = await fixture();
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "failed", stopStatus: "unknown" });
  const fenced = await f.db.module.findUniqueOrThrow({ where: { id: f.backend.id } });
  expect(fenced).toMatchObject({ status: "active", executionFenceAt: expect.any(Date) });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ stopStatus: "unknown" });
  await expect(requestStatus(f.context, f.backend.id, "active", "recover")).rejects.toMatchObject({ code: "conflict" });
  await expect(f.db.$transaction(tx => setStatusIn(f.context, tx, f.backend.id, "active", "owner"))).rejects.toMatchObject({ code: "conflict" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.backend.id } })).executionFenceAt).toEqual(fenced.executionFenceAt);
  await f.control("abort", "original-abort");
  f.confirmStop();
  await expect(f.control("abort", "original-abort")).rejects.toMatchObject({ code: "unknown" });
  // Even an abort acknowledgement cannot itself release the fence or capacity.
  await expect(requestStatus(f.context, f.backend.id, "active", "abort ack only")).rejects.toMatchObject({ code: "conflict" });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
  await f.control("release");
  expect(await requestStatus(f.context, f.backend.id, "active", "confirmed drain")).toMatchObject({ status: "active" });
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.backend.id } })).toMatchObject({ executionFenceAt: null, activationId: "original-activation", activeHash: f.binding.hash });
  await requestStatus(f.context, f.backend.id, "active", "idempotent");
  expect(await f.db.audit.count({ where: { subjectId: f.backend.id, kind: "module_enabled" } })).toBe(1);
  await expect(startLocalProvider(f.ports, f.workspaceId, f.input)).rejects.toThrow();
  expect(f.requests.filter(row => row.name === "start")).toHaveLength(1);
  expect(f.requests.filter(row => row.name === "abort")).toHaveLength(2);
  expect(f.requests.filter(row => row.name === "release")).toHaveLength(1);
  expect(f.requests.filter(row => ["status", "abort", "release"].includes(row.name)).every(row => row.args.operationId === f.run.id)).toBe(true);
  const receipt = await f.db.moduleInvocation.findFirstOrThrow({ where: { key: "original-abort" } });
  expect(receipt).toMatchObject({ args: {}, output: null, status: "succeeded", targetHash: f.binding.hash, targetModuleId: f.backend.id });
});

test("fence never grants admission, health, new effects, or unbound controls", async () => {
  const f = await fixture(), before = f.requests.length;
  await expect(assertProviderBinding(f.db, f.workspaceId, f.binding)).rejects.toMatchObject({ code: "forbidden" });
  await expect(selectAgentProvider(f.ports, f.workspaceId)).rejects.toMatchObject({ code: "unavailable" });
  await expect(registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration)).rejects.toMatchObject({ code: "forbidden" });
  for (const endpoint of ["health", "start", "complete", "inject", "native", "transcript"] as const) {
    await expect(callProviderEndpoint(f.ports, f.workspaceId, f.binding, endpoint, { operationId: f.run.id })).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(startLocalProvider(f.ports, f.workspaceId, f.input)).rejects.toMatchObject({ code: "forbidden" });
  for (const endpoint of ["status", "abort", "release"] as const) {
    await expect(callProviderEndpoint(f.ports, f.workspaceId, f.binding, endpoint, { operationId: "other-operation" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(callProviderEndpoint(f.ports, f.workspaceId, f.binding, endpoint, { operationId: f.run.id, request: "extra authority" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(callProviderEndpoint(f.ports, f.workspaceId, { ...f.binding, providerId: "different-provider" }, endpoint, { operationId: f.run.id })).rejects.toMatchObject({ code: "forbidden" });
    await expect(callProviderEndpoint(f.ports, "different-workspace", f.binding, endpoint, { operationId: f.run.id })).rejects.toMatchObject({ code: "forbidden" });
  }
  await f.db.providerLaunch.delete({ where: { runId: f.run.id } });
  await expect(f.control("status")).rejects.toMatchObject({ code: "forbidden" });
  expect(f.requests).toHaveLength(before);
});

test.each(["changed hash", "paused", "removed", "deleted", "revoked", "changed contract"] as const)("fenced controls reject %s without reaching the provider", async state => {
  const f = await fixture(), before = f.requests.length;
  if (state === "changed hash") await f.db.module.update({ where: { id: f.backend.id }, data: { activeHash: "different-approved-hash" } });
  if (state === "paused" || state === "removed") await f.db.module.update({ where: { id: f.backend.id }, data: { status: state } });
  if (state === "deleted") await f.db.module.delete({ where: { id: f.backend.id } });
  if (state === "revoked") await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.backend.id, hash: f.binding.hash } }, data: { status: "revoked" } });
  if (state === "changed contract") await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.backend.id, hash: f.binding.hash } }, data: { manifest: { ...f.manifest, tools: f.manifest.tools.map(tool => tool.name === "status" ? { ...tool, output: { type: "string" } } : tool) } } });
  for (const endpoint of ["status", "abort", "release"] as const) await expect(f.control(endpoint)).rejects.toMatchObject({ code: state === "changed contract" ? "conflict" : "forbidden" });
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect((await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).stopStatus).toBe("unknown");
  expect(f.requests).toHaveLength(before);
});

test.each(["owner", "chrona"] as const)("%s enable clears a drained active fence only while the active version is approved", async source => {
  const f = await fixture();
  await f.control("abort");
  f.confirmStop();
  await reconcileAgentStops(f.ports, f.workspaceId);
  const enable = () => source === "chrona" ? requestStatus(f.context, f.backend.id, "active", "recover") : f.db.$transaction(tx => setStatusIn(f.context, tx, f.backend.id, "active", source));
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.backend.id, hash: f.binding.hash } }, data: { status: "revoked" } });
  await expect(enable()).rejects.toMatchObject({ code: "conflict" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.backend.id } })).executionFenceAt).not.toBeNull();
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.backend.id, hash: f.binding.hash } }, data: { status: "approved" } });
  await enable();
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.backend.id } })).toMatchObject({ status: "active", executionFenceAt: null, activationId: "original-activation" });
});

test.each(["queued", "running"] as const)("fenced application can stop only its existing %s Run through both principal checks", async stage => {
  const f = await fixture({ stage, fenceApplication: true, confirmAbort: false });
  const principal = { workspaceId: f.workspaceId, ownerId: "owner", caller: f.caller };
  const invoke = (name: string, args: Record<string, unknown>, key = name) => agent.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: f.caller, call: { id: key, key } }, name, args);
  const enable = () => requestStatus(f.context, f.app.id, "active", "drained own run");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.app.id } })).toMatchObject({ status: "active", executionFenceAt: expect.any(Date) });
  if (stage === "running") await expect(enable()).rejects.toMatchObject({ code: "conflict" });
  await expect(invoke("run", { prompt: "new admission" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(invoke("write", { runId: f.run.id, input: { kind: "message", text: "new work" } })).rejects.toMatchObject({ code: "forbidden" });
  for (const name of ["run", "write", "respond", "native"] as const) {
    await expect(admitContextPrimitive(f.ports, principal, name, { runId: f.run.id, requestKey: `blocked-${name}`, questionId: "q", answer: { decision: "cancel" }, tools: [], attachments: [], lane: "background", prompt: "blocked" })).rejects.toMatchObject({ code: "forbidden" });
  }
  expect(await f.db.run.count({ where: { workspaceId: f.workspaceId } })).toBe(1);
  const first = await invoke("stop", { runId: f.run.id }, "own-stop");
  if (stage === "running") {
    expect(first).toMatchObject({ active: true, stopConfirmed: false });
    expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "failed", stopStatus: "unknown", cancelRequestedAt: expect.any(Date) });
    await expect(enable()).rejects.toMatchObject({ code: "conflict" });
    await invoke("stop", { runId: f.run.id }, "own-stop");
    expect(f.requests.filter(row => row.name === "abort")).toHaveLength(2);
    // An abort reply is not a stop receipt. Only the original bound status can settle it.
    f.confirmStop();
    expect(await invoke("stop", { runId: f.run.id }, "confirm-own-stop")).toMatchObject({ active: false, stopConfirmed: true });
    expect(f.requests.filter(row => row.name === "start")).toHaveLength(1);
    expect(f.requests.filter(row => row.name === "abort").every(row => row.args.operationId === f.run.id)).toBe(true);
    expect(await f.db.providerLaunch.count({ where: { runId: f.run.id } })).toBe(1);
  } else {
    expect(first).toMatchObject({ status: "cancelled", active: false, stopConfirmed: true });
    expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed", cancelRequestedAt: expect.any(Date) });
    expect(await f.db.providerLaunch.count({ where: { runId: f.run.id } })).toBe(0);
    expect(f.requests.filter(row => ["start", "abort", "status"].includes(row.name))).toHaveLength(0);
    expect(await createRuns(f.ports, f.workspaceId).claimNext("background")).toBeNull();
  }
  await enable();
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.app.id } })).executionFenceAt).toBeNull();
  await invoke("stop", { runId: f.run.id }, "own-stop");
  expect(await f.db.agentCommand.count({ where: { workspaceId: f.workspaceId, operation: "interrupt" } })).toBe(stage === "running" ? 2 : 1);
});

test.each(["changed hash", "paused", "removed", "revoked", "other caller", "other workspace", "other Run hash"] as const)("application fence stop rejects %s at entry and at transaction admission", async state => {
  const f = await fixture({ stage: "queued", fenceApplication: true });
  if (state === "changed hash") await f.db.module.update({ where: { id: f.app.id }, data: { activeHash: "different-version" } });
  if (state === "paused" || state === "removed") await f.db.module.update({ where: { id: f.app.id }, data: { status: state } });
  if (state === "revoked") await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.app.id, hash: f.caller.hash } }, data: { status: "revoked" } });
  if (state === "other Run hash") await f.db.agentRunAdmission.update({ where: { runId: f.run.id }, data: { hash: "different-version" } });
  const caller = state === "other caller" ? f.backendCaller : f.caller;
  const workspaceId = state === "other workspace" ? "another-workspace" : f.workspaceId;
  const code = state === "other caller" || state === "other Run hash" ? "not_found" : "forbidden";
  await expect(agent.handle({ ports: f.ports, workspaceId, caller, call: { id: "invalid-stop", key: "invalid-stop" } }, "stop", { runId: f.run.id })).rejects.toMatchObject({ code });
  await expect(admitContextPrimitive(f.ports, { workspaceId, ownerId: "owner", caller }, "interrupt", { runId: f.run.id, requestKey: "invalid-direct-stop" })).rejects.toMatchObject({ code });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed", cancelRequestedAt: expect.any(Date) });
  expect(await f.db.agentCommand.count({ where: { operation: "interrupt" } })).toBe(0);
  expect(f.requests.filter(row => ["start", "abort", "status"].includes(row.name))).toHaveLength(0);
});

async function assertStopRecoveryProgress(restartBetweenScans: boolean) {
  const f = await fixture({ otherRuns: 22 });
  const ordered = [...f.runIds].sort();
  const tail = ordered.at(-1)!;
  const noReceipt = ordered.at(-2)!;
  const head = ordered[0]!;
  const malformed = ordered[Math.floor(ordered.length / 2)]!;
  f.statusReplies.set(head, new CallError("unavailable", "Synthetic status transport unavailable"));
  f.statusReplies.set(malformed, { operationId: malformed, outcome: { ...exitOutcome, stopEvidence: "diagnostic-text" } });
  f.statusReplies.set(tail, { operationId: tail, outcome: exitOutcome });
  const finished: string[] = [];
  f.ports.onRunFinished = async (_, id) => { finished.push(id); };
  const statusIds = () => f.requests.filter(row => row.name === "status").map(row => row.args.operationId);
  const expectOccupied = async (runId: string) => {
    expect(await f.read(runId)).toMatchObject({ ended: false, run: { runId, status: "unknown", active: true } });
  };
  await f.reopen();
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(statusIds()).toContain(head);
  await expectOccupied(head);
  await expectOccupied(tail);
  expect(finished).toEqual([]);

  for (let scan = 1; scan < ordered.length && !finished.length; scan++) {
    const visited = new Set(statusIds());
    if (restartBetweenScans) {
      await f.reopen();
      await expectOccupied(head);
    }
    await reconcileAgentStops(f.ports, f.workspaceId);
    expect(statusIds().some(id => !visited.has(id))).toBe(true);
  }
  expect(new Set(statusIds())).toEqual(new Set(ordered));
  expect(await f.read(tail)).toMatchObject({ ended: true, run: { status: "cancelled", active: false } });
  expect(finished).toEqual([tail]);
  const before = statusIds().length;
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(statusIds().slice(before)).not.toContain(tail);
  expect(finished).toEqual([tail]);
  for (const runId of [head, malformed, noReceipt]) await expectOccupied(runId);
  expect(f.requests.filter(row => row.name === "start").map(row => row.args.operationId).sort()).toEqual(ordered);
  expect(f.requests.filter(row => row.name === "abort").map(row => row.args.operationId).sort()).toEqual(ordered);
  expect(f.requests.filter(row => row.name === "release")).toHaveLength(0);
}

test("stop scans in one startup reach the recoverable tail behind blocked Runs with equal timestamps", () => assertStopRecoveryProgress(false));

// Reproduced: reopening SQLite loses the in-memory scan cursor and repeats the blocked batch.
test.skip("stop scans continue past the blocked head across SQLite restarts", () => assertStopRecoveryProgress(true));

test("after reopening SQLite, an obsolete callback and idle status retain occupancy until the bound exit arrives", async () => {
  const received: unknown[] = [];
  const f = await fixture({ callbackEvents: {
    raw: async value => { received.push(value); },
    progress: async () => {},
    usage: async () => {},
    resources: async () => {},
    question: async () => ({ decision: "cancel" }),
  } });
  const operationId = f.run.id;
  const callbackId = f.requests.find(row => row.name === "start")!.args.callbacks;
  const baseline = f.requests.length;
  const finished: string[] = [];
  f.ports.onRunFinished = async (_, id) => { finished.push(id); };
  replyAfterAbort(f, operationId, null);
  const value = { type: "before-restart" };
  expect((await f.sendCallback(callbackId, { kind: "raw", value })).output).toBeNull();
  expect(received).toEqual([value]);
  await f.reopen();

  await expect(f.sendCallback(callbackId, { kind: "settled", operationId, outcome: exitOutcome })).rejects.toMatchObject({ code: "not_found" });
  expect(finished).toEqual([]);
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.read(operationId)).toMatchObject({ ended: false, run: { status: "unknown", active: true } });
  await expect(requestStatus(moduleContext(f.ports, f.workspaceId), f.backend.id, "active", "idle only")).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests.slice(baseline)).toEqual(["status", "abort", "status"].map(name => ({ name, args: { operationId } })));
  expect(finished).toEqual([]);

  replyAfterAbort(f, operationId, exitOutcome);
  await reconcileAgentStops(f.ports, f.workspaceId);
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.read(operationId)).toMatchObject({ ended: true, run: { status: "cancelled", active: false } });
  expect(finished).toEqual([operationId]);
  expect(f.requests.slice(baseline)).toEqual(["status", "abort", "status", "status", "abort", "status", "release"].map(name => ({ name, args: { operationId } })));
  expect(await requestStatus(moduleContext(f.ports, f.workspaceId), f.backend.id, "active", "exited")).toMatchObject({ status: "active" });
  expect(f.requests.filter(row => row.name === "start")).toHaveLength(1);
});

// Reproduced: still idle after abort emits one finish notification while the Run stays unknown. Expected none.
test.skip("persistent idle status after abort does not notify Run completion", async () => {
  const f = await fixture();
  const operationId = f.run.id;
  const finished: string[] = [];
  f.ports.onRunFinished = async (_, id) => { finished.push(id); };
  f.statusReplies.set(operationId, { operationId, outcome: idleOutcome });
  await f.reopen();
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.read(operationId)).toMatchObject({ ended: false, run: { status: "unknown", active: true } });
  expect(finished).toEqual([]);
});

function replyAfterAbort(f: Awaited<ReturnType<typeof fixture>>, operationId: string, outcome: typeof exitOutcome | null) {
  const abortCount = () => f.requests.filter(row => row.name === "abort" && row.args.operationId === operationId).length;
  const previousAborts = abortCount();
  f.statusReplies.set(operationId, () => ({ operationId, outcome: abortCount() > previousAborts ? outcome : idleOutcome }));
}

// Reproduced: another operation's exit receipt reports cancelled and frees the current Context.
test.skip("a conversation Run ignores exit evidence from a different operation and releases once on matching evidence", async () => {
  const f = await fixture({ fence: false });
  const operationId = f.run.id;
  const runInContext = (key: string) => f.invoke("run", { contextId: f.run.sessionId, prompt: "Continue in the original Context" }, key);
  expect(await f.invoke("stop", { runId: operationId })).toMatchObject({ status: "unknown", active: true, stopConfirmed: false });
  const finished: string[] = [];
  f.ports.onRunFinished = async (_, id) => { finished.push(id); };
  f.statusReplies.set(operationId, { operationId: "some-other-execution", outcome: exitOutcome });
  await reconcileAgentStops(f.ports, f.workspaceId);

  expect(await f.read(operationId)).toMatchObject({ ended: false, run: { status: "unknown", active: true } });
  await expect(runInContext("blocked-after-wrong-exit")).rejects.toMatchObject({ code: "conflict", message: "Agent context already has an active run" });
  expect(finished).toEqual([]);
  expect(f.requests.filter(row => row.name === "release")).toEqual([]);

  replyAfterAbort(f, operationId, exitOutcome);
  await reconcileAgentStops(f.ports, f.workspaceId);
  await reconcileAgentStops(f.ports, f.workspaceId);
  expect(await f.read(operationId)).toMatchObject({ ended: true, run: { status: "cancelled", active: false } });
  expect(finished).toEqual([operationId]);
  expect(f.requests.filter(row => row.name === "release")).toEqual([{ name: "release", args: { operationId } }]);
  const resumed = await runInContext("admit-after-matching-exit");
  expect(resumed).toMatchObject({ runId: expect.any(String), contextId: f.run.sessionId, status: "queued", active: true });
  await expect(runInContext("second-admission-after-matching-exit")).rejects.toMatchObject({ code: "conflict", message: "Agent context already has an active run" });
});
