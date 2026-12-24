import { migrateTestData } from "./module-migration-crash.fixture";
import { activateGeneration, installedGeneration } from "./module-generation";
import { seedTestModuleRelease } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import { BunSqliteAdapter } from "prisma-adapter-bun-sqlite";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStewardService } from "../runtime/service";
import { createModules } from "./modules";
import { buildPending } from "./module-build";
import { reviewManifest } from "./module-build-review";
import { readStoredVersionMaterial, moduleSourceFiles, snapshotModuleMaterial, moduleMaterialDigest } from "./module-artifacts";
import { snapshotModule } from "./module-files";
import { moduleContext, publicBuildReport, type BuildReport } from "./module-context";
import { moduleEvolutionOutcomes } from "./module-evolution";
import { createTick } from "../runtime/tick";
import type { StewardPorts } from "../ports";
import type { ApprovedAction } from "../ports";
import { testDb } from "../__testing__/test-db";
import { testModuleProcess, testModuleSandbox } from "../__testing__/module-test-process";
import { moduleSupervisor } from "./module-supervisor";
import { approvedModuleListener } from "./module-http-ready";
import { notice, notices } from "../__testing__/test-notices";
import { modulesListOutput } from "../system/system-outputs";
import { callSync, listSystemModules } from "./module-calls";
import { MODULE_SOURCE_MAX_BYTES } from "../../../contracts/src/steward/module-material";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const intent = { changes: ["Track the price"], preserves: ["Keep existing data"] };
async function fixture(credentials = true, listener = false) {
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-modules-"));
  cleanups.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "test" } });
  const calls: Parameters<NonNullable<NonNullable<StewardPorts["sandbox"]>["runModule"]>>[0][] = [];
  const starts: Parameters<NonNullable<NonNullable<StewardPorts["sandbox"]>["startModule"]>>[0][] = [];
  const forwarded: ApprovedAction[] = [];
  let fail = false;
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-10-20T04:00:00Z"), publicUrl: null,
    onApproved: async action => { forwarded.push(action); },
    sandbox: { available: true, isolated: true, async runModule(input) {
      if (/chrona-module-(probe|smoke)-/.test(input.dataDir)) return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null }; // key probe: module-probe.bun.test.ts
      calls.push(input);
      expect(input.network).toBe(false);
      if (!(await stat(join(input.dataDir, "nested")).catch(() => null))) expect(await readdir(input.dataDir)).toEqual([]);
      expect(await readFile(join(input.codeDir, "module.json"), "utf8")).toContain("price-watch");
      return { status: fail ? "failed" : "succeeded", output: "public stdout", error: fail ? "public stderr" : null, exitCode: fail ? 1 : 0 };
    } },
  };
  const start = testModuleSandbox(input => ports.sandbox!.runModule!(input)).startModule;
  const peer = testModuleProcess(async () => ({}));
  ports.sandbox!.startModule = input => {
    starts.push(input);
    if (fail) throw new Error("Synthetic startup failure");
    if (!listener) return start(input);
    const process = peer.startModule(input);
    const connection = peer.processes.at(-1)!;
    connection.socket.once("connect", () => connection.httpReady("http://127.0.0.1:32123"));
    return process;
  };
  cleanups.push(() => moduleSupervisor(ports).stop());
  const service = createStewardService(ports).forWorkspace(workspace.id);
  const root = join(dataDir, "sessions", "test"), dir = join(root, "price-watch");
  await mkdir(dir, { recursive: true });
  const manifest = { manifestVersion: 1, version: "0.1.0", name: "price-watch", entry: "index.ts", tools: [{ name: "inspect", description: "Inspect price state", visibility: ["owner", "modules"], output: {}, parameters: { type: "object", properties: {} } }], effects: [], uses: ["notify.send"], tests: ["test.ts"] };
  async function write(value = 1, permissions?: { uses?: string[]; admin?: boolean; keepAlive?: boolean; listen?: string[]; publicListen?: string[] }) {
    await writeFile(join(dir, "module.json"), JSON.stringify({ ...manifest, ...permissions, ...(credentials ? { secrets: [`credential_${value}`] } : {}), params: { threshold: { type: "number", value } } }));
    await writeFile(join(dir, "index.ts"), `console.log(${value})`);
    await writeFile(join(dir, "test.ts"), "process.exit(0)");
  }
  await write();
  async function material() {
    const files = (await snapshotModule(root, "price-watch")).filter(file => file.path !== "chrona-material.json");
    await writeFile(join(dir, "chrona-material.json"), JSON.stringify({ schema: 1, source: files.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "host" } }));
    return snapshotModuleMaterial(root, "price-watch");
  }
  const submit = async () => { await material(); return service.modules.propose({ root, dir: "price-watch", intent }, "provider"); };
  const propose = async () => {
    const result = await submit();
    if (result.status !== "building") return result;
    await service.modules.buildPending();
    const version = await db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: result.moduleId!, hash: result.hash } } });
    const approval = await db.approval.findFirst({ where: { workspaceId: workspace.id, status: "open" } });
    return { ...result, status: version.status, report: publicBuildReport(version.report as BuildReport), approvalId: approval?.id };
  };
  const approve = (id: string) => service.approvals.resolve(id, { decision: "approve", scope: "once" }, "web");
  return { db, dataDir, workspace, ports, service, root, dir, calls, starts, forwarded, write, material, submit, propose, approve, fail: (value = true) => { fail = value; } };
}

test("checks-passing fresh apps and updates activate without a card and send digest notices", async () => {
  const f = await fixture(false);
  for (const value of [1, 2]) {
    await f.write(value);
    const result = await f.propose();
    expect(result.status).toBe("approved");
    expect(result.approvalId).toBeUndefined();
    expect(await f.db.approval.count()).toBe(0);
    expect(await f.db.module.findUniqueOrThrow({ where: { id: result.moduleId! } })).toMatchObject({ activeHash: result.hash, status: "active", dataSchema: 1 });
    const message = (await notices(f.db)).find(item => item.fact?.kind === "module-activated" && item.fact.hash === result.hash);
    expect(message).toMatchObject({ kind: "module-activated", fact: { app: "price-watch", update: value !== 1, hash: result.hash } });
    expect((await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: result.moduleId!, hash: result.hash } } })).intent).toEqual(intent);
  }
  expect(await f.db.audit.count({ where: { kind: "module_auto_activated" } })).toBe(2);
});

test("[KERNEL-114] uses-only updates activate and the first admin declaration requires approval", async () => {
  const f = await fixture(false);
  const first = await f.propose();
  expect(first.status).toBe("approved");
  await f.write(1, { uses: ["notify.*"] });
  const uses = await f.propose();
  expect(uses).toMatchObject({ status: "approved", approvalId: undefined });
  await f.write(1, { uses: ["notify.*"], admin: true });
  const admin = await f.propose();
  expect(admin.status).toBe("pending_review");
  expect(admin.approvalId).toBeString();
  expect((await f.service.modules.list())[0]!.activeHash).toBe(uses.hash);
  await f.approve(admin.approvalId!);
  await f.write(1, { uses: ["notify.*", "settings.get"], admin: true });
  expect(await f.propose()).toMatchObject({ status: "approved", approvalId: undefined });
  expect(await f.db.approval.count()).toBe(1);
});

test("[HTTP-006] opening an additional listener entry requires exact version approval", async () => {
  const f = await fixture(false, true);
  const listen = ["/api/price-watch", "/api/price-watch-callback"];
  await f.write(1, { keepAlive: true, listen });
  const first = await f.propose();
  expect(first).toMatchObject({ status: "approved", approvalId: undefined });
  await f.write(1, { keepAlive: true, listen, publicListen: [listen[1]!] });
  const candidate = await f.propose();
  expect(candidate.status).toBe("pending_review");
  expect((await f.service.modules.list())[0]?.activeHash).toBe(first.hash);
  expect(await approvedModuleListener(f.db, listen[1]!)).toMatchObject({ publicAccess: false });
  const approval = (await f.service.approvals.list("open")).find(row => row.id === candidate.approvalId);
  expect(approval?.preview).toContain("自行鉴权或公开回调入口：/api/price-watch-callback");
  await f.approve(candidate.approvalId!);
  expect((await f.service.modules.list())[0]?.activeHash).toBe(candidate.hash);
  expect(await approvedModuleListener(f.db, listen[1]!)).toMatchObject({ publicAccess: true });
  await f.write(2, { keepAlive: true, listen, publicListen: listen });
  expect(await f.propose()).toMatchObject({ status: "pending_review", approvalId: expect.any(String) });
  expect((await f.service.modules.list())[0]?.activeHash).toBe(candidate.hash);
  expect(await approvedModuleListener(f.db, listen[0]!)).toMatchObject({ publicAccess: false });
});

test("a fresh app and an update adding credentials ask once", async () => {
  const f = await fixture();
  const first = await f.propose();
  expect(first.status).toBe("pending_review");
  await f.approve(first.approvalId!);
  await f.write(2);
  const next = await f.propose();
  expect(next.status).toBe("pending_review");
  expect(await f.db.approval.count({ where: { status: "open" } })).toBe(1);
});

