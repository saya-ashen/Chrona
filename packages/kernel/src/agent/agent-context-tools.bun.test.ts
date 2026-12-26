import { seedTestGeneration, installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { agent } from "../system/agent";
import { afterEach, expect, test } from "bun:test";
import "../modules/module-effects";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { moduleMaterialDigest, snapshotModuleMaterial } from "../modules/module-artifacts";
import { buildPending } from "../modules/module-build";
import { moduleContext } from "../modules/module-context";
import { checkCandidates } from "../modules/module-candidates";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixedCandidateSubmitInputSchema, moduleManifestSchema, runToolResultSchema, type AgentRunTool } from "@chrona/contracts/steward";
import { admitContextPrimitive } from "./agent-context";
import { callContextTool, contextRunTools, selectContextTools } from "./agent-context-tools";
import { callSync, kernelOrigin } from "../modules/module-calls";
import { admissionProvider, testProviderPorts } from "../__testing__/test-provider";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { createRuns, liveRuns } from "../execution/runs";
import { createProviderChannel } from "./provider-channel";
import type { ProviderInteraction } from "@chrona/contracts/steward";
import { createTools } from "../tools";
import { callWithToolDelegations, registerToolDelegations, retainToolDelegation } from "../modules/tool-delegation";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const tool = (name: string, visibility = ["modules"]) => ({ name, description: name, visibility, parameters: { type: "object", properties: {} },
    output: {}
});
const targets = ["context-origin.observe", "context-origin.self", "context-origin.bounce", "context-peer.back"];

/** Real admission, Run claim, router and supervisor; the wire peer only replaces application handlers. */
async function fixture(selectedTargets: AgentRunTool[] | ((moduleId: string) => AgentRunTool[]) = targets, beforeStart?: () => Promise<void>, admin = false, providerRole = false, extraUses: string[] = []) {
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-context-entry-"));
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const database = databases.find(row => row.name === "main")!.file;
  const workspaceId = (await db.workspace.create({ data: { name: "detached Agent entry" } })).id;
  const peer = testModuleProcess(async (event, call) => {
    if (event.trigger.kind !== "tool") return {};
    const name = event.trigger.id;
    if (name === "delegate") {
      return { result: await call("call", { target: { moduleId: event.trigger.args.recipientId as string, tool: "relay" }, args: {}, mode: "sync", reply: false,
        delegations: { reference: { moduleId: event.trigger.args.moduleId as string, tool: "capture" } }, key: "delegate-outer" }) };
    }
    if (name === "relay") {
      const params = { target: "tool-delegation.invoke" as const, args: { reference: event.trigger.args.reference as string, args: {}, key: "capture" }, mode: "sync" as const, reply: false };
      return { result: { first: await call("call", params), second: await call("call", params), reference: event.trigger.args.reference } };
    }
    if (name === "submit") {
      const { requestKey, ...args } = fixedCandidateSubmitInputSchema.parse(event.trigger.args);
      const reply = await call("call", { target: "modules.submit", args, mode: "sync", reply: false, key: requestKey }) as { result?: { output?: unknown } };
      return { result: reply.result?.output };
    }
    if (name === "checkout") {
      const { moduleId, hash, to } = event.trigger.args;
      const target = { name: "mail", moduleId: String(moduleId), expectedActiveHash: String(hash) };
      const issuer = event.trigger.call;
      const admission = await call("call", { target: "modules.admit", args: { target, submitter: event.trigger.args.submitter as Record<string, string> },
        mode: "sync", reply: false, key: issuer?.key ?? "checkout" }) as { result?: { output?: { admissionId: string } } };
      const args = { admissionId: String(admission.result?.output?.admissionId), moduleId: String(moduleId), hash: String(hash), to: String(to) };
      const reply = await call("call", { target: "modules.source", args, mode: "sync", reply: false }) as { result?: { output?: unknown } };
      return { result: reply.result?.output };
    }
    if (name === "capture") return { result: { caller: event.trigger.caller, delegate: event.trigger.call?.delegate } };
    if (name === "observe") return { result: { caller: event.trigger.caller } };
    if (name === "inspect") return { result: { caller: event.trigger.caller, value: event.trigger.args.value } };
    const target = name === "bounce" ? "context-peer.back" : "context-origin.observe";
    return { result: await call("call", { target, args: {}, mode: "sync", reply: false }) };
  }, beforeStart);
  const ports: StewardPorts = await testProviderPorts({ db, dataDir, publicUrl: null, now: () => new Date(), provider: admissionProvider,
    sandbox: { available: true, isolated: true, startModule: peer.startModule } });
  cleanups.push(async () => {
    await moduleSupervisor(ports).stop(); await db.$disconnect();
    await rm(dataDir, { recursive: true, force: true }); await rm(dirname(database), { recursive: true, force: true });
  });
  const origin = await db.module.create({ data: { workspaceId, name: "context-origin", status: "active" } });
  const other = await db.module.create({ data: { workspaceId, name: "context-peer", status: "active" } });
  for (const [module, tools] of [[origin, [
    { ...tool("observe"), readOnly: true }, tool("self"), { ...tool("bounce"), agentTool: true }, tool("unselected"),
    { ...tool("mutate", ["owner"]), agentTool: false }, { ...tool("capture"), agentTool: false },
    { ...tool("internal"), agentCallable: false },
    { ...tool("delegate", ["kernel"]), parameters: { type: "object", properties: { moduleId: { type: "string" }, recipientId: { type: "string" } }, required: ["moduleId", "recipientId"] } },
  ]], [other, [tool("back"), { ...tool("inspect"), parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }, { ...tool("relay", ["kernel", "modules"]), parameters: { type: "object", properties: { reference: { type: "string" } }, required: ["reference"] } }]]] as const) {
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: module.name, entry: "index.ts", tests: ["test.ts"], effects: [],
      admin: module.id === origin.id && admin, uses: module.id === other.id ?
        ["modules.tools", "context-origin.observe", ...(providerRole ? ["agent.register"] : ["context-origin.capture"])] :
        [...targets, "context-origin.capture", "context-origin.unselected", "context-origin.internal", "context-peer.relay", "context-peer.inspect",
          "agent.*", "modules.*", "secrets.*", "settings.*", "activity.*", "timers.*", "approvals.*",
          ...extraUses], tools });
    module.activeHash = await installTestModuleVersion(ports, module, manifest);
  }
  const principal = { workspaceId, ownerId: "owner", caller: { kind: "module" as const, moduleId: origin.id, hash: origin.activeHash! } };
  const request = { requestKey: "run", lane: "background", prompt: "offline",
    tools: typeof selectedTargets === "function" ? selectedTargets(origin.id) : selectedTargets, attachments: [] };
  await admitContextPrimitive(ports, principal, "run", request);
  const run = (await createRuns(ports, workspaceId).claimNext("background"))!;
  const context = (await contextRunTools(ports, run))!;
  const invoke = (name: string, candidate = context) => callContextTool(ports, candidate, name, {}, { deadline: Date.now() + 5000 });
  return { db, ports, workspaceId, origin, other, run, context, principal, request, invoke };
}

