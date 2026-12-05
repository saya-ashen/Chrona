import { afterEach, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { acquireSqliteRuntimeLock, inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { createStewardService } from "@chrona/kernel";
import { removeSecret, runAdmin, setSecret } from "./admin";
import { cliMigrationsDir, cliTestEnv, spawnCli } from "./cli-process.fixture";
import { createProgram } from "./program";
import { approveCandidate } from "./setup";
import { moduleContext } from "../../../packages/kernel/src/modules/module-context";
import { installationId } from "../../../packages/kernel/src/modules/module-install";
import { propose } from "../../../packages/kernel/src/modules/module-proposal";
import { seedTestModuleRelease } from "../../../packages/kernel/src/__testing__/module-release-test-fixture";
import { storeVersionMaterial } from "../../../packages/kernel/src/modules/module-artifacts";


const dbs: PrismaClient[] = [];
afterEach(async () => { for (const db of dbs.splice(0)) await db.$disconnect(); });
async function fixture(name = "entry") {
  const dataDir = mkdtempSync(join(tmpdir(), "chrona-admin-test-")), databaseUrl = `file:${join(dataDir, "chrona.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: resolve("packages/db/prisma/migrations") });
  const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) }); dbs.push(db);
  await db.workspace.create({ data: { id: "ws_default", name: "Personal" } });
  let module = await db.module.create({ data: { workspaceId: "ws_default", name, status: "active", dataSchema: 1 } });
  const manifest = { name, entry: "index.ts", keepAlive: true, effects: [], uses: [], tests: [] };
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
  writeFileSync(join(dir, "module.json"), JSON.stringify({ name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], ...(name === "mcp" ? { uses: ["*"],
      scopes: ["approvals:resolve"]
} : {}) }));
  writeFileSync(join(dir, "index.ts"), name === "mcp" ? 'import { on } from "chrona"; on("tool", async () => ({}));\n'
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

test("[CLI-009] packaged Setup reuses failed and pending requests until retry or a confirmed approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-cli-setup-install-"));
  const env = cliTestEnv(root);
  const databaseUrl = `file:${join(env.CHRONA_DATA_DIR!, "chrona.db")}`;
  const resources = await offlineResources(root, "mcp");
  const external = join(resources, "external");
  const { hash } = await seedTestModuleRelease(external, "mcp");
  env.CHRONA_RESOURCE_DIR = resources;
  env.DATABASE_URL = databaseUrl;
  env.CHRONA_PROCESS_HELPER = process.env.CHRONA_PROCESS_HELPER;
  let db: PrismaClient | undefined;
  try {
    mkdirSync(join(resources, "prisma"));
    symlinkSync(cliMigrationsDir, join(resources, "prisma", "migrations"), "junction");
    mkdirSync(join(resources, "setup"));
    writeFileSync(join(resources, "setup", "setup.mjs"), `
import { appendFileSync, cpSync } from "node:fs";
import { join } from "node:path";
const trace = ${JSON.stringify(join(root, "trace"))};
const name = "mcp";
export async function setup(host) {
  const pending = await host.hasPendingInstall(name);
  await host.install(name, candidate => {
    appendFileSync(trace, JSON.stringify(candidate) + "\\n");
    return process.env.CHRONA_TEST_SETUP_APPROVE === "1";
  }, pending ? undefined : () => cpSync(${JSON.stringify(external)}, host.materials, { recursive: true }));
  return false;
}
export async function reissueLoginLink(host) {
  appendFileSync(trace, JSON.stringify({ loginLinkFor: await host.moduleId(name) }) + "\\n");
  return false;
}
`);
    const setup = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", "setup", ...args).result;
    const initial = await setup("--login-link");
    expect(initial.code, initial.stderr).toBe(0);
    rmSync(join(root, "trace"));
    db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
    const workspaceId = "ws_default";
    const requestKey = `setup:mcp:${hash}`;
    const id = installationId(workspaceId, requestKey);
    const first = await db.moduleInstallation.create({ data: { id, workspaceId, requestKey, package: "mcp",
      mode: "install", status: "failed", errorCode: "failed", errorReason: "fixture", errorMessage: "Previous submission failed" } });
    await db.moduleInstallationHead.create({ data: { workspaceId, package: "mcp", installationId: id } });
    const receipts = () => db!.moduleInstallation.findMany({ orderBy: { createdAt: "asc" } });
    const failed = await setup();
    expect(failed.code, failed.stderr).toBe(1);
    expect(failed.stderr).toContain("chrona setup --retry");
    expect(await receipts()).toEqual([first]);
    const retried = await setup("--retry");
    expect(retried.code, retried.stderr).toBe(0);
    const pending = (await receipts()).at(-1)!;
    expect(pending.requestKey).toMatch(/^setup:mcp:retry:/);
    expect(typeof pending.approvalId).toBe("string");
    expect(pending).toMatchObject({ status: "pending_approval", hash });
    expect((await receipts())).toHaveLength(2);
    expect((await db.module.findUniqueOrThrow({ where: { id: pending.moduleId! } })).activeHash).toBeNull();
    env.CHRONA_TEST_SETUP_APPROVE = "1";
    const resumed = await setup("--retry");
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(await receipts()).toEqual([first, expect.objectContaining({ requestKey: pending.requestKey, status: "installed", hash })]);
    expect((await db.module.findUniqueOrThrow({ where: { id: pending.moduleId! } })).activeHash).toBe(hash);
    const login = await setup("--login-link");
    expect(login.code, login.stderr).toBe(0);
    expect(readFileSync(join(root, "trace"), "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ name: "mcp", hash, approvalId: pending.approvalId }),
      expect.objectContaining({ name: "mcp", hash, approvalId: pending.approvalId }),
      { loginLinkFor: pending.moduleId },
    ]);
  } finally {
    await db?.$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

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

test("admin commands are registered", () => {
  const admin = createProgram().commands.find(c => c.name() === "admin")!;
  expect(admin.commands.map(c => c.name())).toEqual(["modules", "catalog", "install", "diagnostics", "approvals", "rollback", "disable", "enable", "remove", "approve", "reject", "secret-set", "secret-remove"]);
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
  await f.db.moduleVersion.updateMany({ where: { moduleId: f.module.id }, data: { manifest: { name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], uses: ["*"],
      scopes: ["approvals:resolve"]
} } });
  try {
    const request = await runAdmin("remove", [name === "web" ? name : f.module.id], f.options) as { status: string; approvalId: string };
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

test("admin rollback accepts an approved material hash and disable pauses the application", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {}), hash = f.rollbackHash;
  try {
    await runAdmin("rollback", [f.module.name, hash], f.options);
    expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ activeHash: hash });
    expect(await f.db.approval.count({ where: { moduleId: f.module.id } })).toBe(0);
    expect(await f.db.audit.findFirst({ where: { kind: "admin_rollback" } })).toMatchObject({ actorKey: "user", details: { source: "cli", hash } });
    expect(await f.db.stewardState.count()).toBe(0);
    expect(await f.db.run.count()).toBe(0);
    expect(await f.db.moduleRun.count()).toBe(0);
    await runAdmin("disable", [f.module.name], f.options);
    expect(await f.db.module.findUnique({ where: { id: f.module.id } })).toMatchObject({ status: "paused" });
    expect(await f.db.audit.findFirst({ where: { kind: "module_disabled" } })).toMatchObject({ actorKey: "user", details: { source: "cli" } });
  } finally { log.mockRestore(); }
});

test("admin enable respects the runtime lock and resumes with a new activation", async () => {
  const f = await fixture(), log = spyOn(console, "log").mockImplementation(() => {});
  try {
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

test("admin rollback rejects malformed hashes and builtin token without changing state", async () => {
  const f = await fixture();
  for (const hash of [undefined, "", "builtin", "a".repeat(39), "a".repeat(40), "a".repeat(41), "a".repeat(63), "a".repeat(65), "A".repeat(40), "A".repeat(64), "g".repeat(40), "g".repeat(64)]) {
    await expect(runAdmin("rollback", hash === undefined ? [f.module.name] : [f.module.name, hash], f.options)).rejects.toThrow("external module version hash");
  }
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: f.module.activeHash });
  expect(await f.db.audit.count({ where: { kind: "admin_rollback" } })).toBe(0);
});

test("[JOURNEY-008] admin rollback rejects unapproved or absent material hashes", async () => {
  const f = await fixture();
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.module.id, hash: f.rollbackHash } } });
  await f.db.moduleVersion.update({ where: { id: version.id }, data: { status: "pending_review" } });
  for (const hash of [version.hash, "c".repeat(64)]) await expect(runAdmin("rollback", [f.module.name, hash], f.options)).rejects.toThrow("Module version is not approved");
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

test.each(["author", "files", "events", "mcp", "mind"])("stopped-service official %s recovery needs no other entry, Provider or tick", async name => {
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