test("re-approving replays an activation whose first attempt failed", async () => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  await f.write(2);
  const next = await f.propose(), moduleId = first.moduleId!;
  // An ongoing migration blocks activation after the approval decision has committed.
  await f.db.module.update({ where: { id: moduleId }, data: { status: "migrating" } });
  await expect(f.approve(next.approvalId!)).rejects.toThrow("Module is migrating");
  expect(await f.db.approval.findUniqueOrThrow({ where: { id: next.approvalId! } })).toMatchObject({ status: "approved" });
  expect(await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ activeHash: first.hash });
  await f.db.module.update({ where: { id: moduleId }, data: { status: "active" } });
  await f.approve(next.approvalId!);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ activeHash: next.hash, status: "active" });
});

test("re-approving an applied activation is a no-op", async () => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  await f.write(2);
  const next = await f.propose();
  await f.approve(next.approvalId!);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: first.moduleId! } })).toMatchObject({ activeHash: next.hash, status: "active" });
  await f.approve(next.approvalId!);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: first.moduleId! } })).toMatchObject({ activeHash: next.hash, status: "active" });
});

test("re-approving after a newer activation does not roll back", async () => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  await f.write(2);
  const second = await f.propose(), moduleId = first.moduleId!;
  await f.db.module.update({ where: { id: moduleId }, data: { status: "migrating" } });
  await expect(f.approve(second.approvalId!)).rejects.toThrow("Module is migrating");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ activeHash: first.hash });
  await f.db.module.update({ where: { id: moduleId }, data: { status: "active" } });
  // Activation history must be strictly later than the failed approval's resolution.
  f.ports.now = () => new Date("2026-10-20T04:01:00Z");
  await f.write(3);
  const third = await f.propose();
  await f.approve(third.approvalId!);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ activeHash: third.hash, status: "active" });
  await f.approve(second.approvalId!);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ activeHash: third.hash, status: "active" });
});

test.each(["package.json", "pyproject.toml", "system", "none"])("trusted local builds prepare declared dependencies: %s", async kind => {
  const f = await fixture();
  let installs = 0;
  f.ports.packages = { async install() { installs++; return { errors: [], installed: { npm: false, python: false, packages: {} } }; } };
  if (kind === "system") {
    const manifest = JSON.parse(await readFile(join(f.dir, "module.json"), "utf8"));
    await writeFile(join(f.dir, "module.json"), JSON.stringify({ ...manifest, packages: ["ffmpeg"] }));
  } else if (kind !== "none") await writeFile(join(f.dir, kind), kind === "package.json" ? "{}" : "[project]\nname = 'fixture'\n");
  const result = await f.propose();
  expect(installs).toBe(kind === "none" ? 0 : 1);
  expect(result.status).toBe("pending_review");
});

test("a failed approval transaction leaves a pending version that the next build cycle repairs once", async () => {
  const f = await fixture(), proposal = await f.submit(), context = moduleContext(f.ports, f.workspace.id);
  const error = new Error("approval transaction failed");
  context.now = () => { throw error; };
  await expect(buildPending(context)).rejects.toThrow(error.message);
  expect((await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: proposal.moduleId!, hash: proposal.hash } } })).status).toBe("pending_review");
  expect(await f.db.approval.count()).toBe(0);
  context.now = f.ports.now;
  await Promise.all([buildPending(context), buildPending(context)]);
  expect(await f.db.approval.count()).toBe(1);
  expect(await f.db.approval.findFirst()).toMatchObject({ action: "activate_module", payload: { hash: proposal.hash }, status: "open" });
  await buildPending(context);
  expect(await f.db.approval.count()).toBe(1);
});

test("review recovery logs a bounded redacted error and continues building other modules", async () => {
  const f = await fixture(), context = moduleContext(f.ports, f.workspace.id);
  await f.submit();
  context.now = () => { throw new Error("approval failed"); };
  await expect(buildPending(context)).rejects.toThrow("approval failed");
  const manifest = JSON.parse(await readFile(join(f.dir, "module.json"), "utf8"));
  await writeFile(join(f.dir, "module.json"), JSON.stringify({ ...manifest, name: "price-watch-other" }));
  const other = await f.submit();
  let failures = 0;
  context.now = () => { if (failures++ === 0) throw new TypeError(`token=private-test-value ${"x".repeat(1000)}`); return f.ports.now(); };
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await buildPending(context);
    expect(await f.db.approval.count()).toBe(1);
    expect(await f.db.approval.findFirst()).toMatchObject({ payload: { hash: other.hash } });
    const diagnostic = JSON.parse(String(log.mock.calls[0]![0]));
    expect(diagnostic).toMatchObject({ event: "review.recovery_failed", name: "TypeError" });
    expect(diagnostic.message).toContain("[Redacted]");
    expect(diagnostic.message).not.toContain("private-test-value");
    expect(diagnostic.message.length).toBeLessThan(450);
    expect(diagnostic.stack).toBeUndefined();
  } finally { log.mockRestore(); }
});

test.each(["open", "expired", "approved", "denied"])("review recovery never recreates a version with an existing %s approval", async status => {
  const f = await fixture(), proposal = await f.propose();
  await f.db.approval.updateMany({ data: { status } });
  await f.service.modules.buildPending();
  expect(await f.db.approval.count()).toBe(1);
  expect(await f.db.approval.findFirst()).toMatchObject({ status, payload: { hash: proposal.hash } });
});

test("activation exposes declared tools without producing calendar rows", async () => {
  const f = await fixture();
  const result = await f.propose();
  expect(f.calls).toHaveLength(0);
  expect(f.starts).toMatchObject([{ network: false }]);
  await f.approve(result.approvalId!);
  const schedules = await f.db.timer.findMany({ where: { moduleId: result.moduleId! } });
  expect(schedules).toEqual([]);
  expect((await f.service.modules.tools()).tools.map(tool => tool.name)).toContain("m_price_watch_inspect");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: result.moduleId! } })).toMatchObject({ status: "active", activeHash: result.hash });
});

test("a newer candidate supersedes older pending ones instead of leaving them pending forever", async () => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  await f.write(2); const older = await f.propose();
  await f.write(3); const newer = await f.propose();
  const version = (hash: string) => f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: first.moduleId!, hash } } });
  expect(await version(older.hash)).toMatchObject({ status: "rejected", report: expect.objectContaining({ errors: [`Superseded by newer candidate ${newer.hash}`] }) });
  expect((await version(newer.hash)).status).toBe("pending_review");
  expect((await f.db.approval.findUniqueOrThrow({ where: { id: older.approvalId! } })).status).toBe("expired");
  expect((await version(first.hash)).status).toBe("approved");
  // The superseded hash can be submitted again and asks for review once more.
  await f.write(2);
  expect((await f.propose()).status).toBe("pending_review");
  expect((await version(newer.hash)).status).toBe("rejected");
});