test("[KERNEL-248] Run reads replay until confirmed stop; write receipts survive", async () => {
  const f = await fixture(["context-origin.observe", "context-peer.inspect"]);
  const tools = createTools(f.ports), runs = createRuns(f.ports, f.workspaceId);
  const read = () => tools.call(f.run.token, "m_context_origin_observe", {}, { key: "read" });
  const first = await read();
  expect(await read()).toEqual(first);
  await tools.call(f.run.token, "m_context_peer_inspect", { value: "write" }, { key: "effect" });
  const receipts = async () => (await f.db.moduleInvocation.findMany({ where: { runId: f.run.id },
    select: { tool: true }, orderBy: { tool: "asc" } })).map(row => row.tool);
  expect(await receipts()).toEqual(["inspect", "observe"]);
  const outcome = { outcome: "finished" as const, sessionId: null, error: null };
  await runs.finish(f.run.id, outcome, {});
  expect(await receipts()).toEqual(["inspect", "observe"]);
  await runs.finish(f.run.id, outcome, { stopEvidence: "provider_exited" });
  expect(await receipts()).toEqual(["inspect"]);
});

test.each(["new", "registered", "active"])("a tool explicitly marked ask still confirms submission (%s)", async kind => {
  const f = await fixture([], undefined, false, false, ["author.*"]);
  const runs = createRuns(f.ports, f.workspaceId);
  await runs.finish(f.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  const submitter = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "author" } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: submitter.name, entry: "index.ts", tests: ["test.ts"], effects: [], content: true, admin: true, uses: ["modules.*"],
    tools: [{ ...tool("submit", ["owner"]), parameters: { type: "object", properties: {
      requestKey: { type: "string" }, target: { type: "object", properties: {}, additionalProperties: true },
      item: { type: "object", properties: {}, additionalProperties: true },
    }, required: ["requestKey", "target", "item"] }, policy: "ask" }, {
      ...tool("checkout", ["owner"]), parameters: { type: "object", properties: {
        moduleId: { type: "string" }, hash: { type: "string" }, to: { type: "string" }, submitter: { type: "object", properties: {}, additionalProperties: true },
      }, required: ["moduleId", "hash", "to", "submitter"] },
    }] });
  const submitterHash = await installTestModuleVersion(f.ports, submitter, manifest);
  const existing = kind === "new" ? null : await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "mail" } });
  const baseline = existing && kind === "active" ? await installTestModuleVersion(f.ports, existing,
    moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "mail", entry: "index.ts", effects: [], tools: [], keepAlive: true })) : null;
  if (baseline) await seedTestGeneration(f.ports, f.workspaceId, ["context-origin", "context-peer", "test-provider", "author", "mail"]);
  const content = join(f.ports.dataDir, "platform", "content", submitter.id), dir = "mail";
  await mkdir(join(content, dir), { recursive: true });
  await writeFile(join(content, dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: "mail", entry: "index.ts", effects: [], tools: [], keepAlive: true }));
  await writeFile(join(content, dir, "index.ts"), "export {};");
  await writeFile(join(content, dir, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
    build: { commands: [], toolchain: "bun", target: "test" } }));
  const materialDigest = moduleMaterialDigest(await snapshotModuleMaterial(content, dir));
  await admitContextPrimitive(f.ports, f.principal, "run", { requestKey: "publish-run", contextId: f.run.sessionId, lane: "background",
    prompt: "Submit Mail", attachments: [], confirmationTimeoutSeconds: 180,
    tools: [{ moduleId: submitter.id, tool: "submit", confirmation: false },
      { moduleId: submitter.id, tool: "checkout", confirmation: false, expectedHash: submitterHash }] });
  const run = (await runs.claimNext("background"))!;
  const context = await contextRunTools(f.ports, run);
  expect(context?.entries.find(entry => entry.tool.name === "submit")?.confirmation?.timeoutSeconds).toBe(180);
  if (existing && baseline) {
    const checkout = await createTools(f.ports).call(run.token, "m_author_checkout", {
      moduleId: existing.id, hash: baseline, to: "checkout", submitter: { moduleId: submitter.id, hash: submitterHash },
    }, { key: "checkout-mail", timeoutSeconds: 4 });
    expect(checkout).toMatchObject({ result: { moduleId: existing.id, hash: baseline } });
  }
  let signal!: (question: ProviderInteraction) => void;
  const pending = new Promise<ProviderInteraction>(resolve => { signal = resolve; });
  const channel = createProviderChannel(f.ports, run, async item => { if (item.status === "pending") signal(item); });
  liveRuns.set(run.id, { done: new Promise(() => {}), inject: async () => {}, abort: async () => {} });
  cleanups.push(async () => { liveRuns.delete(run.id); await channel.close(); });
  const args = { requestKey: "submit-mail", target: { name: "mail", moduleId: existing?.id ?? null, expectedActiveHash: baseline },
    item: { name: "mail", dir, materialDigest, intent: { changes: ["Connect mail"], preserves: [] } } };
  const invoke = () => createTools(f.ports).call(run.token, "m_author_submit", args, { key: "confirm-mail", timeoutSeconds: 4 });
  const result = invoke();
  const question = await Promise.race([pending, result.then(() => { throw new Error("Submission skipped confirmation"); })]);
  expect(question.question).toMatchObject({ title: `${existing ? "Submit update" : "Submit new application"} · mail`, options: ["Submit"] });
  expect(question.question.message).not.toContain(materialDigest);
  await admitContextPrimitive(f.ports, f.principal, "respond", { runId: run.id, questionId: question.id,
    requestKey: "approve-mail", answer: { decision: "submit", value: 0 } });
  const accepted = await result;
  expect(accepted).toMatchObject({ result: { state: "submitted", member: { moduleId: existing?.id ?? expect.any(String), materialDigest } } });
  expect(await invoke()).toEqual(accepted);
  await buildPending(moduleContext(f.ports, f.workspaceId));
  const receipt = await checkCandidates(f.ports, f.workspaceId, {
    kind: "module", moduleId: submitter.id, module: submitter.name, hash: submitterHash,
  }, { requestKey: args.requestKey });
  expect(receipt).toMatchObject(baseline
    ? { state: "approved", approvalId: null, member: { materialDigest, selected: true } }
    : { state: "pending_approval", approvalId: expect.any(String), member: { materialDigest, selected: false } });
});

