import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { acquireSqliteRuntimeLock, inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { planConfiguration } from "@chrona/runtime-config/plan";
import { createStewardService } from "@chrona/kernel";
import { removeSecret, runAdmin, setSecret } from "./admin";
import { cliMigrationsDir, cliTestEnv, spawnCli } from "./cli-process.fixture";
import { createProgram } from "./program";
import { approveCandidate } from "./setup";
import { moduleContext } from "../../../packages/kernel/src/modules/module-context";
import { installationId } from "../../../packages/kernel/src/modules/module-install";
import { propose } from "../../../packages/kernel/src/modules/module-proposal";
import { ensureVersionMaterial } from "../../../packages/kernel/src/modules/module-source";
import { seedTestModuleRelease, storeTestModuleMaterial } from "../../../packages/kernel/src/__testing__/module-release-test-fixture";
import { storeVersionMaterial } from "../../../packages/kernel/src/modules/module-artifacts";


const dbs: PrismaClient[] = [];
afterEach(async () => { for (const db of dbs.splice(0)) await db.$disconnect(); });
async function fixture(name = "entry") {
  const dataDir = mkdtempSync(join(tmpdir(), "chrona-admin-test-")), databaseUrl = `file:${join(dataDir, "chrona.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: resolve("packages/db/prisma/migrations") });
  const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) }); dbs.push(db);
  await db.workspace.create({ data: { id: "ws_default", name: "Personal" } });
  let module = await db.module.create({ data: { workspaceId: "ws_default", name, status: "active", dataSchema: 1 } });
  const manifest = { manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, effects: [], uses: [], tests: [] };
  const hashes: string[] = [];
  for (const variant of ["a", "b"]) {
    const files = [
      { path: "module.json", bytes: Buffer.from(JSON.stringify(manifest)) },
      { path: "index.ts", bytes: Buffer.from(`export const variant = "${variant}";`) },
      { path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [], build: { commands: [], toolchain: "bun", target: "host" } })) },
    ];
    const hash = await storeVersionMaterial(join(dataDir, "platform"), files);
    hashes.push(hash);
    await db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, intent: {}, report: {}, source: "user", status: "approved" } });
  }
  module = await db.module.update({ where: { id: module.id }, data: { activeHash: hashes[0]! } });
  const ports = { db, dataDir, now: () => new Date(), publicUrl: null };
  const api = createStewardService(ports).forWorkspace("ws_default");
  return { db, module, api, rollbackHash: hashes[1]!, options: { dataDir, databaseUrl } };
}
async function offlineResources(dataDir: string, name: string) {
  const root = join(dataDir, "resources"), external = join(root, "external"), dir = join(external, name);
  mkdirSync(dir, { recursive: true });
  cpSync(resolve("packages/app-sdk"), join(root, "module-sdk"), { recursive: true });
  writeFileSync(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], ...(name === "mcp" ? { uses: ["*"],
      admin: true
} : {}) }));
  writeFileSync(join(dir, "index.ts"), ["mcp", "web", "store"].includes(name) ? 'import { on } from "chrona"; on("tool", async () => ({}));\n'
    : "// synthetic offline recovery fixture\n");
  writeFileSync(join(dir, "test.ts"), "// checked on restart\n");
  await seedTestModuleRelease(external, name);
  return root;
}
test("[CLI-020] secret-remove confirms only the named removal and rejects an invalid name", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-admin-secret-remove-"));
  const env = cliTestEnv(root);
  const dataDir = env.CHRONA_DATA_DIR!;
  try {
    await setSecret("fixture_remove", '{"value":"synthetic-one"}', { dataDir });
    await setSecret("fixture_keep", '{"value":"synthetic-two"}', { dataDir });
    const invalid = await spawnCli(root, env, "bun-entry.ts", "admin", "secret-remove", "../fixture_remove").result;
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("Invalid credential name");
    expect(existsSync(join(dataDir, "secrets", "fixture_remove.json"))).toBe(true);
    const result = await spawnCli(root, env, "bun-entry.ts", "admin", "secret-remove", "fixture_remove").result;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("Removed credential fixture_remove.");
    expect(existsSync(join(dataDir, "secrets", "fixture_remove.json"))).toBe(false);
    expect(existsSync(join(dataDir, "secrets", "fixture_keep.json"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const setupGuardian = process.env.CHRONA_PROCESS_HELPER ?? resolve(`packages/process/bin/${process.platform}-${process.arch}/chrona-process-guardian${process.platform === "win32" ? ".exe" : ""}`);
test.skipIf(!existsSync(setupGuardian))("[CLI-009] built-in Setup retries an interrupted Web request", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-cli-setup-install-"));
  const env = cliTestEnv(root);
  const databaseUrl = `file:${join(env.CHRONA_DATA_DIR!, "chrona.db")}`;
  const resources = await offlineResources(root, "web");
  await offlineResources(root, "store");
  const external = join(resources, "external");
  const { hash } = await seedTestModuleRelease(external, "web");
  Object.assign(env, { CHRONA_RESOURCE_DIR: resources, CHRONA_MODULE_RESOURCES: external, CHRONA_PROCESS_HELPER: setupGuardian, DATABASE_URL: databaseUrl });
  let db: PrismaClient | undefined;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(listener.port);
  listener.stop(true);
  try {
    ensureSqliteDatabase({ databaseUrl, migrationsDir: cliMigrationsDir });
    db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
    const workspaceId = "ws_default", requestKey = `setup:web:${hash}`, id = installationId(workspaceId, requestKey);
    await db.workspace.create({ data: { id: workspaceId, name: "Personal" } });
    await db.moduleInstallation.create({ data: { id, workspaceId, requestKey, package: "web", mode: "install", status: "pending" } });
    await db.moduleInstallationHead.create({ data: { workspaceId, package: "web", installationId: id } });
    await db.moduleInstallationSubmission.create({ data: { id: `${id}:submission`, installationId: id, hash,
      marker: `Official installation ${id}`, phase: "prepared" } });
    const setup = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", "setup", "--port", port, "--no-open", ...args);
    const failed = await setup("--yes").result;
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("chrona setup --retry");
    expect(await db.moduleInstallation.findUnique({ where: { id } })).toMatchObject({ status: "failed", errorReason: "submission_not_started" });
    const resumed = setup("--yes", "--retry");
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await db.moduleInstallation.count({ where: { status: "installed" } }) === 2) break;
        if (resumed.child.exitCode !== null) break;
        await Bun.sleep(50);
      }
      if (resumed.child.exitCode !== null) {
        const result = await resumed.result;
        const reports = await db.moduleVersion.findMany({ select: { report: true } });
        expect(result.code, `${result.stderr}\n${JSON.stringify(reports)}`).toBe(0);
      }
      expect(await db.moduleInstallation.findMany({ where: { status: "installed" }, orderBy: { package: "asc" } })).toEqual([
        expect.objectContaining({ package: "store" }), expect.objectContaining({ package: "web", requestKey: expect.stringMatching(/^setup:web:retry:/), hash }),
      ]);
    } finally { resumed.child.kill("SIGTERM"); await resumed.result; }
  } finally {
    await db?.$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("[CLI-009] Setup rechecks the activation approval after the owner confirms", async () => {
  const f = await fixture();
  try {
    const approval = await f.api.approvals.create({ action: "activate_module", moduleId: f.module.id,
      title: "Activate", detail: "Review", preview: "Candidate", payload: { kind: "activate_module", moduleId: f.module.id, hash: f.rollbackHash } });
    const receipt = { package: f.module.name, requestKey: "setup-approval-race", status: "pending_approval" as const,
      moduleId: f.module.id, hash: f.rollbackHash, approvalId: approval.id, error: null };
    await expect(approveCandidate(f.api, receipt, async candidate => {
      expect(candidate).toEqual({ name: f.module.name, hash: f.rollbackHash, approvalId: approval.id, detail: "Review\nCandidate" });
      await f.api.approvals.resolve(approval.id, { decision: "deny", scope: "once" }, "cli");
      return true;
    })).rejects.toThrow("待批版本已变化，请重新检查");
    expect(await f.db.approval.findUniqueOrThrow({ where: { id: approval.id } })).toMatchObject({ status: "denied" });
    expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.module.activeHash });
  } finally {
    await f.db.$disconnect();
    rmSync(f.options.dataDir, { recursive: true, force: true });
  }
});

test("[CLI-036] [CLI-035] import produces a pinned offline preview without changing the current selection", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true };
  await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused" } });
  const preview = async () => {
    const source = await runAdmin("generation", ["source"], options) as string;
    const catalog = await runAdmin("generation", ["catalog"], options);
    const evaluated = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
    return planConfiguration(evaluated.result.systemConfig, catalog, evaluated.revision);
  };
  expect(await preview()).toMatchObject({ changes: [], pending: [], lock: {} });
  await f.db.audit.create({ data: { actorKey: "chrona", workspaceId: "ws_default", subjectId: f.module.id, kind: "module_disabled",
    details: { source: "automatic" } } });
  expect(await preview()).toMatchObject({ changes: [], pending: [], lock: {} });
  await f.db.module.update({ where: { id: f.module.id }, data: { status: "active" } });
  await publish(f, {});
  await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused" } });
  await f.db.audit.deleteMany();
  expect(await preview()).toMatchObject({ changes: [], pending: [], lock: { entry: f.module.activeHash } });
  expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ status: "paused", activationId: f.module.activationId });
});

async function publish(f: Awaited<ReturnType<typeof fixture>>, hashes: Record<string, string>) {
  const root = f.options.dataDir, options = { ...f.options, quiet: true };
  const catalog = await runAdmin("generation", ["catalog"], options) as { active: Record<string, { hash: string }> };
  const fixtures = await f.db.module.findMany({ where: { workspaceId: "ws_default", activeHash: { not: null } } });
  const modules = Object.fromEntries(fixtures.map(row => [row.name, { hash: row.activeHash }]));
  for (const [name, hash] of Object.entries(hashes)) modules[name] = { hash };
  const source = "export const systemConfig = " + JSON.stringify({ modules });
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = planConfiguration(evaluation.result.systemConfig, catalog, evaluation.revision);
  if (plan.blockers.length) throw new Error(plan.blockers.join("; "));
  return await runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } }) as { generationId: string; baseline: string };
}

test("[CLI-065] [KERNEL-102] prepared data migrates with its reviewed generation and restoring a snapshot requires confirmation", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = options.dataDir;
  const first = await publish(f, {});
  const live = join(root, "platform/data", f.module.id), dir = join(root, "upgrade");
  mkdirSync(live, { recursive: true }); mkdirSync(dir);
  const state = join(live, "state");
  writeFileSync(state, "original");
  writeFileSync(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, name: f.module.name, entry: "index.ts",
    version: "0.2.0", keepAlive: true, data: { schema: 2, migrate: "migrate.ts" } }));
  writeFileSync(join(dir, "index.ts"), 'import { on } from "chrona"; on("tool", async () => ({}));');
  writeFileSync(join(dir, "migrate.ts"), 'const state = process.env.CHRONA_DATA + "/state"; await Bun.write(state, (await Bun.file(state).text()) + " upgraded");');
  await seedTestModuleRelease(root, "upgrade");
  const pending = await runAdmin("submit", [dir], options) as { approvalId: string; hash: string };
  await runAdmin("approve", [pending.approvalId], options);
  expect(readFileSync(state, "utf8")).toBe("original");
  expect(await f.db.publication.count()).toBe(1);
  const next = await publish(f, { entry: pending.hash });
  expect(readFileSync(state, "utf8")).toBe("original upgraded");
  expect(await f.db.publication.count()).toBe(2);
  expect(await runAdmin("generation", ["progress"], options)).toMatchObject({ state: "committed", selected: next.generationId });
  writeFileSync(state, "new work");
  await expect(runAdmin("activate-generation", [first.generationId], options)).rejects.toThrow("schema");
  const restore = async () => {
    const result = await publish(f, { entry: f.module.activeHash! }) as unknown as { status: string; approvalId: string };
    expect(result.status).toBe("pending_approval");
    expect(readFileSync(state, "utf8")).toBe("new work");
    expect(await f.db.publication.count()).toBe(2);
    return result.approvalId;
  };
  const declined = await restore();
  await expect(runAdmin("enable", [f.module.name], options)).rejects.toThrow("recovery");
  await runAdmin("reject", [declined], options);
  expect((await f.db.module.findFirstOrThrow()).executionFenceAt).toBeNull();
  const stale = await restore();
  const revision = "export const systemConfig = " + JSON.stringify({ modules: { entry: { hash: pending.hash } }, kernel: { runTimeoutMinutes: 17 } });
  writeFileSync(join(root, "chrona.config.ts"), revision);
  const { inspectConfig } = await import("./config");
  const reviewed = await inspectConfig("plan", root, {}, await runAdmin("generation", ["catalog"], options));
  if (!("planId" in reviewed)) throw new Error("Expected a source plan");
  await runAdmin("switch", [], { ...options, config: { root, plan: reviewed.planId } });
  await expect(runAdmin("approve", [stale], options)).rejects.toThrow("Installed generation changed");
  expect(readFileSync(state, "utf8")).toBe("new work");
  const confirm = await publish(f, { entry: f.module.activeHash! }) as unknown as { approvalId: string };
  await runAdmin("approve", [confirm.approvalId], options);
  expect(readFileSync(state, "utf8")).toBe("original");
  expect(await runAdmin("generation", [], options)).toMatchObject({ generationId: first.generationId });
  expect(await f.db.publication.count()).toBe(3);
});

test("[KERNEL-216] a same-schema recovery cannot silently acquire new persistent resources", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true };
  const context = moduleContext({ db: f.db, dataDir: options.dataDir, now: () => new Date(), publicUrl: null }, "ws_default");
  const storage = { state: { kind: "sqlite" } };
  const manifest = { name: f.module.name, manifestVersion: 1, version: "0.2.0", entry: "index.ts", keepAlive: true, storage };
  const hash = await storeTestModuleMaterial(context.platform, manifest);
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  const before = await runAdmin("generation", [], options) as { baseline: string };
  await expect(publish(f, { [f.module.name]: hash })).rejects.toThrow("unchanged resource");
  expect(await runAdmin("generation", [], options)).toEqual(before);
});

test.skipIf(process.platform !== "linux" || !Bun.which("bwrap"))("[KERNEL-238] [KERNEL-235] [KERNEL-234] [CLI-051] isolated registration is repeated for the exact target at switch", async () => {
  const f = await fixture("client"), root = f.options.dataDir, options = { ...f.options, quiet: true };
  const context = moduleContext({ db: f.db, dataDir: root, now: () => new Date(), publicUrl: null }, "ws_default");
  const web = await f.db.module.create({ data: { workspaceId: "ws_default", name: "web", status: "active", dataSchema: 1 } });
  const add = async (moduleId: string, name: string, fields: object, source: string) => {
    const manifest = { manifestVersion: 1, name, version: "0.2.0", entry: "index.ts", keepAlive: true, ...fields };
    const hash = await storeTestModuleMaterial(context.platform, manifest, name, source);
    await f.db.moduleVersion.create({ data: { moduleId, hash, manifest, status: "approved", source: "user", intent: {}, report: {} } });
    return hash;
  };
  const webHash = await add(web.id, "web", { tools: [{ name: "page-set", description: "Register", visibility: ["modules"],
    parameters: { type: "object", properties: { id: { type: "string" }, javascript: { type: "string" } }, required: ["id"] }, output: {} }] },
    'import { on } from "chrona"; on("tool", ({args}) => ({ result: { id: args.id, revision: "test" } }));');
  await f.db.module.update({ where: { id: web.id }, data: { activeHash: webHash } });
  const client = (id: string, javascript = "export default function App(){}", before = "") => add(f.module.id, "client", { register: true, requires: { "kernel.lifecycle": "^1.1.0" },
    registrationKeys: { "web.page-set": ["main"] }, uses: ["web.page-set"] },
    'import { on, chrona } from "chrona"; on("register", async () => { ' + before + ' await chrona.call({ moduleId: chrona.dependencies.web, tool: "page-set" }, ' +
    JSON.stringify({ id, javascript }) + '); });');
  const good = await client("main"), bad = await client("other");
  const initial = await client("previous");
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: initial } });
  const configure = async (hash: string) => {
    const source = "export const systemConfig = " + JSON.stringify({ modules: { client: { hash }, web: {} } });
    writeFileSync(join(root, "chrona.config.ts"), source);
    const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
    const plan = planConfiguration(evaluation.result.systemConfig, await runAdmin("generation", ["catalog"], options), evaluation.revision);
    expect(plan.pageTrials.length).toBeGreaterThan(0);
    return { ...options, config: { root, plan: plan.planId } };
  };
  const incompatible = await client("main", 'import { FileTypeIcon } from "@chrona/web-ui"; export default FileTypeIcon;');
  await expect(runAdmin("switch", [], await configure(incompatible))).rejects.toThrow("Invalid page registration");
  await expect(runAdmin("switch", [], await configure(bad))).rejects.toThrow("registration failed");
  const denied = await client("main", undefined, 'await chrona.call("modules.list", {}).catch(() => {});');
  const rejected = await configure(denied);
  await expect(runAdmin("trial", [], rejected)).rejects.toThrow("registration failed");
  const selected = await configure(good);
  await expect(runAdmin("switch", [], rejected)).rejects.toThrow(/plan/i);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).toBe(initial);
  const env = { ...cliTestEnv(root), CHRONA_DATA_DIR: root, CHRONA_PROCESS_HELPER: process.env.CHRONA_PROCESS_HELPER };
  const result = await spawnCli(root, env, "bun-entry.ts", "config", "trial", root, "--plan", selected.config.plan).result;
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ registrations: [{ name: "client", pages: ["main"] }] });
  expect(await runAdmin("history", [], options)).toEqual([]);
  await runAdmin("switch", [], selected);
  const history = () => runAdmin("history", [], options);
  expect(await history()).toMatchObject([{ status: "awaiting-registration", details: { trial: { webHash, registrations: [{ hash: good }] } } }]);
  await f.db.publication.updateMany({ data: { observed: { client: good, web: webHash } } });
  for (const [state, expected] of [["running", "awaiting-registration"], ["retrying", "awaiting-registration"],
    ["failed", "registration-failed"], ["ready", "observed"]]) {
    await f.db.moduleActivation.updateMany({ where: { moduleId: f.module.id }, data: { status: "verified", observedCapabilities: ["tool:read"],
      checks: { registration: { state: state! } } } });
    expect(await history()).toMatchObject([{ status: expected }]);
  }
}, 30000);

test("[CLI-064] [CLI-059] [KERNEL-238] [KERNEL-233] [KERNEL-229] [CLI-043] [KERNEL-222] installed SDK evidence blocks a page upgrade until its matching Web material is selected", async () => {
  const f = await fixture("unrelated"), options = { ...f.options, quiet: true };
  const context = moduleContext({ db: f.db, dataDir: options.dataDir, now: () => new Date(), publicUrl: null }, "ws_default");
  async function add(name: string, next: boolean) {
    const manifest = { manifestVersion: 1, name, version: next ? "1.2.0" : "1.1.0", entry: "index.ts", keepAlive: true,
      ...(name === "web" ? { provides: { pages: "1.1.0" } } : { requires: { "web.pages": "^1.1.0" }, uses: ["web.page-set"] }) };
    const names = next ? "PageShell, FileTypeIcon" : "PageShell";
    const js = name === "web" ? "export { " + names + " } from './chunk.js'" : "import { " + names + " as alias } from '@chrona/web-ui'";
    const entry = 'import { on } from "chrona"; on("tool", async () => ({}));';
    const files = [{ path: "module.json", bytes: Buffer.from(JSON.stringify(manifest)) }, { path: "index.ts", bytes: Buffer.from(entry) },
      { path: name === "web" ? "runtime/web-ui.js" : "dist/page.js", bytes: Buffer.from(js) }];
    if (name === "web" && !next) files.push({ path: "runtime/chunk-old.js", bytes: Buffer.from("export {};") });
    files.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: files.map(item => item.path),
      artifacts: [], build: { commands: [], toolchain: "fixture", target: "browser" } })) });
    const dir = join(options.dataDir, name + manifest.version);
    for (const file of files) {
      mkdirSync(join(dir, file.path, ".."), { recursive: true });
      writeFileSync(join(dir, file.path), file.bytes);
    }
    const before = await runAdmin("generation", [], options);
    const pending = await runAdmin("submit", [dir], options) as { approvalId: string; hash: string };
    expect(pending).toMatchObject({ status: "pending_review" });
    expect(pending.approvalId).toBeString();
    expect(await runAdmin("approvals", [], options)).toContainEqual(expect.objectContaining({ id: pending.approvalId, title: "批准模块材料 " + name }));
    await runAdmin("approve", [pending.approvalId], options);
    expect(await runAdmin("generation", [], options)).toEqual(before);
    return pending.hash;
  }
  const original = await publish(f, { web: await add("web", false), chat: await add("chat", false), files: await add("files", false) });
  const web = await add("web", true), chat = await add("chat", true), files = await add("files", true);
  const { baseline } = await runAdmin("generation", [], options) as { baseline: string };

  const select = (name: string, hash: string) => publish(f, { [name]: hash });
  const previous = await f.db.module.findFirstOrThrow({ where: { name: "web" } });
  const { pagePreflight } = await import("../../../packages/kernel/src/modules/module-compatibility");
  const check = () => pagePreflight(context, [{ path: "src/App.tsx",
    bytes: Buffer.from('import { FileTypeIcon as Icon } from "@chrona/web-ui"; export default () => <Icon />;') }]);
  await f.db.module.update({ where: { id: previous.id }, data: { status: "paused", runtimeHold: "fault" } });
  expect(await check()).toEqual({ blockers: ["@chrona/web-ui does not export FileTypeIcon"] });
  await f.db.module.update({ where: { id: previous.id }, data: { status: "active", runtimeHold: null } });
  await expect(select("chat", chat)).rejects.toThrow("FileTypeIcon");
  await expect(select("files", files)).rejects.toThrow("FileTypeIcon");
  expect(await runAdmin("generation", [], options)).toMatchObject({ baseline });
  expect(await publish(f, { chat, files, web })).toMatchObject({ status: "awaiting-verification" });
  expect(await check()).toEqual({ blockers: [] });
  const history = async () => (await runAdmin("history", [], options) as unknown[]).slice(0, 1);
  await f.db.moduleActivation.updateMany({ data: { status: "verified", observedCapabilities: ["tool:read"] } });
  await f.db.moduleActivation.updateMany({ where: { candidateHash: web }, data: { observedCapabilities: ["tool:page-set"] } });
  expect(await history()).toMatchObject([{ status: "awaiting-verification" }]);
  await f.db.moduleActivation.updateMany({ where: { candidateHash: web }, data: { observedCapabilities: ["tool:page-set", "tool:view"] } });
  expect(await history()).toMatchObject([{ status: "awaiting-verification" }]);
  const { publicationId } = await f.db.workspace.findUniqueOrThrow({ where: { id: "ws_default" } });
  await f.db.publication.update({ where: { id: publicationId! }, data: { observed: { web, chat, files } } });
  expect(await history()).toMatchObject([{ status: "awaiting-verification" }]);
  await f.db.publication.update({ where: { id: publicationId! }, data: { observed: { web, chat, files, unrelated: f.module.activeHash! } } });
  expect(await history()).toMatchObject([{ status: "observed" }]);
  await f.db.moduleActivation.updateMany({ where: { candidateHash: chat }, data: { checks: { registration: { state: "failed" } } } });
  expect(await history()).toMatchObject([{ status: "registration-failed" }]);
  const { previousChunks } = await import("../../../packages/kernel/src/modules/module-compatibility");
  expect(await previousChunks(context, previous.id, web)).toEqual({ hash: previous.activeHash!,
    digests: { "runtime/chunk-old.js": new Bun.CryptoHasher("sha256").update("export {};").digest("hex") } });
  await expect(select("web", previous.activeHash!)).rejects.toThrow("FileTypeIcon");
  await runAdmin("prepare", ["unrelated", f.module.activeHash!], options);
  await runAdmin("prepare", ["unrelated", f.rollbackHash], options);
  const next = await publish(f, { unrelated: f.rollbackHash });
  await expect(runAdmin("activate-generation", [original.generationId, original.baseline], options)).rejects.toThrow("generation changed");
  await f.db.audit.deleteMany({ where: { kind: "generation_activated" } });
  await runAdmin("activate-generation", [original.generationId, next.baseline], options);
  expect(await check()).toEqual({ blockers: ["@chrona/web-ui does not export FileTypeIcon"] });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).toBe(f.module.activeHash);
  expect(await f.db.generation.count()).toBe(3);
  expect(await f.db.publication.count()).toBe(4);
}, 30_000);

test("[CLI-036] [KERNEL-213] offline recovery commits compatible selections together or preserves the entire baseline", async () => {
  const f = await fixture("unrelated"), log = spyOn(console, "log").mockImplementation(() => {});
  const context = moduleContext({ db: f.db, dataDir: f.options.dataDir, now: () => new Date(), publicUrl: null }, "ws_default");
  async function add(name: string, major: number) {
    const module = await f.db.module.upsert({ where: { workspaceId_name: { workspaceId: "ws_default", name } },
      create: { workspaceId: "ws_default", name, dataSchema: 1, status: "active" }, update: {} });
    const manifest = { manifestVersion: 1, name, version: major + ".0.0", entry: "index.ts", keepAlive: true,
      ...(name === "web" ? { provides: { pages: major + ".0.0" } } : { requires: { "web.pages": "^" + major + ".0.0" } }) };
    const hash = await storeTestModuleMaterial(context.platform, manifest, name);
    const version = await f.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
    await ensureVersionMaterial(context, version);
    if (major === 1) await f.db.module.update({ where: { id: module.id }, data: { activeHash: hash } });
    return hash;
  }
  const inspect = async () => await runAdmin("generation", [], f.options) as { baseline: string; modules: unknown[] };
  try {
    await add("web", 1); await add("chat", 1);
    const web = await add("web", 2), chat = await add("chat", 2);
    const before = await inspect();
    await expect(publish(f, { web })).rejects.toThrow("web.pages");
    expect(await inspect()).toEqual(before);
    const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
    try { await expect(publish(f, { web, chat })).rejects.toThrow(); } finally { lock.release(); }
    expect(await publish(f, { web, chat })).toMatchObject({ status: "awaiting-verification" });
    const after = await inspect();
    expect(after.baseline).not.toBe(before.baseline);
    expect(after.modules).toMatchObject([{ name: "chat", activeHash: chat }, { name: "unrelated", activeHash: f.module.activeHash },
      { name: "web", activeHash: web, status: "active" }]);
    await publish(f, { web, chat });
    expect(await f.db.audit.count({ where: { kind: "generation_activated" } })).toBe(1);
    const root = f.options.dataDir;
    const catalog = await runAdmin("generation", ["catalog"], f.options);
    const source = `export const systemConfig = {modules:{web:{hash:"${web}",enabled:false},chat:{hash:"${chat}",enabled:false},unrelated:{hash:"${f.module.activeHash}"}}};`;
    writeFileSync(join(root, "chrona.config.ts"), source);
    const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
    const plan = planConfiguration(evaluation.result.systemConfig, catalog, evaluation.revision);
    expect(await runAdmin("switch", [], { ...f.options, config: { root, plan: plan.planId } })).toMatchObject({ status: "disabled" });
    expect((await inspect()).modules).toMatchObject([{ name: "chat", status: "paused" }, { name: "unrelated", status: "active" },
      { name: "web", status: "paused" }]);
  } finally { log.mockRestore(); }
});

test("[KERNEL-230] kernel budgets follow source ownership and concurrent updates invalidate the plan", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = f.options.dataDir;
  const { createSettings } = await import("../../../packages/kernel/src/settings");
  const service = createSettings({ db: f.db, workspaceId: "ws_default", now: () => new Date() });
  const source = `export const systemConfig = {modules:{entry:{hash:"${f.module.activeHash}"}},kernel:{timezone:"UTC",runTimeoutMinutes:23}};`;
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = async () => planConfiguration(evaluation.result.systemConfig, await runAdmin("generation", ["catalog"], options), evaluation.revision);
  const apply = (id: string) => runAdmin("switch", [], { ...options, config: { root, plan: id } });
  const first = await plan();
  expect(first.kernelChanges).toContain("runTimeoutMinutes");
  await service.update({ runTimeoutMinutes: 8 });
  await expect(apply(first.planId)).rejects.toThrow("fresh plan");
  await apply((await plan()).planId);
  expect(await service.get()).toMatchObject({ timezone: "UTC", runTimeoutMinutes: 23 });
  await expect(service.update({ timezone: "Europe/London" })).rejects.toThrow("managed settings");
  expect((await plan()).kernelChanges).toEqual([]);
  await expect(service.update({ wake: { minIntervalMs: 120000 } })).rejects.toThrow("managed settings");
  const reset = planConfiguration({ modules: {} }, await runAdmin("generation", ["catalog"], options), "reset");
  expect(reset.kernelChanges.sort()).toEqual(["runTimeoutMinutes", "timezone"]);
  expect(reset.kernel).toMatchObject({ runTimeoutMinutes: null, timezone: "Asia/Shanghai" });
  expect(await runAdmin("generation", ["source"], options)).toContain('"runTimeoutMinutes": 23');
  expect(() => planConfiguration({ modules: {}, kernel: { timezone: "bad/zone" } }, {}, "id")).toThrow("Invalid timezone");
});

test("[KERNEL-234] [CLI-051] [KERNEL-227] publishing a source-only revision advances the baseline without replacing the process", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = f.options.dataDir;
  const source = `// preserve my notes\nexport const systemConfig = {modules:{entry:{hash:"${f.module.activeHash}"}}};`;
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = async () => planConfiguration(evaluation.result.systemConfig, await runAdmin("generation", ["catalog"], options), evaluation.revision);
  const apply = (id: string) => runAdmin("switch", [], { ...options, config: { root, plan: id } });
  const first = await plan();
  await expect(runAdmin("trial", [], { ...options, config: { root, plan: first.planId } })).rejects.toThrow("Select a Web target");
  expect(await apply(first.planId)).toMatchObject({ status: "configured", changes: [] });
  const second = await plan();
  expect(first.baseline).not.toBe(second.baseline);
  await expect(apply(first.planId)).rejects.toThrow("fresh plan");
  await apply(second.planId);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activationId).toBe(f.module.activationId);
});

