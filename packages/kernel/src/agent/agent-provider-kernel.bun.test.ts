import { seedTestGeneration, installTestModuleVersion, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { DatabasePostCommitError, type Prisma } from "@chrona/db";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { agentReadOutput, moduleManifestSchema, type AgentProviderRegistration, type ProviderRunInput, type ProviderTranscriptItem } from "@chrona/contracts/steward";
import { agent } from "../system/agent";
import { registerAgentProvider } from "./agent-provider";
import { replaceSkills, providerSkills } from "./skills";
import { moduleCliDirs } from "../execution/module-cli";
import { startLocalProvider, stopAgentRuns } from "../execution/local-runtime";
import { registeredProviderHealth } from "./agent-client";
import { createRuns, liveRuns } from "../execution/runs";
import { admitContextPrimitive, type ModulePrincipal } from "./agent-context";
import { callSync, kernelOrigin, CallError } from "../modules/module-calls";
import { createProviderChannel } from "./provider-channel";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import "../modules/module-effects";
import { registerSystemModules } from "../system/system-modules";
import { fenceAgentModule } from "./module-drain";
import { activateIn } from "../modules/module-generation";
import { ensureVersionMaterial } from "../modules/module-source";
import { finishRunFromProviderStatus } from "./agent-provider-finalization";
import { createRemovalApproval } from "../__testing__/module-transition.fixture";
import { moduleContext } from "../modules/module-context";
import { redactSensitiveValue } from "@chrona/logging/redaction";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); }, 30000);
const object = { type: "object", properties: {}, additionalProperties: true };
const string = { type: "string" };
const declaration: AgentProviderRegistration = {
  id: "offline", name: "Offline backend", protocolVersion: 1,
  capabilities: { conversation: true, completion: true, native: true, images: false, interactions: false, resume: true },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", native: "native", complete: "complete", transcript: "transcript" },
};
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
type Scope = { contextModuleId?: string; channelModuleId?: string; epoch?: string; scopeRevision?: number };
type HookReply = (isContext: boolean) => Promise<Record<string, unknown>>;
async function fixture(onControl?: (name: string) => Promise<void>, registration = declaration, toolExposure = false, transcriptPages = false,
  hookSource = false) {
  registerSystemModules();
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-provider-kernel-"));
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "kernel launch tests" } })).id;
  const requests: { name: string; moduleId: string; args: Record<string, unknown> }[] = [];
  let nativeFails = false, stopped = false, confirmStop = true;
  let hookScope: () => Scope = () => ({});
  let hookReply: HookReply = async () => ({ reference: "Approved fixture reference" });
  let transcript: ProviderTranscriptItem[] = [];
  let transcriptPage: ((args: Record<string, unknown>) => unknown) | undefined;
  const peer = testModuleProcess(async (event, _call, input) => {
    if (event.trigger.kind !== "tool") return {};
    const { id: name, args } = event.trigger;
    requests.push({ name, moduleId: input.identity.moduleId, args });
    if (name === "native" || name === "inject" || name === "before-agent-start" || name === "abort") await onControl?.(name);
    if (name === "agent-hook-scope") return { result: hookScope() };
    if (name === "before-agent-start") return { result: await hookReply(input.identity.name === "context-fixture") };
    if (name === "health") return { result: { name: "offline", supportsRunModel: true, complete: true, available: true, sandboxed: false, error: null } };
    if (name === "native") {
      if (nativeFails) throw new CallError("unknown", "Backend operation response lost");
      return { result: { response: { operationId: args.operationId, request: args.request, apiKey: "hidden-value" } } };
    }
    if (name === "abort" && confirmStop) stopped = true;
    if (name === "status") return { result: { operationId: args.operationId, outcome: stopped ? { outcome: "finished", sessionId: null, error: null } : null, failure: false } };
    if (name === "inspect") return { result: { query: args.query, version: args.version, data: { operationId: args.operationId ?? null, apiKey: "private" } } };
    if (name === "transcript" && args.page === true && transcriptPage) return { result: transcriptPage(args) };
    if (name === "transcript" && args.page === true) return { result: args.cursor
      ? { items: transcript, nextCursor: null, gaps: [] }
      : { items: [], nextCursor: "first", gaps: [{ reason: "record_too_large", file: "private.jsonl" }] } };
    if (name === "transcript") return { result: transcript };
    if (name === "complete") return { result: { text: "bounded completion", inputTokens: 2, outputTokens: 3 } };
    return { result: {} };
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(), sandbox: { available: true, startModule: peer.startModule } };
  cleanups.push(async () => { await stopAgentRuns(ports); await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true }); });
  const startProperties = Object.fromEntries(["operationId", "runId", "token", "lane", "cwd", "sessionDir", "prompt", "systemPrompt", "resources", "callbacks", "model", "configurationRevision"].map(key => [key, string]));
  Object.assign(startProperties, { sessionId: { type: ["string", "null"] }, deadline: { type: ["string", "null"] }, providerOptions: object, searchTools: { type: "boolean" }, images: { type: "array", items: object }, hostPaths: { type: "array", items: string }, moduleCliDirs: { type: "array", items: string }, moduleSkillFiles: { type: "array", items: string }, moduleSkills: { type: "array", items: object } });
  Object.assign(startProperties, { tools: { type: "array", items: { type: "object", properties: {
    name: string, description: string, parameters: object, reference: string,
    ...(toolExposure ? { direct: { type: "boolean" }, namespace: { type: "object", properties: { name: string, description: string } } } : {}),
  }, required: ["name", "description", "parameters", "reference"] } } });
  const backend = await db.module.create({ data: { workspaceId, name: "test-backend", status: "active", activeHash: "backend-v1" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: backend.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses: ["agent.*", "runtime-callback.*"], tools: Object.values(registration.endpoints).map(name => ({ name, description: name, visibility: ["kernel"], ...(transcriptPages && name === "transcript" ? { readOnly: true } : {}), parameters: { type: "object", properties: name === "health" ? {} : name === "start" ? startProperties : name === "native" ? { operationId: string, request: object } : name === "inspect" ? { operationId: string, configurationRevision: string, query: string, version: { type: "number" }, args: object } : name === "transcript" ? { sessionDir: string, runId: string, limit: { type: "number" },
    ...(transcriptPages ? { page: { type: "boolean" }, cursor: string } : {}) } : name === "complete" ? { commandKey: string, prompt: string, system: string, model: string, thinking: string, configurationRevision: string, maxOutputTokens: { type: "number" }, timeoutMs: { type: "number" } } : { operationId: string, message: string } }, output: {} })).concat([{ name: "configure", description: "Provider configuration", visibility: ["owner"], parameters: { type: "object", properties: {} }, output: {} }]) });
  backend.activeHash = await installTestModuleVersion(ports, backend, manifest);
  const backendCaller = { kind: "module" as const, module: backend.name, moduleId: backend.id, hash: backend.activeHash! };
  async function installCaller(name: string, hook?: "source" | "context" | "channel", channelUses = ["entry-app.channel-send"]) {
    const row = await db.module.create({ data: { workspaceId, name, status: "active", activeHash: "caller-v1" } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses: ["agent.run", "agent.inspect", "agent.native", "agent.read", "agent.write", "agent.stop", "agent.recover", `${name}.echo`, ...(hook === "source" ? ["context-fixture.*"] : hook === "channel" ? channelUses : [])],
      ...(hook ? {} : { model: { tier: "any", maxCalls: 2, maxOutputTokens: 20 } }),
      ...(hook === "context" || hook === "channel" ? { beforeAgentStart: { tool: "before-agent-start", scope: hook === "context" ? "conversation" : "channel" } } : {}),
      tools: [{ name: "echo", description: "Echo", visibility: ["modules"], parameters: { type: "object", properties: {} }, output: {} },
        ...(hook === "source" ? [{ name: "channel-send", description: "Fixture channel", visibility: ["modules"], parameters: { type: "object", properties: {} }, output: {} }] : []),
        ...(hook ? [{ name: hook === "source" ? "agent-hook-scope" : "before-agent-start", description: "Fixture hook", visibility: ["kernel"],
          readOnly: true, retainInput: false, parameters: { type: "object", properties: { conversationId: string, messageId: string, channelModuleId: string,
            ...(hook === "source" ? { admission: string } : { runId: string, sourceModuleId: string, text: string, epoch: string, scopeRevision: { type: "integer" } }) } }, output: {} }] : [])] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    return { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! };
  }
  const caller = await installCaller("entry-app", hookSource ? "source" : undefined);
  async function invoke(name: string, args: Record<string, unknown>, key = name) { return agent.handle({ ports, workspaceId, caller, call: { id: key, key }, run: { eventKey: "execution:offline" } }, name, args); }
  async function run(key: string, extra: Record<string, unknown> = {}) { return await invoke("run", { prompt: "private-prompt", ...extra }, key) as { runId: string; contextId: string }; }
  async function claim(runId: string) {
    const claimed = await createRuns(ports, workspaceId).claimNext("background");
    expect(claimed?.runId).toBe(runId);
    const row = await db.run.findUniqueOrThrow({ where: { id: runId } });
    const input: ProviderRunInput = { runId, token: claimed!.token, lane: row.lane as "background", cwd: row.cwd, sessionDir: join(dataDir, "sessions", row.sessionId!, ".chrona", "sessions"), sessionId: null, prompt: row.prompt, systemPrompt: "system", resources: "configured", deadline: row.deadlineAt };
    return input;
  }
  async function fence() {
    await db.$transaction(async tx => {
      await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
      await tx.module.update({ where: { id: caller.moduleId }, data: { executionFenceAt: ports.now() } });
    });
  }
  const principal: ModulePrincipal = { workspaceId, ownerId: "owner", caller };
  return { db, ports, workspaceId, backendCaller, caller, principal, installCaller, invoke, run, claim, fence, requests,
    setHookScope: (read: () => Scope) => { hookScope = read; }, setHookReply: (reply: HookReply) => { hookReply = reply; },
    setTranscript: (value: ProviderTranscriptItem[]) => { transcript = value; },
    setTranscriptPage: (read: (args: Record<string, unknown>) => unknown) => { transcriptPage = read; },
    failNative: () => { nativeFails = true; }, unconfirmedStop: () => { confirmStop = false; } };
}

for (const mode of ["local", "remote", "minimal"] as const) test("[MODCLI-001] [KERNEL-252] approved CLI and skill visibility: " + mode, async () => {
  const provider = mode === "remote" ? { ...declaration, capabilities: { ...declaration.capabilities, remote: true as const } } : declaration;
  const f = await fixture(undefined, provider);
  const app = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "draw", status: "active" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "1.0.0", name: app.name, entry: "index.ts", cli: ["draw-demo"], register: true, requires: { "kernel.lifecycle": "^1.1.0", "kernel.agent": "^1.3.0" }, uses: ["agent.skill-set"], skills: [{ name: "demo", description: "Example", entry: "demo/SKILL.md" }] });
  const hash = await installTestModuleVersion(f.ports, app, manifest);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, provider);
  const guide = { name: "demo", description: "Example", content: "---\nname: demo\ndescription: Example\n---\nGuide" };
  await replaceSkills(f.ports, f.workspaceId, { kind: "module", module: app.name, moduleId: app.id, hash }, [guide]);
  const { runId } = await f.run("test-cli");
  const input = await f.claim(runId);
  if (mode === "minimal") input.resources = "minimal";
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  await handle.abort();
  await handle.done;
  const start = f.requests.find(r => r.name === "start" && r.args.operationId === runId)!;
  expect(start.args.moduleSkillFiles).toEqual(mode === "local" ? [join(f.ports.dataDir, "platform/store", hash, "demo/SKILL.md")] : undefined);
  expect(start.args.moduleSkills).toEqual(mode === "remote" ? [{ name: guide.name, content: guide.content }] : undefined);
  expect(start.args.moduleCliDirs).toEqual(mode === "local" ? [join(f.ports.dataDir, "platform/store", hash, "bin")] : undefined);
  if (mode === "local") {
    await installTestModuleVersion(f.ports, app, { ...manifest, cli: undefined, keepAlive: true }, "next");
    expect(await moduleCliDirs(f.ports, f.workspaceId)).toEqual([]);
    expect(await providerSkills(f.ports, f.workspaceId, true)).toEqual({});
  }
}, 10000);