test("delegated tool confirmation holds delivery, replays decisions, and revokes conversation allowance", async () => {
  const targets = (moduleId: string): AgentRunTool[] => [{ moduleId, tool: "observe", confirmation: { previewFields: [], allowForContext: true } }];
  const f = await fixture(targets);
  const runs = createRuns(f.ports, f.workspaceId);
  const tools = createTools(f.ports);
  const questionQueue: ProviderInteraction[] = [];
  let wake: () => void;
  function bind(run: typeof f.run) {
    const channel = createProviderChannel(f.ports, run, async question => {
      if (question.status === "pending") { questionQueue.push(structuredClone(question)); wake?.(); }
    });
    liveRuns.set(run.id, { done: new Promise(() => {}), inject: async () => {}, abort: async () => {} });
    cleanups.push(async () => { liveRuns.delete(run.id); await channel.close(); });
    return channel;
  }
  const channel = bind(f.run);
  const invoke = (key: string, timeoutSeconds = 4) => tools.call(f.run.token, "m_context_origin_observe", {}, { key, timeoutSeconds });
  async function pending(result: Promise<unknown>) {
    const ready = new Promise<void>(resolve => { wake = resolve; });
    if (!questionQueue.length) await Promise.race([ready, result.then(() => { throw new Error("Tool executed without confirmation"); })]);
    return questionQueue.shift()!;
  }
  const deliveries = () => f.db.moduleInvocation.count({ where: { target: "context-origin", tool: "observe" } });
  function respond(runId: string, questionId: string, answer: object, requestKey = `answer-${questionId}`) {
    return admitContextPrimitive(f.ports, f.principal, "respond", { runId, questionId, answer, requestKey });
  }
  const once = invoke("once");
  const first = await pending(once);
  expect(first.source).toBe("tool-confirmation");
  expect(await deliveries()).toBe(0);
  const approve = { decision: "submit", value: 0 };
  await respond(f.run.id, first.id, approve);
  await respond(f.run.id, first.id, approve);
  const result = { result: { caller: { kind: "module", moduleId: f.origin.id, hash: f.origin.activeHash } } };
  expect(await once).toMatchObject(result);
  expect(await invoke("once")).toMatchObject(result);
  expect(await deliveries()).toBe(1);
  const recurring = invoke("allow");
  const second = await pending(recurring);
  expect(second.id).not.toBe(first.id);
  await respond(f.run.id, second.id, { decision: "submit", value: 1 });
  expect(await recurring).toMatchObject(result);
  expect(await invoke("reuse")).toMatchObject(result);
  expect(await deliveries()).toBe(3);
  await channel.close();
  await runs.finish(f.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });

  await admitContextPrimitive(f.ports, f.principal, "run", { requestKey: "next", contextId: f.run.sessionId, lane: "background", prompt: "next", tools: targets(f.origin.id), attachments: [] });
  const next = (await runs.claimNext("background"))!;
  await bind(next);
  const nextCall = (key: string, timeoutSeconds = 4) => tools.call(next.token, "m_context_origin_observe", {}, { key, timeoutSeconds });
  expect(await nextCall("reuse-next")).toMatchObject(result);
  await admitContextPrimitive(f.ports, f.principal, "clear-tool-allowances", { requestKey: "clear", contextId: next.sessionId });
  const denied = nextCall("denied");
  const third = await pending(denied);
  const denial = denied.catch((error: unknown) => error);
  await respond(next.id, third.id, { decision: "cancel" });
  expect(await denial).toMatchObject({ code: "forbidden" });
  await expect(nextCall("denied")).rejects.toMatchObject({ code: "forbidden" });
  const expired = nextCall("expired", 1);
  const fourth = await pending(expired);
  await expect(expired).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.runInteraction.findUnique({ where: { id: fourth.id }, select: { status: true } })).toEqual({ status: "expired" });
  await expect(respond(next.id, fourth.id, approve)).rejects.toMatchObject({ code: "conflict" });
  expect(await deliveries()).toBe(4);
}, 15_000);