test("[CLI-052] maintenance changes compare actual defaults and clear explicit values only offline", async () => {
  const f = await fixture(), root = f.options.dataDir, options = { ...f.options, quiet: true };
  const { switchSource } = await import("../../../packages/kernel/src/modules/generation-preview");
  const ports = { db: f.db, dataDir: root, publicUrl: null, now: () => new Date() };
  const add = async (count: number) => {
    const manifest = { name: "entry", manifestVersion: 1, version: "1.0.0", entry: "index.ts", keepAlive: true,
      settingsSchema: { count: { type: "number", description: "Count", scope: "module", apply: "maintenance", default: count } } };
    const hash = await storeTestModuleMaterial(join(root, "platform"), manifest);
    await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
    return hash;
  };
  const old = await add(2), hash = await add(4);
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: old } });
  const { seedTestGeneration } = await import("../../../packages/kernel/src/__testing__/module-release-test-fixture");
  await seedTestGeneration(ports, "ws_default", [f.module.name]);
  const review = async (settings?: Record<string, number>) => {
    const source = "export const systemConfig = " + JSON.stringify({ modules: { entry: { hash, settings } } });
    writeFileSync(join(root, "chrona.config.ts"), source);
    const sources = { "chrona.config.ts": source }, evaluation = evaluateDeclarations({ sources });
    const plan = planConfiguration(evaluation.result.systemConfig, await runAdmin("generation", ["catalog"], options), evaluation.revision);
    return { sources, plan, apply: () => runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } }) };
  };
  const upgrade = await review();
  expect(upgrade.plan.impacts).toEqual([{ module: "entry", field: "count", apply: "maintenance" }]);
  await upgrade.apply();
  const edit = await review({ count: 8 });
  await expect(switchSource(ports, "ws_default", { sources: edit.sources }, edit.plan.planId, "owner")).rejects.toThrow("maintenance");
  await edit.apply();
  expect((await review({})).plan.settings.entry).toEqual({ count: 4 });
  const reset = await review();
  expect(reset.plan.settings.entry).toEqual({ count: 4 });
  expect(reset.plan.writes.entry).toEqual({});
  await reset.apply();
  expect((await review()).plan.settings.entry).toEqual({ count: 4 });
});

