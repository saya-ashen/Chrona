import { installTestModuleVersion } from "./__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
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
  const target = await buildGeneration(context, snapshot, Object.fromEntries(rows.map(row => [row.name, row.activeHash!])), f.db, { kernelLock: f.ports.kernelLock });
  return activateGeneration(context, target.id);
}
async function fixture(handler?: Parameters<typeof testModuleProcess>[0]) {
  registerSystemModules();
  const dataDir = await mkdtemp("/tmp/chrona-api-"), db = testDb({ root: dataDir });
  const workspace = await db.workspace.create({ data: { name: "public API" } });
  let time = Date.parse("2026-11-10T12:00:00Z");
  const received: unknown[] = [];
  const peer = testModuleProcess(async (event, call, input) => { received.push(event.trigger); return handler ? handler(event, call, input) : { result: { ok: true } }; });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(time), sandbox: { available: true, startModule: peer.startModule } };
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

test("[KERNEL-001] [KERNEL-208] eight public namespaces expose exactly 54 tools; old names are rejected", async () => {
  const f = await fixture();
  expect(listSystemModules().map(row => row.name).sort()).toEqual(["activity", "agent", "approvals", "config", "modules", "secrets", "settings", "timers"]);
  expect(listSystemModules().flatMap(row => row.tools)).toHaveLength(54);
  expect(listSystemModules().find(row => row.name === "agent")?.tools.map(tool => tool.name).sort()).toEqual(["inspect", "native", "providers", "prune", "read", "recover", "register", "run", "skill-set", "stop", "write"]);
  for (const target of ["modules.switch", "modules.submit", "modules.disable", "modules.enable", "modules.remove",
    "settings.kernel-update", "settings.update-source", "modules.rollback", "modules.reference", "modules.diagnostics", "modules.admit-candidates", "modules.candidate-check"]) await expect(callSync(f.ports, f.owner, target, {})).rejects.toMatchObject({ code: "not_found" });
  const page = await callSync(f.ports, f.owner, "modules.list", { limit: 1 });
  expect(page.output).toMatchObject({ items: [], nextCursor: null });
});

test("[KERNEL-252] active applications register, replace and withdraw guides without a read tool", async () => {
  const f = await fixture();
  const { providerSkills } = await import("./agent/skills");
  const app = await f.app("manuals");
  const snapshot = () => providerSkills(f.ports, app.row.workspaceId, true);
  const manifest = moduleManifestSchema.parse({ ...app.manifest, register: true, requires: { "kernel.lifecycle": "^1.1.0" } });
  app.origin.caller.hash = await installTestModuleVersion(f.ports, app.row, manifest);
  const guide = { name: "usage", description: "How to use", content: "Only read on demand" };
  const set = (skills: typeof guide[]) => callSync(f.ports, app.origin, "agent.skill-set", { skills });
  expect((await set([guide])).output).toEqual({ count: 1 });
  await expect(set([guide, guide])).rejects.toThrow();
  await expect(set([{ ...guide, name: "bad--name" }])).rejects.toThrow();
  expect((await set([{ ...guide, content: "New guide" }])).output).toEqual({ count: 1 });
  expect(await snapshot()).toEqual({ moduleSkills: [{ name: "usage", content: '---\nname: usage\ndescription: "How to use"\n---\n\nNew guide' }] });
  expect((await set([])).output).toEqual({ count: 0 });
  expect(await snapshot()).toEqual({});
  expect(listSystemModules().find(m => m.name === "agent")?.tools.find(t => t.name === "skill-set")?.agentCallable).toBe(false);
});

async function repositoryEntry(repo: string, manifest: ReturnType<typeof moduleManifestSchema.parse>) {
  const { storeTestModuleMaterial } = await import("./__testing__/module-release-test-fixture");
  const hash = await storeTestModuleMaterial(repo, manifest, "candidate");
  const file = manifest.name + ".tar.gz";
  await Bun.$`tar czf ${repo}/${file} -C ${repo}/store/${hash} .`;
  const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(repo + "/" + file).arrayBuffer()).digest("hex");
  const entry = { version: manifest.version, file, sha256, manifest, platform: process.platform + "-" + process.arch };
  const index = Bun.file(repo + "/index.json");
  const modules = await index.exists() ? (await index.json()).modules : {};
  await Bun.write(index, JSON.stringify({ schema: 1, kernels: [], modules: { ...modules, [manifest.name]: [entry] } }));
  return { hash, sha256 };
}

async function applied(ports: StewardPorts, planId: string) {
  const deadline = Date.now() + 3000;
  while (ports.update?.phase === "applying" && Date.now() < deadline) await Bun.sleep(10);
  expect(ports.update).toEqual({ planId, phase: "done" });
}

test("[CONFIG-003] a standalone staged kernel binds the reviewed revision and claims only that batch", async () => {
  const f = await fixture(), web = await f.app("web", true);
  const root = f.ports.configDir = f.ports.dataDir + "/config";
  await (await import("node:fs/promises")).mkdir(root);
  const target = process.platform + "-" + process.arch;
  f.ports.kernelLock = { source: "official", version: "0.1.0", artifact: "0".repeat(64), platform: target };
  await publishFixture(f, { sources: { "chrona.config.ts": "export default {modules:{web:{}}};" } });
  f.ports.officialKernel = async () => ({ version: "0.2.0", archive: "1".repeat(64), digest: "2".repeat(64), commit: null, target });
  let submitted = 0;
  f.ports.maintenance = async request => { expect(request.kernel?.version).toBe("0.2.0"); expect(request.joint).toBeUndefined(); submitted++; };
  const pending = async () => (await callSync(f.ports, web.origin, "config.read", { pending: true })).output as Record<string, string>;
  const { revision, baseline, pendingRevision } = await pending();
  await callSync(f.ports, web.origin, "config.stage", { revision, baseline, pendingRevision, intent: { op: "kernel" } }, { key: crypto.randomUUID() });
  const input = { revision, baseline, pendingRevision: (await pending()).pendingRevision };
  const { plan } = (await callSync(f.ports, web.origin, "config.preview", input)).output as { plan: { planId: string } };
  expect(submitted).toBe(0);
  const apply = (args: object) => callSync(f.ports, web.origin, "config.apply", { ...args, planId: plan.planId }, { key: crypto.randomUUID() });
  await expect(apply({ ...input, pendingRevision })).rejects.toMatchObject({ code: "conflict" });
  await apply(input);
  for (let i = 0; i < 300 && f.ports.update?.phase === "applying"; i++) await Bun.sleep(10);
  expect(f.ports.update).toBeUndefined();
  expect(submitted).toBe(1);
  const interrupted = await pending();
  expect(interrupted).toMatchObject({ unknown: plan.planId, items: [{ key: "kernel", submitted: true }] });
  expect(await pending()).toEqual(interrupted);
  await expect(apply(input)).rejects.toMatchObject({ code: "conflict" });
  const { confirmMaintenance } = await import("./modules/config-batch");
  await confirmMaintenance(f.db, f.workspace.id, { phase: "done", planId: plan.planId });
  await confirmMaintenance(f.db, f.workspace.id, { phase: "rolled-back", planId: plan.planId });
  expect(await pending()).toMatchObject({ items: [] });
  expect(submitted).toBe(1);
});