async function dataFixture(credentials = false) {
  const f = await fixture(credentials), first = await f.propose();
  if (credentials) await f.approve(first.approvalId!);
  else expect(first.status).toBe("approved");
  // Start data tests after setup's activation notice; the auto-activation test covers that notice.
  await f.db.moduleInvocation.deleteMany({ where: { target: "notify", tool: "send" } });
  await f.db.kernelFact.deleteMany();
  const live = join(f.dataDir, "platform/data", first.moduleId!), original = f.ports.sandbox!.runModule!;
  f.ports.sandbox!.runModule = async input => {
    await mkdir(join(input.dataDir, "nested"));
    await writeFile(join(input.dataDir, "nested/state"), Buffer.from([0, 255, 1, 2]));
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  await f.service.modules.callTool("m_price_watch_inspect", {});
  expect((await f.db.module.findUniqueOrThrow({ where: { id: first.moduleId! } })).dataSchema).toBe(1);
  f.ports.sandbox!.runModule = original;
  await f.write(2);
  const schema = async (value: number, migrate?: string) => {
    const manifest = JSON.parse(await readFile(join(f.dir, "module.json"), "utf8"));
    await writeFile(join(f.dir, "module.json"), JSON.stringify({ ...manifest, data: { schema: value, ...(migrate ? { migrate } : {}) } }));
    if (migrate) await writeFile(join(f.dir, migrate), "migration");
  };
  return { ...f, first, live, original, schema };
}

async function rollbackFixture() {
  const f = await dataFixture();
  await f.schema(2, "migrate.ts");
  f.ports.sandbox!.runModule = async input => {
    if (input.entry === "test.ts") return f.original(input);
    if (/chrona-module-(probe|smoke)-/.test(input.dataDir)) return f.original(input);
    if (input.entry === "migrate.ts") await writeFile(join(input.dataDir, "nested/state"), "schema 2");
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  const second = await f.propose(); await f.approve(second.approvalId!);
  const moduleId = f.first.moduleId!, snapshots = join(f.dataDir, "platform/snapshots", moduleId);
  const confirm = (id: string) => f.service.approvals.resolve(id, { decision: "approve" }, "cli");
  return { ...f, second, moduleId, snapshots, confirm };
}

test("cross-schema rollback fences execution while awaiting approval, restores data, and can roll forward again", async () => {
  const f = await rollbackFixture();
  await writeFile(join(f.live, "nested/state"), "new writes");
  const before = await f.db.module.findFirstOrThrow(), schedules = await f.db.timer.findMany(), activations = await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!);
  expect(before.executionFenceAt).toBeNull();
  const request = () => migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.first.hash);
  const firstFenceAt = new Date(f.ports.now().getTime() + 60_000);
  f.ports.now = () => firstFenceAt;
  const older = await request();
  expect(await f.db.module.findFirstOrThrow()).toEqual({ ...before, executionFenceAt: firstFenceAt });
  const renewedFenceAt = new Date(firstFenceAt.getTime() + 60_000);
  f.ports.now = () => renewedFenceAt;
  const pending = await request();
  expect(pending.status).toBe("pending_approval");
  if (pending.status !== "pending_approval" || older.status !== "pending_approval") throw new Error("Expected approval");
  expect(await f.db.approval.findUniqueOrThrow({ where: { id: older.approvalId } })).toMatchObject({ status: "expired" });
  // Waiting for approval preserves the version, data and activation history.
  expect(await f.db.module.findFirstOrThrow()).toEqual({ ...before, executionFenceAt: renewedFenceAt });
  expect(await f.db.timer.findMany()).toEqual(schedules);
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!)).toEqual(activations);
  expect(await readFile(join(f.live, "nested/state"), "utf8")).toBe("new writes");
  expect(await readdir(f.snapshots)).toEqual(["schema-1"]);
  const approval = await f.db.approval.findUniqueOrThrow({ where: { id: pending.approvalId } });
  const at = (await stat(join(f.snapshots, "schema-1"))).mtime.toISOString();
  expect(approval.payload).toMatchObject({ kind: "activate_module", moduleId: f.moduleId, hash: f.first.hash, restore: { schema: 1, snapshotAt: at } });
  expect(approval.preview).toContain(`将恢复 ${at} 的数据，此后写入的数据会丢失；当前数据会另存为 before-rollback-<iso>`);
  await expect(f.approve(pending.approvalId)).rejects.toThrow("stopped");
  await f.confirm(pending.approvalId);
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ activeHash: f.first.hash, dataSchema: 1, status: "active", executionFenceAt: null });
  expect(await readFile(join(f.live, "nested/state"))).toEqual(Buffer.from([0, 255, 1, 2]));
  const backup = (await readdir(f.snapshots)).find(name => name.startsWith("before-rollback-"))!;
  expect(await readFile(join(f.snapshots, backup, "nested/state"), "utf8")).toBe("new writes");
  expect((await moduleEvolutionOutcomes(f.db, f.workspace.id, f.moduleId))[0]).toMatchObject({ previousHash: f.second.hash, candidateHash: f.first.hash });
  let migrated = false;
  f.ports.sandbox!.runModule = async input => {
    migrated = true;
    expect(input.entry).toBe("migrate.ts");
    expect(input.codeDir).toBe(join(f.dataDir, "platform/store", f.second.hash));
    expect(input.input).toMatchObject({ migrate: { from: 1, to: 2 } });
    expect((await f.db.module.findFirstOrThrow()).status).toBe("migrating");
    await writeFile(join(input.dataDir, "nested/state"), "forward again");
    return { status: "succeeded", exitCode: 0, output: "migrated", error: null };
  };
  expect(await migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.second.hash)).toMatchObject({ status: "awaiting-verification" });
  expect(migrated).toBe(true);
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ activeHash: f.second.hash, dataSchema: 2, status: "active" });
  expect(await readFile(join(f.live, "nested/state"), "utf8")).toBe("forward again");
  expect((await moduleEvolutionOutcomes(f.db, f.workspace.id, f.moduleId))[0]).toMatchObject({ previousHash: f.first.hash, candidateHash: f.second.hash });
});

test("snapshot restore retains only the newest three before-rollback backups", async () => {
  const f = await rollbackFixture();
  for (let i = 0; i < 5; i++) {
    await writeFile(join(f.live, "nested/state"), `writes ${i}`);
    const result = await migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.first.hash);
    if (result.status !== "pending_approval") throw new Error("Expected approval");
    await f.confirm(result.approvalId);
    const backups = (await readdir(f.snapshots)).filter(name => name.startsWith("before-rollback-")).sort();
    expect(backups).toHaveLength(Math.min(i + 1, 3));
    for (let j = 0; j < backups.length; j++) expect(await readFile(join(f.snapshots, backups[j]!, "nested/state"), "utf8")).toBe(`writes ${i - backups.length + 1 + j}`);
    await migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.second.hash);
  }
});

test.each(["no snapshot", "migrating", "missing snapshot", "changed snapshot", "schema", "shape", "pending version", "copy failure", "forward failure"])('rollback fails safely: %s', async kind => {
  const f = await rollbackFixture();
  if (kind === "no snapshot") await rm(join(f.snapshots, "schema-1"), { recursive: true });
  if (kind === "migrating") await f.db.module.update({ where: { id: f.moduleId }, data: { status: "migrating" } });
  const before = await f.db.module.findFirstOrThrow(), schedules = await f.db.timer.findMany(), activations = await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!);
  expect(before.executionFenceAt).toBeNull();
  const fenceAt = new Date(f.ports.now().getTime() + 60_000);
  f.ports.now = () => fenceAt;
  if (kind === "no snapshot" || kind === "migrating") {
    await expect(migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.first.hash)).rejects.toThrow(kind === "no snapshot" ? "没有 schema 1 的数据快照，无法回滚到该版本" : "Module is migrating");
  } else {
    const result = await migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.first.hash);
    if (result.status !== "pending_approval") throw new Error("Expected approval");
    if (kind === "missing snapshot") await rm(join(f.snapshots, "schema-1"), { recursive: true });
    if (["schema", "shape", "changed snapshot"].includes(kind)) {
      const row = await f.db.approval.findUniqueOrThrow({ where: { id: result.approvalId } });
      const payload = row.payload as { kind: string; moduleId: string; hash: string; restore: { schema: number; snapshotAt: string } };
      if (kind === "schema") payload.restore.schema = 3;
      if (kind === "shape") (payload.restore as unknown as { schema: string }).schema = "1";
      if (kind === "changed snapshot") payload.restore.snapshotAt = "2000-01-01T00:00:00Z";
      await f.db.approval.update({ where: { id: row.id }, data: { payload } });
    }
    if (kind === "pending version") await f.db.moduleVersion.updateMany({ where: { moduleId: f.moduleId, hash: f.first.hash }, data: { status: "pending_review" } });
    if (kind === "copy failure") await symlink(join(f.snapshots, "schema-1/nested/state"), join(f.snapshots, "schema-1/nested/link"));
    if (["copy failure", "forward failure"].includes(kind)) {
      if (kind === "copy failure") await expect(f.confirm(result.approvalId)).rejects.toThrow("Data restore failed");
      else await f.confirm(result.approvalId);
      if (kind === "forward failure") {
        const restored = await f.db.module.findFirstOrThrow(), restoredSchedules = await f.db.timer.findMany(), restoredActivations = await moduleEvolutionOutcomes(f.db, f.workspace.id, f.moduleId);
        expect(restored.executionFenceAt).toBeNull();
        const forwardFenceAt = new Date(fenceAt.getTime() + 60_000);
        f.ports.now = () => forwardFenceAt;
        let duringMigration: typeof restored | undefined;
        f.ports.sandbox!.runModule = async input => {
          duringMigration = await f.db.module.findFirstOrThrow();
          await writeFile(join(input.dataDir, "nested/state"), "partial");
          return { status: "failed", exitCode: 1, output: "public failure", error: null };
        };
        await expect(migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, f.second.hash)).rejects.toThrow("数据迁移失败");
        expect(duringMigration).toEqual({ ...restored, status: "migrating", executionFenceAt: forwardFenceAt });
        expect(await f.db.module.findFirstOrThrow()).toEqual({ ...restored, executionFenceAt: forwardFenceAt });
        expect(await f.db.timer.findMany()).toEqual(restoredSchedules);
        expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.moduleId)).toEqual(restoredActivations);
        expect(await f.db.moduleVersion.findFirstOrThrow({ where: { hash: f.second.hash } })).toMatchObject({ status: "approved" });
        expect((await notices(f.db)).length).toBe(0);
        expect(await readFile(join(f.live, "nested/state"))).toEqual(Buffer.from([0, 255, 1, 2]));
        return;
      }
      expect(await notice(f.db)).toMatchObject({ kind: "module-migration-failed", fact: { app: "price-watch", restore: true } });
    } else await expect(f.confirm(result.approvalId)).rejects.toThrow();
  }
  // Lifecycle failure preserves the committed fence and every other module field.
  expect(await f.db.module.findFirstOrThrow()).toEqual({ ...before, executionFenceAt: fenceAt });
  expect(await f.db.timer.findMany()).toEqual(schedules);
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!)).toEqual(activations);
  expect(await readFile(join(f.live, "nested/state"), "utf8")).toBe("schema 2");
});

test.each(["empty", "missing", "same schema"])('a reviewed %s selection does not run a data migration', async kind => {
  const f = await rollbackFixture();
  if (kind !== "same schema") { await rm(f.live, { recursive: true }); if (kind === "empty") await mkdir(f.live); }
  const hash = kind === "same schema" ? f.second.hash : f.first.hash;
  const count = await f.db.approval.count();
  const switchTarget = migrateTestData(moduleContext(f.ports, f.workspace.id), f.moduleId, hash);
  if (kind === "same schema") await expect(switchTarget).rejects.toThrow("select a generation");
  else await switchTarget;
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ dataSchema: kind === "same schema" ? 2 : 1, activeHash: hash });
  expect(await f.db.approval.count()).toBe(count);
  expect((await moduleEvolutionOutcomes(f.db, f.workspace.id, f.moduleId))[0]).toMatchObject({ candidateHash: hash });
});