test("[KERNEL-231] [CLI-049] [KERNEL-220] settings-only activation updates future events and rejects stale or invalid input", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = f.options.dataDir;
  const { eventLimits } = await import("../../../packages/kernel/src/modules/module-supervisor-state");
  const { moduleManifestSchema } = await import("@chrona/contracts/steward");
  const settings = { count: { type: "number", description: "Count", scope: "module", apply: "next-task", default: 3, min: 1, max: 9 } };
  const manifest = moduleManifestSchema.parse({ name: "entry", manifestVersion: 1, version: "1.0.0", entry: "index.ts", keepAlive: true, settingsSchema: settings });
  const hash = await storeTestModuleMaterial(join(root, "platform"), manifest);
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: hash } });
  const ports = { db: f.db, dataDir: root, publicUrl: null, now: () => new Date() };
  const { seedTestGeneration } = await import("../../../packages/kernel/src/__testing__/module-release-test-fixture");
  await seedTestGeneration(ports, "ws_default", [f.module.name]);
  const before = await eventLimits(ports, manifest, "ws_default");
  const catalog = await runAdmin("generation", ["catalog"], options);
  const source = "export const systemConfig = {modules:{entry:{settings:{count:7}}}};";
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = planConfiguration(evaluation.result.systemConfig, catalog, evaluation.revision);
  expect(plan.impacts).toEqual([{ module: "entry", field: "count", apply: "next-task" }]);
  const apply = () => runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } });
  await apply();
  expect(before.params.count).toBe(3);
  expect((await eventLimits(ports, manifest, "ws_default")).params.count).toBe(7);
  await expect(apply()).rejects.toThrow("fresh plan");
  expect(() => planConfiguration({ modules: { entry: { settings: { count: 10 } } } }, catalog, "bad")).toThrow("settings.count");
  expect(await runAdmin("generation", ["source"], options)).toContain('"count": 7');
  const { buildGeneration } = await import("@chrona/kernel");
  const select = (target: string) => buildGeneration(moduleContext(ports, "ws_default"), {
    sources: { "chrona.config.ts": "export const systemConfig = {modules:{entry:{settings:{count:7}}}};" },
  }, { entry: target });
  await expect(select(f.rollbackHash)).rejects.toThrow("settings.count");
  const narrow = moduleManifestSchema.parse({ ...manifest, settingsSchema: { count: { ...settings.count, max: 5 } } });
  const candidate = await storeTestModuleMaterial(join(root, "platform"), narrow);
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: candidate, manifest: narrow, source: "user", status: "approved", intent: {}, report: {} } });
  await expect(select(candidate)).rejects.toThrow("settings.count");
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).toBe(hash);
  const pinned = planConfiguration({ modules: { entry: { settings: { count: 3 } } } }, catalog, "pin");
  expect(pinned.impacts).toEqual([]);
  expect(pinned.writes).toEqual({ entry: { count: 3 } });
});