test("[KERNEL-190] a child inherits the live parent's directory, tool policy, and an independent bounded Run", async () => {
  const restricted = { ...declaration, capabilities: { ...declaration.capabilities, restrictedDelegation: true as const } };
  const f = await fixture(undefined, restricted, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, restricted);
  const parent = await f.run("delegate-parent", { tools: [{ moduleId: f.caller.moduleId, tool: "echo",
    confirmation: { previewFields: ["message"] } }], confirmationTimeoutSeconds: 60 });
  const parentInput = await f.claim(parent.runId);
  const parentHandle = await startLocalProvider(f.ports, f.workspaceId, parentInput);
  const requested = { parentRunId: parent.runId, tools: [{ moduleId: f.caller.moduleId, tool: "echo" }, "agent.providers", { moduleId: "missing", tool: "tool" }],
    delegationTimeoutSeconds: 30 };
  const child = await f.run("delegate-child", requested);
  expect(await f.run("delegate-child", requested)).toEqual(child);
  expect(child.contextId).not.toBe(parent.contextId);
  const childInput = await f.claim(child.runId);
  expect(childInput.cwd).toBe(parentInput.cwd);
  expect(childInput.deadline!.getTime()).toBeLessThanOrEqual(Date.now() + 30_000);
  const admission = await f.db.agentRunAdmission.findUniqueOrThrow({ where: { runId: child.runId } });
  expect(admission.targets).toEqual([{ target: "entry-app.echo", moduleId: f.caller.moduleId, expectedHash: f.caller.hash,
    activeHash: f.caller.hash, contractHash: expect.any(String), confirmation: { previewFields: ["message"], timeoutSeconds: 60 } }]);
  await expect(f.run("grandchild", { parentRunId: child.runId })).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.run("directory-override", { ...requested, providerOptions: { remoteCwd: "/other" } })).rejects.toMatchObject({ code: "forbidden" });
  const stranger = await f.installCaller("stranger");
  await expect(agent.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: stranger, call: { id: "foreign", key: "foreign" } },
    "run", { prompt: "different caller", parentRunId: parent.runId })).rejects.toMatchObject({ code: "not_found" });
  const expiring = await f.run("expiring-child", { parentRunId: parent.runId, delegationTimeoutSeconds: 1 });
  const trailing = await f.run("fresh-child", { parentRunId: parent.runId });
  expect((await f.db.run.findUniqueOrThrow({ where: { id: trailing.runId } })).deadlineAt).toBeNull();
  expect((await createRuns(f.ports, f.workspaceId).claimNext("background", new Date(Date.now() + 2000)))?.runId).toBe(trailing.runId);
  expect((await f.invoke("read", { runId: expiring.runId }, "expired-read") as { ended: boolean }).ended).toBe(true);
  await f.db.run.update({ where: { id: parent.runId }, data: { cancelRequestedAt: new Date() } });
  await expect(f.run("cancelled-parent", requested)).rejects.toMatchObject({ code: "forbidden" });
  await parentHandle.abort();
});

test("[KERNEL-192] remote delegation without a cwd keeps the exact parent Provider binding", async () => {
  const remote = { ...declaration, capabilities: { ...declaration.capabilities, restrictedDelegation: true as const, remote: true as const } };
  const f = await fixture(undefined, remote);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, remote);
  const { remote: _remote, ...capabilities } = remote.capabilities;
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...remote, id: "other-local", capabilities });
  const parent = await f.run("remote-parent", { providerId: remote.id });
  const parentInput = await f.claim(parent.runId);
  const parentHandle = await startLocalProvider(f.ports, f.workspaceId, parentInput);
  await expect(f.run("changed-binding", { parentRunId: parent.runId, providerId: "other-local" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.run("changed-directory", { parentRunId: parent.runId, providerOptions: { remoteCwd: "/other" } })).rejects.toMatchObject({ code: "forbidden" });
  const child = await f.run("remote-child", { parentRunId: parent.runId });
  const childHandle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(child.runId));
  expect(f.requests.find(request => request.name === "start" && request.args.operationId === child.runId)?.args).toMatchObject({
    cwd: parentInput.cwd, resources: "minimal", providerOptions: { chronaRestrictedDelegation: true, chronaRestrictedParentRunId: parent.runId },
  });
  await childHandle.abort();
  await parentHandle.abort();
  await Promise.all([childHandle.done, parentHandle.done]);
}, 10_000);

test("[KERNEL-193] explicit delegation fences the Provider and project directory at admission and launch", async () => {
  const restricted = { ...declaration, capabilities: { ...declaration.capabilities, restrictedDelegation: true as const } };
  const f = await fixture(undefined, restricted);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, restricted);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...restricted, id: "remote-project",
    capabilities: { ...restricted.capabilities, remote: true } });
  const root = join(f.ports.dataDir, "project");
  const path = join(root, "child");
  await mkdir(path, { recursive: true });
  const parent = await f.run("project-parent", { providerId: restricted.id, providerOptions: { model: "parent/model" } });
  const parentHandle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(parent.runId));
  const revision = async (providerId: string) => (await f.db.agentProvider.findUniqueOrThrow({ where: { workspaceId_id: { workspaceId: f.workspaceId, id: providerId } } })).revision;
  const local = { root, path, locality: "local", providerRevision: await revision(restricted.id) };
  await expect(f.run("escape", { parentRunId: parent.runId, delegationTarget: { ...local, path: f.ports.dataDir } }))
    .rejects.toMatchObject({ code: "forbidden" });
  await expect(f.run("stale", { parentRunId: parent.runId, delegationTarget: { ...local, providerRevision: "stale" } }))
    .rejects.toMatchObject({ code: "conflict" });
  const child = await f.run("local-project-child", { parentRunId: parent.runId, delegationTarget: local });
  const input = await f.claim(child.runId);
  expect(input.cwd).toBe(path);
  await rename(path, join(root, "moved"));
  await symlink(f.ports.dataDir, path);
  await expect(startLocalProvider(f.ports, f.workspaceId, input)).rejects.toMatchObject({ code: "forbidden" });
  expect(f.requests.some(request => request.args.operationId === child.runId)).toBe(false);
  const remote = await f.run("remote-project-child", { parentRunId: parent.runId, providerId: "remote-project",
    delegationTarget: { root: "/project", path: "/project/src", locality: "remote", providerRevision: await revision("remote-project") },
    providerOptions: { model: "remote/model", chronaRestrictedRoot: "/forged" } });
  const remoteHandle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(remote.runId));
  expect(f.requests.find(request => request.name === "start" && request.args.operationId === remote.runId)?.args).toMatchObject({
    resources: "minimal", providerOptions: { chronaRestrictedParentRunId: parent.runId, chronaRestrictedRoot: "/project",
      remoteCwd: "/project/src", model: "remote/model" },
  });
  await remoteHandle.abort();
  await parentHandle.abort();
  await Promise.all([remoteHandle.done, parentHandle.done]);
}, 10_000);

test("bound Provider receives a hook contribution without changing the Run or write text", async () => {
  const f = await fixture(undefined, declaration, false, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const context = await f.installCaller("context-fixture", "context");
  f.setHookScope(() => ({ contextModuleId: context.moduleId, epoch: "test", scopeRevision: 1 }));
  const prompt = " /native  two words \n";
  const { runId } = await f.run("hook-run", { prompt, turnSource: { conversationId: "c", messageId: "hook-run", admission: "allowed" } });
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  const start = f.requests.find(request => request.name === "start")!.args;
  expect(start.prompt).toBe(prompt);
  expect(start.providerOptions).toEqual({});
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.backendCaller };
  const response = await callSync(f.ports, origin, "runtime-callback.before-agent-start", { callbackId: start.callbacks });
  expect(response.output).toEqual([{ reference: "Approved fixture reference" }]);
  expect(f.requests.find(request => request.name === "before-agent-start")?.args).toMatchObject({ text: prompt, runId });
  const supplement = "  extra words  \n";
  liveRuns.set(runId, handle);
  try { await f.invoke("write", { runId, input: { kind: "message", text: supplement } }, "hook-write"); }
  finally { liveRuns.delete(runId); }
  expect(f.requests.find(request => request.name === "inject")?.args.message).toBe(supplement);
  await f.db.run.update({ where: { id: runId }, data: { cancelRequestedAt: new Date() } });
  await expect(callSync(f.ports, origin, "runtime-callback.before-agent-start", { callbackId: start.callbacks })).rejects.toMatchObject({ code: "forbidden" });
});

test("a slow hook returns no contribution and keeps the original Run usable", async () => {
  const blocked = Promise.withResolvers<void>();
  const f = await fixture(name => name === "before-agent-start" ? blocked.promise : Promise.resolve(), declaration, false, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const context = await f.installCaller("context-fixture", "context");
  f.setHookScope(() => ({ contextModuleId: context.moduleId, epoch: "test", scopeRevision: 1 }));
  const prompt = "  original prompt  \n";
  const { runId } = await f.run("slow-hook", { prompt, turnSource: { conversationId: "c", messageId: "slow-hook", admission: "fixture-admission" } });
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  const start = f.requests.find(request => request.name === "start")!.args;
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.backendCaller };
  try {
    expect(await callSync(f.ports, origin, "runtime-callback.before-agent-start", { callbackId: start.callbacks })).toMatchObject({ output: [] });
    expect(f.requests.some(request => request.name === "before-agent-start")).toBe(true);
    expect(start.prompt).toBe(prompt);
  } finally { blocked.resolve(); }
  await f.invoke("stop", { runId }, "stop-after-slow-hook");
  await handle.done;
}, 10000);

const channelSystem = { system: "Channel guidance" };
const contextReference = { reference: "Conversation reference" };