test("[KERNEL-096] concurrent approval and recovery share one migration", async () => {
  const f = await dataFixture();
  await f.schema(2, "migrate.ts");
  const next = await f.propose();
  const id = next.approvalId!;
  const results = await Promise.allSettled([f.approve(id), f.service.approvals.resolve(id, { decision: "approve" }, "recovery")]);
  expect(results.map(result => result.status === "fulfilled" ? result.status : String(result.reason))).toEqual(["fulfilled", "fulfilled"]);
  expect(await f.db.moduleMigration.count({ where: { moduleId: f.first.moduleId!, hash: next.hash } })).toBe(1);
});

test("[KERNEL-248] activation snapshots and migrates current data, then the next routed tool reads schema 2", async () => {
  const f = await dataFixture();
  await f.schema(2, "migrate.ts");
  let migrations = 0, liveReads = 0;
  f.ports.sandbox!.runModule = async input => {
    if (input.entry === "test.ts") return f.original(input);
    if (/chrona-module-(probe|smoke)-/.test(input.dataDir)) return f.original(input);
    if (input.entry === "migrate.ts") {
      migrations++;
      expect(input).toMatchObject({ network: false, timeoutMs: 15 * 60_000, maxOutputBytes: 64 * 1024, input: { migrate: { from: 1, to: 2 }, now: f.ports.now().toISOString() } });
      expect(input.dataDir).not.toBe(f.live);
      if (migrations === 1) expect((await f.db.module.findFirstOrThrow()).status).toBe("migrating");
      await writeFile(join(input.dataDir, "nested/state"), "schema 2");
      return { status: "succeeded", exitCode: 0, output: "public migration", error: null };
    }
    if (input.codeDir !== join(f.dataDir, "platform/store", f.first.hash)) expect(await readFile(join(input.dataDir, "nested/state"), "utf8")).toBe("schema 2");
    if (input.dataDir === f.live) liveReads++;
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  const result = await f.propose();
  expect(migrations).toBe(0);
  // Approval must snapshot current data, not the build-time copy, and replace the previous snapshot.
  await writeFile(join(f.live, "nested/state"), "changed after build");
  const snapshot = join(f.dataDir, "platform/snapshots", f.first.moduleId!, "schema-1");
  await mkdir(snapshot, { recursive: true }); await writeFile(join(snapshot, "stale"), "old snapshot");
  await f.approve(result.approvalId!);
  expect(migrations).toBe(1);
  expect(await readFile(join(snapshot, "nested/state"), "utf8")).toBe("changed after build");
  expect(await readdir(snapshot)).toEqual(["nested"]);
  expect(await readFile(join(f.live, "nested/state"), "utf8")).toBe("schema 2");
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ dataSchema: 2, activeHash: result.hash, status: "active" });
  expect(await f.db.audit.findFirst({ where: { kind: "module_migration_started" } })).toMatchObject({ details: { hash: result.hash, from: 1, to: 2 } });
  await f.service.modules.callTool("m_price_watch_inspect", {});
  expect(liveReads).toBe(1);
  expect(await f.db.moduleRun.count({ where: { moduleId: f.first.moduleId! } })).toBe(0);
  await expect(stat(join(f.dataDir, "platform/data-old", f.first.moduleId!))).rejects.toMatchObject({ code: "ENOENT" });
});

test.each(["empty", "missing"])("activation with %s data records schema without migrate", async kind => {
  const f = await dataFixture();
  await f.schema(2);
  await rm(f.live, { recursive: true });
  if (kind === "empty") await mkdir(f.live);
  const result = await f.propose();
  expect(result.status).toBe("approved");
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ activeHash: result.hash, dataSchema: 2, status: "active" });
  expect(f.calls.map(call => call.entry)).toEqual([]);
  expect(await f.db.audit.count({ where: { kind: "module_migration_started" } })).toBe(0);
});

test("[KERNEL-211] upgrade and restore data over 50 MiB and 5000 files without sharing writes", async () => {
  const f = await dataFixture();
  await f.schema(2, "migrate.ts");
  const large = join(f.live, "large"), records = join(f.live, "records");
  await writeFile(large, "original");
  const size = 51 * 1024 * 1024;
  await truncate(large, size);
  await mkdir(records);
  for (let i = 0; i < 5001; i++) await writeFile(join(records, String(i)), String(i));
  const result = await f.propose();
  f.ports.sandbox!.runModule = async input => {
    if (input.entry !== "migrate.ts") return f.original(input);
    expect((await stat(join(input.dataDir, "large"))).size).toBe(size);
    expect(await readdir(join(input.dataDir, "records"))).toHaveLength(5001);
    await writeFile(join(input.dataDir, "large"), "converted");
    await writeFile(join(input.dataDir, "records/5000"), "changed");
    return { status: "succeeded", exitCode: 0, output: "", error: null };
  };
  await f.approve(result.approvalId!);
  expect(await readFile(large, "utf8")).toBe("converted");
  const rollback = await migrateTestData(moduleContext(f.ports, f.workspace.id), f.first.moduleId!, f.first.hash);
  if (rollback.status !== "pending_approval") throw new Error("Expected rollback approval");
  await f.service.approvals.resolve(rollback.approvalId, { decision: "approve" }, "cli");
  expect((await stat(large)).size).toBe(size);
  expect(await Bun.file(large).slice(0, 8).text()).toBe("original");
  expect(await readdir(records)).toHaveLength(5001);
  expect(await readFile(join(records, "5000"), "utf8")).toBe("5000");
}, 60_000);

test.each(["failed", "timeout", "unavailable", "throw", "output", "space", "expired", "symlink"])("[KERNEL-211] activation migration failure preserves old data and schedules: %s", async kind => {
  const f = await dataFixture();
  await f.schema(2, "migrate.ts");
  let activation = false;
  f.ports.sandbox!.runModule = async input => {
    if (input.entry === "test.ts") return f.original(input);
    if (/chrona-module-(probe|smoke)-/.test(input.dataDir)) return f.original(input);
    if (input.entry === "migrate.ts") {
      await writeFile(join(input.dataDir, "nested/state"), "migrated copy");
      if (activation && kind === "throw") throw new Error("private host diagnostic");
      return { status: activation && kind === "failed" ? "failed" : activation && kind === "timeout" ? "timed_out" : "succeeded", exitCode: activation && kind === "failed" ? 1 : 0, output: activation && kind === "output" ? "x".repeat(64 * 1024 + 1) : "public migration output", error: activation ? "public migration stderr" : null };
    }
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  const result = await f.propose();
  const schedules = await f.db.timer.findMany(), activations = await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!);
  await writeFile(join(f.live, "nested/state"), "changed after build");
  const copy = fsPromises.copyFile, start = f.ports.now();
  if (kind === "space" || kind === "expired") {
    const spy = spyOn(fsPromises, "copyFile").mockImplementation(async (source, target, flags) => {
      if (String(source) === join(f.live, "nested/state")) {
        if (kind === "space") throw Object.assign(new Error("private host diagnostic"), { code: "ENOSPC" });
        f.ports.now = () => new Date(start.getTime() + 15 * 60_000 + 1);
      }
      return copy(source, target, flags);
    });
    cleanups.push(async () => spy.mockRestore());
  }
  if (kind === "symlink") await symlink(join(f.live, "nested/state"), join(f.live, "link"));
  if (kind === "unavailable") f.ports.sandbox!.available = false;
  activation = true;
  await f.approve(result.approvalId!);
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ activeHash: f.first.hash, dataSchema: 1, status: "active" });
  expect(await f.db.timer.findMany()).toEqual(schedules);
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.first.moduleId!)).toEqual(activations);
  expect(await readFile(join(f.live, "nested/state"), "utf8")).toBe("changed after build");
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.first.moduleId!, hash: result.hash } } });
  expect(version.status).toBe("rejected");
  expect(JSON.stringify(version.report)).not.toContain("private host diagnostic");
  if (kind === "timeout" || kind === "expired") expect(version.report).toMatchObject({ migration: { stderr: expect.stringContaining("超时") } });
  if (kind === "space") expect(version.report).toMatchObject({ migration: { stderr: expect.stringContaining("空间") } });
  if (kind === "symlink") expect(version.report).toMatchObject({ migration: { stderr: expect.stringContaining("文件类型") } });
  if (["failed", "output"].includes(kind)) expect(version.report).toMatchObject({ migration: { stdout: expect.stringContaining(""), stderr: "public migration stderr" } });
  expect(await f.db.approval.findUniqueOrThrow({ where: { id: result.approvalId! } })).toMatchObject({ status: "approved" });
  expect(await notice(f.db)).toMatchObject({ kind: "module-migration-failed", fact: { app: "price-watch", restore: false }, idempotencyKey: `module-migration-failed:${version.id}` });
  const started = await f.db.moduleMigration.findUniqueOrThrow({ where: { moduleId: f.first.moduleId! } });
  await expect(stat(join(f.dataDir, "platform/data-next", `${started.moduleId}.${started.createdAt.getTime()}`))).rejects.toMatchObject({ code: "ENOENT" });
  f.ports.sandbox!.available = true;
  let oldRan = false;
  f.ports.sandbox!.runModule = async input => {
    oldRan = true;
    expect(input.codeDir).toBe(join(f.dataDir, "platform/store", f.first.hash));
    expect(await readFile(join(input.dataDir, "nested/state"), "utf8")).toBe("changed after build");
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  await f.service.modules.callTool("m_price_watch_inspect", {});
  expect(oldRan).toBe(true);
});