test("[CONFIG-003] joint review runs only the authorized target, pins permissions and refuses changed archives", async () => {
  const { mkdir } = await import("node:fs/promises");
  const f = await fixture(), web = await f.app("web", true), probe = await f.app("probe", false, []);
  const root = f.ports.configDir = f.ports.dataDir + "/config", repo = f.ports.dataDir + "/repo";
  await mkdir(root);
  await mkdir(repo);
  const target = process.platform + "-" + process.arch;
  f.ports.kernelLock = { source: "official", version: "0.1.0", artifact: "0".repeat(64), platform: target };
  await publishFixture(f, { sources: { "chrona.config.ts": 'export default {sources:{local:{path:"../repo"}},modules:{web:{},probe:{source:"local"}}};' } });
  const entry = await repositoryEntry(repo, moduleManifestSchema.parse({ ...probe.manifest, version: "0.2.0", admin: true,
    settingsSchema: { count: { title: "Count", scope: "module", apply: "next-task", schema: { type: "number", default: 3 }, description: "Count" } } }));
  // Simulate a legacy parser in this process only. The selected binary understands the declaration.
  const parse = moduleManifestSchema.parse;
  const legacy = spyOn(moduleManifestSchema, "parse").mockImplementation(value => {
    if (Object.hasOwn((value as { settingsSchema?: object }).settingsSchema ?? {}, "count")) throw new Error("Unsupported setting declaration");
    return parse(value);
  });
  cleanup.push(async () => { legacy.mockRestore(); });
  const feed = { version: "0.2.0", archive: "1".repeat(64), digest: "2".repeat(64), commit: null, target };
  f.ports.officialKernel = async () => feed;
  let executions = 0, submitted = 0;
  f.ports.preflight = async input => {
    executions++;
    const proc = Bun.spawn([process.execPath, "--no-env-file", import.meta.dir + "/../../../apps/cli/src/bun-entry.ts", "--joint-preflight"],
      { stdin: Buffer.from(JSON.stringify(input)), stdout: "pipe", stderr: "inherit", env: { PATH: process.env.PATH, HOME: root } });
    const output = await new Response(proc.stdout).json();
    expect(await proc.exited).toBe(0);
    return output;
  };
  f.ports.maintenance = async request => { expect(request.lock.probe).toBe(entry.hash); submitted++; };
  type Base = { revision: string; baseline: string; pendingRevision: string };
  const base = ({ revision, baseline, pendingRevision }: Base) => ({ revision, baseline, pendingRevision });
  const initial = (await callSync(f.ports, web.origin, "config.read", { pending: true })).output as Base;
  const catalog = await callSync(f.ports, web.origin, "config.read", { catalog: true });
  expect(catalog.output).toMatchObject({ kernel: { version: feed.version, currentVersion: "0.1.0" } });
  const stage = async (state: Base, edit: object) => (await callSync(f.ports, web.origin, "config.stage", { ...base(state), ...edit },
    { key: crypto.randomUUID() })).output as Base;
  const single = await stage(initial, { intent: { op: "kernel" } });
  expect((await callSync(f.ports, web.origin, "config.preview", base(single))).output).toMatchObject({ plan: { kernel: { version: feed.version } } });
  const cleared = await stage(single, { undo: "kernel" });
  expect(cleared).toMatchObject({ items: [] });
  const staged = await stage(cleared, { intent: { op: "kernel", names: ["probe"] } });
  expect(staged).toMatchObject({ items: [{ key: "kernel" }, { key: "app:probe" }] });
  // A failed newer publication can leave an approved, inactive declaration behind.
  await f.db.moduleVersion.create({ data: { moduleId: probe.row.id, hash: "f".repeat(64), manifest: { manifestVersion: 99 },
    status: "approved", source: "user", intent: {}, report: {} } });
  const input = { ...base(staged), joint: true };
  const preview = async (extra = {}) => (await callSync(f.ports, web.origin, "config.preview", { ...input, ...extra })).output;
  await expect(callSync(f.ports, web.origin, "config.preview", base(staged))).rejects.toThrow("Joint kernel review required");
  const { preflightId } = await preview() as { preflightId: string };
  expect(preflightId).toHaveLength(64);
  await expect(preview({ preflightId: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
  expect(executions).toBe(0);
  const count = await f.db.moduleVersion.count();
  const reviewed = await preview({ preflightId }) as { plan: { planId: string } };
  expect(reviewed).toMatchObject({ blockers: [], plan: { changes: [{ name: "probe", addedPermissions: ["admin"] }],
    packages: [{ name: "probe", sha256: entry.sha256 }] } });
  expect(await f.db.moduleVersion.count()).toBe(count);
  expect(submitted).toBe(0);
  const apply = () => callSync(f.ports, web.origin, "config.apply", { ...input, preflightId, planId: reviewed.plan.planId }, { key: crypto.randomUUID() });
  feed.archive = "3".repeat(64);
  await expect(apply()).rejects.toMatchObject({ code: "conflict" });
  expect(executions).toBe(1);
  feed.archive = "1".repeat(64);
  const original = await Bun.file(repo + "/index.json").text(), bytes = await Bun.file(repo + "/probe.tar.gz").arrayBuffer();
  await repositoryEntry(repo, { ...probe.manifest, version: "0.3.0" });
  await expect(apply()).rejects.toMatchObject({ code: "conflict" });
  expect(submitted).toBe(0);
  await Bun.write(repo + "/index.json", original);
  await Bun.write(repo + "/probe.tar.gz", bytes);
  await apply();
  for (let i = 0; i < 300 && f.ports.update?.phase === "applying"; i++) await Bun.sleep(10);
  expect(f.ports.update).toBeUndefined();
  expect(submitted).toBe(1);
});

test("[CONFIG-003] stage install, update and disable; reload, undo disable and publish one generation", async () => {
  const { mkdir } = await import("node:fs/promises");
  const f = await fixture(), web = await f.app("web", true), probe = await f.app("probe"), keep = await f.app("keep");
  const root = f.ports.configDir = f.ports.dataDir + "/config", repo = f.ports.dataDir + "/repo";
  await mkdir(root);
  await mkdir(repo);
  const source = 'export default {sources:{local:{path:"../repo"}},defaultSource:"local",modules:{web:{},probe:{},keep:{},...managedModules()}};';
  await publishFixture(f, { sources: { "chrona.config.ts": source } });
  const added = await repositoryEntry(repo, { ...probe.manifest, name: "added", uses: [] });
  const updated = await repositoryEntry(repo, { ...probe.manifest, version: "0.1.1" });
  type View = { revision: string; baseline: string; pendingRevision: string; items: { key: string }[] };
  const read = async () => (await callSync(f.ports, web.origin, "config.read", { pending: true })).output as View;
  const base = ({ revision, baseline, pendingRevision }: View) => ({ revision, baseline, pendingRevision });
  const stage = async (view: View, change: object) => (await callSync(f.ports, web.origin, "config.stage",
    { ...base(view), ...change }, { key: crypto.randomUUID() })).output as View;
  const counts = async () => [await f.db.publication.count(), await f.db.generation.count()];
  const initial = await counts();
  const before = await read(), lock = await Bun.file(root + "/chrona.lock").json();
  const first = await stage(before, { intent: { op: "install", names: ["added"] } });
  expect(await stage(before, { discard: true })).toMatchObject({ conflict: true, items: first.items });
  const second = await stage(first, { intent: { op: "update", names: ["probe"] } });
  await stage(second, { intent: { op: "disable", name: "keep" } });
  const loaded = await read();
  expect(loaded.items.map(item => item.key)).toEqual(["app:added", "app:probe", "app:keep"]);
  const input = base(await stage(loaded, { undo: "app:keep" }));
  await expect(callSync(f.ports, web.origin, "config.preview", base(second))).rejects.toMatchObject({ code: "conflict" });
  const { output } = await callSync(f.ports, web.origin, "config.preview", input);
  expect(output).toMatchObject({ blockers: [], plan: { maintenance: false } });
  const { planId, changes } = (output as { plan: { planId: string; changes: { name: string }[] } }).plan;
  expect(changes.map(item => item.name).sort()).toEqual(["added", "probe"]);
  expect(await counts()).toEqual(initial);
  expect(await Bun.file(root + "/chrona.config.ts").text()).toBe(source);
  expect(await Bun.file(root + "/chrona.lock").json()).toEqual(lock);
  const submit = () => callSync(f.ports, web.origin, "config.apply", { ...input, planId }, { key: crypto.randomUUID() });
  expect((await submit()).output).toMatchObject({ accepted: true, planId });
  await applied(f.ports, planId);
  await expect(submit()).rejects.toMatchObject({ code: "conflict" });
  expect(await counts()).toEqual(initial.map(n => n + 1));
  expect(await Bun.file(root + "/modules/added.ts").text()).toContain("export default");
  expect(await Bun.file(root + "/chrona.lock").json()).toMatchObject({ modules: {
    added: { hash: added.hash }, probe: { hash: updated.hash }, keep: lock.modules.keep, web: lock.modules.web } });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: keep.row.id } })).status).toBe("active");
  const switched = await read();
  expect(switched.items).toEqual([]);
  expect(switched).not.toHaveProperty("running");
  const later = await stage(switched, { intent: { op: "disable", name: "keep" } });
  expect(later.items).toHaveLength(1);
  await stage(later, { intent: { op: "disable", name: "probe" } });
  await moduleSupervisor(f.ports).stop();
  await f.db.$disconnect();
  f.db = testDb({ root: f.ports.dataDir });
  f.ports = { ...f.ports, db: f.db, update: undefined };
  cleanup.push(async () => { await moduleSupervisor(f.ports).stop(); await f.db.$disconnect(); });
  const status = async (id: string) => (await callSync(f.ports, web.origin, "config.status", { planId: id })).output;
  expect(await status(planId)).toMatchObject({ batch: { planId, phase: "done" } });
  for (const { id } of await f.db.module.findMany({ where: { workspaceId: f.workspace.id } })) {
    await callSync(f.ports, f.owner, { moduleId: id, tool: "observe" }, {});
  }
  const remaining = await read();
  expect(remaining).not.toHaveProperty("applied");
  expect(remaining.items).toEqual(expect.arrayContaining([expect.objectContaining({ key: "app:probe", enabled: false }),
    expect.objectContaining({ key: "app:keep", enabled: false })]));
  expect(remaining.items).toHaveLength(2);
  const currentLock = await Bun.file(root + "/chrona.lock").text();
  const toggle = base(remaining);
  const review = (await callSync(f.ports, web.origin, "config.preview", toggle)).output as { plan: { planId: string; packages: unknown[] } };
  expect(review.plan.packages).toEqual([]);
  await callSync(f.ports, web.origin, "config.apply", { ...toggle, planId: review.plan.planId }, { key: crypto.randomUUID() });
  await applied(f.ports, review.plan.planId);
  expect(await status(review.plan.planId)).toMatchObject({ batch: { phase: "done" } });
  expect(await status(planId)).toMatchObject({ batch: { phase: "done" } });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: keep.row.id } })).status).toBe("paused");
  expect(await counts()).toEqual(initial.map(n => n + 1));
  expect(await Bun.file(root + "/chrona.lock").text()).toBe(currentLock);
  expect((await read()).items).toEqual([]);
});