test("confirmation distinguishes changed arguments, contracts, contexts and target versions", async () => {
  const f = await fixture([], undefined);
  const runs = createRuns(f.ports, f.workspaceId), tools = createTools(f.ports);
  await runs.finish(f.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  const selection = [{ moduleId: f.other.id, tool: "inspect", confirmation: { previewFields: ["value"], allowForContext: true as const } },
    { moduleId: f.origin.id, tool: "observe" }];
  let notify: (item: ProviderInteraction) => void;
  async function launch(key: string, contextId?: string) {
    await admitContextPrimitive(f.ports, f.principal, "run", { requestKey: key, contextId, lane: "background", prompt: key, tools: selection, attachments: [] });
    const run = (await runs.claimNext("background"))!;
    liveRuns.set(run.id, { done: new Promise(() => {}), inject: async () => {}, abort: async () => {} });
    const channel = createProviderChannel(f.ports, run, async item => { if (item.status === "pending") notify(structuredClone(item)); });
    cleanups.push(async () => { liveRuns.delete(run.id); await channel.close(); });
    return { run, channel };
  }
  function request(run: typeof f.run, key: string, value: string) {
    const pending = new Promise<ProviderInteraction>(resolve => { notify = resolve; });
    const result = tools.call(run.token, "m_context_peer_inspect", { value }, { key, timeoutSeconds: 4 });
    return { result, pending: Promise.race([pending, result.then(() => { throw new Error("Expected a new confirmation"); })]) };
  }
  function answer(runId: string, request: ProviderInteraction, value: number | null) {
    return admitContextPrimitive(f.ports, f.principal, "respond", { runId, requestKey: request.id, questionId: request.id,
      answer: value === null ? { decision: "cancel" } : { decision: "submit", value } });
  }
  const first = await launch("first-confirm", f.run.sessionId!);
  const saved = request(first.run, "applied", "read target A");
  await answer(first.run.id, await saved.pending, 1);
  expect(await saved.result).toMatchObject({ result: { value: "read target A" } });
  await expect(tools.call(first.run.token, "m_context_peer_inspect", { value: "update target B" }, { key: "applied" })).rejects.toMatchObject({ code: "conflict" });
  const changed = request(first.run, "changed", "update target B");
  const denied = changed.result.catch((error: unknown) => error);
  const changedCard = await changed.pending;
  expect(changedCard.question.message).toContain("update target B");
  await answer(first.run.id, changedCard, null);
  expect(await denied).toMatchObject({ code: "forbidden" });
  const hidden = request(first.run, "hidden", "a".repeat(500));
  const hiddenResult = hidden.result.catch((error: unknown) => error);
  const hiddenCard = await hidden.pending;
  expect(hiddenCard.question.options).toEqual(["Allow once"]);
  await answer(first.run.id, hiddenCard, null);
  expect(await hiddenResult).toMatchObject({ code: "forbidden" });

  const { manifest } = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.other.id, hash: f.other.activeHash! } } });
  const upgrade = moduleManifestSchema.parse(manifest);
  upgrade.tools.find(item => item.name === "inspect")!.parameters.properties.extra = { type: "string" };
  const stale = request(first.run, "stale", "new request");
  const staleResult = stale.result.catch((error: unknown) => error);
  const staleCard = await stale.pending;
  const newHash = await installTestModuleVersion(f.ports, f.other, upgrade);
  expect((await contextRunTools(f.ports, first.run))?.catalog.map(tool => tool.name)).toEqual(["m_context_origin_observe"]);
  await answer(first.run.id, staleCard, 0);
  expect(await staleResult).toMatchObject({ code: "conflict" });
  expect(await tools.call(first.run.token, "m_context_peer_inspect", { value: "read target A" }, { key: "applied" })).toMatchObject({ result: { value: "read target A" } });
  expect(await tools.call(first.run.token, "m_context_origin_observe", {})).toMatchObject({ result: { caller: { moduleId: f.origin.id } } });
  await first.channel.close();
  await runs.finish(first.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  expect(newHash).not.toBe(f.other.activeHash);

  const next = await launch("next-confirm", f.run.sessionId!);
  const beforeStop = request(next.run, "cancelled", "read target A");
  const stopped = beforeStop.result.catch((error: unknown) => error);
  const nextCard = await beforeStop.pending;
  await f.db.run.update({ where: { id: next.run.id }, data: { cancelRequestedAt: new Date() } });
  await expect(answer(next.run.id, nextCard, 0)).rejects.toMatchObject({ code: "conflict" });
  await next.channel.close();
  expect(await stopped).toMatchObject({ code: "forbidden" });
  await runs.finish(next.run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });

  const separate = await launch("reset-confirm");
  const unrelated = request(separate.run, "unrelated", "read target A");
  const refused = unrelated.result.catch((error: unknown) => error);
  await answer(separate.run.id, await unrelated.pending, null);
  expect(await refused).toMatchObject({ code: "forbidden" });
  expect(await f.db.moduleInvocation.count({ where: { targetModuleId: f.other.id, tool: "inspect" } })).toBe(1);
}, 15_000);

test("an owner application can select credential management tools for its Run", async () => {
  const management = ["secrets.list", "secrets.set", "secrets.remove"];
  const f = await fixture(management, undefined, true);
  expect(f.context.entries.map(entry => [entry.tool.name, !!entry.confirmation])).toEqual([["list", false], ["set", true], ["remove", true]]);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  await expect(callWithToolDelegations(f.ports, origin, { target: { moduleId: f.other.id, tool: "relay" },
    args: {}, delegations: { reference: "secrets.set" } })).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.invoke("m_secrets_list")).toEqual({ result: { items: [], nextCursor: null } });
  for (const name of ["get", "token", "authorize"]) {
    await expect(selectContextTools(f.ports, f.principal, [`secrets.${name}`])).rejects.toMatchObject({ code: "forbidden" });
  }
  const ordinary = await fixture();
  await expect(selectContextTools(ordinary.ports, ordinary.principal, ["secrets.list"])).rejects.toMatchObject({ code: "forbidden" });
});

test("ordinary tools default to allow and governance still requires admin", async () => {
  const f = await fixture(["context-origin.mutate", "context-origin.observe"], undefined, false, false, ["context-origin.mutate"]);
  expect(f.context.entries.filter(entry => entry.confirmation)).toEqual([]);
  for (const tool of ["secrets.set", "modules.remove", "approvals.resolve", "activity.consumer"]) {
    await expect(selectContextTools(f.ports, f.principal, [tool])).rejects.toMatchObject({ code: "forbidden" });
  }
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const result = await callSync(f.ports, origin, "modules.tools", { audience: "user", detail: true, query: "secrets" });
  expect(result.output).toMatchObject({ items: [] });
});

test("[KERNEL-063] admin does not expose lifecycle, approval decisions, or material writes to Runs", async () => {
  const f = await fixture([], undefined, true);
  const governance = ["modules.enable", "modules.disable", "modules.switch", "modules.remove", "modules.operation",
    "modules.admit", "modules.source", "modules.submit", "approvals.resolve", "approvals.withdraw", "settings.update", "activity.consumer", "secrets.get"] as const;
  for (const target of governance) {
    await expect(selectContextTools(f.ports, f.principal, [target])).rejects.toMatchObject({ code: "forbidden" });
  }
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const result = await callSync(f.ports, origin, "modules.tools", { audience: "user", limit: 100 });
  const { items } = result.output as { items: { target: unknown }[] };
  for (const target of governance) expect(items.map(item => item.target)).not.toContain(target);
  expect(items.map(item => item.target)).toContain("settings.get");
});

