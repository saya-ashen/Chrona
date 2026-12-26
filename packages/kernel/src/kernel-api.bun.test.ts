import { installTestModuleVersion } from "./__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import { fenceAgentModule } from "./agent/module-drain";
import { handleModuleCall } from "./modules/module-effects";
import { createApprovals } from "./approvals";
import { mkdtemp, rm } from "node:fs/promises";
import { APPROVAL_STATUSES, moduleCallSchema, moduleManifestSchema } from "@chrona/contracts/steward";
import { testDb } from "./__testing__/test-db";
import { registerSystemModules } from "./system/system-modules";
import { callSync, enqueueCall, kernelOrigin, listSystemModules, callStatus, runDueCalls } from "./modules/module-calls";
import { testModuleProcess } from "./__testing__/module-test-process";
import { moduleSupervisor } from "./modules/module-supervisor";
import { drainTimers } from "./timers/timers";
import { registerLocalRuntime } from "./execution/local-runtime";
import type { StewardPorts } from "./ports";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function publishFixture(f: Awaited<ReturnType<typeof fixture>>, snapshot: { sources: Record<string, string>; managed?: Record<string, string> }) {
  const { moduleContext } = await import("./modules/module-context");
  const { buildGeneration } = await import("./modules/generation-store");
  const { activateGeneration } = await import("./modules/module-generation");
  const context = moduleContext(f.ports, f.workspace.id);
  const rows = await f.db.module.findMany({ where: { workspaceId: f.workspace.id } });
  const target = await buildGeneration(context, snapshot, Object.fromEntries(rows.map(row => [row.name, row.activeHash!])));
  return activateGeneration(context, target.id);
}
async function fixture(handler?: Parameters<typeof testModuleProcess>[0]) {
  registerSystemModules();
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-api-");
  const workspace = await db.workspace.create({ data: { name: "public API" } });
  let time = Date.parse("2026-11-10T12:00:00Z");
  const received: unknown[] = [];
  const peer = testModuleProcess(async (event, call, input) => { received.push(event.trigger); return handler ? handler(event, call, input) : { result: { ok: true } }; });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(time), sandbox: { available: true, isolated: true, startModule: peer.startModule } };
  cleanup.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  async function app(name: string, admin = false, uses = ["*"]) {
    const row = await db.module.create({ data: { workspaceId: workspace.id, name, dataSchema: 1, activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, admin, uses, keepAlive: true, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "observe", description: "Observe", visibility: ["modules", "owner"], parameters: { type: "object", properties: {} }, output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! } };
    return { row, origin, manifest };
  }
  return { db, ports, workspace, app, received, advance: (ms: number) => { time += ms; }, owner: { ...kernelOrigin(workspace.id), caller: { kind: "owner" as const, via: null } } };
}

test("[KERNEL-001] [KERNEL-208] eight public namespaces expose exactly 56 tools; old names are rejected", async () => {
  const f = await fixture();
  expect(listSystemModules().map(row => row.name).sort()).toEqual(["activity", "agent", "approvals", "config", "modules", "secrets", "settings", "timers"]);
  expect(listSystemModules().flatMap(row => row.tools)).toHaveLength(56);
  expect(listSystemModules().find(row => row.name === "agent")?.tools.map(tool => tool.name).sort()).toEqual(["inspect", "native", "providers", "prune", "read", "recover", "register", "run", "stop", "write"]);
  for (const target of ["modules.rollback", "modules.reference", "modules.diagnostics", "modules.admit-candidates", "modules.candidate-check"]) await expect(callSync(f.ports, f.owner, target, {})).rejects.toMatchObject({ code: "not_found" });
  const page = await callSync(f.ports, f.owner, "modules.list", { limit: 1 });
  expect(page.output).toMatchObject({ items: [], nextCursor: null });
});

test("[CONFIG-003] Chat Agent previews an exact TypeScript edit, preserves the draft and applies once", async () => {
  const { withAgentContextEntry } = await import("./agent/agent-context-entry");
  const { readFile, mkdir } = await import("node:fs/promises");
  const f = await fixture(), chat = await f.app("chat");
  const dir = f.ports.configDir = f.ports.dataDir + "/configuration";
  await mkdir(dir);
  const source = '// keep\nconst zone = "UTC";\nexport default {kernel:{timezone:zone},modules:{chat:{}}};';
  await publishFixture(f, { sources: { "chrona.config.ts": source } });
  const run = await f.db.run.create({ data: { workspaceId: f.workspace.id, lane: "background", trigger: "message",
    status: "running", provider: "offline", tokenHash: "config-test", cwd: f.ports.dataDir, prompt: "" } });
  const origin = { ...chat.origin, run: { executionRunId: run.id } };
  await expect(callSync(f.ports, origin, "config.read", {})).rejects.toMatchObject({ code: "forbidden" });
  const agentCall = (tool: string, args: Record<string, unknown>) =>
    withAgentContextEntry(f.ports, origin, () => callSync(f.ports, origin, tool, args));
  const read = await agentCall("config.read", {});
  const { revision, baseline } = read.output as Record<string, string>;
  const patch = { revision, baseline, edits: [{ file: "chrona.config.ts", oldText: '"UTC"', newText: '"Asia/Tokyo"' }] };
  const result = await agentCall("config.edit", patch);
  expect((await agentCall("config.preview", patch)).output).toEqual(result.output);
  const { generation } = result.output as { generation: { planId: string } };
  expect(generation).toMatchObject({ kernelChanges: ["timezone"] });
  const disk = () => readFile(dir + "/chrona.config.ts", "utf8");
  expect(await disk()).toBe(source);
  const apply = { ...patch, planId: generation.planId };
  await expect(callSync(f.ports, f.owner, "config.apply", { ...apply, planId: "0".repeat(64) })).rejects.toThrow();
  await agentCall("config.apply", apply);
  expect(await disk()).toBe(source.replace("UTC", "Asia/Tokyo"));
  await expect(callSync(f.ports, f.owner, "config.apply", apply)).rejects.toThrow("Configuration changed");
});

