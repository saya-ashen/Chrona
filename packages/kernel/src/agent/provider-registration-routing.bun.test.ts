import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { moduleManifestSchema, type AgentProviderRegistration } from "@chrona/contracts/steward";
import { providerSnapshot, providerDigest, pruneAgentProviders, registerAgentProvider, selectAgentProvider, assertProviderBinding, callProviderEndpoint, listAgentProviders } from "./agent-provider";
import { admitContextPrimitive } from "./agent-context";
import { moduleRequestDigest } from "../modules/module-request-digest";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { registerSystemModules } from "../system/system-modules";
import { callSync, kernelOrigin } from "../modules/module-calls";
import { evidence } from "../modules/module-supervisor-state";
import "../modules/module-effects";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const declaration = (id = "offline"): AgentProviderRegistration => ({
  id, name: "Offline fake backend", protocolVersion: 1,
  capabilities: { conversation: true, completion: false, native: false, images: false, interactions: false, resume: true },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release" },
});
async function fixture() {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-registered-provider-"));
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "registered provider routing" } })).id;
  const requests: { name: string; caller: unknown }[] = [];
  const routedRequests: { name: string; providerId: unknown }[] = [];
  let privateReply: Record<string, unknown> | null = null;
  let privateError: string | null = null;
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind !== "tool") return {};
    requests.push({ name: event.trigger.id, caller: event.trigger.caller });
    if (privateError) throw Object.assign(new Error(privateError), { code: "conflict" });
    const { providerId } = event.trigger.args as { providerId?: string };
    routedRequests.push({ name: event.trigger.id, providerId });
    const available = providerId !== "remote-offline";
    return { result: privateReply ?? { name: "offline", supportsRunModel: true, complete: false, available, sandboxed: false, error: available ? null : "offline" } };
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(), sandbox: { available: true, startModule: peer.startModule } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true }); });
  async function install(name: string, visibility: "kernel" | "modules" = "kernel", routed = false) {
    const module = await db.module.create({ data: { workspaceId, name } });
    const endpoints = [...Object.values(declaration().endpoints), ...(routed ? ["inspect", "transcript"] : [])];
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses: ["agent.register", "agent.prune"], tools: endpoints.map(endpoint => ({ name: endpoint, description: endpoint, visibility: [visibility], parameters: { type: "object", properties: {
      ...(endpoint === "start" ? { token: { type: "string" }, prompt: { type: "string" } } : {}),
      ...(routed && ["health", "start", "inspect", "transcript"].includes(endpoint) ? { providerId: { type: "string" } } : {}),
    } }, output: {} })) });
    module.activeHash = await installTestModuleVersion(ports, module, manifest);
    return { module, manifest, caller: { kind: "module" as const, module: module.name, moduleId: module.id, hash: module.activeHash! } };
  }
  return { db, ports, workspaceId, install, requests, routedRequests, reply(value: Record<string, unknown>) { privateReply = value; }, reject(value: string) { privateError = value; } };
}

test("[KERNEL-248] registered backend resolves through its actual module and a colliding application cannot take its id", async () => {
  const f = await fixture(), first = await f.install("backend-first"), second = await f.install("backend-second");
  await expect(selectAgentProvider(f.ports, f.workspaceId)).rejects.toMatchObject({ code: "unavailable" });
  const registered = await registerAgentProvider(f.ports, f.workspaceId, first.caller, declaration());
  expect(registered).toMatchObject({ id: "offline", moduleId: first.module.id, hash: first.module.activeHash, available: false });
  expect(f.requests).toHaveLength(0);
  await selectAgentProvider(f.ports, f.workspaceId);
  expect(f.requests).toContainEqual({ name: "health", caller: { kind: "kernel" } });
  expect(f.routedRequests).toEqual([{ name: "health", providerId: undefined }]);
  expect(await f.db.moduleInvocation.count({ where: { targetModuleId: first.module.id, tool: "health" } })).toBe(0);
  await expect(registerAgentProvider(f.ports, f.workspaceId, second.caller, declaration())).rejects.toMatchObject({ code: "conflict" });
  const selected = await selectAgentProvider(f.ports, f.workspaceId);
  expect(selected.moduleId).toBe(first.module.id);
  const malformed = { ...declaration(), moduleId: second.module.id };
  await expect(registerAgentProvider(f.ports, f.workspaceId, first.caller, malformed)).rejects.toThrow();
  expect(await f.db.agentProvider.count()).toBe(1);
});