test("[CONFIG-003] unrelated publications never settle an interrupted plan or mutate the draft on read", async () => {
  const f = await fixture(), web = await f.app("web", true);
  await f.app("probe"); await f.app("later");
  const { mkdir } = await import("node:fs/promises");
  const root = f.ports.configDir = f.ports.dataDir + "/config";
  await mkdir(root);
  const publish = () => publishFixture(f, { sources: { "chrona.config.ts":
    'export default {modules:{web:{},probe:{},later:{}}};' } });
  await publish();
  const read = async () => (await callSync(f.ports, web.origin, "config.read", { pending: true })).output as { items: { name: string }[]; running?: string };
  const { readDraft, saveDraft, claimBatch } = await import("./modules/config-batch");
  const draft = await readDraft(f.db, f.workspace.id);
  draft.entries.push({ id: "probe", base: "old", target: { op: "app", name: "probe", selection: "update" } });
  await saveDraft(f.db, f.workspace.id, draft);
  const planId = "1".repeat(64);
  await claimBatch(f.db, f.workspace.id, planId, draft.pendingRevision);
  f.ports.kernelLock = { source: "official", version: "0.1.1", artifact: "1".repeat(64), platform: process.platform + "-" + process.arch };
  await publish();
  const before = await readDraft(f.db, f.workspace.id);
  for (let i = 0; i < 3; i++) {
    expect(await read()).toMatchObject({ unknown: planId, items: [{ name: "probe", submitted: true }] });
    expect((await callSync(f.ports, web.origin, "config.status", { planId })).output).toMatchObject({ batch: { phase: "unknown" } });
  }
  expect(await readDraft(f.db, f.workspace.id)).toEqual(before);
});