test("[KERNEL-236] [KERNEL-228] managed changes use published source ownership and compare both revisions", async () => {
  const f = await fixture(), web = await f.app("web", true);
  const probe = await f.app("probe");
  const source = { sources: { "chrona.config.ts": "export const systemConfig = {modules:{web:{}, ...managedModules()}};",
    "probe.ts": "export const moduleConfig = {};" }, managed: { probe: "probe.ts" } };
  const preview = async (generation: unknown) => {
    const { output } = await callSync(f.ports, web.origin, "modules.compatibility", { generation });
    return (output as { generation: { revision: string; planId: string; baseline: string } }).generation;
  };
  const first = await preview(source);
  const { baseline } = await publishFixture(f, source);
  const published = await f.db.publication.count();
  const change = { name: "probe", replacement: "export const moduleConfig = {enabled: false};" };
  const patch = { baseline, revision: first.revision, change };
  expect(await preview(patch)).toMatchObject({ changes: [{ name: "probe", enabled: false }] });
  expect(await preview({ ...patch, change: [change] })).toEqual(await preview(patch));
  await expect(preview({ ...patch, change: [change, change] })).rejects.toThrow("distinct");
  const rewritten = { baseline, sources: { "chrona.config.ts": "export const systemConfig = {modules:{web:{},probe:{}}};" } };
  const fresh = await preview(rewritten);
  await expect(callSync(f.ports, web.origin, "modules.switch", { generation: rewritten, planId: fresh.planId }, { key: "replace" }))
    .rejects.toThrow("managed");
  const managed = { ...patch, change: { ...change, replacement: "// retained\nexport const moduleConfig = {};" } };
  const { storeTestModuleMaterial } = await import("./__testing__/module-release-test-fixture");
  const manifest = { ...probe.manifest, version: "0.2.0" };
  const newer = await storeTestModuleMaterial(f.ports.dataDir + "/platform", manifest, "newer");
  await f.db.moduleVersion.create({ data: { moduleId: probe.row.id, hash: newer, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  const revised = await preview(managed);
  expect(newer).not.toBe(probe.row.activeHash);
  expect(revised).toMatchObject({ changes: [] });
  expect(revised.revision).not.toBe(first.revision);
  await expect(preview({ ...patch, change: { ...change, name: "web" } })).rejects.toThrow("explicitly managed");
  expect(await preview({ baseline, revision: first.revision, kernel: { timezone: "UTC" } })).toMatchObject({ kernelChanges: ["timezone"] });
  await expect(preview({ ...patch, baseline: first.baseline })).rejects.toThrow("generation changed");
  await expect(preview({ ...patch, revision: "0".repeat(64) })).rejects.toThrow("revision changed");
  expect(await f.db.publication.count()).toBe(published);
  const reply = await callSync(f.ports, web.origin, "modules.switch", { generation: managed, planId: revised.planId }, { key: "managed" });
  expect(reply.output).toMatchObject({ status: "configured" });
  const current = await preview(source);
  await expect(preview(patch)).rejects.toThrow("generation changed");
  await expect(preview({ ...patch, baseline: current.baseline })).rejects.toThrow("revision changed");
});

test("[KERNEL-239] stateless failure cannot replace one member of a generation", async () => {
  const { moduleContext } = await import("./modules/module-context");
  const { recordModuleActivation, updateModuleEvolution } = await import("./modules/module-evolution");
  const { currentGeneration, previewSource, switchSource } = await import("./modules/generation-preview");
  const f = await fixture(), context = moduleContext(f.ports, f.workspace.id);
  async function prepare(name: string) {
    const tool = await f.app(name), manifest = { ...tool.manifest, keepAlive: false, uses: [], stateless: true as const,
      tools: tool.manifest.tools.map(item => ({ ...item, readOnly: true as const })) };
    const old = await installTestModuleVersion(f.ports, tool.row, manifest, "old");
    const hash = await installTestModuleVersion(f.ports, tool.row, { ...manifest, version: "0.2.0" }, "new");
    const moduleId = tool.row.id, workspaceId = f.workspace.id;
    await f.db.module.update({ where: { id: moduleId }, data: { activeHash: old, dataSchema: 1 } });
    const { activationId } = await recordModuleActivation(context, f.db, { moduleId, hash: old, previousHash: null });
    await updateModuleEvolution(f.db, { workspaceId, moduleId, hash: old, activationId, capability: "tool:observe", now: f.ports.now() });
    return { moduleId, old, hash };
  }
  const left = await prepare("left"), right = await prepare("right");
  const source = { sources: { "chrona.config.ts": "export const systemConfig = " + JSON.stringify({ modules: {
    left: {}, right: {},
  } }) } };
  await publishFixture(f, source);
  const { generation } = await previewSource(f.ports, f.workspace.id, source);
  await switchSource(f.ports, f.workspace.id, source, generation.planId, "user");
  f.ports.sandbox!.startModule = () => { throw new Error("fixture start failure"); };
  const fail = (hash: string) => moduleSupervisor(f.ports).deliver(left.moduleId, hash, { trigger: {
    kind: "tool", id: "observe", args: {}, caller: { kind: "owner", via: null }, firedAt: f.ports.now().toISOString(),
  }, params: {}, now: f.ports.now().toISOString() });
  await expect(fail(left.hash)).rejects.toThrow();
  const active = async (id: string) => (await f.db.module.findUniqueOrThrow({ where: { id } })).activeHash;
  expect(await active(left.moduleId)).toBe(left.hash);
  expect(await active(right.moduleId)).toBe(right.hash);
  expect(await currentGeneration(f.ports, f.workspace.id)).toMatchObject({ last: { status: "failed", current: true } });
  expect(await f.db.audit.count({ where: { kind: "module_rollback" } })).toBe(0);
});

test("[KERNEL-232] [KERNEL-226] online switch binds the preview, refuses other admins and leaves stateful apps on their version", async () => {
  const f = await fixture(), web = await f.app("web", true), other = await f.app("other", true), tool = await f.app("probe");
  const stateless = { ...tool.manifest, keepAlive: false, uses: [], stateless: true as const,
    tools: tool.manifest.tools.map(item => ({ ...item, readOnly: true as const })) };
  const old = await installTestModuleVersion(f.ports, tool.row, stateless, "old");
  const hash = await installTestModuleVersion(f.ports, tool.row, { ...stateless, version: "0.2.0" }, "new");
  await f.db.module.update({ where: { id: tool.row.id }, data: { activeHash: old, dataSchema: 1 } });
  const generation = { sources: { "chrona.config.ts": "export const systemConfig = " + JSON.stringify({ modules: { web: {}, other: {}, probe: {} } }) } };
  await publishFixture(f, generation);
  const published = await f.db.publication.count();
  const preview = await callSync(f.ports, web.origin, "modules.compatibility", { generation });
  const { planId } = (preview.output as { generation: { planId: string } }).generation;
  const apply = (origin: typeof web.origin, key: string, plan = planId) =>
    callSync(f.ports, origin, "modules.switch", { generation, planId: plan }, { key });
  await expect(apply(other.origin, "other")).rejects.toMatchObject({ code: "forbidden" });
  await expect(apply(web.origin, "wrong", "b".repeat(64))).rejects.toThrow();
  expect((await apply(web.origin, "exact")).output).toMatchObject({ status: "awaiting-verification" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: tool.row.id } })).activeHash).toBe(hash);
  const latest = await callSync(f.ports, web.origin, "modules.compatibility", { currentGeneration: true });
  expect(latest.output).toMatchObject({ generation: { last: { planId,
    observations: ["other", "probe", "web"].map(name => ({ name, status: "awaiting-verification" })) } } });
  expect(JSON.stringify(latest.output)).not.toContain("systemConfig");
  await expect(apply(web.origin, "stale")).rejects.toThrow();
  const stateful = { sources: { "chrona.config.ts": "export const systemConfig = " +
    JSON.stringify({ modules: { web: {}, other: {}, probe: { hash: tool.row.activeHash } } }) } };
  const again = await callSync(f.ports, web.origin, "modules.compatibility", { generation: stateful });
  const reviewed = (again.output as { generation: { planId: string } }).generation;
  await expect(callSync(f.ports, web.origin, "modules.switch", { generation: stateful, planId: reviewed.planId }, { key: "unsafe" }))
    .rejects.toThrow("maintenance");
  expect(await f.db.publication.count()).toBe(published + 1);
  const selected = (latest.output as { generation: { history: { generationId: string }[]; baseline: string } }).generation;
  const historical = { generationId: selected.history[1]!.generationId, baseline: selected.baseline };
  expect(historical).toEqual({ generationId: expect.stringMatching(/^[a-f0-9]{64}$/), baseline: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const review = (await callSync(f.ports, web.origin, "modules.compatibility", { generation: historical })).output as {
    generation: { planId: string; maintenance: boolean } };
  expect(review.generation.maintenance).toBe(false);
  const restore = (planId: string) => callSync(f.ports, web.origin, "modules.switch", { generation: historical, planId }, { key: crypto.randomUUID() });
  await expect(restore(planId)).rejects.toThrow("fresh plan");
  const count = await f.db.generation.count();
  expect((await restore(review.generation.planId)).output).toMatchObject({ generationId: historical.generationId });
  expect(await f.db.generation.count()).toBe(count);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: tool.row.id } })).activeHash).toBe(old);
  await expect(restore(review.generation.planId)).rejects.toThrow("generation changed");
});

