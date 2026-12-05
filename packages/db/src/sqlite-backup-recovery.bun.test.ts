import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { backupSqliteDatabase, recoverInterruptedSqliteRestore, restoreSqliteDatabase } from "./sqlite-backup";
import { backupDataRoots } from "./sqlite-backup-files";

function createDatabase(path: string, value: string) {
  const db = new Database(path);
  try {
    db.exec("CREATE TABLE Example(value TEXT)");
    db.query("INSERT INTO Example VALUES (?)").run(value);
  } finally { db.close(); }
}
function readValue(path: string) {
  const db = new Database(path, { readonly: true });
  try { return (db.query("SELECT value FROM Example").get() as { value: string }).value; }
  finally { db.close(); }
}
function fixture(run: (db: string, backup: string, data: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "chrona-whole-restore-recovery-"));
  try {
    const db = join(directory, "active.db"), backup = join(directory, "backup.db"), data = join(directory, "data");
    createDatabase(db, "saved");
    for (const root of backupDataRoots) {
      mkdirSync(join(data, root), { recursive: true });
      writeFileSync(join(data, root, "value"), "saved");
    }
    backupSqliteDatabase(`file:${db}`, backup, data);
    const database = new Database(db);
    try { database.exec("UPDATE Example SET value = 'current'"); } finally { database.close(); }
    for (const root of backupDataRoots) writeFileSync(join(data, root, "value"), "current");
    run(db, backup, data);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
function interrupt(db: string, backup: string, data: string, step: string, occurrence = 1, recovery = false) {
  const source = `
    import { restoreSqliteDatabase, recoverInterruptedSqliteRestore } from ${JSON.stringify(join(import.meta.dir, "sqlite-backup.ts"))};
    let remaining = ${occurrence};
    const stop = step => { if (step === ${JSON.stringify(step)} && --remaining === 0) process.exit(73); };
    ${recovery
      ? `recoverInterruptedSqliteRestore(${JSON.stringify(`file:${db}`)}, stop);`
      : `restoreSqliteDatabase(${JSON.stringify(`file:${db}`)}, ${JSON.stringify(backup)}, { force: true, dataDir: ${JSON.stringify(data)}, onRestoreStep: stop });`}
  `;
  const result = spawnSync(process.execPath, ["--no-install", "-e", source], { encoding: "utf8" });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 73, stderr: "" });
}
function expectCurrent(db: string, data: string) {
  expect(readValue(db)).toBe("current");
  for (const root of backupDataRoots) expect(readFileSync(join(data, root, "value"), "utf8")).toBe("current");
  expect(existsSync(`${db}.restore.json`)).toBe(false);
}

const interruptions = [
  ["staged", 1], ["replacing", 1],
  ...Array.from({ length: 6 }, (_, index) => ["root_replaced", index + 1] as const),
  ["database_retired", 1], ["database_replaced", 1],
] as const;
test.each(interruptions)("whole restore recovers the original DB and all roots after %s #%i", (step, occurrence) => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, step, occurrence);
    recoverInterruptedSqliteRestore(`file:${db}`);
    expectCurrent(db, data);
  });
});

const recoveryInterruptions = [
  ["recovery_database_retired", 1], ["recovery_database_staged", 1], ["recovery_database_replaced", 1],
  ["database_recovered", 1],
  ...Array.from({ length: 6 }, (_, index) => ["root_recovered", index + 1] as const),
  ["recovered", 1], ["cleaned", 1],
] as const;
test.each(recoveryInterruptions)("whole restore recovery can itself stop at %s #%i", (step, occurrence) => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, "database_replaced");
    interrupt(db, backup, data, step, occurrence, true);
    recoverInterruptedSqliteRestore(`file:${db}`);
    expectCurrent(db, data);
  });
});

test("backup refuses an uncommitted restore instead of archiving a mixed state", () => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, "root_replaced", 2);
    expect(() => backupSqliteDatabase(`file:${db}`, `${backup}.mixed`)).toThrow("Recover the interrupted restore");
    recoverInterruptedSqliteRestore(`file:${db}`);
    expectCurrent(db, data);
  });
});

