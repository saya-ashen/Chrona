import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { backupSqliteDatabase } from "./sqlite-backup";

test("[DB-015] the first WAL connection waits for a short exclusive lock", async () => {
  const { createSqliteAdapter } = await import("./db");
  const root = mkdtempSync(join(tmpdir(), "chrona-wal-busy-"));
  const path = join(root, "locked.db");
  const holder = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv[1]);
    db.exec("BEGIN EXCLUSIVE");
    console.log("locked");
    await Bun.sleep(400);
    db.exec("COMMIT");
    db.close();
  `, path], { stdout: "pipe" });
  try {
    const ready = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value).trim()).toBe("locked");
    const connection = await createSqliteAdapter(`file:${path}`).connect();
    try {
      const mode = await connection.queryRaw({ sql: "PRAGMA journal_mode", args: [], argTypes: [] });
      expect(mode.rows).toEqual([["wal"]]);
    } finally { await connection.dispose(); }
  } finally {
    await holder.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("runtime adapter uses WAL/FULL and retains committed receipts through abrupt exit and backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-runtime-wal-test-"));
  const path = join(root, "runtime-test.db"), databaseUrl = `file:${path}`, driver = join(root, "driver.ts");
  try {
    writeFileSync(driver, `
      import { db } from ${JSON.stringify(join(import.meta.dir, "db.ts"))};
      // First operation is a write: FK enforcement must already be enabled.
      let rejected = false;
      try { await db.module.create({data:{workspaceId:'missing-workspace',name:'orphan'}}); }
      catch { rejected = true; }
      if (!rejected) throw new Error('First write bypassed foreign keys');
      const journal = await db.$queryRawUnsafe('PRAGMA journal_mode');
      const synchronous = await db.$queryRawUnsafe('PRAGMA synchronous');
      const foreignKeys = await db.$queryRawUnsafe('PRAGMA foreign_keys');
      await db.$executeRawUnsafe('PRAGMA wal_autocheckpoint = 0');
      await db.$transaction(async tx => {
        const workspace = await tx.workspace.create({data:{name:'durable-fixture'}});
        await tx.moduleCall.create({data:{workspaceId:workspace.id,hash:'fixture',method:'call',key:'fixed-key',status:'unknown'}});
      });
      console.log(JSON.stringify({journal,synchronous,foreignKeys}, (_, value) => typeof value === 'bigint' ? Number(value) : value));
      process.kill(process.pid, 'SIGKILL');
    `);
    const child = Bun.spawn([process.execPath, driver], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", CHRONA_CONFIG_DIR: join(root, "config"), DATABASE_URL: databaseUrl }, stdout: "pipe", stderr: "pipe" });
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(status).not.toBe(0); expect(stderr).toBe("");
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({ journal: [{ journal_mode: "wal" }], synchronous: [{ synchronous: 2 }], foreignKeys: [{ foreign_keys: 1 }] });
    const backup = join(root, "backup.db");
    // No clean disconnect/checkpoint: VACUUM INTO must include the committed WAL.
    backupSqliteDatabase(databaseUrl, backup);
    for (const file of [path, backup]) {
      const db = new Database(file, { readonly: true });
      try {
        expect(db.query('SELECT key, status FROM ModuleCall').all()).toEqual([{ key: "fixed-key", status: "unknown" }]);
        expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally { db.close(); }
    }
    // A fresh runtime connection must set durability again, rather than relying
    // on the journal mode persisted in the database header.
    writeFileSync(driver, `import {db} from ${JSON.stringify(join(import.meta.dir, "db.ts"))}; console.log(JSON.stringify(await db.$queryRawUnsafe('PRAGMA synchronous'), (_, value) => typeof value === 'bigint' ? Number(value) : value)); await db.$disconnect();`);
    const reopen = Bun.spawn([process.execPath, driver], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "test", CHRONA_CONFIG_DIR: join(root, "config"), DATABASE_URL: databaseUrl }, stdout: "pipe", stderr: "pipe" });
    const [reopenStatus, reopened, reopenError] = await Promise.all([reopen.exited, new Response(reopen.stdout).text(), new Response(reopen.stderr).text()]);
    expect({ status: reopenStatus, value: JSON.parse(reopened), error: reopenError }).toEqual({ status: 0, value: [{ synchronous: 2 }], error: "" });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);