test("[KERNEL-183] agentTool filters user discovery while allowing admitted calls and explicit Run bindings", async () => {
  const f = await fixture(moduleId => [{ moduleId, tool: "capture" }]);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const target = { moduleId: f.origin.id, tool: "capture" };
  const { output } = await callSync(f.ports, origin, "modules.tools", { audience: "user" });
  const { items } = output as { items: { target: unknown }[] };
  expect(items.map(item => item.target)).not.toContainEqual(target);
  expect(items.map(item => item.target)).toEqual(expect.arrayContaining([
    { moduleId: f.origin.id, tool: "observe" }, { moduleId: f.origin.id, tool: "bounce" },
  ]));
  expect((await callSync(f.ports, origin, "modules.tools", {})).output).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ target })]),
  });
  expect((await callSync(f.ports, origin, "modules.tools", { query: "context-origin.capture", detail: true })).output)
    .toMatchObject({ items: [{ target, outputSchema: {} }] });
  expect((await callSync(f.ports, origin, "modules.tools", { target })).output).toMatchObject({ target, outputSchema: {} });
  const peer = { kind: "module" as const, moduleId: f.other.id, hash: f.other.activeHash!, module: f.other.name };
  expect((await callSync(f.ports, { ...origin, caller: peer }, target, {})).output).toMatchObject({ caller: peer });
  expect(f.context.catalog.map(item => item.name)).toEqual(["m_context_origin_capture"]);
  expect(await f.invoke("m_context_origin_capture")).toMatchObject({ result: { caller: f.context.caller } });
  await expect(selectContextTools(f.ports, f.principal, [{ moduleId: f.origin.id, tool: "mutate" }]))
    .rejects.toMatchObject({ code: "forbidden" });
});

test("[KERNEL-184] [KERNEL-188] discovery and delegation honor each tool’s agentCallable declaration", async () => {
  const allowed = ["agent.providers", "activity.runtime", "activity.resources", "activity.runs", "activity.records", "activity.usage", "timers.list"];
  const excluded = ["agent.register", "agent.run", "agent.read", "agent.write", "agent.stop", "agent.native", "agent.recover", "agent.inspect",
    "activity.facts", "activity.ack", "activity.withdrawals", "timers.set", "timers.cancel", "context-origin.internal"];
  const f = await fixture(allowed);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const labels = async (input: { audience?: "user" }) => {
    const { output } = await callSync(f.ports, origin, "modules.tools", { ...input, limit: 100 });
    return (output as { items: { label: string }[] }).items.map(item => item.label);
  };
  const discovered = await labels({ audience: "user" });
  expect(discovered).toEqual(expect.arrayContaining(allowed));
  expect(await labels({})).toEqual(expect.arrayContaining(excluded));
  expect(f.context.catalog.map(item => item.name)).toEqual(allowed.map(target => `m_${target.replace(".", "_")}`));
  for (const target of excluded) {
    expect(discovered).not.toContain(target);
    await expect(selectContextTools(f.ports, f.principal, [target])).rejects.toMatchObject({ code: "forbidden" });
    await expect(callWithToolDelegations(f.ports, origin, { target: { moduleId: f.other.id, tool: "relay" },
      args: {}, delegations: { reference: target } })).rejects.toMatchObject({ code: "forbidden" });
  }
});

test("[KERNEL-188] Run admission uses the same optional contracts as tool discovery", async () => {
  const f = await fixture([]);
  const install = async (name: string, fields: Record<string, unknown>) => {
    const app = await f.db.module.create({ data: { workspaceId: f.workspaceId, name, status: "active" } });
    const hash = await installTestModuleVersion(f.ports, app, moduleManifestSchema.parse({
      manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], ...fields,
    }));
    return { kind: "module" as const, module: name, moduleId: app.id, hash };
  };
  const caller = await install("chat", { tools: [tool("observe")], uses: ["modules.tools", "agent.*", "notify.*"],
    optional: { "notify.delivery": "^1.0.0", "notify.history": "^1.0.0" } });
  const notify = await install("notify", { provides: { delivery: "1.1.0", history: "2.0.0" }, tools: [
    { ...tool("observe"), contract: "delivery" }, { ...tool("history"), contract: "history" },
  ] });
  const principal = { ...f.principal, caller };
  const { output } = await callSync(f.ports, { ...kernelOrigin(f.workspaceId), caller }, "modules.tools", { audience: "user", query: "notify" });
  const labels = (output as { items: { label: string }[] }).items.map(item => item.label);
  expect(labels).toContain("notify.observe");
  expect(labels).not.toContain("notify.history");
  const target = { moduleId: notify.moduleId, tool: "observe" };
  await admitContextPrimitive(f.ports, principal, "run", { requestKey: "send", lane: "foreground", prompt: "offline", tools: [target], attachments: [] });
  const run = (await createRuns(f.ports, f.workspaceId).claimNext("foreground"))!;
  const context = (await contextRunTools(f.ports, run))!;
  expect(context.entries.map(entry => entry.name)).toEqual(["m_notify_observe"]);
  expect(await f.invoke("m_notify_observe", context)).toMatchObject({ result: { caller: { moduleId: caller.moduleId } } });
  await expect(selectContextTools(f.ports, principal, [{ ...target, tool: "history" }])).rejects.toMatchObject({
    code: "forbidden", message: "Agent caller cannot use notify.history",
  });
  await expect(selectContextTools(f.ports, principal, [{ ...target, tool: "missing" }])).rejects.toMatchObject({
    code: "not_found", message: `Agent tool ${notify.moduleId}.missing not found`,
  });
});

test("[KERNEL-188] resource sampling works in Runs and ordinary delegations", async () => {
  registerToolDelegations();
  const f = await fixture(["activity.resources"]);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const direct = await createTools(f.ports).call(f.run.token, "m_activity_resources", {}, { key: "sample" });
  const sample = { items: [], nextCursor: null, service: null };
  expect(direct).toMatchObject({ result: sample });
  const reply = await callWithToolDelegations(f.ports, origin, { target: { moduleId: f.other.id, tool: "relay" },
    args: {}, delegations: { reference: "activity.resources" } });
  expect(reply.output).toMatchObject({ first: { result: { output: sample } }, second: { result: { output: sample } } });
});

test("Run tool exposure survives admission and still requires the caller's permission", async () => {
  const f = await fixture(moduleId => ["context-origin.observe", { moduleId, tool: "observe", direct: true },
    { moduleId, tool: "self" }]);
  expect(f.context.catalog.map(({ name, exposure }) => [name, exposure])).toEqual([
    ["m_context_origin_observe", "direct"], ["m_context_origin_self", "deferred"],
  ]);
  expect(await f.invoke("m_context_origin_observe")).toMatchObject({ result: { caller: { moduleId: f.origin.id } } });
  await expect(selectContextTools(f.ports, f.principal, [{ moduleId: f.origin.id, tool: "mutate", direct: true }]))
    .rejects.toMatchObject({ code: "forbidden" });
});