test("[KERNEL-225] online source preview uses the installed baseline without publishing or returning private source", async () => {
  const f = await fixture(), viewer = await f.app("viewer", false, ["modules.compatibility"]), web = await f.app("web", true);
  const sources = { "chrona.config.ts": "// private draft\nexport const systemConfig = {modules:{viewer:{enabled:false},web:{}}}" };
  const preview = (origin: typeof viewer.origin, baseline?: string) =>
    callSync(f.ports, origin, "modules.compatibility", { generation: { sources, baseline } });
  await expect(preview(viewer.origin)).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, viewer.origin, "modules.compatibility", { currentGeneration: true })).rejects.toMatchObject({ code: "forbidden" });
  const config = { settingsModuleId: viewer.row.id };
  await expect(callSync(f.ports, viewer.origin, "modules.compatibility", config)).rejects.toMatchObject({ code: "forbidden" });
  const before = await callSync(f.ports, web.origin, "modules.compatibility", { currentGeneration: true });
  const published = await f.db.publication.count();
  expect(before.output).toMatchObject({ generation: { last: { current: true } } });
  const result = await preview(web.origin);
  expect(result.output).toMatchObject({ generation: { changes: [{ name: "viewer", enabled: false }], baseline: expect.any(String) } });
  expect(JSON.stringify(result.output)).not.toContain("private draft");
  await expect(preview(web.origin, "a".repeat(64))).rejects.toMatchObject({ code: "conflict" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: viewer.row.id } })).status).toBe("active");
  expect(await f.db.publication.count()).toBe(published);
});

test("[KERNEL-209] preflight reads actual contracts without submitting or changing versions", async () => {
  const f = await fixture(), viewer = await f.app("viewer", false, ["modules.compatibility"]);
  const manifest = { ...viewer.manifest, requires: { "shell.pages": "^1.2.0" } };
  const check = async (offline: boolean) => (await callSync(f.ports, viewer.origin, "modules.compatibility", { manifest, offline })).output;
  expect(await check(true)).toEqual({ blockers: [], warnings: [] });
  expect(await check(false)).toMatchObject({ blockers: [expect.stringContaining("shell.pages")] });
  const candidates = [{ name: "viewer", requires: manifest.requires }, { name: "shell", provides: { pages: "1.3.0" } }];
  expect((await callSync(f.ports, viewer.origin, "modules.compatibility", { candidates })).output)
    .toMatchObject({ plan: { order: ["shell", "viewer"], blocked: [] } });
  expect(await f.db.moduleVersion.count()).toBe(1);
  const shell = await f.app("shell");
  await installTestModuleVersion(f.ports, shell.row, { ...shell.manifest, provides: { pages: "1.3.0" } }, "with-pages");
  expect(await check(false)).toEqual({ blockers: [], warnings: [] });
  await installTestModuleVersion(f.ports, viewer.row, manifest, "dependent");
  await expect(fenceAgentModule(f.ports, f.workspace.id, shell.row.id)).rejects.toThrow("viewer requires shell.pages");
  expect((await f.db.module.findUniqueOrThrow({ where: { id: shell.row.id } })).executionFenceAt).toBeNull();
});