async function hookRun(onControl?: (name: string) => Promise<void>) {
  const f = await fixture(onControl, declaration, false, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const context = await f.installCaller("context-fixture", "context");
  const channel = await f.installCaller("channel-fixture", "channel");
  const prompt = "  original prompt  \n";
  const scope: Scope = { contextModuleId: context.moduleId, channelModuleId: channel.moduleId, epoch: "test", scopeRevision: 1 };
  f.setHookScope(() => scope);
  f.setHookReply(async isContext => isContext ? contextReference : channelSystem);
  function count(name: string) { return f.requests.filter(request => request.name === name).length; }
  async function launch(source?: { channelModuleId?: string; messageId?: string }) {
    const turnSource = source && { conversationId: "c", messageId: "turn", admission: "consent-fixture", ...source };
    const { runId } = await f.run("turn", { prompt, ...(turnSource ? { turnSource } : {}) });
    const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
    const start = f.requests.find(request => request.name === "start")!.args;
    const args = { callbackId: start.callbacks };
    const origin = { ...kernelOrigin(f.workspaceId), caller: f.backendCaller };
    const readHook = async () => (await callSync(f.ports, origin, "runtime-callback.before-agent-start", args)).output;
    async function finish() {
      await callSync(f.ports, origin, "runtime-callback.event", { ...args, event: { kind: "settled", operationId: runId,
        outcome: { outcome: "finished", sessionId: null, error: null, stopEvidence: "provider_idle" } } });
      await handle.done;
    }
    return { runId, start, readHook, finish };
  }
  return { ...f, scope, context, channel, prompt, count, launch };
}

test("concurrent Provider callback reads share one collection and isolate channel inputs", async () => {
  const f = await hookRun();
  const channelEntered = latch(), contextEntered = latch(), release = latch();
  f.setHookReply(async isContext => {
    (isContext ? contextEntered : channelEntered).resolve();
    await release.promise;
    return isContext ? { ...contextReference, system: "Ignored context system" } : { ...channelSystem, reference: "Ignored channel reference" };
  });
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  const replies = Promise.all([run.readHook(), run.readHook()]);
  try {
    await Promise.race([Promise.all([channelEntered.promise, contextEntered.promise]), replies]);
  } finally { release.resolve(); }
  try {
    const expected = [channelSystem, contextReference];
    expect(await replies).toEqual([expected, expected]);
    expect(await run.readHook()).toEqual(expected);
    expect(run.start).toMatchObject({ prompt: f.prompt, providerOptions: {} });
    const delivered = f.requests.filter(request => request.name === "before-agent-start").map(({ moduleId, args }) => ({ moduleId, args }));
    const common = { runId: run.runId, sourceModuleId: f.caller.moduleId, channelModuleId: f.channel.moduleId, conversationId: "c", messageId: "turn" };
    expect(delivered).toHaveLength(2);
    expect(delivered).toContainEqual({ moduleId: f.channel.moduleId, args: common });
    expect(delivered).toContainEqual({ moduleId: f.context.moduleId, args: { ...common, text: f.prompt, epoch: "test", scopeRevision: 1 } });
    expect(f.requests.filter(request => request.name === "agent-hook-scope").map(request => request.args)).toEqual(Array(2).fill({
      channelModuleId: f.channel.moduleId, conversationId: "c", messageId: "turn", admission: "consent-fixture",
    }));
    expect(f.count("start")).toBe(1);
  } finally { await run.finish(); }
});

test.each(["missing source", "empty scope", "mismatched channel", "undeclared channel", "undeclared context", "empty reply"] as const)("Hook collection tolerates %s", async condition => {
  const f = await hookRun();
  if (condition === "empty scope") f.setHookScope(() => ({}));
  const selected = condition === "undeclared channel" ? await f.installCaller("undeclared-channel", "channel", []) : f.channel;
  if (condition === "undeclared channel") f.scope.channelModuleId = selected.moduleId;
  if (condition === "undeclared context") f.scope.contextModuleId = (await f.installCaller("undeclared-context", "context")).moduleId;
  if (condition === "empty reply") f.setHookReply(async () => ({}));
  const run = await f.launch(condition === "missing source" ? undefined : {
    channelModuleId: condition === "mismatched channel" ? f.context.moduleId : selected.moduleId,
  });
  try {
    const contextOnly = condition === "mismatched channel" || condition === "undeclared channel";
    const channelOnly = condition === "undeclared context";
    expect(await run.readHook()).toEqual(contextOnly ? [contextReference] : channelOnly ? [channelSystem] : []);
    expect(f.count("agent-hook-scope")).toBe(condition === "missing source" ? 0 : contextOnly ? 2 : 1);
    const delivered = f.requests.filter(request => request.name === "before-agent-start").map(request => request.moduleId);
    expect(delivered.sort()).toEqual((contextOnly ? [f.context.moduleId] : channelOnly ? [f.channel.moduleId]
      : condition === "empty reply" ? [f.context.moduleId, f.channel.moduleId] : []).sort());
  } finally { await run.finish(); }
});

test.each(["scopeRevision", "epoch", "contextModuleId", "channelModuleId"] as const)("Hook collection drops only the contribution revoked by %s", async field => {
  const f = await hookRun();
  const entered = latch(), release = latch();
  const replacement = await f.installCaller("replacement-scope", field === "channelModuleId" ? "channel" : "context");
  f.setHookReply(async isContext => {
    if (!isContext) return channelSystem;
    entered.resolve();
    await release.promise;
    return contextReference;
  });
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  const response = run.readHook();
  try {
    await Promise.race([entered.promise, response]);
    if (field === "scopeRevision") f.scope.scopeRevision = 2;
    else if (field === "epoch") f.scope.epoch = "new epoch";
    else f.scope[field] = replacement.moduleId;
  } finally { release.resolve(); }
  try {
    expect(await response).toEqual(field === "channelModuleId" ? [contextReference] : [channelSystem]);
    expect(f.requests.filter(request => request.name === "before-agent-start").map(request => request.moduleId).sort())
      .toEqual([f.channel.moduleId, f.context.moduleId].sort());
    expect(f.count("agent-hook-scope")).toBe(2);
  } finally { await run.finish(); }
});

test.each(["scope failed", "scope reread failed", "invalid reply", "lost reply", "deadline"] as const)("Hook collection handles %s without retrying delivery", async fault => {
  const f = await hookRun();
  const release = latch(), collectionEnded = latch();
  if (fault.startsWith("scope")) f.setHookScope(() => {
    if (fault === "scope failed" || f.count("agent-hook-scope") === 2) throw new CallError("unavailable", "fixture scope failed");
    return f.scope;
  });
  f.setHookReply(async isContext => {
    if (!isContext) return channelSystem;
    if (fault === "invalid reply") return { reference: null };
    if (fault === "lost reply") throw new CallError("unknown", "fixture reply lost after delivery");
    if (fault === "deadline") await release.promise;
    return contextReference;
  });
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  if (fault === "deadline") {
    // Keep the per-delivery deadline from racing the collection's real timeout.
    const now = f.ports.now();
    f.ports.now = () => now;
  }
  const originalError = console.error;
  const log = spyOn(console, "error").mockImplementation(line => {
    originalError(line);
    if (typeof line === "string" && line.includes(run.runId) && line.includes('"event":"hook_scope_unavailable"')) collectionEnded.resolve();
  });
  try {
    const expected = fault === "invalid reply" || fault === "lost reply" ? [channelSystem] : [];
    expect(await run.readHook()).toEqual(expected);
    if (fault === "deadline") { release.resolve(); await collectionEnded.promise; }
    expect(await run.readHook()).toEqual(expected);
    expect(f.count("before-agent-start")).toBe(fault === "scope failed" ? 0 : 2);
    expect(f.count("start")).toBe(1);
    const diagnostic = fault === "deadline" ? { event: "hook_deadline", reason: DOMException.TIMEOUT_ERR }
      : fault.startsWith("scope") ? { event: "hook_scope_unavailable", reason: "unavailable" }
      : { event: "hook_unavailable", moduleId: f.context.moduleId, reason: fault === "lost reply" ? "unknown" : "ZodError" };
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({ runId: run.runId, ...diagnostic }));
  } finally { log.mockRestore(); release.resolve(); await run.finish(); }
}, 10000);

test("cancellation during collection withholds the in-flight and subsequent Hook replies", async () => {
  const abortEntered = latch(), allowAbort = latch();
  const f = await hookRun(async name => {
    if (name === "abort") { abortEntered.resolve(); await allowAbort.promise; }
  });
  const channelEntered = latch(), contextEntered = latch(), release = latch();
  f.setHookReply(async isContext => {
    if (!isContext) { channelEntered.resolve(); return channelSystem; }
    contextEntered.resolve();
    await release.promise;
    return contextReference;
  });
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  let stopping: ReturnType<typeof f.invoke> | undefined;
  const response = run.readHook().then(output => ({ output }), error => ({ error }));
  try {
    await Promise.race([Promise.all([channelEntered.promise, contextEntered.promise]), response]);
    stopping = f.invoke("stop", { runId: run.runId }, "stop-during-hook");
    await Promise.race([abortEntered.promise, response, stopping]);
    release.resolve();
    expect(await response).toMatchObject({ error: { code: "forbidden" } });
    await expect(run.readHook()).rejects.toMatchObject({ code: "forbidden" });
    expect(f.count("before-agent-start")).toBe(2);
    expect(f.count("agent-hook-scope")).toBe(1);
    expect(f.count("abort")).toBe(1);
  } finally {
    release.resolve();
    allowAbort.resolve();
    try { if (stopping) expect(await stopping).toMatchObject({ active: false, stopConfirmed: true }); }
    finally { await run.finish(); }
  }
}, 10000);

async function replaceHookVersion(f: Awaited<ReturnType<typeof hookRun>>, moduleId: string, hash: string) {
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId, hash } } });
  await installTestModuleVersion(f.ports, { id: moduleId, activeHash: hash }, moduleManifestSchema.parse(version.manifest), "replacement");
}

test("[KERNEL-065] source version replacement prevents an in-flight Hook callback from using the old scope", async () => {
  const f = await hookRun();
  const entered = latch(), release = latch();
  f.setHookReply(async () => { entered.resolve(); await release.promise; return contextReference; });
  const run = await f.launch({});
  const log = spyOn(console, "error");
  const response = run.readHook();
  try {
    try {
      await Promise.race([entered.promise, response]);
      await replaceHookVersion(f, f.caller.moduleId, f.caller.hash);
    } finally { release.resolve(); }
    await expect(response).rejects.toMatchObject({ code: "forbidden" });
    await expect(run.readHook()).rejects.toMatchObject({ code: "forbidden" });
    expect(f.count("before-agent-start")).toBe(1);
    expect(f.count("agent-hook-scope")).toBe(1);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(expect.objectContaining({
      runId: run.runId, event: "hook_scope_unavailable", reason: "conflict",
    }));
  } finally { log.mockRestore(); await run.finish(); }
});

test("[KERNEL-065] cached contributions exclude replaced members on the next read", async () => {
  const f = await hookRun();
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  try {
    expect(await run.readHook()).toEqual([channelSystem, contextReference]);
    await replaceHookVersion(f, f.channel.moduleId, f.channel.hash);
    expect(await run.readHook()).toEqual([contextReference]);
    expect(f.count("before-agent-start")).toBe(2);
  } finally { await run.finish(); }
});

async function expectOldContributionDiscarded(side: "context" | "channel") {
  const f = await hookRun();
  const entered = latch(), release = latch();
  const replaced = f[side];
  f.setHookReply(async isContext => {
    if (isContext === (side === "context")) {
      entered.resolve();
      await release.promise;
    }
    return isContext ? contextReference : channelSystem;
  });
  const run = await f.launch({ channelModuleId: f.channel.moduleId });
  const response = run.readHook();
  try {
    await Promise.race([entered.promise, response]);
    await replaceHookVersion(f, replaced.moduleId, replaced.hash);
  } finally { release.resolve(); }
  try {
    expect(await response).toEqual(side === "context" ? [channelSystem] : [contextReference]);
    expect(f.count("before-agent-start")).toBe(2);
  } finally { await run.finish(); }
}

test("[KERNEL-065] a replaced Context contributor cannot return a contribution from its old active version", () => expectOldContributionDiscarded("context"));
test("[KERNEL-065] a replaced channel contributor cannot return a contribution from its old active version", () => expectOldContributionDiscarded("channel"));

test("Agent Context projects queued, running and cancelled states and accepts continuation after stop", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  await expect(f.run("admit", { turnSource: { conversationId: "c", messageId: "wrong" } })).rejects.toMatchObject({ code: "invalid" });
  const { runId, contextId } = await f.run("admit");
  expect(await f.invoke("read", { runId })).toMatchObject({ run: { runId, contextId, status: "queued", active: true }, ended: false });
  await expect(f.run("next", { contextId })).rejects.toMatchObject({ code: "conflict" });
  await f.claim(runId);
  expect(await f.invoke("read", { runId })).toMatchObject({ run: { runId, contextId, status: "running", active: true }, ended: false });
  const next = await f.run("independent");
  expect(await f.invoke("stop", { runId: next.runId }, "stop-queued")).toMatchObject({ contextId: next.contextId, status: "cancelled", active: false, stopConfirmed: true });
  expect(await f.invoke("read", { runId: next.runId })).toMatchObject({ ended: true });
  expect(await f.run("continue", { contextId: next.contextId })).toMatchObject({ contextId: next.contextId, status: "queued", active: true });
  expect(f.requests.filter(request => ["start", "abort"].includes(request.name))).toEqual([]);
});

