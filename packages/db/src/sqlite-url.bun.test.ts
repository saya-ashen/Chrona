import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import fc from "fast-check";

import {
  assertSafeTestDatabaseUrl,
  assertSqliteFileUrl,
  ensureSqliteParentDir,
  isInMemorySqliteUrl,
  isSafeTestDatabaseUrl,
  resolveRuntimeDatabaseUrl,
  resolveSqliteAdapterUrl,
  secureGeneratedSqliteSidecars,
  sqlitePathFromFileUrl,
} from "./sqlite-url";
import {
  assertWindowsPrivateStorage,
  buildWindowsAclAuditCommand,
  buildWindowsOwnerAclCommand,
  buildWindowsPrivateAclCommand,
  buildWindowsRemoveAclCommand,
  ensureWindowsPrivateDirectory,
  parseWindowsAclAudit,
  windowsAclIsPrivate,
} from "./windows-private-storage";

const posixIt = process.platform === "win32" ? it.skip : it;
const windowsIt = process.platform === "win32" ? it : it.skip;

describe("sqlite url helpers", () => {
  it("uses explicit DATABASE_URL first", () => {
    expect(resolveRuntimeDatabaseUrl({ DATABASE_URL: "file:/data/chrona.db", NODE_ENV: "production" })).toBe(
      "file:/data/chrona.db",
    );
  });

  it("keeps runtime data outside the source tree", () => {
    const directory = join(tmpdir(), "chrona-runtime-data");
    expect(resolveRuntimeDatabaseUrl({ NODE_ENV: "development", CHRONA_DATA_DIR: directory })).toBe(`file:${join(directory, "chrona.db")}`);
    expect(resolveRuntimeDatabaseUrl({ NODE_ENV: "development" })).not.toContain("./prisma/");
  });

  it("defaults tests to an isolated local database", () => {
    const env = { NODE_ENV: "test" } as NodeJS.ProcessEnv;
    expect(resolveRuntimeDatabaseUrl(env)).toBe("file:./.tmp/bun-test.db");
    expect(env.DATABASE_URL).toBe("file:./.tmp/bun-test.db");
    expect(env.CHRONA_AUTO_TEST_DATABASE_URL).toBe("1");
  });

  it("rejects unsafe test database urls", () => {
    expect(() => resolveRuntimeDatabaseUrl({ NODE_ENV: "test", DATABASE_URL: "file:./prisma/dev.db" })).toThrow(
      "does not point to an isolated test SQLite database",
    );
    expect(() => assertSafeTestDatabaseUrl("file:/data/chrona.db")).toThrow(
      "does not point to an isolated test SQLite database",
    );
  });

  it("detects safe test database urls", () => {
    expect(isSafeTestDatabaseUrl("file:./prisma/chrona.db")).toBe(false);
    expect(isSafeTestDatabaseUrl("file:/data/chrona.db")).toBe(false);
    expect(isSafeTestDatabaseUrl(undefined)).toBe(false);
    expect(isSafeTestDatabaseUrl("file:./prisma/dev.db")).toBe(false);
    expect(isSafeTestDatabaseUrl("file:./.tmp/bun-test.db")).toBe(true);
    expect(isSafeTestDatabaseUrl("file:/tmp/chrona-test.db")).toBe(true);
    expect(isSafeTestDatabaseUrl("file::memory:")).toBe(true);
  });

  it("parses sqlite file urls", () => {
    expect(sqlitePathFromFileUrl("file:./.tmp/bun-test.db?connection_limit=1")).toBe("./.tmp/bun-test.db");
    expect(sqlitePathFromFileUrl("file:/data/chrona.db")).toBe("/data/chrona.db");
    expect(sqlitePathFromFileUrl("postgres://localhost/db")).toBeNull();
  });

  it("normalizes file URL query parameters for the SQLite adapter", () => {
    expect(resolveSqliteAdapterUrl("file:/data/chrona.db?connection_limit=1")).toBe("file:/data/chrona.db");
    expect(resolveSqliteAdapterUrl("file::memory:")).toBe("file::memory:");
  });

  it("preserves Windows drive paths, spaces, and Unicode while stripping the query", () => {
    const path = "C:\\Chrona 数据\\work space\\chrona.db";
    const url = `file:${path}?mode=rwc&connection_limit=1`;
    expect(sqlitePathFromFileUrl(url)).toBe(path);
    expect(resolveSqliteAdapterUrl(url)).toBe(`file:${path}`);
    expect(sqlitePathFromFileUrl(":memory:")).toBe(":memory:");
    expect(() => assertSqliteFileUrl("file:?mode=rwc")).toThrow("requires a SQLite file URL");
  });

  it("round-trips legal paths and normalizes query parameters idempotently", () => {
    const segment = fc.array(fc.constantFrom("a", "0", "_", "-", " ", "雪", "é", "😀"), { minLength: 1, maxLength: 12 })
      .map((parts) => `p${parts.join("")}`);
    const layout = fc.constantFrom({ root: "/", separator: "/" }, { root: "./", separator: "/" }, { root: "D:\\", separator: "\\" });
    const path = fc.tuple(layout, fc.array(segment, { minLength: 1, maxLength: 4 }))
      .map(([{ root, separator }, segments]) => `${root}${segments.join(separator)}.db`);

    fc.assert(fc.property(path, fc.nat(), (file, limit) => {
      const url = `file:${file}?connection_limit=${limit}`;
      expect(sqlitePathFromFileUrl(url)).toBe(file);
      expect(() => assertSqliteFileUrl(url)).not.toThrow();
      const normalized = resolveSqliteAdapterUrl(url);
      expect(normalized).toBe(`file:${file}`);
      expect(resolveSqliteAdapterUrl(normalized)).toBe(normalized);
      expect(sqlitePathFromFileUrl(normalized)).toBe(file);
    }));
  });

  it("rejects generated non-SQLite schemes and missing file paths", () => {
    const foreignUrl = fc.tuple(fc.constantFrom("postgres", "http", "https", "sqlite"), fc.nat())
      .map(([scheme, id]) => `${scheme}://localhost/test-${id}.db`);
    const emptyFileUrl = fc.option(fc.nat(), { nil: undefined })
      .map((limit) => limit === undefined ? "file:" : `file:?connection_limit=${limit}`);

    fc.assert(fc.property(fc.oneof(foreignUrl, emptyFileUrl), (url) => {
      expect(isSafeTestDatabaseUrl(url)).toBe(false);
      expect(() => assertSqliteFileUrl(url)).toThrow("requires a SQLite file URL");
      expect(() => assertSafeTestDatabaseUrl(url)).toThrow("isolated test SQLite database");
    }));
  });

  it("classifies isolated files by exact directory segment or test filename", () => {
    expect(isSafeTestDatabaseUrl("file:./.TMP/db.sqlite")).toBe(true);
    expect(isSafeTestDatabaseUrl("file:./.tmp/../prod/db.sqlite")).toBe(false);
    expect(isSafeTestDatabaseUrl("file:./.tmp-other/db.sqlite")).toBe(false);
    expect(isSafeTestDatabaseUrl("file:./testing/db.sqlite?label=test")).toBe(false);
    expect(isSafeTestDatabaseUrl("file:./data/Chrona-TEST.db")).toBe(true);
  });

  posixIt("does not chmod an existing selected SQLite parent", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-sqlite-parent-"));
    const selectedParent = join(directory, "existing");
    try {
      mkdirSync(selectedParent, { mode: 0o700 });
      if (process.platform !== "win32") chmodSync(selectedParent, 0o755);

      ensureSqliteParentDir(`file:${join(selectedParent, "chrona.db")}`);

      if (process.platform !== "win32") expect(statSync(selectedParent).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  posixIt("secures only generated SQLite sidecars that exist", () => {
    const directory = mkdtempSync(join(tmpdir(), "chrona-sqlite-sidecars-test-"));
    const path = join(directory, "测试 db.sqlite");
    try {
      for (const file of [path, `${path}-wal`]) {
        writeFileSync(file, "fixture");
        chmodSync(file, 0o644);
      }
      secureGeneratedSqliteSidecars(`file:${path}?mode=rwc`);
      expect(statSync(`${path}-wal`).mode & 0o777).toBe(0o600);
      expect(statSync(path).mode & 0o777).toBe(0o644);
      expect(statSync(`${path}-shm`, { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("treats memory and non-file URLs as having no filesystem artifacts", () => {
    for (const url of [":memory:", "file::memory:", "postgres://localhost/db"]) {
      expect(() => ensureSqliteParentDir(url)).not.toThrow();
      expect(() => secureGeneratedSqliteSidecars(url)).not.toThrow();
    }
  });

  it("builds and validates locale-independent Windows owner-only ACL commands", () => {
    const path = "C:\\Chrona data\\user-selected";
    expect(buildWindowsOwnerAclCommand("C:\\Chrona\\data", "S-1-5-21-100")).toEqual({
      command: "icacls.exe",
      args: ["C:\\Chrona\\data", "/setowner", "*S-1-5-21-100"],
    });
    expect(buildWindowsRemoveAclCommand("C:\\Chrona\\data", "S-1-5-32-544")).toEqual({
      command: "icacls.exe",
      args: ["C:\\Chrona\\data", "/remove", "*S-1-5-32-544"],
    });
    expect(buildWindowsPrivateAclCommand("C:\\Chrona\\data", "S-1-5-21-100", true)).toEqual({
      command: "icacls.exe",
      args: ["C:\\Chrona\\data", "/inheritance:r", "/grant:r", "*S-1-5-21-100:(OI)(CI)(F)", "*S-1-5-18:(OI)(CI)(F)"],
    });
    const auditCommand = buildWindowsAclAuditCommand(path);
    expect(auditCommand.command).toBe("powershell.exe");
    expect(auditCommand.args).not.toContain(path);
    expect(auditCommand.args.at(-2)).toBe("-Command");
    expect(auditCommand.args.at(-1)).toContain("[System.IO.Directory]::GetAccessControl");
    expect(auditCommand.args.at(-1)).toContain("$result | ConvertTo-Json");
    expect(auditCommand.args.at(-1)).not.toContain("Get-Acl");
    expect(auditCommand.args.at(-1)).not.toContain("[Console]::Out.Write");
    expect(Object.values(auditCommand.env ?? {})).toEqual([path]);
    const audit = parseWindowsAclAudit('{"owner":"S-1-5-21-100","currentUser":"S-1-5-21-100","rules":[{"sid":"S-1-5-21-100","accessType":"Allow","rights":2032127,"inherited":false},{"sid":"S-1-5-18","accessType":"Allow","rights":2032127,"inherited":false}]}');
    expect(windowsAclIsPrivate(audit)).toBe(true);
    expect(windowsAclIsPrivate({ ...audit, rules: audit.rules.map((rule) => ({ ...rule, inherited: true })) })).toBe(true);
    expect(windowsAclIsPrivate({ ...audit, rules: audit.rules.map((rule) => rule.sid === "S-1-5-18" ? { ...rule, rights: 1 } : rule) })).toBe(false);
    expect(windowsAclIsPrivate({ ...audit, rules: audit.rules.map((rule) => rule.sid === "S-1-5-21-100" ? { ...rule, rights: 1 } : rule) })).toBe(false);
    expect(windowsAclIsPrivate({ ...audit, rules: [...audit.rules, { sid: "S-1-1-0", accessType: "Allow", rights: 1, inherited: false }] })).toBe(false);
  });

  it("uses the final JSON audit record and rejects missing or malformed records", () => {
    const valid = { owner: "S-1-5-21-100", currentUser: "S-1-5-21-100", rules: [] };
    expect(parseWindowsAclAudit(`notice\r\n{}\r\n  ${JSON.stringify(valid)}\r\n`)).toEqual(valid);
    expect(() => parseWindowsAclAudit("notice\r\n")).toThrow("no JSON result");
    expect(() => parseWindowsAclAudit("{broken}")).toThrow(SyntaxError);
    for (const record of [
      { ...valid, owner: 1 },
      { ...valid, currentUser: null },
      { ...valid, rules: {} },
      { ...valid, rules: [null] },
      { ...valid, rules: [{ sid: 18, accessType: "Allow", rights: 2032127, inherited: false }] },
      { ...valid, rules: [{ sid: "S-1-5-18", accessType: 0, rights: 2032127, inherited: false }] },
      { ...valid, rules: [{ sid: "S-1-5-18", accessType: "Allow", rights: "2032127", inherited: false }] },
      { ...valid, rules: [{ sid: "S-1-5-18", accessType: "Allow", rights: 2032127, inherited: "false" }] },
    ]) {
      expect(() => parseWindowsAclAudit(JSON.stringify(record))).toThrow("invalid result");
    }
  });

  it("rejects mismatched ownership, empty grants, and deny rules", () => {
    const currentUser = "S-1-5-21-100";
    const grant = { sid: currentUser, accessType: "Allow", rights: 2032127, inherited: false };
    const audit = { owner: currentUser, currentUser, rules: [grant] };
    expect(windowsAclIsPrivate(audit)).toBe(true);
    expect(windowsAclIsPrivate({ ...audit, owner: "S-1-5-18" })).toBe(false);
    expect(windowsAclIsPrivate({ ...audit, rules: [] })).toBe(false);
    expect(windowsAclIsPrivate({ ...audit, rules: [grant, { ...grant, accessType: "Deny" }] })).toBe(false);
  });

  it("passes a quoted Unicode path as literal command data", () => {
    const path = "C:\\用户资料\\it's $data & more";
    const audit = buildWindowsAclAuditCommand(path);
    expect(audit.args.join(" ")).not.toContain(path);
    expect(audit.env).toEqual({ CHRONA_WINDOWS_ACL_AUDIT_PATH: path });
    expect(buildWindowsPrivateAclCommand(path, "S-1-5-21-100", false).args).toEqual([
      path, "/inheritance:r", "/grant:r", "*S-1-5-21-100:(F)", "*S-1-5-18:(F)",
    ]);
  });

  windowsIt("creates and audits a generated private Windows directory", () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-windows-acl-test-"));
    const target = join(root, "private path");
    try {
      ensureWindowsPrivateDirectory(target);
      expect(() => assertWindowsPrivateStorage(target)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("detects in-memory urls", () => {
    expect(isInMemorySqliteUrl("file::memory:")).toBe(true);
    expect(isInMemorySqliteUrl(":memory:")).toBe(true);
  });
});