test("[KERNEL-209] optional integrations stop accepting calls across an incompatible change", async () => {
  const f = await fixture(), reader = await f.app("reader", false, ["shell.observe"]), shell = await f.app("shell");
  reader.origin.caller.hash = await installTestModuleVersion(f.ports, reader.row, { ...reader.manifest, optional: { "shell.pages": "^1" } }, "optional");
  const provide = (pages: string) => installTestModuleVersion(f.ports, shell.row, { ...shell.manifest, provides: { pages },
    tools: shell.manifest.tools.map(tool => ({ ...tool, contract: "pages" })) }, pages);
  await provide("2.0.0");
  await expect(callSync(f.ports, reader.origin, "shell.observe", {})).rejects.toMatchObject({ code: "forbidden" });
  await provide("1.2.0");
  expect((await callSync(f.ports, reader.origin, "shell.observe", {})).output).toEqual({ ok: true });
});

test("[KERNEL-208] only privileged callers can request registration for the exact active version", async () => {
  const f = await fixture(), ordinary = await f.app("viewer"), manager = await f.app("manager", true, ["modules.register"]);
  const args = { moduleId: ordinary.row.id, hash: ordinary.row.activeHash! };
  await expect(callSync(f.ports, ordinary.origin, "modules.register", args, { key: "reject" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, manager.origin, "modules.register", { ...args, hash: "old" }, { key: "old" })).rejects.toMatchObject({ code: "conflict" });
  await expect(callSync(f.ports, f.owner, "modules.register", args, { key: "none" })).rejects.toMatchObject({ code: "conflict" });
  const hash = await installTestModuleVersion(f.ports, ordinary.row, { ...ordinary.manifest, register: true, requires: { "kernel.lifecycle": "^1.1.0" } }, "new");
  expect((await callSync(f.ports, manager.origin, "modules.register", { ...args, hash }, { key: "retry" })).output).toEqual({ requested: true });
  const supervisor = moduleSupervisor(f.ports);
  for (let i = 0; i < 100 && !supervisor.idle(); i++) await Bun.sleep(10);
  const result = await callSync(f.ports, f.owner, "modules.health", { moduleId: args.moduleId, detail: true });
  expect(result.output).toMatchObject({ items: [{ registration: { state: "ready", attempts: 1 } }] });
});

test("[REL-016] update actions require admin and a matching use, never a model grant", async () => {
  const f = await fixture(), ordinary = await f.app("viewer"), manager = await f.app("manager", true, ["settings.kernel-update"]);
  const input = { action: "status" };
  await expect(callSync(f.ports, ordinary.origin, "settings.kernel-update", input)).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, manager.origin, "settings.update-source", {})).rejects.toMatchObject({ code: "forbidden" });
  f.ports.kernelUpdate = async () => ({ phase: "idle", candidate: null, received: 0, error: null,
    current: { version: "1", digest: "0".repeat(64), commit: null, modified: true },
    preferences: { source: "official", autoCheck: true, autoInstall: false, autoDownload: false } });
  expect((await callSync(f.ports, manager.origin, "settings.kernel-update", input)).output).toMatchObject({ phase: "idle" });
  const tools = listSystemModules().find(row => row.name === "settings")!.tools;
  expect(tools.filter(tool => ["kernel-update", "update-source"].includes(tool.name)).map(tool => tool.agentCallable)).toEqual([false, false]);
});

test("[SDK-021] workspace calls use candidate permissions without granting them to the caller", async () => {
  registerLocalRuntime();
  const f = await fixture();
  const author = await f.app("writer", true, ["workspace-local.calls"]);
  const ordinary = await f.app("ordinary");
  await expect(callSync(f.ports, ordinary.origin, "workspace-local.calls", { uses: ["*"], admin: true }))
    .rejects.toMatchObject({ code: "forbidden" });
  const declaration = async (uses: string[], admin: boolean) => {
    const result = await callSync(f.ports, author.origin, "workspace-local.calls", { uses, admin });
    return (result.output as { declaration: string }).declaration;
  };
  const narrowed = await declaration(["ordinary.*", "settings.*"], false);
  expect(narrowed).toContain('"ordinary.observe"');
  expect(narrowed).toContain('"settings.get"');
  expect(narrowed).not.toContain('"settings.update"');
  expect(narrowed).not.toContain('"agent.run"');
  expect(await declaration(["*"], true)).toContain('"settings.update"');
  await expect(callSync(f.ports, author.origin, "settings.update", { timezone: "UTC" })).rejects.toMatchObject({ code: "forbidden" });
});