test("direct exposure cannot replace the selected route when model tool names collide", async () => {
  const f = await fixture([], undefined, false, false, ["foo.*", "foo-bar.*"]);
  const selectedTargets: AgentRunTool[] = [];
  for (const [name, toolName, visibility] of [["foo-bar", "baz", "modules"], ["foo", "bar-baz", "owner"]] as const) {
    const module = await f.db.module.create({ data: { workspaceId: f.workspaceId, name, status: "active", activeHash: "v1" } });
    await installTestModuleVersion(f.ports, module, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"],
      effects: [], tools: [tool(toolName, [visibility])] }));
    selectedTargets.push({ moduleId: module.id, tool: toolName, direct: visibility === "owner" });
  }
  const selected = await selectContextTools(f.ports, f.principal, selectedTargets);
  expect(selected.entries.map(entry => [entry.name, entry.module.name, entry.direct])).toEqual([["m_foo_bar_baz", "foo-bar", false]]);
});

test("user tool discovery only returns routes selectable despite generated-name collisions", async () => {
  const f = await fixture([], undefined, false, false, ["app.*", "app-alpha.*"]);
  for (const [name, toolName] of [["app-alpha", "echo"], ["app", "alpha-echo"]] as const) {
    const module = await f.db.module.create({ data: { workspaceId: f.workspaceId, name, status: "active", activeHash: "v1" } });
    await installTestModuleVersion(f.ports, module, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"],
      effects: [], tools: [tool(toolName, ["owner"])] }));
  }
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  const query = { query: "echo" };
  const reference = (await callSync(f.ports, origin, "modules.tools", query)).output as { items: unknown[] };
  expect(reference.items).toHaveLength(2);
  const visible = (await callSync(f.ports, origin, "modules.tools", { ...query, audience: "user" })).output as { items: { target: AgentRunTool }[] };
  expect(visible.items).toHaveLength(1);
  const selected = await selectContextTools(f.ports, f.principal, visible.items.map(item => item.target));
  expect(selected.entries.map(entry => entry.name)).toEqual(["m_app_alpha_echo"]);
});

test("applications can read interface metadata without delegating the directory to a model", async () => {
  const f = await fixture(["modules.describe"]);
  expect(f.context.entries.map(entry => entry.name)).toEqual(["m_modules_describe"]);
  await expect(selectContextTools(f.ports, f.principal, ["modules.tools"])).rejects.toMatchObject({ code: "forbidden" });
});

test("approvals.request is available to applications but cannot be selected or delegated synchronously", async () => {
  const f = await fixture(["approvals.status"]);
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller };
  expect(f.context.catalog.map(tool => tool.name)).toEqual(["m_approvals_status"]);
  await expect(selectContextTools(f.ports, f.principal, ["approvals.request"])).rejects.toMatchObject({ code: "forbidden" });
  await expect(callWithToolDelegations(f.ports, origin, { target: { moduleId: f.other.id, tool: "relay" },
    args: {}, delegations: { reference: "approvals.request" } })).rejects.toMatchObject({ code: "forbidden" });
  const query = "approvals.request";
  expect((await callSync(f.ports, origin, "modules.tools", { query })).output).toMatchObject({ items: [{ target: query }] });
  expect((await callSync(f.ports, origin, "modules.tools", { query, audience: "user" })).output).toMatchObject({ items: [] });
  await f.db.agentRunAdmission.update({ where: { runId: f.run.id }, data: { targets: [
    { target: query, moduleId: "system:approvals" }, { target: "approvals.status", moduleId: "system:approvals" },
  ] } });
  await expect(contextRunTools(f.ports, f.run)).rejects.toMatchObject({ code: "forbidden" });
});

test("[KERNEL-245] Agent tools require a live generation even with an empty catalog", async () => {
  const f = await fixture([], undefined, true);
  expect((await contextRunTools(f.ports, f.run))?.catalog).toEqual([]);
  await f.db.module.update({ where: { id: f.origin.id }, data: { runtimeHold: "restore" } });
  await expect(contextRunTools(f.ports, f.run)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where: { id: f.origin.id }, data: { runtimeHold: null } });
  await f.db.workspace.update({ where: { id: f.workspaceId }, data: { publicationId: null } });
  await expect(contextRunTools(f.ports, f.run)).rejects.toMatchObject({ code: "forbidden" });
});

test("an ordinary module can delegate its own tool for one synchronous call", async () => {
  registerToolDelegations();
  const f = await fixture([]), origin = kernelOrigin(f.workspaceId);
  const target = { moduleId: f.origin.id, tool: "delegate" };
  const caller = f.context.caller, delegate = { kind: "module", moduleId: f.other.id, hash: f.other.activeHash, module: f.other.name };
  const reply = await callSync(f.ports, origin, target, { moduleId: f.origin.id, recipientId: f.other.id });
  expect(reply.output).toMatchObject({ result: { output: { first: { result: { output: { caller, delegate } } },
    second: { result: { output: { caller, delegate } } } } } });
  expect(await f.db.moduleInvocation.count({ where: { tool: "capture" } })).toBe(1);
  const { reference } = (reply.output as { result: { output: { reference: string } } }).result.output;
  const replay = await callSync(f.ports, origin, { moduleId: f.other.id, tool: "relay" }, { reference });
  expect(replay.output).toMatchObject({ first: { error: { code: "forbidden" } } });
  await f.db.module.update({ where: { id: f.other.id }, data: { status: "disabled" } });
  expect((await callSync(f.ports, origin, target, { moduleId: f.origin.id, recipientId: f.other.id })).output).toMatchObject({ result: { output: { reference } } });
});