test("kernel boots without a provider and reports explicit unavailability", async () => {
  const f = await fixture();
  expect(await registeredProviderHealth(f.ports)).toMatchObject({ available: false });
  await expect(f.run("unconfigured")).rejects.toMatchObject({ code: "unavailable" });
  expect(await f.db.run.count()).toBe(0);
});

test.each([false, true])("Run tool exposure uses the bound Provider contract (fields declared: %s)", async toolExposure => {
  const f = await fixture(undefined, declaration, toolExposure);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const target = { moduleId: f.caller.moduleId, tool: "echo" };
  if (!toolExposure) {
    await expect(f.run("unsupported-direct", { tools: [{ ...target, direct: true }] })).rejects.toMatchObject({ code: "unsupported" });
    expect(await f.db.run.count()).toBe(0);
  }
  const { runId } = await f.run("select-echo", { tools: [toolExposure ? { ...target, direct: true } : target] });
  await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  const start = f.requests.find(request => request.name === "start")!;
  expect(start.args.tools).toEqual([{ name: "m_entry_app_echo", description: expect.any(String),
    parameters: expect.any(Object), reference: expect.any(String), ...(toolExposure ? {
      direct: true, namespace: { name: "module_entry_app", description: expect.any(String) },
    } : {}) }]);
  await f.invoke("stop", { runId }, "stop-echo");
}, 10000);

test("inspection negotiates the declared scope and version and uses the owned Run binding", async () => {
  const registration: AgentProviderRegistration = { ...declaration, endpoints: { ...declaration.endpoints, inspect: "inspect" },
    inspections: [{ query: "models", scope: "provider", version: 1 }, { query: "context", scope: "run", version: 1 }] };
  const f = await fixture(undefined, registration);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const models = { providerId: declaration.id, query: "models", version: 1 };
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  await expect(callSync(f.ports, origin, "agent.inspect", models)).rejects.toMatchObject({ code: "unavailable" });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, registration);
  expect(await f.invoke("providers", {})).toMatchObject({ items: [{ inspections: registration.inspections }] });
  expect((await callSync(f.ports, origin, "agent.inspect", models)).output).toEqual({ query: "models", version: 1, data: { operationId: null, apiKey: "[redacted]" } });
  await expect(callSync(f.ports, origin, "agent.inspect", { ...models, version: 2 })).rejects.toMatchObject({ code: "unavailable" });
  await expect(callSync(f.ports, origin, "agent.inspect", { ...models, query: "context" })).rejects.toMatchObject({ code: "unavailable" });
  const { runId } = await f.run("inspect-run");
  const context = { runId, query: "context", version: 1 };
  await expect(callSync(f.ports, origin, "agent.inspect", context)).rejects.toMatchObject({ code: "unavailable" });
  const input = await f.claim(runId);
  await startLocalProvider(f.ports, f.workspaceId, input);
  const intruder = await f.installCaller("other-app");
  await expect(callSync(f.ports, { ...origin, caller: intruder }, "agent.inspect", context)).rejects.toMatchObject({ code: "not_found" });
  expect((await callSync(f.ports, origin, "agent.inspect", context)).output).toEqual({ query: "context", version: 1, data: { operationId: runId, apiKey: "[redacted]" } });
  expect(f.requests.filter(row => row.name === "inspect")).toHaveLength(2);
  await f.invoke("stop", { runId }, "stop-inspection");
}, 10000);

test("[KERNEL-033] [KERNEL-055] a new application version reads history and recovers the original Run after continuation", async () => {
  const f = await fixture(undefined, declaration, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  await seedTestGeneration(f.ports, f.workspaceId, [f.caller.module, f.backendCaller.module]);
  const key = "old-command";
  const original = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  const { runId, contextId } = (await callSync(f.ports, original, "agent.run", { prompt: "private" }, { key })).output as { runId: string; contextId: string };
  expect((await callSync(f.ports, original, "agent.recover", { requestKey: key })).output).toEqual({ state: "current", runId, contextId });
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  const effect = await f.db.moduleInvocation.create({ data: {
    workspaceId: f.workspaceId, caller: `module:${f.caller.moduleId}`, runId,
    target: "fixture", tool: "action", key: "original-effect", args: {}, mode: "sync", status: "running",
  } });
  const oldVersion = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } } });
  const module = await f.db.module.findUniqueOrThrow({ where: { id: f.caller.moduleId } });
  const hash = await storeTestModuleMaterial(join(f.ports.dataDir, "platform"), oldVersion.manifest as Record<string, unknown>, "successor");
  await f.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest: moduleManifestSchema.parse(oldVersion.manifest), source: "user",
    status: "approved", intent: {}, report: {} } });
  await fenceAgentModule(f.ports, f.workspaceId, module.id);
  const context = moduleContext(f.ports, f.workspaceId);
  await ensureVersionMaterial(context, await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: module.id, hash } } }));
  const activate = () => f.db.$transaction(tx => activateIn(context, tx, { moduleId: module.id, hash: hash, reason: "activate" }));
  await expect(activate()).rejects.toMatchObject({ code: "conflict" });
  const outcome = { outcome: "finished", sessionId: null, error: null } as const;
  await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: f.backendCaller }, "runtime-callback.event", {
    callbackId: String(f.requests.find(row => row.name === "start")!.args.callbacks), event: { kind: "settled", operationId: runId, outcome },
  });
  await handle.done;
  await finishRunFromProviderStatus(f.ports, f.workspaceId, runId, { operationId: runId, outcome, failure: false });
  await activate();
  const current = { ...original, caller: { ...f.caller, hash } };
  const ids = { runId, contextId }, receipt = { sourceHash: f.caller.hash, requestKey: key };

  expect((await callSync(f.ports, current, "agent.read", { runId, view: "events" })).output).toMatchObject({ ended: true, run: ids });
  const text = { id: "saved", kind: "text" as const, at: "", text: "saved history" };
  f.setTranscript([text]);
  expect((await callSync(f.ports, current, "agent.read", { runId })).output).toMatchObject({ ended: true, transcript: [text] });
  expect((await callSync(f.ports, current, "agent.read", { runId, transcriptPage: { cursor: `${runId}:first` } })).output)
    .toMatchObject({ transcriptPage: { items: [text], nextCursor: null } });
  await expect(callSync(f.ports, current, "agent.read", { runId, view: "native" })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, current, "agent.stop", { runId }, { key: "cross-version-stop" })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, original, "agent.recover", ids)).rejects.toMatchObject({ code: "forbidden" });
  const other = { ...current, caller: await f.installCaller("other-app") };
  await expect(callSync(f.ports, other, "agent.recover", ids)).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, current, "agent.recover", { ...ids, contextId: "unrelated" })).rejects.toMatchObject({ code: "not_found" });
  await expect(callSync(f.ports, current, "agent.recover", ids, { key: "recovery-read" })).rejects.toMatchObject({ code: "invalid" });
  expect(await f.db.moduleInvocation.count({ where: { target: "agent", tool: "recover" } })).toBe(0);
  expect((await callSync(f.ports, current, "agent.recover", receipt)).output).toEqual({ state: "stopped", ...ids, effectsPending: true });
  expect((await callSync(f.ports, current, "agent.recover", { requestKey: key })).output).toEqual({ state: "stopped", ...ids, effectsPending: true });
  await f.db.moduleInvocation.update({ where: { id: effect.id }, data: { status: "succeeded", reply: true } });
  const next = (await callSync(f.ports, current, "agent.run", { prompt: "continue", contextId }, { key: "next-command" })).output as { runId: string };
  expect((await callSync(f.ports, current, "agent.recover", { requestKey: "next-command" })).output).toEqual({ state: "current", runId: next.runId, contextId });
  await expect(callSync(f.ports, current, "agent.recover", { ...receipt, sourceHash: hash })).rejects.toMatchObject({ code: "not_found" });
  expect((await callSync(f.ports, current, "agent.recover", receipt)).output).toEqual({ state: "stopped", ...ids, effectsPending: true });
  await f.db.moduleInvocation.update({ where: { id: effect.id }, data: { repliedAt: f.ports.now() } });
  for (const query of [ids, receipt, { requestKey: key }]) {
    expect((await callSync(f.ports, current, "agent.recover", query)).output).toEqual({ state: "stopped", ...ids, effectsPending: false });
  }
  expect((await callSync(f.ports, current, "agent.recover", { requestKey: "never-admitted" })).output).toEqual({ state: "unadmitted" });
  expect(await f.db.run.count()).toBe(2);
  expect(f.requests.filter(row => row.name === "start")).toHaveLength(1);
}, 10000);

test("transcript pages use the owned session, separate cursors and bounded records", async () => {
  const f = await fixture(undefined, declaration, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId, contextId } = await f.run("history");
  const request = { runId, transcriptPage: { limit: 10 } };
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  const first = agentReadOutput.parse((await callSync(f.ports, origin, "agent.read", request)).output);
  if (!("transcriptPage" in first) || first.transcriptPage.nextCursor === null) throw new Error("Expected a transcript continuation");
  expect(first.transcriptPage).toMatchObject({ items: [], gaps: ["record_too_large"] });
  expect(f.requests.at(-1)).toMatchObject({ name: "transcript", args: { page: true, limit: 10,
    sessionDir: join(f.ports.dataDir, "sessions", contextId, ".chrona", "sessions") } });
  const last = { id: "history", at: "", kind: "tool" as const, tool: "inspect", args: '{"apiKey":"private"}' };
  const deep = { ...last, id: "deep", args: '{"nested":'.repeat(70) + '0' + '}'.repeat(70) };
  f.setTranscript([deep, last]);
  const cursor = first.transcriptPage.nextCursor;
  await f.db.module.update({ where: { id: f.backendCaller.moduleId }, data: { status: "paused" } });
  await expect(callSync(f.ports, origin, "agent.read", { runId, transcriptPage: { cursor } })).rejects.toMatchObject({ code: "forbidden" });
  expect(f.requests.filter(request => request.name === "transcript")).toHaveLength(1);
  await f.db.module.update({ where: { id: f.backendCaller.moduleId }, data: { status: "active" } });
  const result = await f.invoke("read", { runId, transcriptPage: { cursor } });
  expect(result).toEqual({ transcriptPage: { items: [{ ...deep, args: "[unavailable]" }, { ...last, args: '{"apiKey":"[redacted]"}' }],
    nextCursor: null, gaps: ["unreadable_tool_arguments"] } });
  const other = await f.run("another-history");
  await expect(f.invoke("read", { runId: other.runId, transcriptPage: { cursor } })).rejects.toMatchObject({ code: "invalid" });
  f.setTranscriptPage(() => { throw new CallError("cursor_expired", "Transcript cursor expired"); });
  await expect(callSync(f.ports, origin, "agent.read", { runId, transcriptPage: { cursor } }))
    .rejects.toMatchObject({ code: "conflict", reason: "cursor_expired" });
  const caller = await f.installCaller("another-owner");
  await expect(callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller }, "agent.read", request)).rejects.toMatchObject({ code: "not_found" });
});