test.each(["live", "rename-back", "swapped", "recent"])("[KERNEL-248] tick skips migrating modules and recovers stale migrations: %s", async kind => {
  const f = await dataFixture(), moduleId = f.first.moduleId!;
  const now = new Date("2026-10-22T01:00:00Z"), old = join(f.dataDir, "platform/data-old", moduleId);
  const startedAt = new Date(now.getTime() - (kind === "recent" ? 14 : 30) * 60_000);
  const next = join(f.dataDir, "platform/data-next", `${moduleId}.${startedAt.getTime()}`);
  await f.db.module.update({ where: { id: moduleId }, data: { status: "migrating" } });
  await f.db.moduleMigration.create({ data: { moduleId, hash: "new", fromSchema: 1, toSchema: 2, previousStatus: "active", createdAt: startedAt } });
  await mkdir(next, { recursive: true }); await writeFile(join(next, "partial"), "incomplete");
  if (kind === "rename-back" || kind === "swapped") { await mkdir(join(f.dataDir, "platform/data-old"), { recursive: true }); await rename(f.live, old); }
  // Crash after the swap but before the activation commit: live holds uncommitted migrated data.
  if (kind === "swapped") { await mkdir(f.live); await writeFile(join(f.live, "migrated"), "v2"); }
  let ran = false;
  f.ports.sandbox!.runModule = async input => {
    ran = true;
    expect(await readFile(join(input.dataDir, "nested/state"))).toEqual(Buffer.from([0, 255, 1, 2]));
    return { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  };
  await expect(f.service.modules.callTool("m_price_watch_inspect", {})).rejects.toMatchObject({ code: "not_found" });
  expect(ran).toBe(false);
  expect(await f.db.moduleRun.count()).toBe(0);
  const tick = createTick(f.ports);
  expect(await tick(now)).toEqual({ failures: [] }); await tick.settled();
  expect(await f.db.module.findFirstOrThrow()).toMatchObject({ status: kind === "recent" ? "migrating" : "active", activeHash: f.first.hash, dataSchema: 1 });
  if (kind === "recent") expect(await readdir(next)).toEqual(["partial"]);
  else {
    await expect(stat(next)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(f.live, "nested/state"))).toEqual(Buffer.from([0, 255, 1, 2]));
    await expect(stat(join(f.live, "migrated"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(old)).rejects.toMatchObject({ code: "ENOENT" });
    await f.service.modules.callTool("m_price_watch_inspect", {});
    expect(ran).toBe(true);
  }
});

test("installation checks neither copy private data nor execute application tests", async () => {
  const f = await dataFixture(true);
  let applicationRuns = 0;
  f.ports.sandbox!.runModule = async () => { applicationRuns++; throw new Error("Application code must not run before approval"); };
  const result = await f.propose();
  expect(result.status).toBe("pending_review");
  expect(result.report).toMatchObject({ tests: [], continuity: { status: "skipped", migrated: false } });
  expect(applicationRuns).toBe(0);
  expect(await readFile(join(f.live, "nested/state"))).toEqual(Buffer.from([0, 255, 1, 2]));
});

test.each(["nonempty", "empty", "missing", "unknown schema"])("schema upgrade without migrate: %s", async kind => {
  const f = await dataFixture();
  await f.schema(2);
  if (kind === "empty" || kind === "missing") await rm(f.live, { recursive: true });
  if (kind === "empty") await mkdir(f.live);
  if (kind === "unknown schema") {
    await f.db.module.update({ where: { id: f.first.moduleId! }, data: { dataSchema: null } });
    f.ports.sandbox!.runModule = async input => input.entry === "test.ts" ? f.original(input) : { status: "succeeded", exitCode: 0, output: '{"effects":[]}', error: null };
  }
  const result = await f.propose();
  expect(result.status).toBe(kind === "nonempty" ? "rejected" : "approved");
  expect(result.report).toMatchObject({ continuity: { status: kind === "nonempty" ? "failed" : "skipped", migrated: false, toSchema: 2, ...(kind === "nonempty" ? { reason: "schema 升级需要 migrate" } : {}) } });
  if (kind === "nonempty") expect(JSON.stringify((await f.db.audit.findFirstOrThrow({ where: { kind: "module_build_failed" } })).details)).toContain("schema 升级需要 migrate");
});

test.each([false, true])("schema downgrade rejects even with empty data=%s", async empty => {
  const f = await dataFixture();
  await f.db.module.update({ where: { id: f.first.moduleId! }, data: { dataSchema: 2 } });
  if (empty) await rm(f.live, { recursive: true });
  const result = await f.propose();
  expect(result.status).toBe("rejected");
  expect(result.report).toMatchObject({ continuity: { status: "failed", reason: "schema 不能降低；降级只能经回滚", fromSchema: 2, toSchema: 1 } });
  expect(await f.db.approval.count({ where: { status: "open" } })).toBe(0);
});

test.each(["migrate.ts", "migrate.py", "migrate.sh"])("declared %s must exist before a proposal is queued", async migrate => {
  const f = await fixture();
  const manifest = JSON.parse(await readFile(join(f.dir, "module.json"), "utf8"));
  await writeFile(join(f.dir, "module.json"), JSON.stringify({ ...manifest, data: { schema: 2, migrate } }));
  expect((await f.submit()).status).toBe("rejected");
  expect(await f.db.moduleVersion.count()).toBe(0);
  expect(await f.db.approval.count()).toBe(0);
  expect(f.starts).toHaveLength(0);
  await writeFile(join(f.dir, migrate), "");
  expect((await f.propose()).status).toBe("pending_review");
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]!.entry).toBe("index.ts");
});

test("proposal returns building without sandbox work; identical in-flight hashes reuse the version and snapshot", async () => {
  const f = await fixture();
  const first = await f.submit();
  expect(first.status).toBe("building");
  expect(f.starts).toHaveLength(0);
  expect(await f.db.approval.count()).toBe(0);
  const version = await f.db.moduleVersion.findFirstOrThrow();
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([version.id]);
  expect(await f.submit()).toMatchObject({ moduleId: first.moduleId, hash: first.hash, status: "building" });
  expect(await f.db.moduleVersion.count()).toBe(1);
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([version.id]);
  await f.write(99);
  await f.service.modules.buildPending();
  expect(f.starts).toHaveLength(1);
  expect(await readFile(join(f.dataDir, "platform/store", first.hash, "index.ts"), "utf8")).toBe("console.log(1)");
  expect(await f.db.moduleVersion.findFirstOrThrow()).toMatchObject({ status: "pending_review" });
  expect(await f.db.approval.count()).toBe(1);
  // Returning a pending hash must not run tests or create another approval.
  await f.write();
  expect((await f.submit()).status).toBe("pending_review");
  expect(f.starts).toHaveLength(1);
  expect(await f.db.approval.count()).toBe(1);
});

test("concurrent builders atomically claim once and testing re-proposals do not duplicate", async () => {
  const f = await fixture();
  await f.submit();
  const original = f.ports.sandbox!.startModule!;
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  f.ports.sandbox!.startModule = input => {
    const process = original(input);
    const exited = process.exited;
    process.exited = exited.then(async result => { started(); await gate; return result; });
    return process;
  };
  const first = f.service.modules.buildPending();
  await entered;
  try {
    await f.service.modules.buildPending();
    expect((await f.submit()).status).toBe("testing");
    expect(await f.db.moduleVersion.count()).toBe(1);
  } finally { release(); await first; }
  expect(f.starts).toHaveLength(1);
  expect(await f.db.approval.count()).toBe(1);
});

test("stale testing is retried, while a recent claim is left alone", async () => {
  const f = await fixture();
  await f.submit();
  const version = await f.db.moduleVersion.findFirstOrThrow();
  await f.db.moduleVersion.update({ where: { id: version.id }, data: { status: "testing", createdAt: new Date(f.ports.now().getTime() - 20 * 60_000) } });
  await f.db.audit.create({ data: { workspaceId: f.workspace.id, actorKey: "chrona", kind: "module_build_started", subjectId: version.id, details: {}, createdAt: f.ports.now() } });
  await f.service.modules.buildPending();
  expect(f.starts).toHaveLength(0);
  await f.service.modules.buildPending(new Date(f.ports.now().getTime() + 16 * 60_000));
  expect(f.starts).toHaveLength(1);
  expect(await f.db.moduleVersion.findFirstOrThrow()).toMatchObject({ status: "pending_review" });
});