test("a committed whole restore with no reply keeps the restored generation on repeated recovery", () => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, "replaced");
    for (let attempt = 0; attempt < 2; attempt++) {
      recoverInterruptedSqliteRestore(`file:${db}`);
      expect(readValue(db)).toBe("saved");
      for (const root of backupDataRoots) expect(readFileSync(join(data, root, "value"), "utf8")).toBe("saved");
      expect(existsSync(`${db}.restore.json`)).toBe(false);
    }
  });
});

test.each([
  ["truncated JSON", "{", "unreadable"],
  ["empty object", "{}", "invalid"],
  ["unsupported version", null, "invalid"],
] as const)("%s recovery marker blocks replay without touching the generation on disk", (_kind, contents, diagnostic) => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, "database_replaced");
    const markerPath = `${db}.restore.json`;
    const validMarker = readFileSync(markerPath, "utf8");
    const corruptMarker = contents ?? JSON.stringify({ ...JSON.parse(validMarker), version: -1 });
    writeFileSync(markerPath, corruptMarker);
    const activeDatabase = readFileSync(db);
    expect(() => recoverInterruptedSqliteRestore(`file:${db}`)).toThrow(`${diagnostic} restore recovery marker`);
    expect(readFileSync(db)).toEqual(activeDatabase);
    for (const root of backupDataRoots) expect(readFileSync(join(data, root, "value"), "utf8")).toBe("saved");
    expect(readFileSync(markerPath, "utf8")).toBe(corruptMarker);
    writeFileSync(markerPath, validMarker);
    recoverInterruptedSqliteRestore(`file:${db}`);
    expectCurrent(db, data);
  });
});

