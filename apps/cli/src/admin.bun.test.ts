import { afterEach, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { moduleContext } from "../../../packages/kernel/src/modules/module-context";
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

test("admin rollback still rejects unapproved or absent material hashes", async () => {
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