test("agent.read transcript cursors traverse every retained record once and reject invalid cursors before delivery", async () => {
  const f = await fixture(undefined, declaration, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId, contextId } = await f.run("paginated-history");
  const foreign = await f.run("foreign-history");
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  async function readPage(limit: number, cursor?: string) {
    const response = await callSync(f.ports, origin, "agent.read", { runId, transcriptPage: { limit, ...(cursor === undefined ? {} : { cursor }) } });
    const output = agentReadOutput.parse(response.output);
    if (!("transcriptPage" in output)) throw new Error("Expected a transcript page");
    return output.transcriptPage;
  }
  const at = "2026-11-17T12:00:00.000Z";
  const entry = fc.record({ text: fc.string({ maxLength: 32 }), partial: fc.boolean() });
  await fc.assert(fc.asyncProperty(fc.array(entry, { maxLength: 16 }), fc.integer({ min: 1, max: 5 }), async (entries, limit) => {
    const records = entries.map(({ text, partial }, index) => ({ id: `entry-${index}`, at, kind: "text" as const, text, ...(partial ? { partial: true as const } : {}) }));
    const observed: ProviderTranscriptItem[] = [];
    const received: unknown[] = [];
    const opaqueCursor = (offset: number) => `offset:${offset}:历史`;
    f.setTranscriptPage(args => {
      received.push(args);
      const offset = args.cursor === undefined ? 0 : records.findIndex((_, index) => opaqueCursor(index) === args.cursor);
      if (offset < 0) throw new Error("Provider received an unknown cursor");
      const end = offset + Number(args.limit);
      return { items: records.slice(offset, end), nextCursor: end < records.length ? opaqueCursor(end) : null, gaps: [] };
    });
    let cursor: string | undefined;
    const pageCount = Math.max(1, Math.ceil(records.length / limit));
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
      const page = await readPage(limit, cursor);
      expect(await readPage(limit, cursor)).toEqual(page);
      const providerCursor = pageIndex === 0 ? undefined : opaqueCursor(pageIndex * limit);
      const providerArgs = { sessionDir: join(f.ports.dataDir, "sessions", contextId, ".chrona", "sessions"), page: true, limit,
        ...(providerCursor === undefined ? {} : { cursor: providerCursor }) };
      expect(received.slice(-2)).toEqual([providerArgs, providerArgs]);
      if (pageIndex + 1 === pageCount) expect(page.nextCursor).toBeNull();
      else expect(typeof page.nextCursor).toBe("string");
      observed.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    }
    expect(received).toHaveLength(pageCount * 2);
    expect(observed).toEqual(records.filter(record => !record.partial));
  }), { numRuns: 24, examples: [[[], 100], [[{ text: "partial", partial: true }, { text: "", partial: false }], 1]] });

  f.setTranscriptPage(() => ({ items: [], nextCursor: "foreign:历史", gaps: [] }));
  const foreignPage = agentReadOutput.parse((await callSync(f.ports, origin, "agent.read", { runId: foreign.runId, transcriptPage: {} })).output);
  if (!("transcriptPage" in foreignPage) || foreignPage.transcriptPage.nextCursor === null) throw new Error("Expected a foreign transcript continuation");
  const requests = f.requests.length;
  for (const cursor of ["", "x".repeat(17_001), foreignPage.transcriptPage.nextCursor]) {
    await expect(readPage(1, cursor)).rejects.toMatchObject({ code: "invalid" });
  }
  for (const limit of [0, 1.5, 101]) await expect(readPage(limit)).rejects.toMatchObject({ code: "invalid" });
  expect(f.requests).toHaveLength(requests);
});

// A valid 17,000-character Provider cursor currently fails public output validation after the Run prefix is added.
test("agent.read returns a reusable cursor at the Provider page cursor limit", async () => {
  const f = await fixture(undefined, declaration, false, true);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId } = await f.run("maximum-transcript-cursor");
  const cursor = "x".repeat(17_000);
  f.setTranscriptPage(args => ({ items: [], nextCursor: args.cursor === cursor ? null : cursor, gaps: [] }));
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  const first = agentReadOutput.parse((await callSync(f.ports, origin, "agent.read", { runId, transcriptPage: {} })).output);
  if (!("transcriptPage" in first)) throw new Error("Expected a transcript page");
  expect(first.transcriptPage.nextCursor).not.toBeNull();
  const next = await callSync(f.ports, origin, "agent.read", { runId, transcriptPage: { cursor: first.transcriptPage.nextCursor } });
  expect(next.output).toEqual({ transcriptPage: { items: [], nextCursor: null, gaps: [] } });
});

test("legacy transcript endpoints do not receive unsupported page fields", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId } = await f.run("legacy-history");
  await expect(f.invoke("read", { runId, transcriptPage: {} })).rejects.toMatchObject({ code: "unavailable", reason: "unsupported" });
  expect(f.requests.some(request => request.name === "transcript")).toBe(false);
});

test("normalized reads retain development transcripts larger than a native reply bound", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("large-transcript");
  const text = "开发记录".repeat(18_000);
  f.setTranscript([{ at: new Date().toISOString(), kind: "result", tool: "read", text, error: false }]);
  const output = await f.invoke("read", { runId: admitted.runId }) as { run: { runId: string; status: string }; transcript: ProviderTranscriptItem[] };
  expect(Buffer.byteLength(JSON.stringify(output.transcript))).toBeGreaterThan(65_536);
  expect(output.transcript).toHaveLength(1);
  expect(output.transcript[0]).toMatchObject({ kind: "result", text });
  expect(output.run).toMatchObject({ runId: admitted.runId, status: "queued" });
  await f.invoke("stop", { runId: admitted.runId }, "stop-large-transcript");
});

test("normalized live text is visible only to the active Run it belongs to", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, capabilities: { ...declaration.capabilities, liveTranscript: true } });
  const { runId } = await f.run("live-transcript");
  const live = { id: runId, at: new Date().toISOString(), kind: "text" as const, text: "in progress", partial: true as const };
  const call = { at: live.at, kind: "tool" as const, tool: "read", args: "{}", callId: "call-a" };
  f.setTranscript([call, { ...live, id: "another-run" }, live]);
  expect(await f.invoke("read", { runId, live: true })).toMatchObject({ ended: false, transcript: [call, live] });
  expect(f.requests.find(row => row.name === "transcript")?.args).toMatchObject({ runId });
  expect(await f.invoke("read", { runId })).toMatchObject({ ended: false, transcript: [call] });
  await f.invoke("stop", { runId }, "stop-live-transcript");
  expect(await f.invoke("read", { runId, live: true })).toMatchObject({ ended: true, transcript: [call] });
});

test("a terminal Run keeps transcript delivery pending until its Provider becomes available", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("reply-after-stop");
  await f.invoke("stop", { runId: admitted.runId }, "stop-before-reply");
  await f.db.module.update({ where: { id: f.backendCaller.moduleId }, data: { status: "paused" } });
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ ended: true, transcriptState: { status: "pending" } });
  await f.db.module.update({ where: { id: f.backendCaller.moduleId }, data: { status: "active" } });
  const record = { id: "record-1", at: new Date().toISOString(), kind: "text" as const, text: "retained reply" };
  f.setTranscript([record]);
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({
    ended: true, transcriptState: { status: "available" }, transcript: [record],
  });
  const intruder = await f.installCaller("reply-intruder");
  await expect(agent.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: intruder }, "read", { runId: admitted.runId }))
    .rejects.toMatchObject({ code: "not_found" });
});

test("[KERNEL-245] an approved Provider outside the current generation cannot register", async () => {
  const f = await fixture();
  await f.db.workspace.update({ where: { id: f.workspaceId }, data: { publicationId: null } });
  await expect(registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration)).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.agentProvider.count()).toBe(0);
});

test("[INV-001] a declared credential is delivered separately from the Provider prompt and masked in diagnostics", async () => {
  const f = await fixture();
  const name = "fixture_managed";
  const credential = "synthetic-managed-run-credential";
  const where = { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } };
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where });
  const previous = moduleManifestSchema.parse(version.manifest);
  const manifest = { ...previous, uses: [...previous.uses, "secrets.get"], secrets: [name] };
  f.caller.hash = await installTestModuleVersion(f.ports, { id: f.caller.moduleId, activeHash: f.caller.hash }, manifest);
  const origin = kernelOrigin(f.workspaceId);
  await callSync(f.ports, { ...origin, caller: { kind: "owner", via: null } }, "secrets.set", { name, value: { apiKey: credential } });
  expect((await callSync(f.ports, { ...origin, caller: f.caller }, "secrets.get", { name })).output).toEqual({ value: { apiKey: credential } });
  await expect(callSync(f.ports, { ...origin, caller: f.backendCaller }, "secrets.get", { name })).rejects.toMatchObject({ code: "forbidden" });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const prompt = "Show the ordinary synthetic report";
  const { runId } = await f.run("credential-isolation", { prompt });
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  liveRuns.set(runId, handle);
  try { await f.invoke("stop", { runId }, "credential-isolation-stop"); }
  finally { liveRuns.delete(runId); }
  const start = f.requests.find(request => request.name === "start")!.args;
  expect(start).toMatchObject({ prompt, systemPrompt: "system" });
  expect(JSON.stringify(start)).not.toContain(credential);
  const record = { id: "retained", at: new Date().toISOString(), kind: "text" as const, text: "Ordinary report retained" };
  const failure = `Provider unavailable: apiKey=${credential}`;
  f.setTranscript([record]);
  await f.db.run.update({ where: { id: runId }, data: { error: failure } });
  const visible = await f.invoke("read", { runId });
  expect(visible).toMatchObject({ ended: true, run: { error: "Provider unavailable: credential=[Redacted]" },
    transcriptState: { status: "available" }, transcript: [record] });
  expect(JSON.stringify(visible)).not.toContain(credential);
  expect(redactSensitiveValue({ error: { message: failure, code: "offline", apiKey: credential }, text: record.text })).toEqual({
    error: { message: "Provider unavailable: credential=[Redacted]", code: "offline", apiKey: "[Redacted]" }, text: record.text,
  });
});

test("[INV-001] agent.read keeps the terminal failure alongside the transcript and redacts known credentials", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId } = await f.run("terminal-failure");
  await f.invoke("stop", { runId }, "stop-before-failure-read");
  const record = { id: "kept", at: new Date().toISOString(), kind: "text" as const, text: "partial reply" };
  f.setTranscript([record]);
  process.env.CHRONA_AGENT_TEST_PASSWORD = "synthetic-run-error-marker";
  try {
    await f.db.run.update({ where: { id: runId }, data: { error: "Provider stopped: synthetic-run-error-marker" } });
    expect(await f.invoke("read", { runId })).toMatchObject({ ended: true,
      run: { error: "Provider stopped: [Redacted]" }, transcriptState: { status: "available" }, transcript: [record] });
  } finally {
    delete process.env.CHRONA_AGENT_TEST_PASSWORD;
  }
});

test("a Provider without transcript support reports unavailable separately from execution status", async () => {
  const f = await fixture();
  const { transcript: _transcript, ...endpoints } = declaration.endpoints;
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, endpoints });
  const admitted = await f.run("no-transcript");
  await f.invoke("stop", { runId: admitted.runId }, "stop-no-transcript");
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ ended: true, transcriptState: { status: "unavailable" } });
});

test("native retries through the public gateway ignore JSON object order and preserve array order", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("canonical-native"), input = await f.claim(admitted.runId);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.caller };
  const invoke = (args: Record<string, unknown>) => callSync(f.ports, origin, "agent.native", args, { key: "canonical-native-command" });
  const first = await invoke({ runId: admitted.runId, request: { type: "future_command", nested: { z: [1, 2], a: { b: 3, a: 4 } } } });
  expect(first).not.toHaveProperty("error");
  expect(await invoke({ request: { nested: { a: { a: 4, b: 3 }, z: [1, 2] }, type: "future_command" }, runId: admitted.runId })).toEqual(first);
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(1);
  await expect(invoke({ runId: admitted.runId, request: { type: "future_command", nested: { z: [2, 1], a: { b: 3, a: 4 } } } })).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(1);
  const callbackId = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: f.backendCaller }, "runtime-callback.event", { callbackId, event: { kind: "settled", operationId: admitted.runId, outcome: { outcome: "finished", sessionId: null, error: null } } });
  await handle.done;
}, 10000);

