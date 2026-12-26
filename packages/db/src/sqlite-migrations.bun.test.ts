import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ensureSqliteDatabase } from "./sqlite-migrations";

const models = [
  "Workspace", "Generation", "Publication", "Module", "ModuleVersion",
  "ModuleRun", "ModuleCall", "ModuleInvocation", "Timer", "Run",
  "Approval",
  "Audit", "StewardState", "AgentContext",
  "AgentRunAdmission", "AgentCommand", "AgentProvider", "AgentRunProvider", "ProviderLaunch", "RunEvent", "RunInteraction",
  "ModuleMigration", "ModuleInstallation", "ModuleInstallationHead", "ModuleInstallationSubmission", "ModuleRemoval", "ModuleActivation", "ModuleExecutionResult", "KernelFact", "KernelFactConsumer", "CandidateAdmission", "CandidateReceipt", "CandidateMember",
];

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "chrona-migrations-test-"));
  tempRoots.push(root);
  const migrationsDir = join(root, "migrations");
  const initial = join(migrationsDir, "0001_initial");
  mkdirSync(initial, { recursive: true });
  const sqlPath = join(initial, "migration.sql");
  copyFileSync(resolve("packages/db/prisma/migrations/0001_initial/migration.sql"), sqlPath);
  const databasePath = join(root, "test.db");
  return { migrationsDir, databasePath, databaseUrl: `file:${databasePath}`, sqlPath };
}

function inspect<T>(path: string, read: (db: Database) => T): T {
  const db = new Database(path, { readonly: true });
  try { return read(db); } finally { db.close(); }
}

function addMigration(migrationsDir: string, name: string, sql: string) {
  const path = join(migrationsDir, name, "migration.sql");
  mkdirSync(join(migrationsDir, name), { recursive: true });
  writeFileSync(path, sql);
  return path;
}