test("[CLI-059] activating across a membership change retains data and rebinds the same instance", async () => {
  const f = await fixture(), root = f.options.dataDir, options = { ...f.options, quiet: true };
  const full = await publish(f, {});
  const dir = join(root, "platform/data", f.module.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state"), "current");
  const source = "export const systemConfig = {modules:{}};";
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = planConfiguration(evaluation.result.systemConfig, await runAdmin("generation", ["catalog"], options), evaluation.revision);
  const empty = await runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } }) as { generationId: string };
  expect(await runAdmin("generation", [], options)).toMatchObject({ modules: [] });
  await runAdmin("activate-generation", [full.generationId], options);
  expect(await runAdmin("generation", [], options)).toMatchObject({ modules: [{ id: f.module.id, activeHash: f.module.activeHash }] });
  await runAdmin("activate-generation", [empty.generationId], options);
  expect(await Bun.file(join(dir, "state")).text()).toBe("current");
  expect(await f.db.generation.count()).toBe(2);
});

test("[CLI-060] sealing a complete generation does not activate or change working files", async () => {
  const f = await fixture(), { buildGeneration, installedGeneration } = await import("../../../packages/kernel/src/modules/generation-store");
  const { moduleContext } = await import("../../../packages/kernel/src/modules/module-context");
  const context = moduleContext({ db: f.db, dataDir: f.options.dataDir, publicUrl: null, now: () => new Date() }, "ws_default");
  const before = await installedGeneration(f.db, context.workspaceId);
  const snapshot = { sources: { "chrona.config.ts": 'export const systemConfig = { modules: { entry: {} } };' } };
  const target = await buildGeneration(context, snapshot, { entry: f.rollbackHash });
  expect(target.manifest.selected).toMatchObject([{ name: "entry", artifact: f.rollbackHash, enabled: true }]);
  expect(await installedGeneration(f.db, context.workspaceId)).toEqual(before);
  expect(await f.db.publication.count()).toBe(0);
  await expect(buildGeneration(context, snapshot, {})).rejects.toThrow("Incomplete generation lock");
  expect(await f.db.generation.count()).toBe(1);
  const other = await f.db.workspace.create({ data: { name: "other" } });
  const copy = await f.db.module.create({ data: { workspaceId: other.id, name: "entry" } });
  const version = await f.db.moduleVersion.findFirstOrThrow({ where: { moduleId: f.module.id, hash: f.rollbackHash } });
  await f.db.moduleVersion.create({ data: { ...version, id: crypto.randomUUID(), moduleId: copy.id,
    manifest: version.manifest!, intent: version.intent!, report: version.report! } });
  const replica = await buildGeneration(moduleContext(context.ports, other.id), snapshot, { entry: f.rollbackHash });
  expect(replica.id).toBe(target.id);
  expect(replica.manifest).toEqual(target.manifest);
  expect(JSON.stringify(replica.manifest)).not.toContain(copy.id);
  expect(await f.db.generation.count()).toBe(2);
  const root = f.options.dataDir, options = { ...f.options, quiet: true };
  writeFileSync(join(root, "chrona.config.ts"), 'export const systemConfig = {modules:{entry:{hash:"' + f.rollbackHash + '"}}};');
  const { inspectConfig } = await import("./config");
  const plan = await inspectConfig("plan", root, {}, await runAdmin("generation", ["catalog"], options));
  if (!("planId" in plan)) throw new Error("Missing plan");
  const built = await runAdmin("build", [], { ...options, config: { root, plan: plan.planId } }) as { generationId: string };
  expect(await installedGeneration(f.db, context.workspaceId)).toEqual(before);
  expect(await Bun.file(join(root, "chrona.lock")).json()).toMatchObject({ modules: { entry: { hash: f.rollbackHash } } });
  writeFileSync(join(root, "chrona.config.ts"), "not valid TS");
  expect(await runAdmin("activate-generation", [built.generationId], options)).toMatchObject({ generationId: built.generationId });
  expect((await installedGeneration(f.db, context.workspaceId)).modules[0]?.activeHash).toBe(f.rollbackHash);
});