test("missing transient staging is rebuilt from retained immutable material", async () => {
  const f = await fixture();
  const proposal = await f.submit();
  const version = await f.db.moduleVersion.findFirstOrThrow();
  await rm(join(f.dataDir, "platform/staging", version.id), { recursive: true });
  await f.service.modules.buildPending();
  expect(await f.db.moduleVersion.findFirstOrThrow()).toMatchObject({ hash: proposal.hash, status: "pending_review" });
  expect(f.starts).toHaveLength(1);
});

test("rejected versions retain two failure audits and emit only one lifecycle fact per streak", async () => {
  const f = await fixture(); f.fail();
  for (let i = 1; i <= 4; i++) {
    f.ports.now = () => new Date(Date.UTC(2026, 9, 20, 4, i));
    await f.write(i);
    await f.propose();
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(Math.min(i, 2));
    expect((await notices(f.db, { kind: "module-build-failed" })).length).toBe(i >= 3 ? 1 : 0);
  }
});

test("a successful build resets the failure streak even when the clock has not advanced", async () => {
  const f = await fixture();
  await f.propose();
  f.fail();
  for (let i = 2; i <= 4; i++) { await f.write(i); await f.propose(); }
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(2);
  expect((await notices(f.db, { kind: "module-build-failed" })).length).toBe(1);
  f.fail(false);
  await f.write(5); await f.propose();
  f.fail();
  for (let i = 6; i <= 8; i++) { await f.write(i); await f.propose(); }
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(4);
  expect((await notices(f.db, { kind: "module-build-failed" })).length).toBe(2);
});

test("queued failures sharing a timestamp retain two failure audits and one lifecycle fact", async () => {
  const f = await fixture(); f.fail();
  for (let i = 1; i <= 4; i++) { await f.write(i); await f.submit(); }
  await f.service.modules.buildPending();
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(2);
  expect((await notices(f.db, { kind: "module-build-failed" })).length).toBe(1);
  await f.service.modules.buildPending();
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(2);
  expect((await notices(f.db, { kind: "module-build-failed" })).length).toBe(1);
});

test("user proposals emit no provider failure audit and rejected hashes can be resubmitted by the provider", async () => {
  const f = await fixture(); f.fail();
  await seedTestModuleRelease(f.root, "price-watch");
  const first = await f.service.modules.propose({ root: f.root, dir: "price-watch", intent }, "user");
  await f.service.modules.buildPending();
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(0);
  expect(await f.db.moduleVersion.findFirstOrThrow()).toMatchObject({ status: "rejected" });
  expect(await f.submit()).toMatchObject({ hash: first.hash, status: "building" });
  const version = await f.db.moduleVersion.findFirstOrThrow();
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([version.id]);
  await f.service.modules.buildPending();
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "module_build_failed" } })).toBe(1);
  expect(await f.db.moduleVersion.count()).toBe(1);
});

test("each workspace build call processes at most three versions and never foreign versions", async () => {
  const f = await fixture();
  for (let i = 1; i <= 4; i++) { await f.write(i); await f.submit(); }
  const other = await f.db.workspace.create({ data: { name: "other" } });
  await createModules(f.ports, other.id).buildPending();
  expect(f.starts).toHaveLength(0);
  await f.service.modules.buildPending();
  expect(f.starts).toHaveLength(3);
  expect(await f.db.moduleVersion.count({ where: { status: "building" } })).toBe(1);
  await f.service.modules.buildPending();
  expect(f.starts).toHaveLength(4);
});

test("proposal tests a private snapshot and creates a hash-bound plain-text approval", async () => {
  const f = await fixture(), result = await f.propose();
  expect(result.status).toBe("pending_review");
  expect(result.moduleId).toBeString();
  expect(result.report).toEqual({ tests: [], continuity: { status: "skipped", reason: "Application checks belong to the application; migration runs only after approval", fromSchema: null, toSchema: 1, migrated: false } });
  expect(f.starts).toHaveLength(1);
  expect(f.starts[0]!.codeDir).toContain("/platform/staging/");
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([]);
  const approval = (await f.service.approvals.list())[0]!;
  expect(approval.preview.startsWith("内核权限：无\n")).toBe(true);
  expect(approval.preview).toContain(result.hash);
  expect(approval.preview).toContain("Track the price");
  expect(approval.preview).toContain("+++ proposed");
  const raw = await f.db.approval.findUniqueOrThrow({ where: { id: result.approvalId! } });
  expect(raw.payload).toEqual({ kind: "activate_module", moduleId: result.moduleId, hash: result.hash });
  expect(await f.db.timer.count()).toBe(0);
  expect((await f.service.modules.list())[0]!.activeHash).toBeNull();
});

test("a large first-install manifest reaches approval with its exact hash and authority visible", async () => {
  const f = await fixture();
  const path = join(f.dir, "module.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  Object.assign(manifest, { admin: true });
  manifest.params = Object.fromEntries(Array.from({ length: 24 }, (_, index) => [
    `setting-${index}`, { type: "string", value: "x".repeat(1_500) },
  ]));
  await writeFile(path, JSON.stringify(manifest));
  const candidate = await f.propose();
  expect(candidate.status).toBe("pending_review");
  const approval = (await f.service.approvals.list())[0]!;
  expect(approval.preview.length).toBeLessThan(10_000);
  expect(approval.preview).toContain("内核权限：管理员");
  expect(approval.preview).toContain("凭据：credential_1");
  expect(approval.preview).toContain(`清单差异已截断；完整版本可用 m_modules_checkout 检出 hash ${candidate.hash}`);
  await f.approve(candidate.approvalId!);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(candidate.hash);
});

test("[KERNEL-213] historical activation selects the previously approved declaration", async () => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  await f.write(2);
  const second = await f.propose();
  expect(second.hash).not.toBe(first.hash);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(first.hash);
  const prior = await installedGeneration(f.db, f.workspace.id);
  expect(await f.db.generation.count()).toBe(1);
  await f.approve(second.approvalId!);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(second.hash);
  await activateGeneration(moduleContext(f.ports, f.workspace.id), prior.generationId!);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(first.hash);
  expect(await f.db.timer.count()).toBe(0);
  const activations = await moduleEvolutionOutcomes(f.db, f.workspace.id, first.moduleId!);
  expect(activations.map(row => [row.previousHash, row.candidateHash])).toEqual([[second.hash, first.hash], [first.hash, second.hash], [null, first.hash]]);
  expect(new Set(activations.map(row => row.activationId)).size).toBe(3);
  expect(f.forwarded).toEqual([]);
  expect(await f.db.generation.count()).toBe(2);
  expect(await f.db.publication.count()).toBe(3);
});

test.each(["list", "update", "create"])("removed public schedules.%s cannot change private legacy rows", async tool => {
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  const row = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId: first.moduleId!, rule: { kind: "every", minutes: 5 }, timerId: "inert legacy fixture", nextAt: f.ports.now() } });
  expect(f.service).not.toHaveProperty("schedules");
  await expect(callSync(f.ports, { workspaceId: f.workspace.id, caller: { kind: "owner", via: null }, chain: [], path: [] }, `schedules.${tool}`, { schedule: row.id, status: "active" })).rejects.toMatchObject({ code: "not_found" });
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(first.hash);
});

/** Code-only updates activate by themselves; a new credential makes the update a card whose preview these tests read. */
async function addCredential(dir: string) {
  const manifest = JSON.parse(await readFile(join(dir, "module.json"), "utf8")) as { secrets: string[] };
  await writeFile(join(dir, "module.json"), JSON.stringify({ ...manifest, secrets: [...manifest.secrets, "credential_new"] }));
}
test("code-only proposals preview sorted added, removed and changed files and name unchanged files", async () => {
  const f = await fixture();
  await writeFile(join(f.dir, "removed.ts"), "old helper");
  const first = await f.propose(); await f.approve(first.approvalId!);
  await rm(join(f.dir, "removed.ts"));
  await writeFile(join(f.dir, "added.ts"), "new helper");
  await writeFile(join(f.dir, "index.ts"), "console.log(2)");
  await addCredential(f.dir);
  const second = await f.propose();
  const { preview } = await f.db.approval.findUniqueOrThrow({ where: { id: second.approvalId! } });
  expect(preview).toContain("=== added.ts (added) ===\n+ new helper");
  expect(preview).toContain("=== index.ts (changed) ===\n- console.log(1)\n+ console.log(2)");
  expect(preview).toContain("=== removed.ts (removed) ===\n- old helper");
  expect(preview.indexOf("=== added.ts")).toBeLessThan(preview.indexOf("=== index.ts"));
  expect(preview.indexOf("=== index.ts")).toBeLessThan(preview.indexOf("=== removed.ts"));
  expect(preview).toContain("未变化:\ntest.ts");
});

test("huge code diff truncates with checkout hash while manifest and intent stay complete", async () => {
  const f = await fixture(), first = await f.propose(); await f.approve(first.approvalId!);
  await writeFile(join(f.dir, "index.ts"), "new line\n".repeat(20_000));
  await addCredential(f.dir);
  const second = await f.propose();
  expect(second.status).toBe("pending_review");
  const { preview } = await f.db.approval.findUniqueOrThrow({ where: { id: second.approvalId! } });
  expect(preview.length).toBeLessThanOrEqual(20_000);
  expect(preview).toContain("=== index.ts (changed) ===");
  expect(preview).toContain(`意图：${JSON.stringify(intent)}`);
  expect(preview).toContain('+     "credential_new"');
  expect(preview.endsWith(`…代码差异过长，已截断；完整代码可用 m_modules_checkout 检出 hash ${second.hash}`)).toBe(true);
});