test("[CONFIG-003] handler failures after publication cannot recreate pending changes, with or without polling", async () => {
  const { mkdir } = await import("node:fs/promises");
  for (const poll of [false, true]) {
    let reject = false;
    const f = await fixture(async event => {
      if (reject && event.trigger.kind === "tool") throw new Error("Invalid report date");
      return { result: { ok: true } };
    }), web = await f.app("web", true), probe = await f.app("probe");
    const later = await f.app("later");
    const root = f.ports.configDir = f.ports.dataDir + "/config", repo = f.ports.dataDir + "/repo";
    await mkdir(root); await mkdir(repo);
    await publishFixture(f, { sources: { "chrona.config.ts": 'export default {sources:{local:{path:"../repo"}},defaultSource:"local",modules:{web:{},probe:{},later:{}}};' } });
    await repositoryEntry(repo, { ...probe.manifest, version: "0.1.1" });
    type View = { revision: string; baseline: string; pendingRevision: string; items: { key: string; failed?: boolean }[]; failed?: string };
    const call = async (tool: string, args: object) => (await callSync(f.ports, web.origin, "config." + tool, args, { key: crypto.randomUUID() })).output;
    const read = async () => await call("read", { pending: true }) as View;
    const base = ({ revision, baseline, pendingRevision }: View) => ({ revision, baseline, pendingRevision });
    const staged = await call("stage", { ...base(await read()), intent: { op: "update", names: ["probe"] } }) as View;
    const { plan: { planId } } = await call("preview", base(staged)) as { plan: { planId: string } };
    await call("apply", { ...base(staged), planId });
    await applied(f.ports, planId);
    f.ports.update = undefined;
    const observe = () => callSync(f.ports, f.owner, { moduleId: probe.row.id, tool: "observe" }, {});
    const before = await f.db.configDraft.findUniqueOrThrow({ where: { workspaceId: f.workspace.id } });
    expect(before.contents).toMatchObject({ entries: [] });
    await observe();
    if (poll) expect((await read()).items).toEqual([]);
    reject = true;
    expect(await observe().then(() => "unexpected success", error => String(error))).toContain("Invalid report date");
    if (poll) {
      expect((await read()).items).toEqual([]);
      await callSync(f.ports, f.owner, { moduleId: later.row.id, tool: "observe" }, {}).then(
        () => { throw new Error("Expected unrelated module failure"); }, error => expect(String(error)).toContain("Invalid report date"));
      expect((await read()).items).toEqual([]);
    }
    // Other applications have not yet supplied verification evidence. A rejected report is not a crash.
    expect(await call("status", {})).toMatchObject({ last: { status: "awaiting-verification" } });
    expect(await call("status", { planId })).toMatchObject({ batch: { planId, phase: "done" } });
    reject = false;
    const supervisor = moduleSupervisor(f.ports);
    for (let i = 0; i < 200 && !supervisor.idle(); i++) await Bun.sleep(20);
    await observe();
    expect(await f.db.configDraft.findUnique({ where: { workspaceId: f.workspace.id } })).toEqual(before);
    const switched = await read();
    expect(switched.items).toEqual([]);
    await call("stage", { ...base(switched), intent: { op: "disable", name: "probe" } });
    f.ports.update = { planId, phase: "failed", error: "stale" };
    expect(await call("status", { planId })).toMatchObject({ batch: { phase: "done" } });
    expect((await read()).items).toEqual([expect.objectContaining({ key: "app:probe", enabled: false })]);
  }
}, 15000);

test("[CONFIG-003] publication rollback keeps its claim, commit consumes only the original IDs", async () => {
  const f = await fixture(), id = f.workspace.id, planId = "d".repeat(64);
  const { readDraft, saveDraft, claimBatch, settleBatch, batchStatus } = await import("./modules/config-batch");
  const initial = await readDraft(f.db, id);
  const item = (name: string) => ({ id: crypto.randomUUID(), base: "base", target: { op: "app" as const, name, selection: "update" as const } });
  initial.entries = [item("probe"), item("keep")];
  await saveDraft(f.db, id, initial);
  await claimBatch(f.db, id, planId, initial.pendingRevision);
  const changed = await readDraft(f.db, id);
  const replacement = item("probe"), addition = item("later");
  changed.entries = [replacement, changed.entries[1]!, addition];
  await saveDraft(f.db, id, changed);
  await expect(f.db.$transaction(async tx => {
    await settleBatch(tx, id, planId, "done");
    throw new Error("abort transaction");
  })).rejects.toThrow("abort transaction");
  expect(await readDraft(f.db, id)).toEqual(changed);
  expect(await batchStatus(f.ports, id, planId)).toMatchObject({ phase: "unknown" });
  await f.db.$transaction(tx => settleBatch(tx, id, planId, "done"));
  await f.db.$transaction(tx => settleBatch(tx, id, planId, "failed"));
  expect((await readDraft(f.db, id)).entries).toEqual([replacement, addition]);
  expect(await batchStatus(f.ports, id, planId)).toMatchObject({ phase: "done" });
  expect(await batchStatus(f.ports, "different", planId)).toBeNull();
});