test("[DB-050] [CLI-059] [CLI-047] source disable retains approved material and round-trips explicit intent", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = f.options.dataDir;
  const catalog = await runAdmin("generation", ["catalog"], options);
  const source = `export const systemConfig = { modules: { entry: { hash: "${f.module.activeHash}", enabled: false } } };`;
  writeFileSync(join(root, "chrona.config.ts"), source);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = planConfiguration(evaluation.result.systemConfig, catalog, evaluation.revision);
  expect(await runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } })).toMatchObject({ status: "disabled" });
  expect(await runAdmin("generation", ["catalog"], options)).toMatchObject({ active: { entry: { hash: f.module.activeHash, enabled: false } }, review: [] });
  expect(await f.db.moduleVersion.count()).toBe(2);
  const [record] = await runAdmin("history", [], options) as [{ generationId: string }];
  await runAdmin("prepare", ["entry", f.rollbackHash], options);
  await publish(f, { entry: f.rollbackHash });
  const draft = "// draft";
  writeFileSync(join(root, "chrona.config.ts"), draft);
  await runAdmin("activate-generation", [record.generationId], options);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).status).toBe("paused");
  expect(await Bun.file(join(root, "chrona.config.ts")).text()).toBe(draft);
  expect(await f.db.generation.count()).toBe(2);
  await f.db.moduleVersion.updateMany({ where: { hash: f.module.activeHash! }, data: { status: "rejected" } });
  await expect(runAdmin("activate-generation", [record.generationId], options)).rejects.toThrow();
  expect(await f.db.publication.count()).toBe(3);
});