test("a missing verified snapshot blocks rollback and permits retry when the snapshot returns", () => {
  fixture((db, backup, data) => {
    interrupt(db, backup, data, "database_replaced");
    const markerPath = `${db}.restore.json`;
    const marker = readFileSync(markerPath, "utf8");
    const snapshots = readdirSync(dirname(db)).filter(name => name.endsWith(".sqlite"));
    expect(snapshots).toHaveLength(1);
    const path = join(dirname(db), snapshots[0]!);
    const snapshot = readFileSync(path);
    rmSync(path);
    expect(() => recoverInterruptedSqliteRestore(`file:${db}`)).toThrow("cannot find the verified pre-restore database");
    expect(readFileSync(markerPath, "utf8")).toBe(marker);
    expect(readValue(db)).toBe("saved");
    for (const root of backupDataRoots) expect(readFileSync(join(data, root, "value"), "utf8")).toBe("saved");
    writeFileSync(path, snapshot, { mode: 0o600 });
    recoverInterruptedSqliteRestore(`file:${db}`);
    expectCurrent(db, data);
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("denied staging leaves the current snapshot intact and releases the lock", () => {
  fixture((db, backup, data) => {
    chmodSync(data, 0o500);
    try {
      expect(() => restoreSqliteDatabase(`file:${db}`, backup, { force: true, dataDir: data })).toThrow("EACCES");
      expectCurrent(db, data);
      expect(readdirSync(data).sort()).toEqual([...backupDataRoots].sort());
    } finally { chmodSync(data, 0o700); }
    restoreSqliteDatabase(`file:${db}`, backup, { force: true, dataDir: data });
    expect(readValue(db)).toBe("saved");
  });
});

test("a competing process cannot back up or restore while a whole restore holds the lock", () => {
  fixture((db, backup, data) => {
    const output = `${backup}.competing`;
    const urls = JSON.stringify([`file:${db}`, backup, data, output]);
    const contender = `
      import { backupSqliteDatabase, restoreSqliteDatabase } from ${JSON.stringify(join(import.meta.dir, "sqlite-backup.ts"))};
      const [url, backup, dataDir, output] = ${urls};
      for (const run of [() => backupSqliteDatabase(url, output, dataDir), () => restoreSqliteDatabase(url, backup, { force: true, dataDir })]) {
        try { run(); console.log("unexpected success"); }
        catch (error) { console.log(error.message); }
      }
    `;
    let attempts = 0;
    restoreSqliteDatabase(`file:${db}`, backup, {
      force: true, dataDir: data,
      onRestoreStep(step) {
        if (step !== "staged") return;
        attempts++;
        const result = spawnSync(process.execPath, ["--no-install", "-e", contender], { encoding: "utf8", timeout: 5000 });
        expect(result.status).toBe(0);
        const outcomes = result.stdout.trim().split("\n");
        expect(outcomes).toHaveLength(2);
        for (const outcome of outcomes) expect(outcome).toBe("Chrona database is already in use by another running process.");
        expect(existsSync(output)).toBe(false);
        expect(existsSync(`${output}.tar`)).toBe(false);
      },
    });
    expect(attempts).toBe(1);
    backupSqliteDatabase(`file:${db}`, output, data);
    expect(readValue(output)).toBe("saved");
    expect(existsSync(`${output}.tar`)).toBe(true);
  });
});

test.each([...backupDataRoots])("recovery restores an originally absent DB and %s root to absence", root => {
  fixture((db, backup, data) => {
    rmSync(db);
    rmSync(join(data, root), { recursive: true });
    interrupt(db, backup, data, "database_replaced");
    interrupt(db, backup, data, "root_recovered", 1, true);
    recoverInterruptedSqliteRestore(`file:${db}`);
    expect(existsSync(db)).toBe(false);
    expect(existsSync(join(data, root))).toBe(false);
    for (const other of backupDataRoots.filter(other => other !== root)) {
      expect(readFileSync(join(data, other, "value"), "utf8")).toBe("current");
    }
  });
});

test("whole restore failure after WAL retirement recovers the WAL-aware DB and original roots", () => {
  fixture((db, backup, data) => {
    const writer = new Database(db);
    try {
      writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE Example SET value='current-wal'");
      expect(() => restoreSqliteDatabase(`file:${db}`, backup, {
        force: true, dataDir: data,
        onSidecarsRemoved() { throw new Error("injected sidecar interruption"); },
      })).toThrow("injected sidecar interruption");
      expect(readValue(db)).toBe("current-wal");
      for (const root of backupDataRoots) expect(readFileSync(join(data, root, "value"), "utf8")).toBe("current");
    } finally { writer.close(); }
  });
});

test.skipIf(process.platform !== "linux")("restore and startup recovery refuse a private process, including in a retired root", async () => {
  const directory = mkdtempSync(join(tmpdir(), "chrona-restore-process-"));
  let child: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
  try {
    const db = join(directory, "active.db"), backup = join(directory, "backup.db"), data = join(directory, "data");
    createDatabase(db, "current");
    mkdirSync(join(data, "platform"), { recursive: true });
    writeFileSync(join(data, "platform", "value"), "current");
    backupSqliteDatabase(`file:${db}`, backup, data);
    child = Bun.spawn([process.execPath, "-e", "console.log('ready');setInterval(()=>{},1000)"], { cwd: join(data, "platform"), stdout: "pipe", stderr: "ignore" });
    const reader = child.stdout.getReader();
    await reader.read(); reader.releaseLock();
    expect(() => restoreSqliteDatabase(`file:${db}`, backup, { force: true, dataDir: data })).toThrow("stopped application processes");
    expect(existsSync(`${db}.restore.json`)).toBe(false);
    child.kill(); await child.exited;
    interrupt(db, backup, data, "root_replaced", 1);
    const marker = JSON.parse(readFileSync(`${db}.restore.json`, "utf8"));
    child = Bun.spawn([process.execPath, "-e", "console.log('ready');setInterval(()=>{},1000)"], { cwd: `${marker.files.stage}-prior-platform`, stdout: "pipe", stderr: "ignore" });
    const next = child.stdout.getReader();
    await next.read(); next.releaseLock();
    expect(() => recoverInterruptedSqliteRestore(`file:${db}`)).toThrow("stopped application processes");
    child.kill(); await child.exited;
    recoverInterruptedSqliteRestore(`file:${db}`);
    expect(readValue(db)).toBe("current");
  } finally {
    if (child) { child.kill(); await child.exited; }
    rmSync(directory, { recursive: true, force: true });
  }
});