describe("clean steward SQLite baseline", () => {
  test("fresh database contains exactly current models and their actual foreign-key deletion rules", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    inspect(options.databasePath, (db) => {
      const names = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).all().map((row) => row.name).sort();
      expect(names).toEqual([...models, "_chrona_migrations"].sort());
      for (const model of ["Generation", "AgentContext", "Module", "ModuleInvocation", "Timer", "Run", "Approval", "Audit", "StewardState"]) {
        const keys = db.query<{ table: string; from: string; on_delete: string }, []>(
          `PRAGMA foreign_key_list("${model}")`,
        ).all();
        expect(keys.some((key) => key.table === "Workspace" && key.from === "workspaceId" && key.on_delete === "CASCADE")).toBe(true);
      }
      const publicationKeys = db.query('PRAGMA foreign_key_list("Publication")').all();
      for (const from of ["workspaceId", "generationId"]) {
        expect(publicationKeys).toContainEqual(expect.objectContaining({ table: "Generation", from, on_delete: "CASCADE" }));
      }
      const contextKeys = db.query<{ table: string; from: string; on_delete: string }, []>('PRAGMA foreign_key_list("AgentContext")').all();
      expect(contextKeys).toContainEqual(expect.objectContaining({ table: "Module", from: "moduleId", on_delete: "SET NULL" }));
      const runKeys = db.query<{ table: string; from: string; on_delete: string }, []>('PRAGMA foreign_key_list("Run")').all();
      expect(runKeys).toContainEqual(expect.objectContaining({ table: "AgentContext", from: "sessionId", on_delete: "SET NULL" }));
    });
  });

  test("fresh database with all migrations has a nullable module schema and no connector tables (v2-8)", () => {
    const options = { ...fixture(), migrationsDir: resolve("packages/db/prisma/migrations") };
    ensureSqliteDatabase(options);
    inspect(options.databasePath, db => {
      expect(db.query('PRAGMA table_info("Module")').all()).toContainEqual(expect.objectContaining({ name: "dataSchema", type: "INTEGER", notnull: 0, dflt_value: null }));
      expect(db.query('PRAGMA table_info("ModuleRun")').all()).not.toContainEqual(expect.objectContaining({ name: "inboundItemId" }));
      const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
      expect(tables).not.toContain("Connector"); expect(tables).not.toContain("InboundItem");
      expect(db.query('SELECT name FROM "_chrona_migrations" ORDER BY name').all()).toEqual([
        { name: "0001_initial" }, { name: "0002_agent_context_tool_allowances" }, { name: "0003_module_callbacks" }, { name: "0004_manifest_v1" },
        { name: "0005_candidate_activation_result" }, { name: "0006_current_provider_directory" },
      ]);
      expect(db.query('PRAGMA table_info("AgentContext")').all()).toContainEqual(expect.objectContaining({ name: "toolAllowances", notnull: 0 }));
      const retired = ["ExecutionExecutor", "ExecutorPairing", "ExecutorAssignment", "ExecutorSourceReceipt"];
      for (const name of retired) expect(tables).not.toContain(name);
      expect(tables.filter(name => name !== "_chrona_migrations").sort()).toEqual([...models, "ModuleCallback"].sort());
    });
  });

  test("[KERNEL-027] upgrade removes orphaned and superseded registrations but retains paused providers", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    const db = new Database(options.databasePath);
    try {
      db.run(`INSERT INTO "Workspace" (id, name, updatedAt) VALUES ('ws', 'Test', CURRENT_TIMESTAMP)`);
      db.run(`INSERT INTO "Module" (id, workspaceId, name, activationId, activeHash, status) VALUES ('app', 'ws', 'provider', 'act', 'new', 'paused')`);
      for (const [id, owner, hash] of [["orphan", "gone", "new"], ["old", "app", "old"], ["valid", "app", "new"]] as const) {
        db.run(`INSERT INTO "AgentProvider" (workspaceId, id, moduleId, hash, revision, declaration, updatedAt)
          VALUES ('ws', ?, ?, ?, 'revision', '{}', CURRENT_TIMESTAMP)`, [id, owner, hash]);
      }
    } finally { db.close(); }
    addMigration(options.migrationsDir, "0006_current_provider_directory", readFileSync(resolve("packages/db/prisma/migrations/0006_current_provider_directory/migration.sql"), "utf8"));
    ensureSqliteDatabase(options);
    inspect(options.databasePath, db => expect(db.query('SELECT id FROM "AgentProvider"').all()).toEqual([{ id: 'valid' }]));
  });

  test("workspace scheduling and delivery indexes exist", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    inspect(options.databasePath, (db) => {
      for (const [table, columns, unique] of [
        ["Timer", ["workspaceId", "status", "nextAt"], false],
        ["Run", ["workspaceId", "lane", "status", "createdAt"], false],
        ["Run", ["tokenHash"], true],
        ["Approval", ["workspaceId", "status", "createdAt"], false],
        ["Module", ["workspaceId", "name"], true],
      ] as const) {
        const indexes = db.query<{ name: string; unique: number }, []>(`PRAGMA index_list("${table}")`).all();
        expect(indexes.some(index => {
          const actual = db.query<{ name: string }, []>(`PRAGMA index_info("${index.name}")`).all().map(column => column.name);
          return Boolean(index.unique) === unique && JSON.stringify(actual) === JSON.stringify(columns);
        })).toBe(true);
      }
    });
  });

  test("second start is a no-op, preserving history and user records", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    const db = new Database(options.databasePath);
    db.run('INSERT INTO "Workspace" (id, name, updatedAt) VALUES (?, ?, CURRENT_TIMESTAMP)', ["ws_default", "Personal"]);
    db.close();
    const before = readFileSync(options.databasePath);
    const messages: string[] = [];
    ensureSqliteDatabase({ ...options, log: (message) => messages.push(message) });
    expect(messages).toEqual([]);
    expect(readFileSync(options.databasePath)).toEqual(before);
  });

  test("upgrades an applied initial baseline and preserves existing contexts", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    const db = new Database(options.databasePath);
    db.run(`INSERT INTO "Workspace" (id, name, updatedAt) VALUES ('workspace', 'Personal', CURRENT_TIMESTAMP)`);
    db.run(`INSERT INTO "AgentContext" (id, workspaceId, ownerId, hash) VALUES ('context', 'workspace', 'owner', 'hash')`);
    db.run(`INSERT INTO "Module" (id, workspaceId, name, activationId, activeHash) VALUES ('app', 'workspace', 'legacy', 'act', 'original')`);
    db.run(`INSERT INTO "ModuleVersion" (id, moduleId, hash, manifest, intent, source, report, status)
      VALUES ('v', 'app', 'original', '{"name":"legacy","register":true}', '{}', 'git', '{}', 'approved')`);
    const before = db.query('SELECT * FROM "_chrona_migrations"').get();
    db.close();

    ensureSqliteDatabase({ ...options, migrationsDir: resolve("packages/db/prisma/migrations") });
    inspect(options.databasePath, upgraded => {
      const row = upgraded.query<{ hash: string; manifest: string }, []>('SELECT hash, manifest FROM ModuleVersion').get()!;
      expect(row.hash).toBe("original");
      expect(JSON.parse(row.manifest)).toEqual({ name: "legacy", register: true, manifestVersion: 1, version: "0.0.0-legacy", requires: { "kernel.lifecycle": "^1.1.0" } });
      expect(upgraded.query('SELECT id, toolAllowances FROM "AgentContext"').get()).toEqual({ id: "context", toolAllowances: null });
      expect(upgraded.query(`SELECT * FROM "_chrona_migrations" WHERE name = '0001_initial'`).get()).toEqual(before);
    });
  });

  test("tampered applied checksum fails closed before any pending SQL", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    writeFileSync(options.sqlPath, `${readFileSync(options.sqlPath, "utf8")}\n-- tampered\n`);
    addMigration(options.migrationsDir, "0002_pending", 'CREATE TABLE "ShouldNotExist" (id TEXT);');
    const before = readFileSync(options.databasePath);
    expect(() => ensureSqliteDatabase(options)).toThrow("Applied migration checksum changed: 0001_initial");
    expect(readFileSync(options.databasePath)).toEqual(before);
  });

  test("pending folders run in order and a failure rolls back DDL and history", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    for (const [name, sql] of [
      ["0002_next", 'CREATE TABLE "Next" (id TEXT);'],
      ["0003_invalid", 'INSERT INTO "Missing" VALUES (1);'],
    ] as const) {
      addMigration(options.migrationsDir, name, sql);
    }
    expect(() => ensureSqliteDatabase(options)).toThrow();
    inspect(options.databasePath, (db) => {
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'Next'").get()).toBeNull();
      expect(db.query('SELECT name FROM "_chrona_migrations"').all()).toEqual([{ name: "0001_initial" }]);
    });
    writeFileSync(join(options.migrationsDir, "0003_invalid", "migration.sql"), 'INSERT INTO "Next" VALUES (\'ok\');');
    ensureSqliteDatabase(options);
    inspect(options.databasePath, (db) => {
      expect(db.query('SELECT id FROM "Next"').all()).toEqual([{ id: "ok" }]);
    });
  });

  test("rejects missing or reordered applied migrations without running pending SQL", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    addMigration(options.migrationsDir, "0000_inserted", 'CREATE TABLE "Unexpected" (id TEXT);');
    const before = readFileSync(options.databasePath);
    const log = (message: string) => messages.push(message);
    const messages: string[] = [];

    expect(() => ensureSqliteDatabase({ ...options, log })).toThrow("Applied migration history mismatch: 0001_initial");
    rmSync(join(options.migrationsDir, "0001_initial"), { recursive: true });
    expect(() => ensureSqliteDatabase({ ...options, log })).toThrow("Applied migration history mismatch: 0001_initial");
    expect(readFileSync(options.databasePath)).toEqual(before);
    expect(messages).toEqual([]);
  });

  test("a deferred foreign-key failure rolls back data, DDL, history, and success logs before retry", () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    const sql = `
      PRAGMA defer_foreign_keys = ON;
      CREATE TABLE migration_effect (id TEXT PRIMARY KEY);
      INSERT INTO migration_effect VALUES ('once');
      INSERT INTO "AgentContext" (id, workspaceId, ownerId, hash) VALUES ('context', 'workspace', 'owner', 'hash');
    `;
    const path = addMigration(options.migrationsDir, "0002_effect", sql);
    const messages: string[] = [];
    const log = (message: string) => messages.push(message);
    expect(() => ensureSqliteDatabase({ ...options, log })).toThrow("Migration foreign key check failed");
    expect(messages).toEqual([]);
    inspect(options.databasePath, (db) => {
      expect(db.query("SELECT name FROM sqlite_master WHERE name = 'migration_effect'").get()).toBeNull();
      expect(db.query('SELECT id FROM "AgentContext"').all()).toEqual([]);
      expect(db.query('SELECT name FROM "_chrona_migrations"').all()).toEqual([{ name: "0001_initial" }]);
    });

    writeFileSync(path, `${sql}\nINSERT INTO "Workspace" (id, name, updatedAt) VALUES ('workspace', 'Fixture', CURRENT_TIMESTAMP);`);
    ensureSqliteDatabase({ ...options, log });
    ensureSqliteDatabase({ ...options, log });
    expect(messages).toEqual(["Applied migration 0002_effect"]);
    inspect(options.databasePath, (db) => {
      expect(db.query("SELECT id FROM migration_effect").all()).toEqual([{ id: "once" }]);
      expect(db.query('SELECT id, workspaceId FROM "AgentContext"').all()).toEqual([{ id: "context", workspaceId: "workspace" }]);
      expect(db.query('SELECT name FROM "_chrona_migrations" ORDER BY name').all()).toEqual([
        { name: "0001_initial" }, { name: "0002_effect" },
      ]);
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    });
  });

  test("rejects invalid inputs and incomplete migration directories before creating the database", () => {
    const options = fixture();
    for (const databaseUrl of ["file:", "file::memory:", "https://fixture.invalid/db"]) {
      expect(() => ensureSqliteDatabase({ ...options, databaseUrl })).toThrow("requires a persistent SQLite file URL");
    }
    const emptyDir = join(options.migrationsDir, "empty");
    mkdirSync(emptyDir);
    expect(() => ensureSqliteDatabase({ ...options, migrationsDir: emptyDir })).toThrow(`No migrations found in: ${emptyDir}`);
    expect(() => ensureSqliteDatabase(options)).toThrow(join(emptyDir, "migration.sql"));
    expect(existsSync(options.databasePath)).toBe(false);
  });

  test("two processes serialize migration and publish a single committed effect", async () => {
    const options = fixture();
    ensureSqliteDatabase(options);
    addMigration(options.migrationsDir, "0002_race", `
      CREATE TABLE migration_race (id TEXT);
      INSERT INTO migration_race VALUES ('once');
    `);
    const childCode = `
      import { Database } from 'bun:sqlite';
      import { ensureSqliteDatabase } from ${JSON.stringify(join(import.meta.dir, "sqlite-migrations.ts"))};
      const options = ${JSON.stringify(options)};
      const probe = new Database(options.databasePath);
      try {
        probe.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
        throw new Error('Expected the test process to hold the SQLite write lock');
      } catch (error) {
        if (error.code !== 'SQLITE_BUSY') throw error;
        process.send('write lock busy');
      } finally { probe.close(); }
      ensureSqliteDatabase({ ...options, log: console.log });
      process.disconnect();
    `;
    const start = () => {
      const ready = Promise.withResolvers<boolean>();
      const child = Bun.spawn([process.execPath, "-e", childCode], {
        ipc: (message) => ready.resolve(message === "write lock busy"), stdout: "pipe", stderr: "pipe",
      });
      const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { ready: Promise.race([ready.promise, child.exited.then(() => false)]), child, result };
    };
    const blocker = new Database(options.databasePath);
    blocker.exec("BEGIN IMMEDIATE");
    const children = [start(), start()];
    try {
      expect(await Promise.all(children.map(({ ready }) => ready))).toEqual([true, true]);
      expect(children.map(({ child }) => child.exitCode)).toEqual([null, null]);
      blocker.exec("COMMIT");
      const results = await Promise.all(children.map(({ result }) => result));
      expect(results.map(([code, , error]) => ({ code, error }))).toEqual([{ code: 0, error: "" }, { code: 0, error: "" }]);
      expect(results.map(([, stdout]) => stdout.trim()).sort()).toEqual(["", "Applied migration 0002_race"]);
      inspect(options.databasePath, (db) => {
        expect(db.query("SELECT id FROM migration_race").all()).toEqual([{ id: "once" }]);
        expect(db.query('SELECT name FROM "_chrona_migrations" ORDER BY name').all()).toEqual([
          { name: "0001_initial" }, { name: "0002_race" },
        ]);
      });
    } finally {
      blocker.close();
      for (const { child } of children) if (child.exitCode === null) child.kill();
      await Promise.all(children.map(({ result }) => result));
    }
  });

  test("old untracked databases are refused without modification", () => {
    const options = fixture();
    const db = new Database(options.databasePath);
    db.exec('CREATE TABLE "Task" (id TEXT);');
    db.close();
    const before = readFileSync(options.databasePath);
    expect(() => ensureSqliteDatabase(options)).toThrow("Refusing an untracked database");
    expect(readFileSync(options.databasePath)).toEqual(before);
  });
});