test("[KERNEL-027] pruning removes only obsolete registrations of the current approved owner", async () => {
  registerSystemModules();
  const f = await fixture(), remote = await f.install("backend-remote"), other = await f.install("backend-other");
  for (const id of ["remote-node", "remote-node-pi"]) await registerAgentProvider(f.ports, f.workspaceId, remote.caller, declaration(id));
  await registerAgentProvider(f.ports, f.workspaceId, other.caller, declaration("other"));
  await expect(pruneAgentProviders(f.ports, f.workspaceId, { ...remote.caller, hash: "stale" }, [])).rejects.toMatchObject({ code: "forbidden" });
  const prune = async (keep: string[]) => (await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: remote.caller },
    "agent.prune", { keep }, { key: crypto.randomUUID() })).output;
  expect(await prune(["remote-node-pi"])).toEqual({ removed: 1 });
  const full = ["remote-node-pi", ...Array.from({ length: 152 }, (_, i) => `node-${i}`)];
  expect(await prune(full)).toEqual({ removed: 0 });
  await expect(prune([...full, "overflow"])).rejects.toMatchObject({ code: "invalid" });
  expect((await listAgentProviders(f.ports, f.workspaceId, {})).items.map(item => item.id)).toEqual(["other", "remote-node-pi"]);
  expect(await prune([])).toEqual({ removed: 1 });
  expect((await listAgentProviders(f.ports, f.workspaceId, {})).items.map(item => item.id)).toEqual(["other"]);
});

test("[KERNEL-030] routes health and opted-in calls to the bound provider in a shared module", async () => {
  const f = await fixture(), backend = await f.install("backend-remote", "kernel", true);
  for (const id of ["remote-online", "remote-offline"]) {
    const provider = declaration(id);
    await registerAgentProvider(f.ports, f.workspaceId, backend.caller, {
      ...provider, endpoints: { ...provider.endpoints, inspect: "inspect", transcript: "transcript" },
      inspections: [{ query: "models", scope: "provider", version: 1 }],
    });
  }
  // [KERNEL-029] File browsing negotiates capabilities without polling the node.
  const before = f.requests.length;
  const declarations = await listAgentProviders(f.ports, f.workspaceId, { declarationsOnly: true });
  expect(declarations.items.map(item => item.available)).toEqual([false, false]);
  expect(f.requests.length).toBe(before);
  const { items } = await listAgentProviders(f.ports, f.workspaceId, {});
  expect(items.map(({ id, available }) => ({ id, available }))).toEqual([
    { id: "remote-offline", available: false }, { id: "remote-online", available: true },
  ]);
  await expect(selectAgentProvider(f.ports, f.workspaceId, "missing")).rejects.toMatchObject({ code: "not_found" });
  await expect(selectAgentProvider(f.ports, f.workspaceId, "remote-offline")).rejects.toMatchObject({ code: "unavailable" });
  const binding = await selectAgentProvider(f.ports, f.workspaceId, "remote-online");
  for (const endpoint of ["start", "inspect", "transcript", "status"] as const) {
    await callProviderEndpoint(f.ports, f.workspaceId, binding, endpoint, {});
    expect(f.routedRequests.at(-1)).toEqual({ name: endpoint, providerId: endpoint === "status" ? undefined : "remote-online" });
  }
});

test("only approved active own kernel endpoints can register; pinned contracts cannot change underneath a binding", async () => {
  const f = await fixture(), backend = await f.install("backend-contract"), publicEndpoint = await f.install("backend-public", "modules");
  await expect(registerAgentProvider(f.ports, f.workspaceId, { kind: "kernel" }, declaration())).rejects.toMatchObject({ code: "forbidden" });
  await expect(registerAgentProvider(f.ports, f.workspaceId, publicEndpoint.caller, declaration())).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where: { id: backend.module.id }, data: { status: "paused" } });
  await expect(registerAgentProvider(f.ports, f.workspaceId, backend.caller, declaration())).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where: { id: backend.module.id }, data: { status: "active" } });
  await registerAgentProvider(f.ports, f.workspaceId, backend.caller, declaration());
  const binding = await selectAgentProvider(f.ports, f.workspaceId);
  const before = f.requests.length;
  const snapshot = providerSnapshot(binding.declaration);
  snapshot.contracts.health = "0".repeat(64);
  const stale = { ...binding, declaration: snapshot, revision: providerDigest([binding.moduleId, binding.hash, snapshot]) };
  await expect(assertProviderBinding(f.ports.db, f.workspaceId, stale)).rejects.toMatchObject({ code: "conflict" });
  await expect(callProviderEndpoint(f.ports, f.workspaceId, stale, "health", {})).rejects.toMatchObject({ code: "conflict" });
  const changed = { ...backend.manifest, tools: backend.manifest.tools.map(tool => tool.name === "health" ? { ...tool, output: { type: "string" } } : tool) };
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: backend.module.id, hash: backend.module.activeHash! } }, data: { manifest: changed } });
  await expect(assertProviderBinding(f.ports.db, f.workspaceId, binding)).rejects.toMatchObject({ code: "forbidden" });
  await expect(callProviderEndpoint(f.ports, f.workspaceId, binding, "health", {})).rejects.toMatchObject({ code: "forbidden" });
  expect(f.requests).toHaveLength(before);
});