test("hash binds complete material; identical bytes reuse the approved version without approval", async () => {
  const f = await fixture(), first = await f.propose();
  expect(first.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(first.report).not.toHaveProperty("git");
  expect(moduleSourceFiles(await readStoredVersionMaterial(join(f.dataDir, "platform"), first.hash))).toEqual(await snapshotModuleMaterial(f.root, "price-watch"));
  await f.approve(first.approvalId!);
  const second = await f.propose();
  expect(second).toMatchObject({ moduleId: first.moduleId, hash: first.hash, status: "approved" });
  expect(second.approvalId).toBeUndefined();
  expect(await f.db.approval.count()).toBe(1);
  expect(await f.db.moduleVersion.count()).toBe(1);
});

test("session edits after propose never change store hash/content; checkout makes editable copies", async () => {
  const f = await fixture(), result = await f.propose();
  await f.write(99);
  const stored = join(f.dataDir, "platform/store", result.hash, "index.ts");
  expect(await readFile(stored, "utf8")).toBe("console.log(1)");
  expect((await stat(stored)).mode & 0o222).toBe(0);
  await f.approve(result.approvalId!);
  await f.service.modules.checkout(result.moduleId!, undefined, "checkout", f.root);
  const copy = join(f.root, "checkout/index.ts");
  expect(await readFile(copy, "utf8")).toBe("console.log(1)");
  await writeFile(copy, "edited");
  expect(await readFile(stored, "utf8")).toBe("console.log(1)");
  await expect(f.service.modules.checkout(result.moduleId!, result.hash, "checkout", f.root)).rejects.toThrow("empty");
  await expect(f.service.modules.checkout(result.moduleId!, result.hash, "../escape", f.root)).rejects.toThrow();
  // A version rejected before it was stored has a record but no files: say so instead of an internal error.
  const unstored = "f".repeat(64);
  await f.db.moduleVersion.create({ data: { moduleId: result.moduleId!, hash: unstored, manifest: {}, source: "build", intent: {}, report: {}, status: "rejected" } });
  await expect(f.service.modules.checkout(result.moduleId!, unstored, "unstored", f.root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("failed startup check rejects with a bounded reason and no approval", async () => {
  const f = await fixture(); f.fail();
  const result = await f.propose();
  expect(result.status).toBe("rejected");
  expect(result.report).toMatchObject({ tests: [], errors: ["Module startup or SDK connection failed"] });
  expect(await f.db.approval.count()).toBe(0);
  expect(await f.db.run.count()).toBe(0);
  expect(await f.db.audit.findFirstOrThrow({ where: { kind: "module_build_failed" } })).toMatchObject({ subjectId: result.moduleId, details: { versionId: expect.any(String), hash: result.hash, report: JSON.stringify({ continuity: (result.report as { continuity: unknown }).continuity }) } });
  expect((await f.service.modules.list())[0]!.versions[0]!.status).toBe("rejected");
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([]);
});

test("new successful proposal expires older open approvals; expired approval cannot switch hash", async () => {
  const f = await fixture(), first = await f.propose();
  await f.write(2);
  const second = await f.propose();
  expect((await f.db.approval.findUniqueOrThrow({ where: { id: first.approvalId! } })).status).toBe("expired");
  await expect(f.approve(first.approvalId!)).rejects.toThrow("already resolved");
  await f.approve(second.approvalId!);
  expect((await f.service.modules.list())[0]!.activeHash).toBe(second.hash);
});

test.each(["../escape", "/tmp", "price-watch/../price-watch", "price-watch/.git"])("reject unsafe proposal path %s", async dir => {
  const f = await fixture();
  await expect(f.service.modules.propose({ root: f.root, dir, intent }, "provider")).rejects.toThrow();
  expect(await f.db.approval.count()).toBe(0);
});

test.each(["symlink", "bytes", "files"])("reject unsafe module contents: %s", async kind => {
  const f = await fixture();
  if (kind === "symlink") await symlink(join(f.dir, "index.ts"), join(f.dir, "linked.ts"));
  if (kind === "bytes") await writeFile(join(f.dir, "big"), Buffer.alloc(MODULE_SOURCE_MAX_BYTES + 1));
  if (kind === "files") for (let i = 0; i < 198; i++) await writeFile(join(f.dir, `extra-${i}`), "");
  await expect(f.propose()).rejects.toThrow();
  expect(await f.db.module.count()).toBe(0);
});

test("installation skips declared application tests and never enables startup networking", async () => {
  const f = await fixture();
  const manifest = JSON.parse(await readFile(join(f.dir, "module.json"), "utf8"));
  manifest.effects.push("network"); manifest.tests.push("other.py");
  await writeFile(join(f.dir, "module.json"), JSON.stringify(manifest));
  await writeFile(join(f.dir, "other.py"), "raise RuntimeError('must not run')");
  const result = await f.propose();
  expect(result.status).toBe("pending_review");
  expect(f.calls).toHaveLength(0);
  expect(f.starts).toMatchObject([{ network: false }]);
  expect(result.report).toMatchObject({ tests: [] });
});

test("invalid manifests reject without inventing a module identity or leaking parser diagnostics", async () => {
  const f = await fixture();
  await writeFile(join(f.dir, "module.json"), "invalid JSON");
  expect(await f.propose()).toMatchObject({ status: "rejected", moduleId: null, report: { tests: [], errors: ["module.json: missing or not valid JSON"] } });
  // Real Pi run: a human title as name must come back as a fixable field error.
  await writeFile(join(f.dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: "喝水提醒", entry: "index.ts", tools: [{ name: "inspect", description: "Inspect price state", visibility: ["owner", "modules"], output: {}, parameters: { type: "object", properties: {} } }], effects: [], tests: ["test.ts"] }));
  expect(await f.propose()).toMatchObject({ status: "rejected", moduleId: null, report: { errors: [expect.stringMatching(/^name: /)] } });
  // Every removed field fails strictly, even when its legacy value is empty.
  for (const [field, value] of Object.entries({ triggers: [], settings: {}, contributes: {}, healthCheck: "health.ts" })) {
    await writeFile(join(f.dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: "water", entry: "index.ts", keepAlive: true, effects: [], tests: ["test.ts"], [field]: value }));
    expect(await f.propose()).toMatchObject({ status: "rejected", moduleId: null, report: { errors: [`module.json: Unrecognized key: "${field}"`] } });
  }
  expect(await f.db.module.count()).toBe(0);
  expect(await f.db.approval.count()).toBe(0);
  expect(await readdir(join(f.dataDir, "platform/staging"))).toEqual([]);
});

test("pending versions cannot activate directly", async () => {
  const f = await fixture(), result = await f.propose();
  expect(f.service.modules).not.toHaveProperty("activate");
  expect((await f.db.moduleVersion.findFirstOrThrow()).status).toBe("pending_review");
  expect((await f.db.module.findFirstOrThrow()).activeHash).toBeNull();
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, result.moduleId!)).toEqual([]);
  expect(await f.db.timer.count()).toBe(0);

});

test("workspace isolation, independent application activation, last five run summaries and nonmodule approval forwarding", async () => {
  const f = await fixture(), first = await f.propose();
  const other = await f.db.workspace.create({ data: { name: "other" } });
  const foreign = createModules(f.ports, other.id);
  expect(await foreign.list()).toEqual([]);
  expect(foreign).not.toHaveProperty("rollback");
  await expect(foreign.checkout(first.moduleId!, first.hash, "copy", f.root)).rejects.toThrow("not found");
  const pending = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "another" } });
  await f.approve(first.approvalId!);
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, first.moduleId!)).toMatchObject([{ moduleId: first.moduleId, candidateHash: first.hash }]);
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, pending.id)).toEqual([]);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: pending.id } })).toMatchObject({ activeHash: null });
  for (let i = 0; i < 7; i++) await f.db.moduleRun.create({ data: { moduleId: first.moduleId!, hash: first.hash, triggerId: "daily", firedAt: f.ports.now(), exitCode: 0, createdAt: new Date(i * 1000) } });
  const listed = (await f.service.modules.list()).find(row => row.id === first.moduleId)!;
  expect(listed.runs).toHaveLength(5);
  expect(listed.runs.map(row => row.createdAt.getTime())).toEqual([6000, 5000, 4000, 3000, 2000]);
  const approval = await f.service.approvals.create({ action: "modify_external", title: "Send", detail: "Test", preview: "Draft", payload: { kind: "email", value: 1 } });
  await f.approve(approval.id);
  expect(f.forwarded).toHaveLength(1);
  expect(f.forwarded[0]!.payload).toEqual({ kind: "email", value: 1 });
});