test("[CONFIG-003] failed batch retries the original targets, not subsequent edits", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const f = await fixture(), web = await f.app("web", true), probe = await f.app("probe"), old = await f.app("old");
  await f.app("keep"); await f.app("later");
  const root = f.ports.configDir = f.ports.dataDir + "/config", repo = f.ports.dataDir + "/repo";
  await mkdir(root); await mkdir(repo);
  const source = 'export default {sources:{local:{path:"../repo"}},defaultSource:"local",modules:{web:{},probe:{},old:{},keep:{},later:{},...managedModules()}};';
  await publishFixture(f, { sources: { "chrona.config.ts": source } });
  const saved = f.ports.dataDir + "/platform/data/" + old.row.id + "/keep.txt";
  await Bun.write(saved, "user data");
  const updated = await repositoryEntry(repo, { ...probe.manifest, version: "0.1.1" });
  const external = process.env.CHRONA_TEST_DIRECT_PACKAGE;
  if (external) {
    const manifest = moduleManifestSchema.parse(await Bun.file(external + "/module.json").json());
    expect(manifest.name).toBe("direct");
    const { createScriptSandbox } = await import("../../host/src/runtime/script-sandbox");
    const { readFileSync } = await import("node:fs");
    const sandbox = createScriptSandbox({ dataDir: f.ports.dataDir });
    const fixtureStart = f.ports.sandbox!.startModule!;
    f.ports.sandbox!.startModule = input => JSON.parse(readFileSync(input.codeDir + "/module.json", "utf8")).name === "direct"
      ? sandbox.startModule(input) : fixtureStart(input);
    await Bun.$`tar czf ${repo}/direct.tar.gz -C ${external} .`;
    const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(repo + "/direct.tar.gz").arrayBuffer()).digest("hex");
    const index = Bun.file(repo + "/index.json"), entries = await index.json();
    entries.modules.direct = [{ file: "direct.tar.gz", manifest, version: manifest.version, sha256, platform: process.platform + "-" + process.arch }];
    await Bun.write(index, JSON.stringify(entries));
  } else await repositoryEntry(repo, { ...probe.manifest, name: "direct", uses: [] });
  type View = { revision: string; baseline: string; pendingRevision: string; items: { key: string }[]; failed?: string };
  const call = async (tool: string, args: object) => (await callSync(f.ports, web.origin, "config." + tool, args, { key: crypto.randomUUID() })).output;
  const read = async () => await call("read", { pending: true }) as View;
  const base = ({ revision, baseline, pendingRevision }: View) => ({ revision, baseline, pendingRevision });
  const stage = async (intent: object) => await call("stage", { ...base(await read()), intent }) as View;
  const preview = async (input: object) => {
    const result = await call("preview", input) as { plan: { planId: string; changes: { name: string }[] }; blockers: string[] };
    expect(result.blockers).toEqual([]);
    expect(result.plan.changes.map(item => item.name).sort()).toEqual(["direct", "keep", "old", "probe"]);
    return result.plan.planId;
  };
  await stage({ op: "install", names: ["direct"] });
  await stage({ op: "update", names: ["probe"] });
  await stage({ op: "disable", name: "keep" });
  const input = base(await stage({ op: "uninstall", name: "old" }));
  const before = await f.db.publication.count(), generations = await f.db.generation.count();
  const planId = await preview(input);
  expect(await call("apply", { ...input, planId })).toMatchObject({ accepted: true });
  // The asynchronous switch must refuse a draft written after acceptance.
  await writeFile(root + "/chrona.config.ts", source + " // draft");
  for (let i = 0; i < 300 && f.ports.update?.phase === "applying"; i++) await Bun.sleep(10);
  expect(f.ports.update?.phase).toBe("failed");
  expect(await f.db.publication.count()).toBe(before);
  expect(await read()).toMatchObject({ failed: planId, conflicts: ["configuration draft"] });
  await writeFile(root + "/chrona.config.ts", source);
  f.ports.update = undefined;
  const retry = { ...base(await stage({ op: "disable", name: "later" })), retry: planId };
  const next = await preview(retry);
  expect(next).not.toBe(planId);
  await call("apply", { ...retry, planId: next }); await applied(f.ports, next);
  expect(await f.db.publication.count()).toBe(before + 1);
  expect(await f.db.generation.count()).toBe(generations + 1);
  const rows = await f.db.module.findMany({ where: { workspaceId: f.workspace.id } });
  const member = (name: string) => rows.find(row => row.name === name);
  expect(member("probe")?.activeHash).toBe(updated.hash);
  expect(member("direct")?.status).toBe("active");
  expect(member("keep")?.status).toBe("paused");
  expect(member("old")?.activeHash).toBeNull();
  expect(member("later")?.status).toBe("active");
  const retried = await read();
  expect(retried).toMatchObject({ items: [{ key: "app:later" }] });
  expect(await call("status", { planId })).toMatchObject({ batch: { phase: "failed" } });
  expect(await call("status", { planId: next })).toMatchObject({ batch: { phase: "done" } });
  expect(retried.failed).toBeUndefined();
  expect(await Bun.file(saved).text()).toBe("user data");
  for (const row of rows.filter(row => row.activeHash && row.status === "active")) {
    if (external && row.name === "direct") {
      await callSync(f.ports, f.owner, { moduleId: row.id, tool: "settings" }, { action: "read" });
      continue;
    }
    await callSync(f.ports, f.owner, { moduleId: row.id, tool: "observe" }, {});
  }
  f.ports.update = undefined;
  for (let i = 0; i < 50 && (await read()).items.length > 1; i++) await Bun.sleep(40);
  const remaining = await read();
  expect(remaining.items.map(row => row.key)).toEqual(["app:later"]);
  expect(remaining.failed).toBeUndefined();
}, 15000);

test("[CONFIG-003] staging stays separate from ordinary saves, hand edits and other workspaces", async () => {
  const { mkdir } = await import("node:fs/promises");
  let effective: unknown;
  const f = await fixture(async event => { effective = event.params; return { result: { ok: true } }; });
  const chat = await f.app("chat"), notify = await f.app("notify");
  await installTestModuleVersion(f.ports, notify.row, moduleManifestSchema.parse({ ...notify.manifest,
    settingsSchema: { count: { title: "Count", scope: "module", apply: "next-task", schema: { type: "number", default: 3 }, description: "Count" } } }));
  const dir = f.ports.configDir = f.ports.dataDir + "/config", file = dir + "/chrona.config.ts";
  await mkdir(dir);
  const source = 'export default {modules:{chat:{},notify:{count:3}}};';
  await publishFixture(f, { sources: { "chrona.config.ts": source } });
  type State = { revision: string; baseline: string; pendingRevision: string };
  const read = async () => (await callSync(f.ports, f.owner, "config.read", { pending: true })).output as State;
  const base = ({ revision, baseline, pendingRevision }: State) => ({ revision, baseline, pendingRevision });
  const before = await read(), intent = { op: "update", names: ["chat"] };
  await expect(callSync(f.ports, chat.origin, "config.stage", { ...base(before), intent }, { key: "unauthorized" })).rejects.toMatchObject({ code: "forbidden" });
  await callSync(f.ports, f.owner, "config.stage", { ...base(before), intent });
  const other = await fixture();
  other.ports.configDir = other.ports.dataDir + "/config";
  await mkdir(other.ports.configDir);
  const shared = { ...other.ports, dataDir: f.ports.dataDir };
  await publishFixture({ ...other, ports: shared }, { sources: { "chrona.config.ts": "export default {modules:{}};" } });
  expect((await callSync(shared, other.owner, "config.read", { pending: true })).output).toMatchObject({ items: [] });
  const input = { revision: before.revision, baseline: before.baseline, edits: [{ file: "chrona.config.ts", oldText: "count:3", newText: "count:7" }] };
  const { plan } = (await callSync(f.ports, f.owner, "config.preview", input)).output as { plan: { planId: string } };
  await callSync(f.ports, f.owner, "config.apply", { ...input, planId: plan.planId });
  expect(await Bun.file(file).text()).toBe(source.replace("count:3", "count:7"));
  await callSync(f.ports, f.owner, { moduleId: notify.row.id, tool: "observe" }, {});
  expect(effective).toMatchObject({ count: 7 });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: chat.row.id } })).activeHash).toBe(chat.row.activeHash);
  expect(await read()).toMatchObject({ conflicts: [], items: [{ key: "app:chat", selection: "update" }] });
  const draft = "// hand edit\n" + await Bun.file(file).text();
  await Bun.write(file, draft);
  const pending = await read();
  expect(pending).toMatchObject({ conflicts: ["configuration draft"] });
  await expect(callSync(f.ports, f.owner, "config.preview", base(pending))).rejects.toThrow("configuration draft");
  await callSync(f.ports, f.owner, "config.stage", { ...base(pending), discard: true });
  expect(await read()).toMatchObject({ items: [] });
  expect(await Bun.file(file).text()).toBe(draft);
});