test("native forwards the existing bound operation, isolates owners, masks output, and never replays unknown effects", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("native-run"), input = await f.claim(admitted.runId);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  const request = { type: "future_backend_command", nested: { keep: [1, 2] } };
  const output = await f.invoke("native", { runId: admitted.runId, request }, "native-once");
  expect(output).toEqual({ response: { operationId: admitted.runId, request, apiKey: "[redacted]" } });
  expect(await f.invoke("native", { runId: admitted.runId, request }, "native-once")).toEqual(output);
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(1);
  const queued = await f.run("different-run");
  await expect(f.invoke("native", { runId: queued.runId, request }, "queued-native")).rejects.toMatchObject({ code: "conflict" });
  expect(f.requests.filter(row => row.name === "start")).toHaveLength(1);
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(1);
  const intruder = await f.installCaller("other-app");
  await expect(agent.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: intruder, call: { id: "cross", key: "cross" } }, "native", { runId: admitted.runId, request })).rejects.toMatchObject({ code: "not_found" });
  f.failNative();
  await expect(f.invoke("native", { runId: admitted.runId, request: { type: "uncertain" } }, "unknown-once")).rejects.toMatchObject({ code: "unknown" });
  await expect(f.invoke("native", { runId: admitted.runId, request: { type: "uncertain" } }, "unknown-once")).rejects.toMatchObject({ code: "unknown" });
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(2);
  const invocationRows = await f.db.moduleInvocation.findMany({ where: { targetModuleId: f.backendCaller.moduleId, tool: { in: ["native", "start"] } } });
  const stored = JSON.stringify(invocationRows);
  expect(stored).not.toContain("private-prompt"); expect(stored).not.toContain(input.token); expect(stored).not.toContain("future_backend_command");
  const callbackId = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: f.backendCaller }, "runtime-callback.event", { callbackId, event: { kind: "settled", operationId: admitted.runId, outcome: { outcome: "finished", sessionId: null, error: null } } });
  await handle.done;
}, 10000);

test("[KERNEL-202] committed output wakes readers and resumes beyond 300 events with bounded writes", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("stream-run"), input = await f.claim(admitted.runId);
  let writes = 0;
  const db = new Proxy(f.db, { get(target, key) {
    if (key === "$transaction") return (work: Parameters<typeof target.$transaction>[0]) => { writes++; return target.$transaction(work); };
    return Reflect.get(target, key);
  } });
  const channel = createProviderChannel({ ...f.ports, db }, { workspaceId: f.workspaceId, id: admitted.runId, sessionId: admitted.contextId, deadlineAt: input.deadline, token: input.token });
  const handle = await startLocalProvider(f.ports, f.workspaceId, { ...input, events: channel.events });
  const callbackId = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.backendCaller };
  async function read(cursor?: string | null, waitMs = 0, view = "events") {
    const page = agentReadOutput.parse(await f.invoke("read", { runId: admitted.runId, view, limit: 100, waitMs, ...(cursor ? { cursor } : {}) }));
    if (!("run" in page)) throw new Error("Expected the Run event page");
    return page;
  }
  try {
    const first = read(null, 2500);
    await Bun.sleep(20);
    const output = (sequence: number) => ({ sequence, from: sequence - 1, text: String(sequence % 10) });
    const firstEvent = { kind: "output", value: output(1) };
    await callSync(f.ports, origin, "runtime-callback.event", { callbackId, event: firstEvent });
    const live = await first;
    expect(live.ended).toBe(false);
    expect(live.items).toMatchObject([{ kind: "output", payload: { value: output(1) } }]);
    expect(live.transcript).toBeUndefined();
    const ahead = Buffer.from(JSON.stringify({ runId: admitted.runId, kind: "events", sequence: 2 })).toString("base64url");
    await expect(read(ahead)).rejects.toMatchObject({ code: "invalid" });
    await expect(read(live.nextCursor, 0, "normalized")).rejects.toMatchObject({ code: "invalid" });
    const before = writes;
    await channel.events.output!(output(1));
    for (let sequence = 2; sequence <= 350; sequence++) await channel.events.output!(output(sequence));
    await channel.events.raw!({ diagnostics: "fixture-only diagnostics" });
    await channel.close();
    const batches = writes - before;
    expect(batches).toBe(6);
    f.setTranscript([{ kind: "text", text: Array.from({ length: 350 }, (_, i) => output(i + 1).text).join(""), at: new Date().toISOString() }]);
    await callSync(f.ports, origin, "runtime-callback.event", { callbackId, event: { kind: "settled", operationId: admitted.runId, outcome: { outcome: "finished", sessionId: null, error: null } } });
    const outcome = await handle.done;
    await createRuns(f.ports, f.workspaceId).finish(admitted.runId, outcome, { stopEvidence: "provider_idle" });
    const collected = [...live.items];
    let cursor = live.nextCursor;
    do {
      const page = await read(cursor);
      expect(page.ended).toBe(true);
      expect(page.interactions).toEqual([]);
      collected.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    expect(collected.map(item => item.sequence)).toEqual(Array.from({ length: 350 }, (_, i) => i + 1));
    expect(f.requests.filter(item => item.name === "transcript")).toHaveLength(0);
    const normalized = await read(null, 0, "normalized");
    expect(normalized.items.every(item => item.kind !== "output" && item.kind !== "raw")).toBe(true);
    expect(normalized.transcript?.[0]).toMatchObject({ kind: "text", text: Array.from({ length: 350 }, (_, i) => output(i + 1).text).join("") });
    console.info(`stream fixture: 350 output events, ${batches + 1} journal write transactions, 0 transcript RPCs in the event view`);
  } finally { await channel.close(); }
}, 15000);

test("callbacks require the exact provider and operation, and raw retention exposes gaps", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("callback-run"), input = await f.claim(admitted.runId);
  const channel = createProviderChannel(f.ports, { workspaceId: f.workspaceId, id: admitted.runId, sessionId: admitted.contextId, deadlineAt: input.deadline, token: input.token });
  const handle = await startLocalProvider(f.ports, f.workspaceId, { ...input, events: channel.events });
  const callback = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  const send = (caller: typeof f.caller, event: Record<string, unknown>) => callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller }, "runtime-callback.event", { callbackId: callback, event });
  await expect(send(f.caller, { kind: "raw", value: { type: "event" } })).rejects.toMatchObject({ code: "forbidden" });
  await expect(send(f.backendCaller, { kind: "settled", operationId: "wrong", outcome: { outcome: "finished", sessionId: null, error: null } })).rejects.toMatchObject({ code: "forbidden" });
  await send(f.backendCaller, { kind: "raw", value: { type: "event", authorization: "secret", exact: [1, 2, 3] } });
  await send(f.backendCaller, { kind: "raw", value: { type: "oversize", body: "x".repeat(17000) } });
  for (let index = 0; index < 301; index++) await channel.events.raw!({ type: "more", index });
  await send(f.backendCaller, { kind: 'session', value: { type: 'compaction', id: 'one', state: 'completed', tokensBefore: 45000 } });
  await channel.close();
  const compact = await f.db.runEvent.findFirst({ where: { runId: admitted.runId, kind: 'session' } });
  expect(compact?.payload).toMatchObject({ value: { state: 'completed', tokensBefore: 45000 } });
  const rows = await f.db.runEvent.findMany({ where: { runId: admitted.runId, kind: "raw" }, orderBy: { sequence: "asc" } });
  expect(rows).toHaveLength(301);
  expect(rows.at(-1)!.payload).toMatchObject({ value: { type: "chrona_raw_gap", reason: "retention_limit", retainedEvents: 300 } });
  expect(rows.slice(0, 2).map(row => row.payload)).toMatchObject([{ value: { type: "event", authorization: "[redacted]", exact: [1, 2, 3] } }, { value: { type: "chrona_raw_gap", reason: "too_large" } }]);
  const native = await f.invoke("read", { runId: admitted.runId, view: "native", limit: 1 }) as { nextCursor: string };
  await expect(f.invoke("read", { runId: admitted.runId, view: "normalized", cursor: native.nextCursor })).rejects.toMatchObject({ code: "invalid" });
  await send(f.backendCaller, { kind: "settled", operationId: admitted.runId, outcome: { outcome: "finished", sessionId: null, error: null } });
  await handle.done;
}, 30000);

test("[KERNEL-230] a queued completion keeps its budget after the next generation changes limits", async () => {
  const f = await fixture();
  const budget = (maxOutputTokens: number) => seedTestGeneration(f.ports, f.workspaceId, [f.caller.module, f.backendCaller.module], [], {
    moduleModel: { maxCallsPerEvent: 2, maxOutputTokens, dailyCalls: 10, eventTimeoutMs: 5000 },
  });
  await budget(20);
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, configuration: { tool: "configure", revision: "completion-config-old" } });
  await expect(f.run("over-budget", { kind: "completion", providerOptions: { maxOutputTokens: 21 } })).rejects.toMatchObject({ code: "failed" });
  const admitted = await f.run("completion", { kind: "completion", providerOptions: { maxOutputTokens: 10 } });
  await budget(5);
  await expect(f.run("new-budget", { kind: "completion", providerOptions: { maxOutputTokens: 10 } })).rejects.toMatchObject({ code: "failed" });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, configuration: { tool: "configure", revision: "completion-config-new" } });
  const input = await f.claim(admitted.runId);
  expect(input.deadline!.getTime() - Date.now()).toBeLessThanOrEqual(5000);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  expect(await handle.done).toMatchObject({ outcome: "finished" });
  const args = f.requests.find(row => row.name === "complete")!.args;
  expect(args).toMatchObject({ commandKey: admitted.runId, maxOutputTokens: 10, configurationRevision: "completion-config-old" });
  expect(Number(args.timeoutMs)).toBeLessThanOrEqual(5000);
  expect(await f.db.moduleCall.findFirstOrThrow({ where: { method: "model", status: "executed" } })).toMatchObject({ inputTokens: 2, outputTokens: 3 });
  expect(await f.db.run.count()).toBe(1);
  await f.db.module.update({ where: { id: f.backendCaller.moduleId }, data: { status: "paused" } });
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ items: [{ kind: "completion", payload: { text: "bounded completion" } }] });
});


test.each(["stop", "caller-drain", "provider-drain"] as const)("unstarted completion %s settles its reservation and permits removal", async action => {
  const f = await fixture();
  await f.db.workspace.update({ where: { id: f.workspaceId }, data: { settings: { moduleModel: { maxCallsPerEvent: 2, maxOutputTokens: 20, dailyCalls: 10, eventTimeoutMs: 5000 } } } });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("unstarted-completion", { kind: "completion", providerOptions: { maxOutputTokens: 10 } });
  if (action === "stop") await f.invoke("stop", { runId: admitted.runId }, "stop-unstarted");
  else await fenceAgentModule(f.ports, f.workspaceId, action === "caller-drain" ? f.caller.moduleId : f.backendCaller.moduleId);
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ run: { status: "cancelled", active: false } });
  expect(await createRemovalApproval(moduleContext(f.ports, f.workspaceId), f.caller.moduleId, "remove drained caller")).toMatchObject({ status: "open" });
  expect(f.requests.filter(request => ["start", "complete", "abort"].includes(request.name))).toEqual([]);
});