test("application summaries bound actual SQLite history rows for every parent", async () => {
  const original = BunSqliteAdapter.prototype.queryRaw, rows: number[] = [];
  let measuring = false;
  const capture = spyOn(BunSqliteAdapter.prototype, "queryRaw").mockImplementation(async function(this: BunSqliteAdapter, query) {
    const result = await original.call(this, query);
    if (measuring && /\bModuleRun\b/.test(query.sql)) rows.push(result.rows.length);
    return result;
  });
  const f = await fixture(), first = await f.propose();
  await f.approve(first.approvalId!);
  const second = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "second-history" } });
  for (const moduleId of [first.moduleId!, second.id]) await f.db.moduleRun.createMany({ data: Array.from({ length: 200 }, (_, i) => ({
    moduleId, hash: first.hash, triggerId: "fixture", firedAt: f.ports.now(), exitCode: 0, createdAt: new Date(i * 1000),
  })) });
  measuring = true;
  try {
    const result = await f.service.modules.list();
    expect(result.filter(row => [first.moduleId, second.id].includes(row.id)).map(row => row.runs.length)).toEqual([5, 5]);
    expect(rows).toEqual([5, 5]);
  } finally { capture.mockRestore(); }
});

test("tick starts builds without waiting for them and reports build errors on the next tick", async () => {
  const f = await fixture();
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const start = f.ports.sandbox!.startModule!;
  f.ports.sandbox!.startModule = input => {
    const process = start(input), exited = process.exited;
    process.exited = exited.then(async result => { await gate.promise; return result; });
    started.resolve();
    return process;
  };
  const tick = createStewardService(f.ports).tick;
  const proposal = await f.submit();
  try {
    expect((await tick()).failures).toEqual([]);
    await Promise.race([started.promise, tick.settled().then(() => { throw new Error("Build settled before starting"); })]);
    expect((await f.db.moduleVersion.findFirstOrThrow({ where: { hash: proposal.hash } })).status).toBe("testing");
    await tick(); // a second tick while the build runs does not start another one
  } finally {
    gate.resolve();
    await tick.settled();
  }
  expect((await f.db.moduleVersion.findFirstOrThrow({ where: { hash: proposal.hash } })).status).toBe("pending_review");
  expect(f.starts).toHaveLength(1);
  f.ports.sandbox = { available: true, isolated: true, runModule: async () => { throw new Error("sandbox crashed"); } };
  const findMany = f.db.moduleVersion.findMany.bind(f.db.moduleVersion);
  f.db.moduleVersion.findMany = (async () => { throw new Error("db down"); }) as unknown as typeof findMany;
  await tick();
  await tick.settled();
  f.db.moduleVersion.findMany = findMany;
  expect((await tick()).failures).toContainEqual({ workspaceId: f.workspace.id, stage: "modules", error: expect.any(Error) });
});

test("Chrona pauses and resumes an app while preserving its timer state", async () => {
  const f = await fixture(), result = await f.propose();
  await f.approve(result.approvalId!);
  const moduleId = result.moduleId!;
  const legacy = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId, rule: { kind: "every", minutes: 5 }, timerId: "inert legacy fixture", nextAt: f.ports.now() } });
  const request = await f.service.modules.lifecycle("disable", moduleId, { reason: "连续三天抓取失败" }, false);
  expect(request).toMatchObject({ status: "paused" });
  expect(await f.db.approval.count({ where: { status: "open" } })).toBe(0);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).status).toBe("paused");
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ status: "active", nextAt: f.ports.now() });

  await f.service.modules.lifecycle("enable", moduleId, {}, true);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: moduleId } })).status).toBe("active");
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: legacy.id } })).toMatchObject({ status: "active", nextAt: f.ports.now() });
  expect((await f.db.audit.findMany({ where: { subjectId: moduleId, kind: { in: ["module_disabled", "module_enabled"] } }, orderBy: { createdAt: "asc" } })).map(row => row.kind)).toEqual(["module_disabled", "module_enabled"]);
});

test("removing an app asks once from any entry and backs up data and code", async () => {
  const f = await fixture(), result = await f.propose();
  await f.approve(result.approvalId!);
  const moduleId = result.moduleId!, data = join(f.dataDir, "platform", "data", moduleId);
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "prices.json"), "[1]");
  const request = await f.service.modules.lifecycle("remove", moduleId, { deleteData: true, reason: "三个月没用过" }, false);
  const approvalId = "approvalId" in request ? request.approvalId : undefined;
  if (!approvalId) throw new Error("expected an approval");
  expect(await f.db.approval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ action: "delete_data", moduleId: null });
  await f.service.approvals.resolve(approvalId, { decision: "approve", scope: "once" }, "qq");
  expect(await f.db.module.findUnique({ where: { id: moduleId } })).toBeNull();
  expect(await f.db.timer.count({ where: { moduleId } })).toBe(0);
  expect(await stat(data).catch(() => null)).toBeNull();
  const removed = await f.db.audit.findFirstOrThrow({ where: { kind: "module_removed", subjectId: moduleId } });
  const backup = (removed.details as { backup: string }).backup;
  expect(await readFile(join(backup, "data", "prices.json"), "utf8")).toBe("[1]");
  expect(await readFile(join(backup, "code", "module.json"), "utf8")).toContain("price-watch");

  expect(await f.db.approval.findUniqueOrThrow({ where: { id: approvalId } })).toMatchObject({ status: "approved" });
});

test("the review shows output contracts and examples as digests, and every authority field in full", () => {
  const output = { type: "object", properties: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field${i}`, { type: "string" }])) };
  const tool = { name: "search", description: "Search", visibility: ["owner", "modules"], parameters: { type: "object", properties: {} }, output, examples: [{ args: {}, result: {} }] };
  const shown = reviewManifest({ manifestVersion: 1, version: "0.1.0", name: "mail", entry: "index.ts", tests: ["test.ts"], effects: ["network"], secrets: ["mail_oauth"], tools: [tool] });
  expect(shown).toContain('"output": "sha256:');
  expect(shown).toContain('"examples": "sha256:');
  expect(shown).not.toContain("field199");
  for (const kept of ['"owner"', '"modules"', '"mail_oauth"', '"network"']) expect(shown).toContain(kept);
  expect(shown.length).toBeLessThan(JSON.stringify(output).length / 2);
});

test("trusted pinned proposals preserve the selected material and reject different bytes", async () => {
  const f = await fixture(false), first = await f.submit();
  await f.write(2);
  const hash = moduleMaterialDigest(await f.material());
  const input = { root: f.root, dir: "price-watch", intent, allowed: ["price-watch"], expectedHash: hash };
  await expect(f.service.modules.propose({ ...input, expectedModuleId: "removed-module" }, "user")).rejects.toMatchObject({ code: "conflict", message: "Module identity changed before proposal" });
  await expect(f.service.modules.propose({ ...input, expectedModuleId: null }, "user")).rejects.toMatchObject({ code: "conflict", message: "Module identity changed before proposal" });
  const pinned = await f.service.modules.propose({ ...input, expectedModuleId: first.moduleId! }, "user");
  expect(pinned).toMatchObject({ moduleId: first.moduleId, hash, status: "building" });
  await f.write(3);
  await expect(f.service.modules.propose(input, "user")).rejects.toMatchObject({ code: "conflict", message: "Submitted material differs from the selected release" });
  expect(await f.db.moduleVersion.count()).toBe(2);
});

test("invalid manifests retain their material hash without a module identity or repository", async () => {
  const f = await fixture();
  await writeFile(join(f.dir, "module.json"), "{");
  expect(await f.submit()).toMatchObject({ moduleId: null, hash: expect.stringMatching(/^[a-f0-9]{64}$/), status: "rejected" });
  expect(await f.db.module.count()).toBe(0);
  await expect(stat(join(f.dataDir, "platform", "repos"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("proposals omit local Git metadata from the committed source", async () => {
  const f = await fixture(false);
  await mkdir(join(f.dir, ".git"));
  await writeFile(join(f.dir, ".git", "config"), "private local metadata");
  const proposed = await f.submit();
  const files = moduleSourceFiles(await readStoredVersionMaterial(join(f.dataDir, "platform"), proposed.hash));
  expect(files.map(file => file.path)).toEqual(["chrona-material.json", "index.ts", "module.json", "test.ts"]);
});

test("[KERNEL-208] registered module routes retain fixed materials and reject removed upstream authority", async () => {
  const f = await fixture(false), proposal = await f.propose();
  const system = listSystemModules().find(module => module.name === "modules")!;
  expect(system.tools.map(tool => tool.name)).toEqual(["switch", "compatibility", "list", "describe", "tools", "health", "admit", "source", "submit", "receipt", "register", "enable", "disable", "remove", "operation"]);
  const scope = { workspaceId: f.workspace.id, caller: { kind: "owner" as const, via: null }, chain: [], path: [] };
  const compact = (await callSync(f.ports, scope, "modules.list", { name: "price-watch" })).output as { items: object[] };
  expect(compact.items).toHaveLength(1);
  expect(Object.keys(compact.items[0]!).sort()).toEqual(["activeHash", "id", "name", "status"]);
  const list = modulesListOutput.parse(((await callSync(f.ports, scope, "modules.list", { detail: true })).output as {items: unknown}).items);
  expect(list.find(item => item.id === proposal.moduleId)?.versions[0]).toMatchObject({ hash: proposal.hash });
  expect(list.find(item => item.id === proposal.moduleId)?.versions[0]).not.toHaveProperty("git");
  for (const caller of [scope.caller, { kind: "system" as const, module: "agent" }]) {
    await expect(callSync(f.ports, { ...scope, caller }, "modules.upstream", { action: "status", moduleId: proposal.moduleId! })).rejects.toMatchObject({ code: "not_found" });
  }
});