test("[CONFIG-003] Web previews from metadata without opening archives or historical page files and applies exact bytes", async () => {
  const { mkdir, rename } = await import("node:fs/promises");
  const f = await fixture(), web = await f.app("web", true), app = await f.app("probe");
  const base = moduleManifestSchema.parse({ ...app.manifest, keepAlive: false, uses: [], register: true, requires: { "kernel.lifecycle": "^1.1.0" },
    storage: { saved: { kind: "sqlite" } },
    tools: app.manifest.tools.map(tool => ({ ...tool, readOnly: true })) });
  await installTestModuleVersion(f.ports, app.row, base, "old");
  const root = f.ports.configDir = f.ports.dataDir + "/config";
  await mkdir(root);
  const source = 'export default {sources:{local:{path:"../repo"}},defaultSource:"local",modules:{web:{},probe:{}}};';
  await publishFixture(f, { sources: { "chrona.config.ts": source } });
  const repo = f.ports.dataDir + "/repo";
  await mkdir(repo);
  const { hash, sha256 } = await repositoryEntry(repo, { ...base, version: "0.1.3" });
  const { revision, baseline } = (await callSync(f.ports, web.origin, "config.read", {})).output as Record<string, string>;
  const input = { revision, baseline, intent: { op: "update", names: ["probe"] } };
  const index = Bun.file(repo + "/index.json"), catalog = await index.json();
  catalog.modules.probe[0].preview = { hash };
  await Bun.write(index, JSON.stringify(catalog));
  await rename(repo + "/probe.tar.gz", repo + "/offline");
  const history = "e".repeat(64);
  await f.db.moduleVersion.create({ data: { moduleId: web.row.id, hash: history, source: "user", status: "approved",
    manifest: { ...web.manifest, version: "0.0.1" }, intent: {}, report: {} } });
  await f.db.moduleVersion.updateMany({ where: { hash: web.row.activeHash! }, data: { report: { page: {} } } });
  const reads = spyOn(await import("./modules/module-source"), "approvedRuntimeFiles");
  const preview = await callSync(f.ports, web.origin, "config.preview", input);
  expect(reads).not.toHaveBeenCalled();
  reads.mockRestore();
  await Bun.write(repo + "/probe.tar.gz", "changed");
  expect(preview.output).toMatchObject({ blockers: [], plan: { maintenance: false, packages: [{ sha256 }],
    changes: [{ name: "probe", beforeVersion: "0.1.0", afterVersion: "0.1.3", after: hash }] } });
  const { planId } = (preview.output as { plan: { planId: string } }).plan;
  const apply = (id: string) => callSync(f.ports, web.origin, "config.apply", { ...input, planId: id }, { key: id });
  await expect(callSync(f.ports, web.origin, "config.preview", { ...input, intent: { op: "update", names: ["probe", "web"] } }))
    .rejects.toThrow("No repository entry");
  await expect(apply("b".repeat(64))).rejects.toThrow("SHA-256 mismatch");
  await rename(repo + "/offline", repo + "/probe.tar.gz");
  await expect(apply("a".repeat(64))).rejects.toThrow("fresh plan");
  expect(await f.db.moduleVersion.count({ where: { hash } })).toBe(0);
  const prior = await f.db.moduleInvocation.create({ data: { workspaceId: f.workspace.id, caller: "module:" + web.row.id,
    callerModuleId: web.row.id, target: "probe", targetHash: "historical", tool: "check-update", mode: "sync", args: {},
    key: "old-check", status: "unknown", finishedAt: new Date() } });
  expect((await apply(planId)).output).toMatchObject({ accepted: true, planId });
  await applied(f.ports, planId);
  expect((await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: prior.id } })).status).toBe("unknown");
  expect((await f.db.module.findUniqueOrThrow({ where: { id: app.row.id } })).activeHash).toBe(hash);
});