test("stop confirms only the bound backend outcome receipt", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("stop-run"), input = await f.claim(admitted.runId);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  expect(await f.invoke("stop", { runId: admitted.runId }, "stop-once")).toMatchObject({ active: false, stopConfirmed: true });
  expect(f.requests.find(row => row.name === "abort")!.args.operationId).toBe(admitted.runId);
  await handle.done;
}, 10000);


test("a lost abort response settles the same stop receipt after confirmed terminal evidence", async () => {
  const f = await fixture(async name => {
    if (name === "abort") throw new CallError("unknown", "Abort response lost");
  });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const { runId } = await f.run("lost-stop-run");
  const handle = await startLocalProvider(f.ports, f.workspaceId, await f.claim(runId));
  await expect(f.invoke("stop", { runId }, "lost-stop")).rejects.toMatchObject({ code: "unknown" });
  await expect(f.invoke("stop", { runId }, "lost-stop")).rejects.toMatchObject({ code: "unknown" });
  const callbackId = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  const outcome = { outcome: "finished", sessionId: null, error: null } as const;
  await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: f.backendCaller }, "runtime-callback.event", {
    callbackId, event: { kind: "settled", operationId: runId, outcome },
  });
  await handle.done;
  await createRuns(f.ports, f.workspaceId).finish(runId, outcome, { stopEvidence: "provider_exited" });
  expect(await f.invoke("stop", { runId }, "lost-stop")).toMatchObject({ active: false, stopConfirmed: true });
  expect(f.requests.filter(request => request.name === "abort")).toHaveLength(1);
});

test("unconfirmed stop blocks only its own context and cannot masquerade as a stop receipt", async () => {
  const f = await fixture();
  f.unconfirmedStop();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("uncertain-stop"), input = await f.claim(admitted.runId);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  await createRuns(f.ports, f.workspaceId).finish(admitted.runId, { outcome: "unavailable", sessionId: null, error: "Lost connection" });
  expect(await f.invoke("stop", { runId: admitted.runId }, "uncertain-stop-control")).toMatchObject({ active: true, status: "unknown", stopConfirmed: false });
  await expect(f.run("blocked-context", { contextId: admitted.contextId })).rejects.toMatchObject({ code: "conflict" });
  const independent = await f.run("independent-context");
  expect(await createRuns(f.ports, f.workspaceId).claimNext("background")).toMatchObject({ runId: independent.runId });
  const callbackId = String(f.requests.find(row => row.name === "start")!.args.callbacks);
  await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller: f.backendCaller }, "runtime-callback.event", { callbackId, event: { kind: "settled", operationId: admitted.runId, outcome: { outcome: "finished", sessionId: null, error: null } } });
  await handle.done;
});

test("[KERNEL-033] [PROVIDERS-001] switching instance keeps context but not the previous native session or grants", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const frozen = f.ports.now();
  f.ports.now = () => frozen;
  const first = await f.run("first-instance");
  await f.invoke("stop", { runId: first.runId }, "stop-first");
  const where = { id: first.contextId };
  await f.db.agentContext.update({ where, data: { providerSessionId: "private-session", toolAllowances: ["prior"] } });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, id: "second",
    capabilities: { ...declaration.capabilities, resume: false, images: false } });
  const next = await f.run("switch-instance", { contextId: first.contextId, providerId: "second", attachments: Array(11).fill("chat/image.png") });
  expect(next.contextId).toBe(first.contextId);
  expect(await f.db.agentContext.findUniqueOrThrow({ where })).toMatchObject({ providerId: "second", providerSessionId: null, toolAllowances: null });
  expect(await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: first.runId } })).toMatchObject({ providerId: "offline" });
  const workspace = { view: "workspace", contextId: first.contextId };
  expect(await f.invoke("read", workspace)).toMatchObject({ providerId: "second" });
  await f.invoke("stop", { runId: next.runId }, "stop-second");
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, id: "remote", capabilities: { ...declaration.capabilities, remote: true } });
  await f.run("switch-remote", { contextId: first.contextId, providerId: "remote" });
  await expect(f.invoke("read", workspace)).rejects.toMatchObject({ code: "unavailable" });
}, 10000);

test("configuration changes preserve queued and continuing context revisions", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, configuration: { tool: "configure", revision: "old-profile" } });
  const admitted = await f.run("old-profile-run"), pinned = await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: admitted.runId } });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...declaration, configuration: { tool: "configure", revision: "new-profile" } });
  const input = await f.claim(admitted.runId), handle = await startLocalProvider(f.ports, f.workspaceId, input);
  expect(f.requests.find(row => row.name === "start")!.args.configurationRevision).toBe("old-profile");
  await f.invoke("stop", { runId: admitted.runId }, "old-profile-stop");
  await handle.done;
  const continued = await f.run("continue-old", { contextId: admitted.contextId });
  expect(await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: continued.runId } })).toMatchObject({ revision: pinned.revision });
  const next = await f.run("new-context");
  const latest = await f.db.agentProvider.findUniqueOrThrow({ where: { workspaceId_id: { workspaceId: f.workspaceId, id: "offline" } } });
  expect(await f.db.agentRunProvider.findUniqueOrThrow({ where: { runId: next.runId } })).toMatchObject({ revision: latest.revision });
}, 10000);


test.each([false, true])("[KERNEL-032] [PROVIDERS-001] only the same Provider application can resume after upgrade without old version material; Run ownership stays pinned (remote=%s)", async remote => {
  const f = await fixture();
  const { db, ports, workspaceId, backendCaller: old } = f;
  const version = async (caller: typeof old) => moduleManifestSchema.parse((await db.moduleVersion.findUniqueOrThrow({
    where: { moduleId_hash: { moduleId: caller.moduleId, hash: caller.hash } },
  })).manifest);
  const original = { ...declaration, capabilities: { ...declaration.capabilities, ...(remote && { remote: true as const }) },
    configuration: { tool: "configure", revision: remote ? "node-a" : "old-model" } };
  await registerAgentProvider(ports, workspaceId, old, original);
  const providerOptions = remote ? { remoteCwd: "/project" } : {};
  const first = await f.run("original", { providerOptions });
  await f.claim(first.runId);
  await createRuns(ports, workspaceId).finish(first.runId, { outcome: "finished", sessionId: "native-id", error: null }, { stopEvidence: "provider_exited" });
  const originalHash = f.caller.hash;
  f.caller.hash = await installTestModuleVersion(ports, { id: f.caller.moduleId, activeHash: originalHash }, await version(f.caller), "updated");
  const backend = await version(old);
  const next = await db.module.create({ data: { workspaceId, name: "combined" } });
  const manifest = { ...backend, name: next.name };
  const caller = { ...old, module: next.name, moduleId: next.id, hash: await installTestModuleVersion(ports, next, manifest) };
  await db.agentProvider.deleteMany({ where: { moduleId: old.moduleId } });
  await registerAgentProvider(ports, workspaceId, caller, original);
  const resume = (key: string, options = providerOptions) => f.run(key, { contextId: first.contextId, providerOptions: options });
  await db.module.update({ where: { id: old.moduleId }, data: { status: "paused", activeHash: null } });
  await expect(resume("undeclared")).rejects.toMatchObject({ code: "conflict" });
  caller.hash = await installTestModuleVersion(ports, { id: next.id, activeHash: caller.hash }, { ...manifest,
    provides: { ["provider-handoff-" + old.module]: "1.0.0" } });
  await registerAgentProvider(ports, workspaceId, caller, original);
  await db.module.update({ where: { id: old.moduleId }, data: { activeHash: old.hash } });
  await expect(resume("paused")).rejects.toMatchObject({ code: "conflict" });
  await db.module.update({ where: { id: old.moduleId }, data: { activeHash: null } });
  await db.moduleVersion.delete({ where: { moduleId_hash: { moduleId: old.moduleId, hash: old.hash } } });
  await expect(resume("cross-application")).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("Start a new conversation") });
  await db.agentProvider.deleteMany({ where: { moduleId: next.id } });
  const updated = { ...old, hash: await installTestModuleVersion(ports, { id: old.moduleId, activeHash: null }, backend, "updated") };
  await registerAgentProvider(ports, workspaceId, updated, { ...original, configuration: { tool: "configure", revision: remote ? "node-b" : "new-model" } });
  await expect(resume("changed-revision")).rejects.toMatchObject({ code: "conflict" });
  await registerAgentProvider(ports, workspaceId, updated, { ...original, name: "Renamed backend" });
  await expect(resume("moved", { remoteCwd: "/elsewhere" })).rejects.toMatchObject({ code: "conflict" });
  expect(await db.run.count({ where: { sessionId: first.contextId } })).toBe(1);
  const continued = await resume("same-application");
  expect(await db.run.findUniqueOrThrow({ where: { id: continued.runId }, include: { session: true, agentProvider: true } }))
    .toMatchObject({ session: { id: first.contextId, providerSessionId: "native-id" }, agentProvider: { moduleId: updated.moduleId, hash: updated.hash } });
  expect(await f.invoke("read", { runId: first.runId })).toMatchObject({ ended: true, transcriptState: { status: "pending" } });
  expect(await f.invoke("recover", { requestKey: "original", sourceHash: originalHash }))
    .toEqual({ state: "stopped", runId: first.runId, contextId: first.contextId, effectsPending: false });
  expect(await db.run.findUniqueOrThrow({ where: { id: first.runId }, include: { agentAdmission: true, agentProvider: true } }))
    .toMatchObject({ agentAdmission: { hash: originalHash }, agentProvider: { moduleId: old.moduleId, hash: old.hash } });
});

test("[SDK-072] continuation rejects a changed remote session identity", async () => {
  const f = await fixture();
  const remote = { ...declaration, capabilities: { ...declaration.capabilities, remote: true as const },
    configuration: { tool: "configure", revision: "remote-node-a" } };
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, remote);
  const first = await f.run("remote-original", { providerOptions: { remoteCwd: "/project" } });
  await f.claim(first.runId);
  await createRuns(f.ports, f.workspaceId).finish(first.runId, { outcome: "finished", sessionId: "remote-session", error: null }, { stopEvidence: "provider_exited" });
  await expect(f.run("moved-same-revision", { contextId: first.contextId, providerOptions: { remoteCwd: "/different" } }))
    .rejects.toMatchObject({ code: "conflict" });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, { ...remote, configuration: { ...remote.configuration, revision: "remote-node-b" } });
  await expect(f.run("remote-changed", { contextId: first.contextId, providerOptions: { remoteCwd: "/project" } }))
    .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("Start a new conversation") });
  expect(await f.db.run.count({ where: { sessionId: first.contextId } })).toBe(1);
});

test("provider discovery keeps exact id filtering when a cursor is supplied", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  expect(await f.invoke("providers", { id: "missing", cursor: "a" })).toEqual({ items: [], nextCursor: null });
});