test("[INV-003] [KERNEL-002] [KERNEL-187] governance requires both admin and matching uses", async () => {
  const f = await fixture(), ordinary = await f.app("ordinary"), entry = await f.app("entry", true, ["settings.*"]);
  const restricted = await f.app("restricted", true, ["settings.get"]);
  await expect(callSync(f.ports, restricted.origin, "settings.update", { timezone: "UTC" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, ordinary.origin, "settings.update", { timezone: "UTC" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, entry.origin, "settings.update", { timezone: "UTC" })).rejects.toMatchObject({ code: "conflict" });
  await expect(callSync(f.ports, { ...entry.origin, beforeDelivery: async () => {
    await f.db.module.update({ where: { id: entry.row.id }, data: { status: "disabled" } });
  } }, "settings.update", { timezone: "Asia/Tokyo" })).rejects.toMatchObject({ code: "forbidden" });
  expect((await callSync(f.ports, f.owner, "settings.get", {})).output).toMatchObject({ timezone: "Asia/Shanghai" });
});

test("[KERNEL-068] [KERNEL-189] resource queries paginate app metrics and require admin for service counters", async () => {
  const f = await fixture();
  const at = f.ports.now().toISOString();
  const sample = { sampledAt: at, cpuUsageUsec: 17, memoryCurrentBytes: 1024, memoryPeakBytes: 2048 };
  f.ports.resources = { list(workspaceId) {
    return workspaceId === f.workspace.id ? ["a", "b"].map(generation => ({ ...sample, moduleId: "module", hash: "v1", generation,
        state: generation === "a" ? "running" : "finalized", startedAt: at, endedAt: generation === "a" ? null : at,
        memoryCurrentBytes: null, memoryPeakBytes: null })) : [];
  }, sample(items, includeService) {
    return { sampledAt: at, service: includeService ? { ...sample, instanceId: "test" } : null, items };
  } };
  const result = await callSync(f.ports, f.owner, "activity.resources", { limit: 1 });
  const cursor = (result.output as { nextCursor: string }).nextCursor;
  expect(typeof cursor).toBe("string");
  expect(result.output).toMatchObject({ service: { cpuUsageUsec: 17 }, items: [{ generation: "a" }] });
  expect((await callSync(f.ports, f.owner, "activity.resources", { limit: 1, cursor })).output).toMatchObject({
    items: [{ generation: "b", state: "finalized", memoryCurrentBytes: null, memoryPeakBytes: null }], nextCursor: null });
  const other = await f.db.workspace.create({ data: { name: "Isolated resources workspace" } });
  const otherOwner = { ...f.owner, workspaceId: other.id };
  expect((await callSync(f.ports, otherOwner, "activity.resources", {})).output).toMatchObject({ items: [] });
  await expect(callSync(f.ports, otherOwner, "activity.resources", { cursor })).rejects.toMatchObject({ code: "invalid" });
  await expect(callSync(f.ports, f.owner, "activity.resources", { cursor, state: "finalized" })).rejects.toMatchObject({ code: "invalid" });
  await expect(callSync(f.ports, f.owner, "activity.resources", {}, { key: "sample" })).rejects.toMatchObject({ code: "invalid" });
  const monitor = await f.app("resource-monitor", false, ["activity.resources"]);
  expect((await callSync(f.ports, monitor.origin, "activity.resources", {})).output).toMatchObject({ service: null, items: [{ generation: "a" }, { generation: "b" }] });
  const admin = await f.app("resource-admin", true, ["activity.*"]);
  expect((await callSync(f.ports, admin.origin, "activity.resources", {})).output).toMatchObject({ service: { instanceId: "test" } });
  await expect(callSync(f.ports, (await f.app("no-resource-use", true, ["activity.runtime"])).origin, "activity.resources", {})).rejects.toMatchObject({ code: "forbidden" });
  delete f.ports.resources;
  expect((await callSync(f.ports, f.owner, "activity.resources", {})).output).toMatchObject({ service: null, items: [], nextCursor: null });
});

test("public wire requires application IDs and rejects JSON-text settings", async () => {
  expect(moduleCallSchema.safeParse({ id: "1", method: "call", params: { target: "mail.search" } }).success).toBe(false);
  expect(moduleCallSchema.safeParse({ id: "1", method: "call", params: { target: { moduleId: "mail-id", tool: "search" } } }).success).toBe(true);
  const manifest = { manifestVersion: 1, version: "0.1.0", name: "strict-app", entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} }, output: {} }] };
  expect(moduleManifestSchema.safeParse({ ...manifest, tools: [{ ...manifest.tools[0], callers: ["*"] }] }).success).toBe(false);
  const { output: _output, ...undeclared } = manifest.tools[0]!;
  expect(moduleManifestSchema.safeParse({ ...manifest, tools: [undeclared] }).success).toBe(false);
  const f = await fixture();
  await expect(callSync(f.ports, f.owner, "settings.update", { settings: '{"timezone":"UTC"}' })).rejects.toMatchObject({ code: "invalid" });
});

test("keyed synchronous calls retain their result, reject parameter drift, and can be looked up after a lost reply", async () => {
  const f = await fixture(), app = await f.app("receiver");
  const target = { moduleId: app.row.id, tool: "observe" };
  const original = await callSync(f.ports, f.owner, target, {}, { key: "one" });
  expect(await callSync(f.ports, f.owner, target, {}, { key: "one" })).toEqual(original);
  expect(f.received).toHaveLength(1);
  expect(f.received[0]).toMatchObject({ call: { key: "one" } });
  expect(await callStatus(f.ports, f.owner, { target, key: "one" })).toMatchObject({ callId: original.callId, status: "succeeded", output: { ok: true } });
  await expect(callSync(f.ports, f.owner, target, { extra: true }, { key: "one" })).rejects.toMatchObject({ code: "conflict" });
});

test("timer ownership, keyed replacement, missed-occurrence coalescing and cancellation", async () => {
  const f = await fixture(), app = await f.app("clock"), other = await f.app("other");
  const input = { id: "check", schedule: { kind: "every", milliseconds: 60_000 }, payload: { action: "inspect" } };
  const original = await callSync(f.ports, app.origin, "timers.set", input, { key: "set-1" });
  expect(await callSync(f.ports, app.origin, "timers.set", input, { key: "set-1" })).toEqual(original);
  expect((await callSync(f.ports, other.origin, "timers.list", {})).output).toMatchObject({ items: [] });
  f.advance(600_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toEqual([expect.objectContaining({ kind: "timer", timerId: "check", payload: { action: "inspect" }, eventId: expect.any(String) })]);
  await drainTimers(f.ports, f.workspace.id); expect(f.received).toHaveLength(1);
  await callSync(f.ports, app.origin, "timers.cancel", { id: "check" }, { key: "cancel" });
  f.advance(120_000); await drainTimers(f.ports, f.workspace.id); expect(f.received).toHaveLength(1);
});

test("timer registration enforces the minimum interval and version drift prevents delivery", async () => {
  const f = await fixture(), app = await f.app("clock");
  await expect(callSync(f.ports, app.origin, "timers.set", { id: "fast", schedule: { kind: "every", milliseconds: 1000 } }, { key: "fast" })).rejects.toMatchObject({ code: "invalid" });
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(120_000);
  await f.db.module.update({ where: { id: app.row.id }, data: { activeHash: "clock-v2" } });
  await drainTimers(f.ports, f.workspace.id); expect(f.received).toHaveLength(0);
});

test("stored daily wake caps are ignored and the minimum interval remains configurable", async () => {
  const f = await fixture(), app = await f.app("clock");
  await f.db.workspace.update({ where: { id: f.workspace.id }, data: {
    settings: { wake: { minIntervalMs: 60_000, dailyLimit: 0, moduleDailyLimit: 0 } },
  } });
  expect((await callSync(f.ports, f.owner, "settings.get", {})).output).toMatchObject({ wake: { minIntervalMs: 60_000 } });
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } });
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  await publishFixture(f, { sources: { "chrona.config.ts": "export const systemConfig = {kernel:{wake:{minIntervalMs:120000}},modules:{clock:{}}};" } });
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  f.advance(60_000);
  await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(2);
});