test("provider discovery honors exact declared uses and Run catalogs stay bound to selected tools", async () => {
  const f = await fixture(["context-origin.capture"], undefined, false, true);
  const origin = { ...kernelOrigin(f.workspaceId), caller: { kind: "module" as const, module: f.other.name, moduleId: f.other.id, hash: f.other.activeHash! } };
  const list = (await callSync(f.ports, origin, "modules.tools", { query: "context-origin", limit: 100 })).output as { items: { target: unknown }[] };
  expect(list.items.map(item => item.target)).toEqual([{ moduleId: f.origin.id, tool: "observe" }]);
  await expect(callSync(f.ports, origin, "modules.tools", { target: { moduleId: f.origin.id, tool: "capture" } }))
    .rejects.toMatchObject({ code: "not_found" });
  const gateway = createTools(f.ports);
  expect((await gateway.catalog(f.run.token)).map(item => item.name)).toEqual(["m_context_origin_capture"]);
  await expect(gateway.call(f.run.token, "m_context_origin_observe", {})).rejects.toMatchObject({ code: "forbidden" });
  expect(await gateway.call(f.run.token, "m_context_origin_capture", {})).toMatchObject({ result: { caller: f.context.caller } });
});

test("the Provider manifest restricts direct calls before registration while the Run grants a bound reference", async () => {
  registerToolDelegations();
  const f = await fixture(["context-origin.capture"], undefined, false, true);
  const provider = { kind: "module" as const, moduleId: f.other.id, module: f.other.name, hash: f.other.activeHash! };
  const origin = { ...kernelOrigin(f.workspaceId), caller: provider };
  const grant = retainToolDelegation(f.ports, { workspaceId: f.workspaceId, authorizer: f.context.caller, recipient: provider,
    target: "context-origin.capture", async invoke({ args, key, delegate, active }) {
      const result = await createTools(f.ports).call(f.run.token, "m_context_origin_capture", args, { key,
        delegate: { caller: delegate, hash: f.origin.activeHash!, active } });
      return result.result;
    } });
  try {
    await expect(callSync(f.ports, origin, { moduleId: f.origin.id, tool: "capture" }, {})).rejects.toMatchObject({ code: "forbidden" });
    await expect(callSync(f.ports, origin, { moduleId: f.origin.id, tool: "observe" }, {})).resolves.toHaveProperty("output");
    const request = { reference: grant.reference, args: {}, key: "one" };
    const invoke = (candidate = origin) => callSync(f.ports, candidate, "tool-delegation.invoke", request);
    await expect(invoke({ ...origin, caller: f.context.caller })).rejects.toMatchObject({ code: "forbidden" });
    await f.db.workspace.update({ where: { id: f.run.workspaceId }, data: { settings: { runLimits: { maxChronaToolCalls: 240 } } } });
    await f.db.run.update({ where: { id: f.run.id }, data: { toolCalls: Array.from({ length: 240 }, () => ({ tool: "prior", ok: true })) } });
    const concurrent = await Promise.allSettled([invoke(), invoke()]);
    expect(concurrent.flatMap(reply => reply.status === "fulfilled" ? [reply.value.output] : [])).toContainEqual({ caller: f.context.caller, delegate: provider });
    for (const reply of concurrent) if (reply.status === "rejected") expect(reply.reason).toMatchObject({ code: "unknown" });
    expect((await invoke()).output).toEqual({ caller: f.context.caller, delegate: provider });
    await expect(callSync(f.ports, origin, "tool-delegation.invoke", { ...request, args: { different: true } })).rejects.toMatchObject({ code: "conflict" });
    expect(await f.db.moduleInvocation.count({ where: { tool: "capture" } })).toBe(1);
    expect((await callSync(f.ports, origin, "tool-delegation.invoke", { ...request, key: "next-call" })).output)
      .toEqual({ caller: f.context.caller, delegate: provider });
    expect(await f.db.moduleInvocation.count({ where: { tool: "capture" } })).toBe(2);
    await f.db.run.update({ where: { id: f.run.id }, data: { cancelRequestedAt: new Date() } });
    await expect(invoke()).rejects.toMatchObject({ code: "forbidden" });
  } finally { grant.release(); }
});

test("[KERNEL-248] a Run cancelled during application startup cannot first deliver its tool", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await fixture(["context-origin.capture"], async () => { started.resolve(); await release.promise; });
  const result = f.invoke("m_context_origin_capture");
  try {
    await started.promise;
    await f.db.run.update({ where: { id: f.run.id }, data: { cancelRequestedAt: new Date() } });
  } finally { release.resolve(); }
  await expect(result).rejects.toThrow("Agent run is no longer active");
  expect(await f.db.moduleInvocation.findFirst({ where: { tool: "capture" } })).toBeNull();
  expect(await f.db.runEvent.findFirstOrThrow({ where: { runId: f.run.id, kind: "tool-result" } })).toMatchObject({ payload: { value: { status: "failed" } } });
});

test("keyless system reads in an admitted Run return live results without invocation or tool-result rows", async () => {
  const f = await fixture(["modules.list"]);
  const before = await f.db.runEvent.count({ where: { runId: f.run.id, kind: "tool-result" } });
  const reply = await f.invoke("m_modules_list");
  expect(reply).toMatchObject({ result: { items: expect.arrayContaining([expect.objectContaining({ id: f.origin.id })]) } });
  expect(await f.db.moduleInvocation.count({ where: { target: "modules", tool: "list" } })).toBe(0);
  expect(await f.db.runEvent.count({ where: { runId: f.run.id, kind: "tool-result" } })).toBe(before);
});

test("[KERNEL-248] detached entry preserves the original principal for self-owned and cross-module tools", async () => {
  const f = await fixture();
  const caller = { ...f.principal.caller, module: f.origin.name };
  expect(f.run).toMatchObject({ deadlineAt: null, leaseUntil: null });
  expect(await createTools(f.ports).call(f.run.token, "m_context_origin_observe", {}, { timeoutSeconds: 5 })).toEqual({ result: { caller } });
  expect(await f.invoke("m_context_origin_observe")).toEqual({ result: { caller } });
  // The peer can call back into the original module: that module has no waiting event.
  expect(await f.invoke("m_context_peer_back")).toMatchObject({ result: { result: { output: { caller: { kind: "module", moduleId: f.other.id, module: f.other.name, hash: f.other.activeHash } } } } });
  expect(await f.db.moduleInvocation.count({ where: { runId: f.run.id } })).toBe(0);
  expect(await f.db.runEvent.count({ where: { runId: f.run.id, kind: "tool-result" } })).toBe(3);
});