for (const name of ["native", "write"] as const) test(`${name} settles its admitted effect when drain begins during the backend await`, async () => {
  const entered = latch(), resume = latch();
  const endpoint = name === "native" ? "native" : "inject";
  const f = await fixture(async control => { if (control === endpoint) { entered.resolve(); await resume.promise; } });
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run(`drain-${name}`), input = await f.claim(admitted.runId);
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  liveRuns.set(admitted.runId, handle);
  const requestKey = `drain-${name}-once`, request = { type: "during_drain" };
  const args = name === "native" ? { runId: admitted.runId, request } : { runId: admitted.runId, input: { kind: "message", text: "already admitted" } };
  const command = name === "native" ? { runId: admitted.runId, request, requestKey } : { runId: admitted.runId, message: "already admitted", requestKey };
  const pending = f.invoke(name, args, requestKey);
  try {
    await entered.promise;
    await f.fence();
  } finally { resume.resolve(); }
  const result = await pending;
  expect(result).toEqual(name === "native" ? { response: { operationId: admitted.runId, request, apiKey: "[redacted]" } } : { accepted: true });
  expect(await f.invoke(name, args, requestKey)).toEqual(result);
  // Use a fresh primitive call so the replay must come from the durable receipt, not the live handle.
  const replay = () => admitContextPrimitive(f.ports, f.principal, name, command);
  const original = await replay();
  expect(original).toMatchObject({ perform: false, ...(name === "native" ? { result } : {}) });
  // Repeated settlement cannot replace an already completed response.
  await admitContextPrimitive(f.ports, f.principal, name, command, true, { result: "replacement" });
  expect(await replay()).toEqual(original);
  await expect(admitContextPrimitive(f.ports, f.principal, name, { ...command, requestKey: "not-admitted" }, true)).rejects.toMatchObject({ code: "not_found" });
  await expect(admitContextPrimitive(f.ports, f.principal, name, { ...command, requestKey: "fresh-effect" })).rejects.toMatchObject({ code: "forbidden" });
  expect(f.requests.filter(row => row.name === endpoint)).toHaveLength(1);
  expect(await f.db.run.count()).toBe(1);
  expect(await f.invoke("stop", { runId: admitted.runId }, `drain-${name}-stop`)).toMatchObject({ active: false, stopConfirmed: true });
  await handle.done;
  liveRuns.delete(admitted.runId);
}, 10000);

test("an uncertain native effect stays unknown after drain and settlement binds the exact receipt identity", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("unknown-drain");
  await f.claim(admitted.runId);
  const args = { runId: admitted.runId, request: { type: "lost_reply" } }, command = { ...args, requestKey: "unknown-drain-once" };
  // A persisted reservation with no response models a host lost after effect admission.
  expect(await admitContextPrimitive(f.ports, f.principal, "native", command)).toMatchObject({ perform: true });
  await f.fence();
  const replay = () => admitContextPrimitive(f.ports, f.principal, "native", command);
  await expect(replay()).rejects.toMatchObject({ code: "unknown" });
  await expect(admitContextPrimitive(f.ports, f.principal, "native", { ...command, request: { type: "changed" } }, true)).rejects.toMatchObject({ code: "conflict" });
  await expect(admitContextPrimitive(f.ports, { ...f.principal, caller: { ...f.principal.caller, hash: "caller-v2" } }, "native", command, true)).rejects.toMatchObject({ code: "forbidden" });
  const intruder = await f.installCaller("receipt-intruder");
  await expect(admitContextPrimitive(f.ports, { ...f.principal, caller: intruder }, "native", command, true)).rejects.toMatchObject({ code: "not_found" });
  const otherWorkspace = await f.db.workspace.create({ data: { name: "other receipt workspace" } });
  await expect(admitContextPrimitive(f.ports, { ...f.principal, workspaceId: otherWorkspace.id }, "native", command, true)).rejects.toMatchObject({ code: "not_found" });
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } }, data: { status: "draft" } });
  await expect(admitContextPrimitive(f.ports, f.principal, "native", command, true)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } }, data: { status: "approved" } });
  await f.db.module.update({ where: { id: f.caller.moduleId }, data: { status: "paused" } });
  await expect(admitContextPrimitive(f.ports, f.principal, "native", command, true)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where: { id: f.caller.moduleId }, data: { status: "active" } });
  await expect(replay()).rejects.toMatchObject({ code: "unknown" });
  expect(f.requests.filter(row => row.name === "native")).toHaveLength(0);
  expect(await f.db.run.count()).toBe(1);
}, 10000);

test("drain blocks public and low-level admission while old reads, stops, and queued completion remain available", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const admitted = await f.run("queued-before-drain"), cancelled = await f.run("stop-before-claim");
  await f.fence();
  expect(await f.run("queued-before-drain")).toEqual(admitted);
  await expect(f.run("fresh-during-drain")).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.run("continue-during-drain", { contextId: admitted.contextId })).rejects.toMatchObject({ code: "forbidden" });
  const runs = createRuns(f.ports, f.workspaceId);
  const enqueue = { sessionId: admitted.contextId, lane: "background" as const, trigger: "source" as const, prompt: "bypass attempt" };
  await expect(runs.enqueue(enqueue)).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.db.$transaction(tx => runs.enqueue(enqueue, tx))).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.run.count()).toBe(2);
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ run: { runId: admitted.runId, status: "queued" } });
  expect(await f.invoke("stop", { runId: cancelled.runId }, "stop-during-drain")).toMatchObject({ active: false, stopConfirmed: true });
  const input = await f.claim(admitted.runId), handle = await startLocalProvider(f.ports, f.workspaceId, input);
  await f.invoke("stop", { runId: admitted.runId }, "stop-claimed-during-drain");
  await handle.done;
  expect(await f.invoke("read", { runId: admitted.runId })).toMatchObject({ ended: true });
  expect(await runs.claimNext("background")).toBeNull();
  expect(await f.db.run.count()).toBe(2);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.caller.moduleId } })).executionFenceAt).not.toBeNull();
}, 10000);

test("low-level Agent context admission requires the owning approved active module", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const session = await f.db.agentContext.create({ data: { workspaceId: f.workspaceId, ownerId: "owner", moduleId: f.caller.moduleId, hash: f.caller.hash } });
  const runs = createRuns(f.ports, f.workspaceId);
  const enqueue = { sessionId: session.id, lane: "background" as const, trigger: "source" as const, prompt: "ordinary module session" };
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } }, data: { status: "draft" } });
  await expect(runs.enqueue(enqueue)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.caller.moduleId, hash: f.caller.hash } }, data: { status: "approved" } });
  await f.db.module.update({ where: { id: f.caller.moduleId }, data: { status: "paused" } });
  await expect(runs.enqueue(enqueue)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where: { id: f.caller.moduleId }, data: { status: "active" } });
  const run = await runs.enqueue(enqueue);
  expect((await runs.claimNext("background"))?.runId).toBe(run.id);
  await runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  expect(await f.db.run.count()).toBe(1);
});

test("Agent cwd is fixed for its context while Provider sessions stay in the session area", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const cwd = join(f.ports.dataDir, "prepared-project");
  const other = join(f.ports.dataDir, "other-project");
  await mkdir(cwd); await mkdir(other);
  const admitted = await f.run("prepared-cwd", { cwd });
  const input = await f.claim(admitted.runId);
  expect(input.cwd).toBe(cwd);
  expect(input.sessionDir).toBe(join(f.ports.dataDir, "sessions", admitted.contextId, ".chrona", "sessions"));
  const handle = await startLocalProvider(f.ports, f.workspaceId, input);
  expect(f.requests.find(row => row.name === "start")!.args).toMatchObject({ cwd, sessionDir: input.sessionDir });
  await f.invoke("stop", { runId: admitted.runId }, "stop-prepared-cwd");
  await handle.done;
  await expect(f.run("changed-cwd", { contextId: admitted.contextId, cwd: other })).rejects.toMatchObject({ code: "conflict" });
  const continued = await f.run("same-cwd", { contextId: admitted.contextId });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: continued.runId } })).toMatchObject({ cwd });
  await f.invoke("stop", { runId: continued.runId }, "stop-same-cwd");
  const explicit = await f.run("explicit-same-cwd", { contextId: admitted.contextId, cwd });
  expect(await f.db.run.findUniqueOrThrow({ where: { id: explicit.runId } })).toMatchObject({ cwd });
  await f.invoke("stop", { runId: explicit.runId }, "stop-explicit");
  await rename(cwd, join(f.ports.dataDir, "moved-project"));
  const { contextId } = admitted;
  expect(await f.invoke("read", { view: "workspace", contextId })).toMatchObject({ cwd });
  await expect(f.run("missing-project", { contextId })).rejects.toMatchObject({ code: "invalid" });
  await symlink(other, cwd);
  await expect(f.run("redirected-project", { contextId })).rejects.toMatchObject({ code: "conflict" });
  expect(await f.db.run.count({ where: { sessionId: contextId } })).toBe(3);
});

test("[KERNEL-034] Agent defaults cwd to its session directory and rejects unprepared paths before admission", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const file = join(f.ports.dataDir, "plain-file");
  await writeFile(file, "file");
  for (const cwd of ["relative/path", join(f.ports.dataDir, "missing"), file]) {
    await expect(f.run(`invalid-cwd-${cwd}`, { cwd })).rejects.toMatchObject({ code: "invalid" });
  }
  const sessions = join(f.ports.dataDir, "sessions");
  await writeFile(sessions, "blocks session directory creation");
  await expect(f.run("default-cwd")).rejects.toMatchObject({ code: "ENOTDIR" });
  expect(await f.db.run.count()).toBe(0);
  await rm(sessions);
  const admitted = await f.run("default-cwd");
  expect(await f.db.run.findUniqueOrThrow({ where: { id: admitted.runId } })).toMatchObject({ cwd: join(sessions, admitted.contextId) });
});

test("[KERNEL-034] a rolled-back Run removes its new default session but preserves a user directory", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const sessions = join(f.ports.dataDir, "sessions"), cwd = join(sessions, "user-project");
  await mkdir(cwd, { recursive: true });
  await f.db.$executeRawUnsafe(`CREATE TRIGGER reject_run_receipt BEFORE INSERT ON "AgentCommand"
    WHEN NEW."operation" = 'run' BEGIN SELECT RAISE(ABORT, 'injected Run receipt failure'); END`);
  await expect(f.run("failed-session")).rejects.toThrow();
  expect(await readdir(sessions)).toEqual(["user-project"]);
  await expect(f.run("failed-explicit-session", { cwd })).rejects.toThrow();
  expect(await readdir(cwd)).toEqual([]);
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.agentContext.count()).toBe(0);

  await f.db.$executeRawUnsafe("DROP TRIGGER reject_run_receipt");
  const admitted = await f.run("failed-session");
  expect((await readdir(sessions)).sort()).toEqual(["user-project", admitted.contextId].sort());
});

test("[KERNEL-034] concurrent submissions with the same Run key leave only the admitted session", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const sessions = join(f.ports.dataDir, "sessions");
  await mkdir(sessions);
  const transaction = f.db.$transaction.bind(f.db), bothPrepared = latch();
  f.db.$transaction = (async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const directories = await readdir(sessions);
    if (directories.length === 2) bothPrepared.resolve();
    if (directories.length) await bothPrepared.promise;
    return transaction(work);
  }) as typeof f.db.$transaction;
  try {
    const [first, second] = await Promise.all([f.run("same-session"), f.run("same-session")]);
    expect(first).toEqual(second);
    expect(await readdir(sessions)).toEqual([first.contextId]);
    expect(await f.db.run.count()).toBe(1);
    expect(await f.run("same-session")).toEqual(first);
    expect(await readdir(sessions)).toEqual([first.contextId]);
  } finally {
    bothPrepared.resolve();
    f.db.$transaction = transaction;
  }
});

test("[KERNEL-034] a post-commit receipt failure keeps the admitted session directory", async () => {
  const f = await fixture();
  await registerAgentProvider(f.ports, f.workspaceId, f.backendCaller, declaration);
  const transaction = f.db.$transaction.bind(f.db);
  f.db.$transaction = (async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    const result = await transaction(work);
    if (await f.db.agentContext.count()) throw new DatabasePostCommitError(new Error("injected post-commit failure"));
    return result;
  }) as typeof f.db.$transaction;
  try { await expect(f.run("committed-session")).rejects.toMatchObject({ committed: true }); }
  finally { f.db.$transaction = transaction; }
  const receipt = await f.run("committed-session");
  expect(await readdir(join(f.ports.dataDir, "sessions"))).toEqual([receipt.contextId]);
  expect(await f.db.run.count()).toBe(1);
});