test("pagination is deterministic and refuses another endpoint's cursor", async () => {
  const f = await fixture(); await f.app("alpha"); await f.app("beta");
  const first = (await callSync(f.ports, f.owner, "modules.list", { limit: 1 })).output as { items: { id: string }[]; nextCursor: string };
  const second = (await callSync(f.ports, f.owner, "modules.list", { limit: 1, cursor: first.nextCursor })).output as { items: { id: string }[]; nextCursor: string | null };
  expect(first.items).toHaveLength(1); expect(second.items).toHaveLength(1);
  expect(first.items[0]!.id).not.toBe(second.items[0]!.id); expect(second.nextCursor).toBeNull();
  await expect(callSync(f.ports, f.owner, "approvals.list", { cursor: first.nextCursor })).rejects.toMatchObject({ code: "invalid" });
});

test("lifecycle writes expose fixed operations and can be reconciled by the original key", async () => {
  const f = await fixture(), app = await f.app("managed");
  const args = { moduleId: app.row.id, reason: "user paused" };
  await expect(callSync(f.ports, f.owner, "modules.disable", args)).rejects.toMatchObject({ code: "invalid" });
  const response = await callSync(f.ports, f.owner, "modules.disable", args, { key: "pause" });
  expect(response.output).toMatchObject({ moduleId: app.row.id, status: "done" });
  expect(await callSync(f.ports, f.owner, "modules.disable", args, { key: "pause" })).toEqual(response);
  expect((await callSync(f.ports, f.owner, "modules.operation", { moduleId: app.row.id, action: "disable", key: "pause" })).output).toEqual(response.output);
  await expect(callSync(f.ports, f.owner, "modules.disable", { ...args, reason: "different" }, { key: "pause" })).rejects.toMatchObject({ code: "conflict" });
});

test("same-name reinstall cannot inherit the old target's call receipt", async () => {
  const f = await fixture(), app = await f.app("receiver");
  const original = await callSync(f.ports, f.owner, { moduleId: app.row.id, tool: "observe" }, {}, { key: "same-key" });
  await f.db.module.update({ where: { id: app.row.id }, data: { name: "retired-receiver", status: "paused", activeHash: null } });
  const replacement = await f.app("receiver");
  const fresh = await callSync(f.ports, f.owner, { moduleId: replacement.row.id, tool: "observe" }, {}, { key: "same-key" });
  expect(fresh.callId).not.toBe(original.callId); expect(f.received).toHaveLength(2);
  expect(await callStatus(f.ports, f.owner, { target: { moduleId: app.row.id, tool: "observe" }, key: "same-key" })).toMatchObject({ callId: original.callId });
});

test("[KERNEL-178] approval lists default to open, paginate by status, and reject cursors from another scope", async () => {
  const f = await fixture();
  const other = await f.db.workspace.create({ data: { name: "Other approvals workspace" } });
  const otherOwner = { ...f.owner, workspaceId: other.id };
  type Status = (typeof APPROVAL_STATUSES)[number];
  const list = async (owner: typeof f.owner, args: { status?: Status; cursor?: string | null }) =>
    (await callSync(f.ports, owner, "approvals.list", { limit: 1, ...args })).output as {
      items: { id: string; status: Status }[];
      nextCursor: string | null;
    };

  await f.db.approval.createMany({ data: APPROVAL_STATUSES.flatMap(status =>
    [f.workspace.id, other.id].flatMap(workspaceId => [1, 2].map(number => ({
      id: `${workspaceId}-${status}-${number}`,
      workspaceId,
      status,
      action: "modify_external",
      title: `Approval ${number}`,
      detail: "",
      preview: "",
      payload: { kind: "fixture" },
      createdAt: f.ports.now(),
    }))),
  ) });

  for (const requestedStatus of [undefined, ...APPROVAL_STATUSES]) {
    const status = requestedStatus ?? "open";
    const args = requestedStatus ? { status: requestedStatus } : {};
    const first = await list(f.owner, args);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await list(f.owner, { ...args, cursor: first.nextCursor });
    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(1);
    expect([...first.items, ...second.items].map(item => item.id).sort()).toEqual([
      `${f.workspace.id}-${status}-1`, `${f.workspace.id}-${status}-2`,
    ]);
    expect([...first.items, ...second.items].map(item => item.status)).toEqual([status, status]);
    expect(second.nextCursor).toBeNull();

    await expect(list(otherOwner, { ...args, cursor: first.nextCursor })).rejects.toMatchObject({ code: "invalid" });
    await expect(list(f.owner, { status: status === "open" ? "approved" : "open", cursor: first.nextCursor }))
      .rejects.toMatchObject({ code: "invalid" });
  }
});

test("repeating an approval decision returns the original; reversing it is a conflict", async () => {
  const f = await fixture();
  const approval = await f.db.approval.create({ data: { workspaceId: f.workspace.id, action: "modify_external", title: "Decide", detail: "", preview: "", payload: { kind: "fixture" } } });
  const args = { approval: approval.id, decision: "deny" };
  const first = await callSync(f.ports, f.owner, "approvals.resolve", args);
  expect((await callSync(f.ports, f.owner, "approvals.resolve", args)).output).toEqual(first.output);
  await expect(callSync(f.ports, f.owner, "approvals.resolve", { ...args, decision: "approve" })).rejects.toMatchObject({ code: "conflict" });
});

