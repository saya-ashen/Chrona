import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { describe, expect, it } from "bun:test";

import { acquireSqliteRuntimeLock, resumeSqliteRuntimeLock, inspectSqliteRuntimeLock, quarantineStaleSqliteRuntimeLock, sqliteRuntimeLockPath } from "./sqlite-runtime-lock";

describe("SQLite runtime lock", () => {
  it("[REL-016] exec handoff requires the exact lock and never admits another runtime", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-handoff-"));
    const url = "file:" + join(directory, "chrona.db");
    try {
      const first = acquireSqliteRuntimeLock(url);
      expect(() => resumeSqliteRuntimeLock(url, "old")).toThrow("ownership changed");
      const next = resumeSqliteRuntimeLock(url, first.createdAt);
      expect(() => acquireSqliteRuntimeLock(url)).toThrow("already in use");
      next.release();
      expect(inspectSqliteRuntimeLock(url).state).toBe("missing");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("rejects a second live owner and releases ownership", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-lock-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    try {
      const first = acquireSqliteRuntimeLock(databaseUrl);
      expect(existsSync(sqliteRuntimeLockPath(databaseUrl))).toBe(true);
      expect(() => acquireSqliteRuntimeLock(databaseUrl)).toThrow("already in use");
      first.release();
      expect(existsSync(sqliteRuntimeLockPath(databaseUrl))).toBe(false);
      acquireSqliteRuntimeLock(databaseUrl).release();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("excludes another process until the owner releases after a failure", async () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-process-lock-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const code = `
      import { withSqliteRuntimeLock } from ${JSON.stringify(join(import.meta.dir, "sqlite-runtime-lock.ts"))};
      const databaseUrl = ${JSON.stringify(databaseUrl)};
      process.on('message', () => {
        let entered = 0;
        try {
          withSqliteRuntimeLock(databaseUrl, () => { entered++; throw new Error('injected owner failure'); });
        } catch (error) {
          process.send({ entered, message: error.message });
        }
      });
    `;
    let response = Promise.withResolvers<unknown>();
    const child = Bun.spawn([process.execPath, "-e", code], {
      ipc: (message) => response.resolve(message), stdout: "ignore", stderr: "pipe",
    });
    const exited = child.exited.then(async (status) => { throw new Error(`Lock contender exited (${status}): ${await new Response(child.stderr).text()}`); });
    const attempt = () => {
      response = Promise.withResolvers<unknown>();
      child.send("acquire");
      return Promise.race([response.promise, exited]);
    };
    try {
      const owner = acquireSqliteRuntimeLock(databaseUrl);
      try {
        expect(await attempt()).toEqual({ entered: 0, message: expect.stringContaining("already in use") });
        expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "live", pid: process.pid });
      } finally {
        owner.release();
      }
      expect(await attempt()).toEqual({ entered: 1, message: "injected owner failure" });
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "missing" });
      acquireSqliteRuntimeLock(databaseUrl).release();
    } finally {
      child.kill();
      await child.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("allows exactly one contender to publish an initially absent lock", async () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-lock-race-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const code = `
      import { acquireSqliteRuntimeLock } from ${JSON.stringify(join(import.meta.dir, "sqlite-runtime-lock.ts"))};
      process.once('message', () => {
        let lock;
        try { lock = acquireSqliteRuntimeLock(${JSON.stringify(databaseUrl)}); }
        catch (error) { process.send({ blocked: error.message }); process.disconnect(); return; }
        process.once('message', () => { lock.release(); process.disconnect(); });
        process.send({ owner: process.pid });
      });
    `;
    const children = Array.from({ length: 2 }, () => {
      const result = Promise.withResolvers<unknown>();
      const child = Bun.spawn([process.execPath, "-e", code], {
        ipc: (message) => result.resolve(message), stdout: "ignore", stderr: "inherit",
      });
      return { child, result: Promise.race([result.promise, child.exited.then((code) => ({ code }))]) };
    });
    try {
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "missing" });
      for (const { child } of children) child.send("acquire");
      const results = await Promise.all(children.map(({ result }) => result));
      const inspection = inspectSqliteRuntimeLock(databaseUrl);
      expect(inspection.state).toBe("live");
      if (inspection.state !== "live") throw new Error("Expected a live lock owner");
      const winner = children.findIndex(({ child }) => child.pid === inspection.pid);
      expect(winner).toBeGreaterThanOrEqual(0);
      expect(results[winner]).toEqual({ owner: inspection.pid });
      expect(results[1 - winner]).toEqual({ blocked: expect.stringContaining("already in use") });
      children[winner]!.child.send("release");
      expect(await Promise.all(children.map(({ child }) => child.exited))).toEqual([0, 0]);
      expect(inspectSqliteRuntimeLock(databaseUrl)).toMatchObject({ state: "missing" });
    } finally {
      for (const { child } of children) if (child.exitCode === null) child.kill();
      await Promise.all(children.map(({ child }) => child.exited));
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not steal a stale lock automatically", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-stale-lock-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const lockPath = sqliteRuntimeLockPath(databaseUrl);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ version: 1, pid: 999_999_999, createdAt: "2026-01-01T00:00:00.000Z" }));
      expect(() => acquireSqliteRuntimeLock(databaseUrl, { isProcessAlive: () => false }))
        .toThrow("stale database maintenance lock");
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("quarantines only a confirmed stale well-formed lock", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-repair-lock-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const lockPath = sqliteRuntimeLockPath(databaseUrl);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ version: 1, pid: 999_999_999, createdAt: "2026-01-01T00:00:00.000Z" }));
      expect(inspectSqliteRuntimeLock(databaseUrl, { isProcessAlive: () => false })).toMatchObject({ state: "stale" });
      const quarantined = quarantineStaleSqliteRuntimeLock(databaseUrl, { isProcessAlive: () => false });
      expect(quarantined).toContain(".stale-999999999-");
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(quarantined!)).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("fails closed when lock ownership changes during repair", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-repair-lock-race-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const lockPath = sqliteRuntimeLockPath(databaseUrl);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ version: 1, pid: 999_999_999, createdAt: "2026-01-01T00:00:00.000Z" }));
      let probes = 0;
      expect(() => quarantineStaleSqliteRuntimeLock(databaseUrl, { isProcessAlive: () => ++probes > 1 })).toThrow("ownership changed");
      expect(existsSync(lockPath)).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("never repairs live or malformed locks", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-repair-lock-unsafe-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const lockPath = sqliteRuntimeLockPath(databaseUrl);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lockPath, "not-json");
      expect(() => quarantineStaleSqliteRuntimeLock(databaseUrl)).toThrow("malformed");
      expect(existsSync(lockPath)).toBe(true);
      writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, createdAt: "2026-01-01T00:00:00.000Z" }));
      expect(() => quarantineStaleSqliteRuntimeLock(databaseUrl, { isProcessAlive: () => true })).toThrow("running process");
      expect(existsSync(lockPath)).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("does not steal an incomplete lock while its owner may be publishing", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-incomplete-lock-test-"));
    const databaseUrl = `file:${join(directory, "chrona.db")}`;
    const lockPath = sqliteRuntimeLockPath(databaseUrl);
    try {
      mkdirSync(directory, { recursive: true });
      writeFileSync(lockPath, "");
      expect(() => acquireSqliteRuntimeLock(databaseUrl)).toThrow("incomplete database maintenance lock");
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