test.skipIf(process.platform !== "linux")("[CLI-057] a killed writer leaves no false switch and committed evidence survives a lost final checkpoint", async () => {
  const f = await fixture(), root = f.options.dataDir, options = { ...f.options, quiet: true };
  const { baseline } = await runAdmin("generation", [], options) as { baseline: string };
  const { generationProgress } = await import("@chrona/kernel");
  const ports = { db: f.db, dataDir: root, publicUrl: null, now: () => new Date(Date.now() + 60_000) };
  const read = () => generationProgress(ports, "ws_default");
  const helper = resolve("packages/kernel/src/modules/generation-progress.ts");
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { trackGeneration } from ${JSON.stringify(helper)};
    await trackGeneration({ dataDir: process.cwd(), now: () => new Date() }, "ws_default",
      { operation: "switch", baseline: ${JSON.stringify(baseline)}, planId: "b".repeat(64), total: 1 }, async () => {
        process.kill(process.pid, "SIGKILL");
      });`], { cwd: root, env: cliTestEnv(root), stderr: "pipe", timeout: 10000 });
  await child.exited;
  expect(child.signalCode, await new Response(child.stderr).text()).toBe("SIGKILL");
  const state = await read();
  expect(state).toMatchObject({ state: "interrupted", baseline });
  expect(await runAdmin("history", [], options)).toEqual([]);
  expect(await runAdmin("generation", [], options)).toMatchObject({ baseline });
  if (!state || !("id" in state)) throw new Error("Missing checkpoint");
  await f.db.audit.create({ data: { workspaceId: "ws_default", actorKey: "user", kind: "generation_activated", subjectId: "selected",
    details: { configuration: { operationId: state.id, planId: state.planId } } } });
  expect(await read()).toMatchObject({ state: "interrupted" }); // Audit alone never proves activation.
}, 15000);

test("[CLI-057] interrupted operation is not replayed or considered committed", async () => {
  const { trackGeneration, generationProgress } = await import("@chrona/kernel");
  const f = await fixture(), workspaceId = f.module.workspaceId;
  let time = Date.now();
  const ports = { db: f.db, dataDir: f.options.dataDir, publicUrl: null, now: () => new Date(time) };
  const input = { operation: "switch" as const, baseline: "a".repeat(64), planId: "b".repeat(64), total: 1 };
  const read = () => generationProgress(ports, workspaceId);
  await trackGeneration(ports, workspaceId, input, async () => {
    expect(await read()).toMatchObject({ state: "running" });
    time += 31_000;
    expect(await read()).toMatchObject({ state: "interrupted" });
  });
  expect(await read()).toMatchObject({ state: "unconfirmed" });
  await expect(trackGeneration(ports, workspaceId, input, async () => { throw new Error("private draft"); })).rejects.toThrow("private draft");
  expect(await read()).toMatchObject({ state: "failed" });
  expect(JSON.stringify(await read())).not.toContain("private draft");
  expect(await f.db.audit.count({ where: { kind: "generation_activated" } })).toBe(0);
});

test("[CLI-057] [CLI-046] [CLI-042] [CLI-039] offline switch binds the reviewed source, preserves its snapshot and refuses a stale plan", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true };
  await runAdmin("prepare", [f.module.name, f.rollbackHash], options);
  const root = f.options.dataDir, path = join(root, "chrona.config.ts");
  const source = 'export const systemConfig = defineConfig({modules:{entry:{hash:"' + f.rollbackHash + '"}}});';
  const catalog = await runAdmin("generation", ["catalog"], options);
  const evaluated = evaluateDeclarations({ sources: { "chrona.config.ts": source } });
  const plan = planConfiguration(evaluated.result.systemConfig, catalog, evaluated.revision);
  const apply = () => runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } });
  writeFileSync(path, source + " // draft");
  await expect(apply()).rejects.toThrow("fresh plan");
  expect(await runAdmin("history", [], options)).toEqual([]);
  writeFileSync(path, source);
  const progress = () => runAdmin("generation", ["progress"], options);
  expect(await progress()).toBeNull();
  expect(await runAdmin("prepare-plan", [], { ...options, config: { root, plan: plan.planId } })).toMatchObject({ status: "prepared" });
  expect(await progress()).toMatchObject({ operation: "prepare", state: "finished", planId: plan.planId, completed: 1, total: 1 });
  expect(await runAdmin("history", [], options)).toEqual([]);
  expect(await apply()).toMatchObject({ status: "awaiting-verification" });
  expect(await progress()).toMatchObject({ operation: "switch", state: "committed", planId: plan.planId, selected: expect.any(String) });
  const history = await runAdmin("history", [], options) as { details: { configuration: { digest: string } } }[];
  expect(history).toHaveLength(1);
  expect(history).toMatchObject([{ observations: [{ name: "entry", status: "awaiting-verification" }] }]);
  await f.db.moduleActivation.updateMany({ where: { moduleId: f.module.id }, data: { status: "verified", observedCapabilities: ["tool:other"],
    checks: { registration: { state: "failed", reason: "invalid", attempts: 1 } } } });
  expect(await runAdmin("history", [], options)).toMatchObject([{ observations: [{ name: "entry", status: "registration-failed",
    registration: { reason: "invalid" }, observedCapabilities: ["tool:other"] }] }]);
  const digest = history[0]!.details.configuration.digest;
  const saved = await Bun.file(join(root, "platform/generations/sha256", digest, "bytes")).json();
  expect(saved.snapshot.sources["chrona.config.ts"]).toBe(source);
  expect(saved.lock.entry).toBe(f.rollbackHash);
  expect(saved.evaluation.revision).toBe(evaluated.revision);
  const draft = source + " // unsaved local changes";
  writeFileSync(path, draft);
  const revision = evaluateDeclarations({ sources: { "chrona.config.ts": draft } }).revision;
  const { baseline } = await runAdmin("generation", [], options) as { baseline: string };
  const output = join(root, "restored");
  const restore = () => runAdmin("propose", [], { ...options, proposal: { root, output, revision, baseline, change: { digest } } });
  expect(await restore()).toMatchObject({ plan: { revision: evaluated.revision, baseline, changes: [] } });
  expect(await Bun.file(path).text()).toBe(draft);
  expect(await Bun.file(join(output, "chrona.config.ts")).text()).toBe(source);
  const bytes = join(root, "platform/generations/sha256", digest, "bytes");
  chmodSync(bytes, 0o600);
  writeFileSync(bytes, "{}");
  await expect(restore()).rejects.toThrow("digest mismatch");
  await expect(apply()).rejects.toThrow("fresh plan");
});

test("[CLI-038] preparation verifies an approved target without switching it", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true };
  const prepare = (hash: string) => runAdmin("prepare", [f.module.name, hash], options);
  await expect(prepare("c".repeat(64))).rejects.toThrow("not approved");
  expect(await prepare(f.rollbackHash)).toMatchObject({ status: "prepared", hash: f.rollbackHash });
  expect(existsSync(join(f.options.dataDir, "platform/store", f.rollbackHash, "index.ts"))).toBe(true);
  expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toEqual(f.module);
});

test("admin commands are registered", () => {
  const admin = createProgram().commands.find(c => c.name() === "admin")!;
  expect(admin.commands.map(c => c.name())).toEqual(["generation", "prepare", "recovery", "modules", "catalog", "install", "diagnostics", "approvals", "disable", "enable", "remove", "approve", "reject", "secret-set", "secret-remove"]);
});


test("admin reads while runtime locked but refuses writes; approval audit source is cli", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  const approval = await f.api.approvals.create({ action: "modify_external", title: "Settings", detail: "Review", preview: "diff", payload: {} });
  const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
  try {
    expect(await runAdmin("approvals", [], f.options)).toContainEqual(expect.objectContaining({ id: approval.id }));
    expect(await runAdmin("modules", [], f.options)).not.toContainEqual(expect.objectContaining({ name: "rescue" }));
    const before = await f.db.audit.count();
    expect(await runAdmin("diagnostics", [f.module.name], f.options)).toContainEqual(expect.objectContaining({ module: f.module.name, runtime: { state: "unobserved", pid: null }, incidents: [] }));
    expect(await f.db.audit.count()).toBe(before);
    await expect(runAdmin("approve", [approval.id], f.options)).rejects.toThrow("already in use");
  } finally { lock.release(); }
  try {
    await runAdmin("approve", [approval.id], f.options);
    expect(await f.db.audit.findFirst({ where: { kind: "approval_resolved", subjectId: approval.id } })).toMatchObject({ actorKey: "user", details: { source: "cli" } });
    const second = await f.api.approvals.create({ action: "modify_external", title: "Settings", detail: "Review", preview: "diff", payload: {} });
    await runAdmin("reject", [second.id], f.options);
    expect(await f.db.approval.findUnique({ where: { id: second.id } })).toMatchObject({ status: "denied" });
    expect(log.mock.calls.some(call => String(call[0]).includes("Restart Chrona"))).toBe(true);
  } finally { log.mockRestore(); }
});
test("admin CLI allows reads while another process owns SQLite and releases its lock after a rejected write", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-admin-cli-"));
  const env = cliTestEnv(root);
  const databasePath = join(env.CHRONA_DATA_DIR!, "chrona.db");
  const databaseUrl = `file:${databasePath}`;
  const admin = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", "admin", ...args).result;
  try {
    ensureSqliteDatabase({ databaseUrl, migrationsDir: cliMigrationsDir });
    const lock = acquireSqliteRuntimeLock(databaseUrl);
    try {
      const list = await admin("modules");
      expect(list.code, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout)).toEqual([]);
      const blocked = await admin("remove", "missing");
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain("database is already in use by another running process");
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: process.pid });
    } finally { lock.release(); }

    const before = readFileSync(databasePath);
    const missing = await admin("remove", "missing");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Module not found");
    expect(inspectSqliteRuntimeLock(databaseUrl).state).toBe("missing");
    expect(readFileSync(databasePath)).toEqual(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 40_000);

test("admin remove requires a target in the default workspace and retains the runtime lock", async () => {
  const f = await fixture();
  const workspace = await f.db.workspace.create({ data: { name: "Other" } });
  const other = await f.db.module.create({ data: { workspaceId: workspace.id, name: "other-app" } });
  for (const args of [[], [""]]) await expect(runAdmin("remove", args, f.options)).rejects.toThrow("Module name or id is required");
  for (const target of ["missing-app", other.name, other.id]) await expect(runAdmin("remove", [target], f.options)).rejects.toThrow("Module not found");
  const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
  try { await expect(runAdmin("remove", [f.module.name], f.options)).rejects.toThrow("already in use"); }
  finally { lock.release(); }
  expect(await f.db.approval.count()).toBe(0);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active" });
});

test.each(["web", "notify"])("admin remove requests %s deletion offline and only separate approval removes it with a backup", async name => {
  const f = await fixture(name), log = spyOn(console, "log").mockImplementation(() => {});
  const data = join(f.options.dataDir, "platform", "data", f.module.id);
  const content = join(f.options.dataDir, "platform", "content", f.module.id);
  for (const dir of [data, content]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "keep.txt"), "valuable"); }
  await f.db.moduleVersion.updateMany({ where: { moduleId: f.module.id }, data: { manifest: { manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], uses: ["*"],
      admin: true
} } });
  try {
    const request = await runAdmin("remove", [name === "web" ? name : f.module.id, "--delete-data"], f.options) as { status: string; approvalId: string };
    expect(request.status).toBe("pending_approval");
    expect(typeof request.approvalId).toBe("string");
    expect(await f.db.approval.findUniqueOrThrow({ where: { id: request.approvalId } })).toMatchObject({ action: "delete_data", status: "open", resolvedAt: null, payload: { kind: "module_remove", moduleId: f.module.id, name, hash: f.module.activeHash } });
    expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: f.module.activeHash });
    expect(await f.db.moduleVersion.count({ where: { moduleId: f.module.id } })).toBe(2);
    for (const dir of [data, content]) expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("valuable");
    expect(existsSync(join(f.options.dataDir, "platform", "removed"))).toBe(false);
    expect(await f.db.audit.count({ where: { kind: "module_removed" } })).toBe(0);

    const released = acquireSqliteRuntimeLock(f.options.databaseUrl); released.release();

    await runAdmin("approve", [request.approvalId], f.options);
    expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toBeNull();
    expect(await f.db.moduleVersion.count({ where: { moduleId: f.module.id } })).toBe(0);
    const removal = await f.db.audit.findFirstOrThrow({ where: { kind: "module_removed", subjectId: f.module.id } });
    const backup = (removal.details as { backup: string }).backup;
    for (const part of ["data", "content"]) expect(readFileSync(join(backup, part, "keep.txt"), "utf8")).toBe("valuable");
    for (const dir of [data, content]) expect(existsSync(dir)).toBe(false);
    expect(await f.db.approval.findUniqueOrThrow({ where: { id: request.approvalId } })).toMatchObject({ status: "approved", action: "delete_data" });
    expect(await f.db.audit.findFirst({ where: { kind: "approval_resolved", subjectId: request.approvalId } })).toMatchObject({ details: { source: "cli" } });
    expect(await f.db.stewardState.count()).toBe(0);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
  } finally { log.mockRestore(); }
});

test("[KERNEL-246] disabling a hand-written selection preserves its pinned hash and generation", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {}), hash = f.rollbackHash;
  try {
    await runAdmin("prepare", [f.module.name, hash], f.options);
    await publish(f, { entry: hash });
    expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ activeHash: hash });
    expect(await f.db.approval.count({ where: { moduleId: f.module.id } })).toBe(0);
    expect(await f.db.generation.count()).toBe(1);
    expect(await f.db.stewardState.count()).toBe(0);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
    await runAdmin("disable", [f.module.name], f.options);
    expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ status: "paused", activeHash: hash });
    expect(await f.db.generation.count()).toBe(1);
  } finally { log.mockRestore(); }
});

test("[KERNEL-240] a paused listener cannot reclaim an occupied path except in a coordinated handoff", async () => {
  const f = await fixture(), options = { ...f.options, quiet: true }, root = f.options.dataDir;
  const other = await f.db.module.create({ data: { workspaceId: "ws_default", name: "other", dataSchema: 1, status: "active" } });
  for (const app of [f.module, other]) {
    const manifest = { name: app.name, manifestVersion: 1, version: "1.0.0", entry: "index.ts", keepAlive: true, listen: "/api/landing" };
    const hash = await storeTestModuleMaterial(join(root, "platform"), manifest);
    await f.db.moduleVersion.create({ data: { moduleId: app.id, hash, manifest, status: "approved", source: "user", intent: {}, report: {} } });
    await f.db.module.update({ where: { id: app.id }, data: { activeHash: hash } });
  }
  const { seedTestGeneration } = await import("../../../packages/kernel/src/__testing__/module-release-test-fixture");
  await seedTestGeneration({ db: f.db, dataDir: root, now: () => new Date(), publicUrl: null }, "ws_default", ["entry", "other"], ["entry"]);
  await expect(runAdmin("enable", [f.module.name], options)).rejects.toThrow("/api/landing");
  const catalog = await runAdmin("generation", ["catalog"], options);
  const conflicting = planConfiguration({ modules: { entry: {}, other: {} } }, catalog, "collision");
  expect(conflicting.blockers.join()).toContain("/api/landing");
  const text = "export const systemConfig = {modules:{entry:{},other:{enabled:false}}};";
  writeFileSync(join(root, "chrona.config.ts"), text);
  const evaluation = evaluateDeclarations({ sources: { "chrona.config.ts": text } });
  const plan = planConfiguration(evaluation.result.systemConfig, catalog, evaluation.revision);
  expect(plan.groups).toEqual([{ members: ["entry", "other"], review: [] }]);
  await runAdmin("switch", [], { ...options, config: { root, plan: plan.planId } });
  expect((await f.db.module.findMany({ where: { status: "active" } })).map(item => item.name)).toEqual(["entry"]);
});

test("admin enable respects the runtime lock and resumes with a new activation", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runAdmin("prepare", [f.module.name, f.module.activeHash!], { ...f.options, quiet: true });
    const { seedTestGeneration } = await import("../../../packages/kernel/src/__testing__/module-release-test-fixture");
    await seedTestGeneration({ db: f.db, dataDir: f.options.dataDir, now: () => new Date(), publicUrl: null }, "ws_default", [f.module.name]);
    await runAdmin("disable", [f.module.name], f.options);
    const paused = await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } });
    expect(paused.status).toBe("paused");
    const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
    try { await expect(runAdmin("enable", [f.module.name], f.options)).rejects.toThrow("already in use"); }
    finally { lock.release(); }
    expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "paused", activationId: paused.activationId });
    await runAdmin("enable", [f.module.id], f.options);
    const resumed = await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } });
    expect(resumed).toMatchObject({ status: "active", activeHash: paused.activeHash });
    expect(resumed.activationId).not.toBe(paused.activationId);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
    const released = acquireSqliteRuntimeLock(f.options.databaseUrl); released.release();
  } finally { log.mockRestore(); }
});

test("admin prepare rejects malformed hashes and builtin token without changing state", async () => {
  const f = await fixture();
  for (const hash of [undefined, "", "builtin", "a".repeat(39), "a".repeat(40), "a".repeat(41), "a".repeat(63), "a".repeat(65), "A".repeat(40), "A".repeat(64), "g".repeat(40), "g".repeat(64)]) {
    await expect(runAdmin("prepare", hash === undefined ? [f.module.name] : [f.module.name, hash], f.options)).rejects.toThrow("external module version hash");
  }
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.module.activeHash });
  expect(await f.db.audit.count({ where: { kind: "admin_rollback" } })).toBe(0);
});

test("[JOURNEY-008] admin prepare rejects unapproved or absent material hashes", async () => {
  const f = await fixture();
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.module.id, hash: f.rollbackHash } } });
  await f.db.moduleVersion.update({ where: { id: version.id }, data: { status: "pending_review" } });
  for (const hash of [version.hash, "c".repeat(64)]) await expect(runAdmin("prepare", [f.module.name, hash], f.options)).rejects.toThrow("Module version is not approved");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.module.activeHash });
  expect(await f.db.audit.count({ where: { kind: "admin_rollback" } })).toBe(0);
});

test("admin install queues trusted official code offline, preserves the lock and deduplicates request keys", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  const previous = process.env.CHRONA_MODULE_RESOURCES;
  process.env.CHRONA_MODULE_RESOURCES = join(await offlineResources(f.options.dataDir, "author"), "external");
  const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
  try { await expect(runAdmin("install", ["author", "install", "offline-one"], f.options)).rejects.toThrow("already in use"); }
  finally { lock.release(); }
  try {
    const receipt = await runAdmin("install", ["author", "install", "offline-one"], f.options);
    expect(receipt).toMatchObject({ package: "author", status: "building", moduleId: expect.any(String), hash: expect.any(String) });
    expect(await runAdmin("install", ["author", "install", "offline-one"], f.options)).toEqual(receipt);
    expect(await f.db.moduleVersion.count({ where: { module: { name: "author" } } })).toBe(1);
    expect(await f.db.stewardState.count()).toBe(0);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes("Restart Chrona"))).toBe(true);
    await expect(runAdmin("install", ["../private", "install", "invalid"], f.options)).rejects.toThrow("Invalid");
    const released = acquireSqliteRuntimeLock(f.options.databaseUrl); released.release();
  } finally {
    if (previous === undefined) delete process.env.CHRONA_MODULE_RESOURCES; else process.env.CHRONA_MODULE_RESOURCES = previous;
    log.mockRestore();
  }
});

test("admin update takes the runtime lock and queues only the selected material", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  const previous = process.env.CHRONA_MODULE_RESOURCES;
  const root = await offlineResources(f.options.dataDir, "author");
  process.env.CHRONA_MODULE_RESOURCES = join(root, "external");
  try {
    const context = moduleContext({ db: f.db, dataDir: f.options.dataDir, publicUrl: null, now: () => new Date() }, "ws_default");
    const local = await propose(context, { root: join(root, "external"), dir: "author", intent: { changes: ["Owner source submission"] } }, "user");
    await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: local.moduleId!, hash: local.hash } }, data: { status: "approved" } });
    await f.db.module.update({ where: { id: local.moduleId! }, data: { activeHash: local.hash, dataSchema: 1 } });
    const args = ["author", "update", "exact-cli"];
    const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
    try { await expect(runAdmin("install", args, f.options)).rejects.toThrow("already in use"); } finally { lock.release(); }
    writeFileSync(join(root, "external/author/index.ts"), "export const updated = true;\n");
    const { hash } = await seedTestModuleRelease(join(root, "external"), "author");
    expect(hash).not.toBe(local.hash);
    const queued = await runAdmin("install", args, f.options);
    expect(queued).toMatchObject({ status: "building", hash, moduleId: local.moduleId });
    expect(await runAdmin("install", args, f.options)).toEqual(queued);
    expect((await f.db.module.findUniqueOrThrow({ where: { id: local.moduleId! } })).activeHash).toBe(local.hash);
    await expect(runAdmin("install", ["author", "update", "forged", "arbitrary-commit"], f.options)).rejects.toThrow("Invalid install arguments");
  } finally {
    if (previous === undefined) delete process.env.CHRONA_MODULE_RESOURCES; else process.env.CHRONA_MODULE_RESOURCES = previous;
    log.mockRestore();
  }
});

test.each(["author", "files", "mcp", "mind"])("stopped-service official %s recovery needs no other entry, Provider or tick", async name => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  const previous = process.env.CHRONA_MODULE_RESOURCES;
  process.env.CHRONA_MODULE_RESOURCES = join(await offlineResources(f.options.dataDir, name), "external");
  try {
    expect(await f.db.module.count({ where: { name: { in: ["web", "mcp"] } } })).toBe(0);
    expect(await runAdmin("catalog", [], f.options)).toContainEqual(expect.objectContaining({ name, available: true, moduleId: null }));
    const lock = acquireSqliteRuntimeLock(f.options.databaseUrl);
    try { await expect(runAdmin("install", [name, "install", `recover-${name}`], f.options)).rejects.toThrow("already in use"); }
    finally { lock.release(); }
    const receipt = await runAdmin("install", [name, "install", `recover-${name}`], f.options);
    expect(receipt).toMatchObject({ package: name, status: "building", moduleId: expect.any(String), hash: expect.any(String) });
    expect(await runAdmin("install", [name, "install", `recover-${name}`], f.options)).toEqual(receipt);
    expect(await f.db.module.findFirstOrThrow({ where: { name } })).toMatchObject({ activeHash: null });
    expect(await f.db.moduleVersion.count({ where: { module: { name }, status: "building" } })).toBe(1);
    expect(await f.db.module.count()).toBe(2);
    expect(await f.db.stewardState.count()).toBe(0);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes("Restart Chrona"))).toBe(true);
    const released = acquireSqliteRuntimeLock(f.options.databaseUrl); released.release();
  } finally {
    if (previous === undefined) delete process.env.CHRONA_MODULE_RESOURCES; else process.env.CHRONA_MODULE_RESOURCES = previous;
    log.mockRestore();
  }
});

test("automatic install resumes the pending candidate without release files", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  const previous = process.env.CHRONA_MODULE_RESOURCES;
  const external = join(await offlineResources(f.options.dataDir, "mcp"), "external");
  process.env.CHRONA_MODULE_RESOURCES = external;
  try {
    const first = await runAdmin("install", ["mcp", "install"], f.options);
    expect(first).toMatchObject({ status: "pending_approval", approvalId: expect.any(String), requestKey: expect.stringMatching(/^admin:install:/) });
    process.env.CHRONA_MODULE_RESOURCES = join(f.options.dataDir, "absent");
    expect(await runAdmin("install", ["mcp", "install"], f.options)).toEqual(first);
    expect(await f.db.moduleVersion.count({ where: { module: { name: "mcp" } } })).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.CHRONA_MODULE_RESOURCES; else process.env.CHRONA_MODULE_RESOURCES = previous;
    log.mockRestore();
  }
});

test("secret-set saves a module credential from stdin as a private file and never prints it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "chrona-admin-secret-")), log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(setSecret("okx_demo", "not json", { dataDir })).rejects.toThrow("JSON object");
    await setSecret("okx_demo", JSON.stringify({ apiKey: "k-secret" }), { dataDir });
    expect(statSync(join(dataDir, "secrets", "okx_demo.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dataDir, "secrets", "okx_demo.json"), "utf8"))).toEqual({ apiKey: "k-secret" });
    expect(JSON.stringify(log.mock.calls)).not.toContain("k-secret");
    await removeSecret("okx_demo", { dataDir });
    expect(existsSync(join(dataDir, "secrets", "okx_demo.json"))).toBe(false);
  } finally { log.mockRestore(); }
});