test("record pagination crosses the old 200-row window without dropping equal timestamps", async () => {
  const f = await fixture();
  await f.db.audit.createMany({ data: Array.from({ length: 215 }, (_, i) => ({ id: `record-${String(i).padStart(3, "0")}`, workspaceId: f.workspace.id, actorKey: "chrona", kind: "settings_updated", details: {}, createdAt: f.ports.now() })) });
  let cursor: string | null = null;
  const ids: string[] = [];
  do {
    const page = (await callSync(f.ports, f.owner, "activity.records", { limit: 37, ...(cursor ? { cursor } : {}) })).output as { items: { id: string }[]; nextCursor: string | null };
    ids.push(...page.items.map(row => row.id)); cursor = page.nextCursor;
  } while (cursor);
  expect(new Set(ids).size).toBe(215); expect(ids).toHaveLength(215);
});

test("run pagination includes older runs without persisting keyless read receipts", async () => {
  const f = await fixture(), web = await f.app("web", false, ["activity.runs"]);
  await f.db.run.createMany({ data: Array.from({ length: 24 }, (_, i) => ({ id: `run-${String(i).padStart(3, "0")}`, workspaceId: f.workspace.id, lane: "background", trigger: "message", status: "queued", provider: "offline", tokenHash: `token-${i}`, cwd: f.ports.dataDir, prompt: "" })) });
  await f.db.agentRunAdmission.create({ data: {
    runId: "run-012", moduleId: "origin-app", hash: "origin-hash", targets: [], attachments: [],
  } });
  await f.db.agentRunProvider.create({ data: {
    runId: "run-012", providerId: "bound-provider", moduleId: "provider-app", hash: "provider-hash",
    revision: "bound-revision", declaration: {}, providerOptions: {},
  } });
  const args = { limit: 12 };
  const first = (await callSync(f.ports, web.origin, "activity.runs", args)).output as { items: { id: string }[]; nextCursor: string };
  const second = (await callSync(f.ports, web.origin, "activity.runs", { ...args, cursor: first.nextCursor })).output as { items: { id: string }[]; nextCursor: string | null };
  expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(24); expect(second.nextCursor).toBeNull();
  expect(first.items[0]).toMatchObject({ id: "run-000", moduleId: null, providerId: null });
  expect(second.items[0]).toMatchObject({ id: "run-012", moduleId: "origin-app", providerId: "bound-provider" });
  const receipts = { workspaceId: f.workspace.id, target: "activity", tool: "runs" };
  expect(await f.db.moduleInvocation.count({ where: receipts })).toBe(0);

  const options = { key: "run-page" };
  const keyed = await callSync(f.ports, web.origin, "activity.runs", args, options);
  expect(keyed.output).toEqual(first);
  expect(await callSync(f.ports, web.origin, "activity.runs", args, options)).toEqual(keyed);
  expect(await f.db.moduleInvocation.count({ where: receipts })).toBe(1);
});

test("interrupted timer claims become unknown before any delivery and are never replayed", async () => {
  const f = await fixture(), app = await f.app("interrupted-clock");
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  const timer = await f.db.timer.findFirstOrThrow({ where: { moduleId: app.row.id,} });
  const revision = (timer.rule as { revision: string }).revision;
  await f.db.timer.update({ where: { id: timer.id }, data: { status: "running" } });
  await f.db.moduleInvocation.create({ data: { workspaceId: f.workspace.id, caller: "kernel", target: app.row.name, targetIdentity: app.row.id, tool: "timer", mode: "timer", status: "running", key: "lost-event", args: { timerId: timer.id, revision } } });
  await drainTimers(f.ports, f.workspace.id); f.advance(120_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(0);
  expect((await f.db.timer.findUniqueOrThrow({ where: { id: timer.id } })).status).toBe("unknown");
});

test("async keys bind native arguments and can be recovered by target and key before delivery", async () => {
  const f = await fixture(), app = await f.app("queued-receiver"), target = { moduleId: app.row.id, tool: "observe" };
  const input = { tx: f.db, ports: f.ports, origin: f.owner, target, raw: {} };
  const first = await enqueueCall(input, { key: "async-original" });
  expect(await enqueueCall(input, { key: "async-original" })).toMatchObject({ callId: first.callId, duplicate: true });
  await expect(enqueueCall({ ...input, raw: { changed: true } }, { key: "async-original" })).rejects.toMatchObject({ code: "conflict" });
  expect(await callStatus(f.ports, f.owner, { target, key: "async-original" })).toMatchObject({ callId: first.callId, status: "queued" });
  expect(f.received).toHaveLength(0);
});

test("a timer can cancel itself while its handler is running; its late reply cannot reactivate it", async () => {
  const f = await fixture(async (event, call) => {
    if (event.trigger.kind === "timer") await call("call", { target: "timers.cancel", args: { id: event.trigger.timerId }, key: "self-cancel" });
    return { result: { ok: true } };
  }), app = await f.app("self-cancelling-clock");
  await callSync(f.ports, app.origin, "timers.set", { id: "check", schedule: { kind: "every", milliseconds: 60_000 } }, { key: "set" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect((await callSync(f.ports, app.origin, "timers.list", {})).output).toMatchObject({ items: [{ id: "check", status: "cancelled", nextAt: null }] });
  f.advance(120_000); await drainTimers(f.ports, f.workspace.id); expect(f.received).toHaveLength(1);
});

test("a confirmed null result is replayable without executing the handler twice", async () => {
  const f = await fixture(async () => ({ result: null })), app = await f.app("null-receiver");
  await installTestModuleVersion(f.ports, app.row, { ...app.manifest, tools: [{ ...app.manifest.tools[0]!, output: { type: "null" } }] });
  const target = { moduleId: app.row.id, tool: "observe" };
  const first = await callSync(f.ports, f.owner, target, {}, { key: "null-result" });
  expect(first.output).toBeNull(); expect(await callSync(f.ports, f.owner, target, {}, { key: "null-result" })).toEqual(first);
  expect(f.received).toHaveLength(1);
  expect(await callStatus(f.ports, f.owner, { target, key: "null-result" })).toHaveProperty("output", null);
  const sender = await f.app("null-sender");
  const queued = await enqueueCall({ tx: f.db, ports: f.ports, origin: sender.origin, target, raw: {} }, { key: "async-null", reply: true });
  await runDueCalls(f.ports, f.workspace.id);
  expect(await callStatus(f.ports, sender.origin, { callId: queued.callId })).toHaveProperty("output", null);
  expect(f.received).toContainEqual(expect.objectContaining({ kind: "call_result", callId: queued.callId, output: null }));
});

test("public errors retain a bounded recovery reason across keyed replay", async () => {
  let receiverId = "", receiverHash = "", attempts = 0;
  const replies: unknown[] = [];
  const f = await fixture(async (_event, call, input) => {
    if (receiverHash && input.codeDir.endsWith(receiverHash)) { attempts++; throw Object.assign(new Error("Read cursor expired"), { code: "cursor_expired" }); }
    for (let i = 0; i < 2; i++) replies.push(await call("call", { target: { moduleId: receiverId, tool: "observe" }, args: {}, key: "original-cursor" }));
    return { result: { ok: true } };
  });
  const receiver = await f.app("expired-receiver");
  receiverId = receiver.row.id; receiverHash = receiver.row.activeHash!;
  const sender = await f.app("reason-reader");
  await callSync(f.ports, f.owner, { moduleId: sender.row.id, tool: "observe" }, {});
  expect(replies).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: "conflict", reason: "cursor_expired" }) }), expect.objectContaining({ error: expect.objectContaining({ code: "conflict", reason: "cursor_expired" }) })]);
  expect(attempts).toBe(1);
});