test("[KERNEL-030] new context pins its provider, request replay keeps the same Run, and another available provider requires selection", async () => {
  const f = await fixture(), backend = await f.install("backend-original"), caller = await f.install("entry-application");
  const principal = { workspaceId: f.workspaceId, ownerId: "owner", caller: caller.caller };
  const request = { requestKey: "first-request", prompt: "offline test", providerOptions: {}, attachments: [], tools: [], lane: "background", kind: "conversation" };
  await expect(admitContextPrimitive(f.ports, principal, "run", request)).rejects.toMatchObject({ code: "unavailable" });
  await registerAgentProvider(f.ports, f.workspaceId, backend.caller, declaration());
  const result = await admitContextPrimitive(f.ports, principal, "run", request) as { contextId: string; runId: string };
  expect(await admitContextPrimitive(f.ports, principal, "run", request)).toEqual(result);
  await expect(admitContextPrimitive(f.ports, principal, "run", { ...request, attachments: ["changed"] })).rejects.toMatchObject({ code: "conflict" });
  // A receipt with the retired request format is not the same request.
  const { attachments, ...args } = request;
  await f.db.agentCommand.updateMany({ where: { operation: "run" }, data: {
    requestDigest: moduleRequestDigest({ ...args, providerRegistration: true, content: attachments }),
  } });
  await expect(admitContextPrimitive(f.ports, principal, "run", request)).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests.map(item => item.name)).toEqual(["health"]);
  const pinned = await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: result.runId } });
  const context = await f.db.agentContext.findUniqueOrThrow({ where: { id: result.contextId } });
  expect(context).toMatchObject({ providerId: "offline", providerRevision: pinned.revision });
  const other = await f.install("backend-alternative");
  await registerAgentProvider(f.ports, f.workspaceId, other.caller, declaration("alternative"));
  await expect(selectAgentProvider(f.ports, f.workspaceId)).rejects.toMatchObject({ code: "conflict" });
  await expect(admitContextPrimitive(f.ports, principal, "run", { ...request, requestKey: "switch-attempt", contextId: result.contextId, providerId: "alternative" })).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: result.runId } })).toEqual(pinned);
  await admitContextPrimitive(f.ports, principal, "interrupt", { runId: result.runId, requestKey: "stop-first" });
  await pruneAgentProviders(f.ports, f.workspaceId, backend.caller, []);
  await expect(admitContextPrimitive(f.ports, principal, "run", { ...request, requestKey: "missing-context-provider", contextId: result.contextId }))
    .rejects.toMatchObject({ code: "not_found" });
  expect(await f.db.run.count()).toBe(1);
});

test("private Provider transport returns live data but stores neither arguments nor response and refuses replay or stale version", async () => {
  const f = await fixture(), backend = await f.install("backend-private");
  f.reply({ response: { privateValue: "private-provider-output" } });
  const target = { moduleId: backend.module.id, tool: "start" }, origin = kernelOrigin(f.workspaceId);
  const args = { token: "private-provider-token", prompt: "private-provider-prompt" };
  const options = { key: "private-start", private: true, expectedHash: backend.module.activeHash! };
  expect(await callSync(f.ports, origin, target, args, options)).toMatchObject({ output: { response: { privateValue: "private-provider-output" } } });
  const receipt = await f.db.moduleInvocation.findFirstOrThrow({ where: { key: "private-start" } });
  expect(receipt).toMatchObject({ args: {}, output: null, status: "succeeded" });
  const runs = await f.db.moduleRun.findMany({ where: { moduleId: backend.module.id } });
  expect(runs.some(run => run.exitCode === 0)).toBe(true);
  const stored = JSON.stringify({ receipt, runs });
  for (const secret of Object.values(args).concat("private-provider-output")) expect(stored).not.toContain(secret);
  const before = f.requests.length;
  await expect(callSync(f.ports, origin, target, args, options)).rejects.toMatchObject({ code: "unknown" });
  await expect(callSync(f.ports, origin, target, args, { ...options, key: "stale-version", expectedHash: "another-hash" })).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests).toHaveLength(before);
  await expect(callSync(f.ports, { ...origin, caller: { kind: "owner", via: null } }, target, args, options)).rejects.toMatchObject({ code: "forbidden" });
});

test("private Provider rejection and later process failure omit secret bodies from callers and diagnostics", async () => {
  const f = await fixture(), backend = await f.install("backend-private-error");
  await registerAgentProvider(f.ports, f.workspaceId, backend.caller, declaration());
  const binding = await selectAgentProvider(f.ports, f.workspaceId);
  const secret = "synthetic-private-run-token-7db1";
  f.reject(`backend failed with ${secret}`);
  let failure: unknown;
  try { await callProviderEndpoint(f.ports, f.workspaceId, binding, "health", {}); } catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: "conflict" });
  expect(String(failure)).not.toContain(secret);
  expect(JSON.stringify(await f.db.moduleRun.findMany())).not.toContain(secret);
  expect(JSON.stringify(await f.db.moduleInvocation.findMany())).not.toContain(secret);
  const detail = evidence({ privateTransport: true, connected: true, process: { stderr: () => secret, pid: 123 } as never }, secret);
  expect(JSON.stringify(detail)).not.toContain(secret);
  expect(detail).toMatchObject({ phase: "process", pid: 123, stderr: "[private process output omitted]" });
});