test("[CONFIG-003] Web installs from a named source, switches binding explicitly and uninstalls offline without losing data", async () => {
  const { mkdir, rename } = await import("node:fs/promises");
  const f = await fixture(), web = await f.app("web", true);
  const root = f.ports.configDir = f.ports.dataDir + "/config", repo = f.ports.dataDir + "/repo";
  await mkdir(root);
  await mkdir(repo);
  const { hash } = await repositoryEntry(repo, { ...web.manifest, admin: false, uses: [], name: "probe" });
  await publishFixture(f, { sources: { "chrona.config.ts": 'export default {modules:{web:{}, ...managedModules()}};' } });
  const read = async () => (await callSync(f.ports, web.origin, "config.read", {})).output as {
    revision: string; baseline: string; lock: { modules: Record<string, { hash: string; source: unknown }> } };
  async function apply(intent: object) {
    const { revision, baseline } = await read();
    const input = { revision, baseline, intent };
    const { output } = await callSync(f.ports, web.origin, "config.preview", input);
    expect(output).toMatchObject({ blockers: [], plan: { maintenance: false } });
    const { planId } = (output as { plan: { planId: string } }).plan;
    await callSync(f.ports, web.origin, "config.apply", { ...input, planId }, { key: crypto.randomUUID() });
    await applied(f.ports, planId);
  }
  await apply({ op: "source", name: "local", value: { path: "../repo" } });
  const catalog = await callSync(f.ports, web.origin, "config.read", { catalog: true });
  expect(catalog.output).toMatchObject({ sources: [{ name: "official" }, { name: "local", items: [{ name: "probe" }] }] });
  await apply({ op: "install", names: ["probe"], source: "local" });
  const installed = (await read()).lock;
  expect(installed.modules.probe).toMatchObject({ hash, source: { repository: "local" } });
  await apply({ op: "source", name: "second", value: { path: "../repo" } });
  await apply({ op: "defaultSource", name: "second" });
  expect((await read()).lock).toEqual(installed);
  await apply({ op: "bind", name: "probe", source: "second" });
  expect((await read()).lock.modules.probe).toMatchObject({ hash, source: { repository: "second" } });
  const app = () => f.db.module.findFirstOrThrow({ where: { workspaceId: f.workspace.id, name: "probe" } });
  const { id } = await app();
  const data = `${f.ports.dataDir}/platform/data/${id}/keep.txt`;
  await Bun.write(data, "saved");
  await rename(repo, repo + ".offline");
  await apply({ op: "disable", name: "probe" });
  expect(await app()).toMatchObject({ status: "paused", activeHash: hash });
  await apply({ op: "enable", name: "probe" });
  expect(await app()).toMatchObject({ status: "active", activeHash: hash });
  await apply({ op: "uninstall", name: "probe" });
  expect((await read()).lock.modules).not.toHaveProperty("probe");
  expect(await app()).toMatchObject({ activeHash: null });
  await rename(repo + ".offline", repo);
  await apply({ op: "source", name: "local" });
  await apply({ op: "install", names: ["probe"] });
  expect(await app()).toMatchObject({ id, activeHash: hash });
  expect(await Bun.file(data).text()).toBe("saved");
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
  const { pendingRevision } = (await agentCall("config.read", { pending: true })).output as Record<string, string>;
  const base = { revision, baseline, pendingRevision };
  const update = { op: "update", names: ["chat"] };
  const staged = (await agentCall("config.stage", { ...base, intent: update })).output as Record<string, string>;
  expect(staged).toMatchObject({ items: [{ name: "chat", selection: "update" }] });
  const current = { ...base, pendingRevision: staged.pendingRevision };
  await expect(agentCall("config.stage", { ...current, intent: update })).rejects.toMatchObject({ code: "conflict" });
  for (const change of [{ discard: true }, { undo: "app:chat" }, { intent: { op: "uninstall", name: "chat" } }]) {
    await expect(agentCall("config.stage", { ...current, ...change })).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(agentCall("config.apply", { ...current, planId: "a".repeat(64) })).rejects.toMatchObject({ code: "forbidden" });
  await callSync(f.ports, f.owner, "config.stage", { ...current, discard: true });
  const intent = { op: "disable", name: "chat" };
  await expect(agentCall("config.apply", { revision, baseline, intent, planId: "a".repeat(64) })).rejects.toMatchObject({ code: "forbidden" });
  const disable = { revision, baseline, edits: [{ file: "chrona.config.ts", oldText: "chat:{}", newText: "chat:{enabled:false}" }] };
  const disabled = (await agentCall("config.preview", disable)).output as { plan: { planId: string } };
  await expect(agentCall("config.apply", { ...disable, planId: disabled.plan.planId })).rejects.toThrow("owner");
  const patch = { revision, baseline, edits: [{ file: "chrona.config.ts", oldText: '"UTC"', newText: '"Asia/Tokyo"' }] };
  const pin = { revision, baseline, edits: [{ file: "chrona.config.ts", oldText: "timezone:zone", newText: 'version:"1.0.0",timezone:zone' }] };
  const review = (await agentCall("config.preview", pin)).output as { plan: { planId: string; maintenance: boolean } };
  expect(review.plan.maintenance).toBe(true);
  await expect(agentCall("config.apply", { ...pin, planId: review.plan.planId })).rejects.toThrow(/maintenance/i);
  const result = await agentCall("config.edit", patch);
  expect((await agentCall("config.preview", patch)).output).toEqual(result.output);
  const { plan } = result.output as { plan: { planId: string } };
  expect(plan).toMatchObject({ kernelChanges: ["timezone"] });
  const disk = () => readFile(dir + "/chrona.config.ts", "utf8");
  expect(await disk()).toBe(source);
  const apply = { ...patch, planId: plan.planId };
  await expect(callSync(f.ports, f.owner, "config.apply", { ...apply, planId: "0".repeat(64) })).rejects.toThrow();
  const saved = await callSync(f.ports, f.owner, "config.commit", { revision, message: "before" });
  const { commit } = saved.output as { commit: string };
  await agentCall("config.apply", apply);
  expect(await disk()).toBe(source.replace("UTC", "Asia/Tokyo"));
  await expect(callSync(f.ports, f.owner, "config.apply", apply)).rejects.toThrow("Configuration changed");
  const history = await callSync(f.ports, f.owner, "config.history", { commit });
  expect(history.output).toMatchObject({ blockers: [], sourceDiff: expect.stringContaining("Asia/Tokyo") });
  const restore = { commit, revision: (history.output as { revision: string }).revision };
  await callSync(f.ports, f.owner, "config.rollback", restore);
  expect(await disk()).toBe(source);
  await expect(callSync(f.ports, f.owner, "config.rollback", restore)).rejects.toThrow("changed");
});

test("[KERNEL-236] [KERNEL-228] managed changes use published source ownership and compare both revisions", async () => {
  const f = await fixture(), web = await f.app("web", true);
  const probe = await f.app("probe");
  f.ports.configDir = f.ports.dataDir;
  const source = { sources: { "chrona.config.ts": "export default {modules:{web:{}, ...managedModules()}};",
    "modules/probe.ts": "export default {};" }, managed: { probe: "modules/probe.ts" } };
  const preview = async (input: object) => {
    const { output } = await callSync(f.ports, web.origin, "config.preview", input);
    return (output as { plan: { revision: string; planId: string; baseline: string } }).plan;
  };
  await publishFixture(f, source);
  const read = async () => {
    const { baseline, revision } = (await callSync(f.ports, web.origin, "config.read", {})).output as Record<string, string>;
    return { baseline, revision };
  };
  const first = await read();
  const published = await f.db.publication.count();
  const change = { name: "probe", replacement: "export default {enabled: false};" };
  const patch = { ...first, change };
  expect(await preview(patch)).toMatchObject({ changes: [{ name: "probe", enabled: false }] });
  expect(await preview({ ...patch, change: [change] })).toEqual(await preview(patch));
  await expect(preview({ ...patch, change: [change, change] })).rejects.toThrow("distinct");
  const managed = { ...patch, change: { ...change, replacement: "// retained\nexport default {};" } };
  const { storeTestModuleMaterial } = await import("./__testing__/module-release-test-fixture");
  const manifest = { ...probe.manifest, version: "0.2.0" };
  const newer = await storeTestModuleMaterial(f.ports.dataDir + "/platform", manifest, "newer");
  await f.db.moduleVersion.create({ data: { moduleId: probe.row.id, hash: newer, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  const revised = await preview(managed);
  expect(newer).not.toBe(probe.row.activeHash);
  expect(revised).toMatchObject({ changes: [] });
  expect(revised.revision).not.toBe((await preview(first)).revision);
  expect(await preview({ ...first, update: ["probe"] })).toMatchObject({ changes: [{ name: "probe", after: newer }] });
  await expect(preview({ ...patch, change: { ...change, name: "web" } })).rejects.toThrow("explicitly managed");
  expect(await preview({ ...first, kernel: { timezone: "UTC" } })).toMatchObject({ kernelChanges: ["timezone"] });
  await expect(preview({ ...patch, baseline: "0".repeat(64) })).rejects.toThrow("Configuration changed");
  await expect(preview({ ...patch, revision: "0".repeat(64) })).rejects.toThrow("Configuration changed");
  expect(await f.db.publication.count()).toBe(published);
  const reply = await callSync(f.ports, web.origin, "config.apply", { ...managed, planId: revised.planId }, { key: "managed" });
  expect(reply.output).toMatchObject({ status: "configured" });
  const current = await read();
  await expect(preview(patch)).rejects.toThrow("Configuration changed");
  await expect(preview({ ...patch, baseline: current.baseline })).rejects.toThrow("Configuration changed");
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
  const source = { sources: { "chrona.config.ts": "export default " + JSON.stringify({ modules: {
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

test("[KERNEL-232] [KERNEL-226] online switch binds the preview, refuses other admins and allows same-schema stateful changes", async () => {
  const f = await fixture(), web = await f.app("web", true), other = await f.app("other", true), tool = await f.app("probe");
  const stateless = { ...tool.manifest, keepAlive: false, uses: [], stateless: true as const,
    tools: tool.manifest.tools.map(item => ({ ...item, readOnly: true as const })) };
  const old = await installTestModuleVersion(f.ports, tool.row, stateless, "old");
  const hash = await installTestModuleVersion(f.ports, tool.row, { ...stateless, version: "0.2.0" }, "new");
  await f.db.module.update({ where: { id: tool.row.id }, data: { activeHash: old, dataSchema: 1 } });
  const generation = { sources: { "chrona.config.ts": "export default " + JSON.stringify({ modules: { web: {}, other: {}, probe: {} } }) } };
  f.ports.configDir = f.ports.dataDir;
  await publishFixture(f, generation);
  const published = await f.db.publication.count();
  const read = async () => {
    const { baseline, revision } = (await callSync(f.ports, web.origin, "config.read", {})).output as Record<string, string>;
    return { baseline, revision };
  };
  const input = { ...await read(), update: ["probe"] };
  const preview = await callSync(f.ports, web.origin, "config.preview", input);
  const { planId } = (preview.output as { plan: { planId: string } }).plan;
  const apply = (origin: typeof web.origin, key: string, plan = planId) =>
    callSync(f.ports, origin, "config.apply", { ...input, planId: plan }, { key });
  await expect(apply(other.origin, "other")).rejects.toMatchObject({ code: "forbidden" });
  await expect(apply(web.origin, "wrong", "b".repeat(64))).rejects.toThrow();
  expect((await apply(web.origin, "exact")).output).toMatchObject({ status: "awaiting-verification" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: tool.row.id } })).activeHash).toBe(hash);
  const latest = await callSync(f.ports, web.origin, "config.status", {});
  expect(latest.output).toMatchObject({ last: { planId,
    observations: ["other", "probe", "web"].map(name => ({ name, status: "awaiting-verification" })) } });
  expect(JSON.stringify(latest.output)).not.toMatch(/systemConfig|generationId/);
  await expect(apply(web.origin, "stale")).rejects.toThrow();
  const current = await read();
  expect(await f.db.publication.count()).toBe(published + 1);
  const selected = latest.output as { history: { operationId: string }[] };
  const historical = { ...current, operationId: selected.history[1]!.operationId };
  const review = (await callSync(f.ports, web.origin, "config.preview", historical)).output as {
    plan: { planId: string; maintenance: boolean } };
  expect(review.plan.maintenance).toBe(false);
  const restore = (planId: string) => callSync(f.ports, web.origin, "config.rollback", { ...historical, planId }, { key: crypto.randomUUID() });
  await expect(restore(planId)).rejects.toThrow("fresh plan");
  const count = await f.db.generation.count();
  expect((await restore(review.plan.planId)).output).not.toHaveProperty("generationId");
  await applied(f.ports, review.plan.planId);
  expect(await f.db.generation.count()).toBe(count);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: tool.row.id } })).activeHash).toBe(old);
  await expect(restore(review.plan.planId)).rejects.toThrow("Configuration changed");
  const stateful = { ...await read(), edits: [{ file: "chrona.config.ts", oldText: '"probe":{}', newText: '"probe":' + JSON.stringify({ hash: tool.row.activeHash }) }] };
  const again = await callSync(f.ports, web.origin, "config.preview", stateful);
  const reviewed = (again.output as { plan: { planId: string } }).plan;
  expect(again.output).toMatchObject({ plan: { maintenance: false } });
  await callSync(f.ports, web.origin, "config.apply", { ...stateful, planId: reviewed.planId }, { key: "same-storage" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: tool.row.id } })).activeHash).toBe(tool.row.activeHash);
});