test("a paused caller cannot replay a previously successful keyed wire call", async () => {
  const f = await fixture(), app = await f.app("revoked-entry", true);
  const scope = { workspaceId: f.workspace.id, moduleId: app.row.id, hash: app.row.activeHash!, manifest: app.manifest };
  const request = moduleCallSchema.parse({ id: "wire", method: "call", params: { target: "timers.set", args: { id: "pause", schedule: { kind: "every", milliseconds: 120_000 } }, key: "before-pause" } });
  expect(await handleModuleCall(f.ports, scope, request)).toHaveProperty("result");
  await f.db.module.update({ where: { id: app.row.id }, data: { status: "paused" } });
  expect(await handleModuleCall(f.ports, scope, request)).toMatchObject({ error: { code: "forbidden" } });
});

test("a superseded caller cannot replay a keyed call or read its receipt through the module wire", async () => {
  const f = await fixture();
  const sender = await f.app("superseded-sender"), receiver = await f.app("superseded-receiver");
  const scope = { workspaceId: f.workspace.id, moduleId: sender.row.id, hash: sender.row.activeHash!, manifest: sender.manifest };
  const target = { moduleId: receiver.row.id, tool: "observe" };
  const key = "before-upgrade";
  const request = moduleCallSchema.parse({ id: "wire", method: "call", params: { target, args: {}, key } });
  const status = moduleCallSchema.parse({ id: "status", method: "callStatus", params: { target, key } });
  expect(await handleModuleCall(f.ports, scope, request)).toMatchObject({ result: { output: { ok: true } } });
  expect(await handleModuleCall(f.ports, scope, status)).toMatchObject({ result: { status: "succeeded", output: { ok: true } } });
  const hash = await installTestModuleVersion(f.ports, { ...sender.row, activeHash: null }, sender.manifest, "sender-v2");
  for (const call of [request, status]) {
    expect(await handleModuleCall(f.ports, scope, call)).toMatchObject({ error: { code: "forbidden" } });
    expect(await handleModuleCall(f.ports, { ...scope, hash }, call)).toMatchObject({ error: { code: "forbidden" } });
  }
  expect(f.received).toHaveLength(1);
});

test("repeating an approved decision does not repeat its external callback", async () => {
  const f = await fixture(); let approved = 0;
  const service = createApprovals({ db: f.db, workspaceId: f.workspace.id, now: f.ports.now }, async () => { approved++; });
  const row = await service.create({ action: "modify_external", title: "One action", detail: "", preview: "", payload: { kind: "fixture" } });
  await service.resolve(row.id, { decision: "approve" });
  await service.resolve(row.id, { decision: "approve" });
  expect(approved).toBe(1);
});

test("an app waiting for its minimum interval does not starve another app", async () => {
  const f = await fixture(), busy = await f.app("busy-clock"), other = await f.app("other-clock");
  for (let i = 0; i < 100; i++) await callSync(f.ports, busy.origin, "timers.set", { id: `check-${i}`, schedule: { kind: "every", milliseconds: 60_000 } }, { key: `set-${i}` });
  await callSync(f.ports, other.origin, "timers.set", { id: "other", schedule: { kind: "at", at: new Date(f.ports.now().getTime() + 90_000).toISOString() } }, { key: "set-other" });
  f.advance(60_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(1);
  f.advance(30_000); await drainTimers(f.ports, f.workspace.id);
  expect(f.received).toHaveLength(2);
  expect(f.received[1]).toMatchObject({ kind: "timer", timerId: "other" });
});

test("private fact results are not copied into durable generic call receipts", async () => {
  const f = await fixture(), consumer = await f.app("private-fact-reader");
  await callSync(f.ports, f.owner, "activity.consumer", { moduleId: consumer.row.id });
  const first = await callSync(f.ports, consumer.origin, "activity.facts", {}, { key: "private-read" });
  expect(first.output).toHaveProperty("facts");
  expect(await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: first.callId } })).toMatchObject({ output: null, args: {} });
  await expect(callSync(f.ports, consumer.origin, "activity.facts", {}, { key: "private-read" })).rejects.toMatchObject({ code: "unknown" });
});