test("a Run ID cannot change ordinary sync routing; nested self and cross-module cycles remain blocked", async () => {
  const f = await fixture();
  const origin = { ...kernelOrigin(f.workspaceId), caller: f.context.caller, run: { executionRunId: f.run.id } };
  await expect(callSync(f.ports, origin, "context-origin.observe", {})).rejects.toMatchObject({ code: "cycle" });
  expect(await f.invoke("m_context_origin_self")).toMatchObject({ result: { error: { code: "cycle" } } });
  expect(await f.invoke("m_context_origin_bounce")).toMatchObject({ result: { result: { output: { error: { code: "cycle" } } } } });
  // The private entry proof was not retained or propagated after either call.
  await expect(callSync(f.ports, origin, "context-origin.observe", {})).rejects.toMatchObject({ code: "cycle" });
});

test("detached entry requires a real Run and its exact workspace and current module identity", async () => {
  const f = await fixture();
  const before = await f.db.moduleInvocation.count();
  const candidates = [
    { ...f.context, runId: "selection-only-no-model" },
    { ...f.context, runId: undefined as unknown as string },
    { ...f.context, workspaceId: undefined as unknown as string },
    { ...f.context, workspaceId: "another-workspace" },
    ...[{ moduleId: f.other.id }, { hash: "another-hash" }, { module: f.other.name }].map(change => ({ ...f.context, caller: { ...f.context.caller, ...change } })),
  ];
  for (const candidate of candidates) await expect(f.invoke("m_context_origin_observe", candidate)).rejects.toMatchObject({ code: "forbidden" });
  for (const change of [{ status: "disabled" }, { status: "active", activeHash: "replaced-v2" }]) {
    await f.db.module.update({ where: { id: f.origin.id }, data: change });
    await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "forbidden" });
  }
  expect(await f.db.moduleInvocation.count()).toBe(before);
});

test("detached entry uses persisted selection and never acquires owner mutation rights", async () => {
  const f = await fixture();
  const before = await f.db.moduleInvocation.count();
  const extra = await selectContextTools(f.ports, f.principal, ["context-origin.unselected"]);
  const forged = { ...f.context, entries: [...f.context.entries, ...extra.entries] };
  await expect(f.invoke("m_context_origin_unselected", forged)).rejects.toMatchObject({ code: "forbidden" });
  await expect(selectContextTools(f.ports, f.principal, ["context-origin.mutate"])).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.invoke("m_context_origin_mutate")).rejects.toMatchObject({ code: "forbidden" });
  await f.db.agentRunAdmission.update({ where: { runId: f.run.id }, data: { targets: [] } });
  await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.moduleInvocation.count()).toBe(before);
});

test("ended, unclaimed, expired and cancelled Runs cannot admit detached tools", async () => {
  const f = await fixture();
  const before = await f.db.moduleInvocation.count();
  for (const status of ["queued", "finished", "cancelled"]) {
    await f.db.run.update({ where: { id: f.run.id }, data: { status } });
    await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "forbidden" });
  }
  for (const data of [
    { status: "running", deadlineAt: new Date(0), leaseUntil: f.run.leaseUntil },
    { status: "running", deadlineAt: f.run.deadlineAt, leaseUntil: new Date(0) },
  ]) {
    await f.db.run.update({ where: { id: f.run.id }, data });
    await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "forbidden" });
  }
  await f.db.run.update({ where: { id: f.run.id }, data: { status: "running", deadlineAt: f.run.deadlineAt, leaseUntil: f.run.leaseUntil } });
  await f.db.run.update({ where: { id: f.run.id }, data: { cancelRequestedAt: new Date() } });
  await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.moduleInvocation.count()).toBe(before);
});

test("[KERNEL-248] audit retention does not change context ownership, admitted tools or fixed command receipts", async () => {
  const f = await fixture();
  await f.db.audit.deleteMany();
  const replay = await admitContextPrimitive(f.ports, f.principal, "run", f.request);
  expect(replay).toMatchObject({ contextId: f.run.sessionId, runId: f.run.id, status: "queued" });
  expect((await contextRunTools(f.ports, f.run))?.caller).toEqual(f.context.caller);
  expect(await f.invoke("m_context_origin_observe")).toMatchObject({ result: { caller: f.context.caller } });
  expect(await f.db.moduleInvocation.count({ where: { runId: f.run.id } })).toBe(0);
  const event = await f.db.runEvent.findFirstOrThrow({ where: { runId: f.run.id, kind: "tool-result" } });
  expect(runToolResultSchema.safeParse((event.payload as { value: unknown }).value).success).toBe(true);
  expect(event.payload).toMatchObject({ type: "tool-result", value: { runId: f.run.id, target: { moduleId: f.origin.id, tool: "observe" }, moduleId: f.origin.id, hash: f.origin.activeHash, status: "succeeded", outputState: "complete", output: { caller: f.context.caller } } });
  const page = await agent.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: { ...f.principal.caller, module: f.origin.name } }, "read", { runId: f.run.id, view: "normalized", limit: 10, waitMs: 0 }) as { items: { sequence: number; payload: unknown }[] };
  expect(page.items).toEqual([expect.objectContaining({ sequence: event.sequence, payload: event.payload })]);
});

test("[KERNEL-064] [KERNEL-248] a receipt persistence failure cannot turn an executed tool into retryable failure or fabricated success", async () => {
  const f = await fixture();
  await f.db.$executeRawUnsafe("CREATE TRIGGER fail_tool_receipt BEFORE INSERT ON RunEvent BEGIN SELECT RAISE(ABORT, 'Synthetic event storage failure'); END");
  await expect(f.invoke("m_context_origin_observe")).rejects.toMatchObject({ code: "unknown" });
  const call = await f.db.moduleInvocation.findFirstOrThrow({ where: { runId: f.run.id, target: f.origin.name, tool: "observe" } });
  expect(call).toMatchObject({ status: "running", targetModuleId: f.origin.id, targetHash: f.origin.activeHash });
  await f.db.$executeRawUnsafe("DROP TRIGGER fail_tool_receipt");
  await createRuns(f.ports, f.workspaceId).finish(f.run.id, { outcome: "failed", sessionId: null, error: "Provider disconnected" }, { stopEvidence: "provider_exited" });
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: call.id } })).toMatchObject({ status: "unknown" });
  expect(await f.db.moduleRun.count({ where: { moduleId: f.origin.id, triggerId: "tool:observe" } })).toBe(0);
  expect(await f.db.runEvent.findFirstOrThrow({ where: { runId: f.run.id, kind: "tool-result" } })).toMatchObject({ payload: { value: { callId: call.id, status: "unknown", outputState: "omitted" } } });
});