test("[KERNEL-225] online source preview uses the installed baseline without publishing or returning private source", async () => {
  const f = await fixture(), viewer = await f.app("viewer", false, ["config.read", "config.preview", "config.status"]), web = await f.app("web", true);
  f.ports.configDir = f.ports.dataDir;
  await publishFixture(f, { sources: { "chrona.config.ts": "export default {modules:{viewer:{},web:{}}}" } });
  const { revision, baseline } = (await callSync(f.ports, web.origin, "config.read", {})).output as Record<string, string>;
  const preview = (origin: typeof viewer.origin, base = baseline) => callSync(f.ports, origin, "config.preview", {
    revision, baseline: base, edits: [{ file: "chrona.config.ts", oldText: "viewer:{}", newText: "viewer:{enabled:false}" }],
  });
  await expect(preview(viewer.origin)).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, viewer.origin, "config.status", {})).rejects.toMatchObject({ code: "forbidden" });
  await expect(callSync(f.ports, viewer.origin, "config.read", { settingsModuleId: viewer.row.id })).rejects.toMatchObject({ code: "forbidden" });
  const before = await callSync(f.ports, web.origin, "config.status", {});
  const published = await f.db.publication.count();
  expect(before.output).toMatchObject({ last: { current: true } });
  const result = await preview(web.origin);
  expect(result.output).toMatchObject({ plan: { changes: [{ name: "viewer", enabled: false }], baseline } });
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
  await publishFixture(f, { sources: { "chrona.config.ts": "export default {kernel:{wake:{minIntervalMs:120000}},modules:{clock:{}}};" } });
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
