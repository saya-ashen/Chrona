import { backupSqliteDatabase, inspectBackup, restoreSqliteDatabase } from "@chrona/db/sqlite-backup";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { moduleMaterialDigest } from "@chrona/kernel";
import { configHistory, readConfigCommit, saveConfig } from "@chrona/runtime-config/history";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("[DB-048] transfers omit browser credentials and restores keep only the current local identity", () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-web-transfer-"));
  try {
    const source = join(root, "source.db"), dataDir = join(root, "data"), backup = join(root, "backup"), old = join(root, "old");
    ensureSqliteDatabase({ databaseUrl: "file:" + source, migrationsDir: resolve("packages/db/prisma/migrations") });
    const db = new Database(source);
    db.exec(`INSERT INTO Workspace(id,name,updatedAt) VALUES ('ws','workspace',CURRENT_TIMESTAMP);
      INSERT INTO Module(id,workspaceId,name,status,activationId) VALUES ('app','ws','web','active','activation');`);
    db.close();
    const relative = "platform/data/app", dir = join(dataDir, relative);
    mkdirSync(join(dir, "secrets/browser-auth"), { recursive: true });
    const protectedNames = ["web-host.json", "web-setup-origin.json", "web-setup.json", "secrets/browser-auth/state.json"];
    for (const name of protectedNames) writeFileSync(join(dir, name), "old-session-marker");
    writeFileSync(join(dir, "secrets/browser-auth/.pending.tmp"), "old-session-marker");
    writeFileSync(join(dir, "business"), "unchanged");
    backupSqliteDatabase("file:" + source, old, dataDir);
    backupSqliteDatabase("file:" + source, backup, dataDir, undefined, { preserveSecrets: true, manifest: true });
    expect(readFileSync(backup + ".tar").includes("old-session-marker")).toBe(false);
    expect(readFileSync(old + ".tar").includes("old-session-marker")).toBe(true);
    expect(() => inspectBackup(old)).toThrow("Missing backup manifest");
    for (const name of protectedNames) writeFileSync(join(dir, name), "current-state");
    restoreSqliteDatabase("file:" + source, backup, { dataDir, force: true, preserveSecrets: true, verifyManifest: true });
    for (const name of protectedNames) expect(readFileSync(join(dir, name), "utf8")).toBe("current-state");
    const fresh = join(root, "fresh");
    restoreSqliteDatabase("file:" + join(root, "new.db"), backup, { dataDir: fresh, preserveSecrets: true, verifyManifest: true });
    for (const name of protectedNames) expect(existsSync(join(fresh, relative, name))).toBe(false);
    expect(readFileSync(join(fresh, relative, "business"), "utf8")).toBe("unchanged");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("[CLI-053] preview lists persistent resources and rebuild inputs without opening production data", () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-inventory-"));
  try {
    const path = join(root, "source.db"), archive = join(root, "copy.db");
    ensureSqliteDatabase({ databaseUrl: "file:" + path, migrationsDir: resolve("packages/db/prisma/migrations") });
    const db = new Database(path);
    db.exec(`INSERT INTO Workspace(id,name,updatedAt) VALUES ('ws','test',CURRENT_TIMESTAMP);
      INSERT INTO Module(id,workspaceId,name,status,activeHash,activationId) VALUES ('app','ws','notes','active','hash','epoch');`);
    const storage = { items: { kind: "kv" }, index: { kind: "derived", sources: ["items"], version: 2, rebuild: "index" },
      memo: { kind: "cache" } };
    db.run(`INSERT INTO ModuleVersion(id,moduleId,hash,manifest,intent,source,report,status)
      VALUES ('ver','app','hash',?,'{}','user','{}','approved')`, [JSON.stringify({ storage })]);
    db.close();
    backupSqliteDatabase("file:" + path, archive, root, undefined, { preserveSecrets: true, manifest: true });
    const result = Bun.spawnSync([process.execPath, "run", "apps/cli/src/index.ts", "restore", archive, "--preview"],
      { env: { PATH: process.env.PATH, HOME: root, CHRONA_DATA_DIR: join(root, "blank") } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).resources).toMatchObject([
      { resource: "items", status: "persistent" }, { resource: "index", sources: ["items"], version: 2, status: "rebuild-if-missing" },
      { resource: "memo", status: "recreate" },
    ]);
    expect(existsSync(join(root, "blank", "chrona.db"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("[DB-049] [DB-047] restore suppresses old work, records earlier decisions and drops session allowances only on the copy", () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-transfer-"));
  try {
    const source = join(root, "source.db"), target = join(root, "target.db"), archive = join(root, "backup.db");
    ensureSqliteDatabase({ databaseUrl: "file:" + source, migrationsDir: resolve("packages/db/prisma/migrations") });
    const db = new Database(source);
    db.exec(`INSERT INTO Workspace(id,name,updatedAt) VALUES ('ws','workspace',CURRENT_TIMESTAMP);
      INSERT INTO Module(id,workspaceId,name,status,activationId) VALUES ('app','ws','demo','active','activation');
      INSERT INTO Timer(id,workspaceId,moduleId,timerId,rule,status) VALUES ('t','ws','app','timer','{}','active');
      INSERT INTO AgentContext(id,workspaceId,ownerId,hash,toolAllowances) VALUES ('agent','ws','owner','hash','["fixture"]');
      INSERT INTO Approval(id,workspaceId,action,title,detail,preview,payload,status) VALUES ('ap','ws','test','','','','{}','approved');
      INSERT INTO Run(id,workspaceId,lane,trigger,status,provider,tokenHash,prompt,cwd) VALUES ('r','ws','lane','test','running','demo','fixture','','.');
      INSERT INTO RunInteraction(id,runId,request) VALUES ('pending','r','{}');
      INSERT INTO AgentCommand(id,workspaceId,moduleId,hash,operation,requestDigest,output,settled)
        VALUES ('cmd','ws','app','hash','interrupt','digest','{}',0);
      INSERT INTO ModuleCallback(id,ownerId,ownerHash,recipientId,tool) VALUES ('cb','app','hash','app','test');
      INSERT INTO CandidateAdmission(id,workspaceId,requestKey,submitterModuleId,submitterHash,targets,issuer,createdAt) VALUES
        ('unused','ws','first','app','hash','[]','{}',CURRENT_TIMESTAMP), ('used','ws','second','app','hash','[]','{}',CURRENT_TIMESTAMP);
      INSERT INTO CandidateReceipt(id,admissionId,requestKey,requestDigest,state,members,createdAt)
        VALUES ('receipt','used','second','digest','rejected','[]',CURRENT_TIMESTAMP);
      INSERT INTO KernelFact(id,workspaceId,payload,createdAt) VALUES ('fact','ws','{}',CURRENT_TIMESTAMP);`);
    db.close();
    backupSqliteDatabase("file:" + source, archive, root, undefined, { preserveSecrets: true, manifest: true });
    expect(inspectBackup(archive)).toMatchObject({ affected: { Timer: 1, Approval: 1, Run: 1, KernelFact: 1, AgentContext: 1, Module: 1,
      CandidateAdmission: 1, RunInteraction: 1, ModuleCallback: 1, AgentCommand: 1 } });
    restoreSqliteDatabase("file:" + target, archive, { dataDir: join(root, "target"), preserveSecrets: true, verifyManifest: true });
    const restored = new Database(target, { readonly: true });
    try {
      expect(restored.query("SELECT status FROM Module").get()).toEqual({ status: "paused" });
      expect(restored.query("SELECT status FROM Timer").get()).toEqual({ status: "cancelled" });
      expect(restored.query("SELECT status FROM Approval").get()).toEqual({ status: "expired" });
      expect(restored.query("SELECT toolAllowances FROM AgentContext").get()).toEqual({ toolAllowances: null });
      expect(restored.query("SELECT status,stopStatus FROM Run").get()).toEqual({ status: "cancelled", stopStatus: "unknown" });
      expect(restored.query("SELECT status FROM RunInteraction WHERE settledAt IS NOT NULL").get()).toEqual({ status: "interrupted" });
      expect(restored.query("SELECT settled FROM AgentCommand").get()).toEqual({ settled: 0 });
      expect(restored.query("SELECT id FROM ModuleCallback").all()).toEqual([]);
      expect(restored.query("SELECT id FROM CandidateAdmission").all()).toEqual([{ id: "used" }]);
      expect(restored.query("SELECT id FROM CandidateReceipt").all()).toEqual([{ id: "receipt" }]);
      expect(restored.query("SELECT consumedBy FROM KernelFact").get()).toEqual({ consumedBy: "restore-quarantine" });
      expect(restored.query("SELECT json_extract(details,'$.status') AS prior FROM Audit WHERE kind='restored_approval'").get()).toEqual({ prior: "approved" });
    } finally { restored.close(); }
    expect(inspectBackup(archive)).toMatchObject({ affected: { Timer: 1, Approval: 1, Run: 1 } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("[DB-046] [CLI-044] CLI backup/restore selects CHRONA_DATA_DIR independently of DATABASE_URL", () => {
  const temp = mkdtempSync(join(tmpdir(), "chrona-cli-backup-"));
  try {
    const data = join(temp, "data");
    mkdirSync(join(data, "platform", "content", "app"), { recursive: true });
    mkdirSync(join(data, "sessions", "session"), { recursive: true });
    mkdirSync(join(data, "secrets"));
    writeFileSync(join(data, "platform", "content", "app", "README.md"), "saved");
    writeFileSync(join(data, "sessions", "session", "notes.md"), "session notes");
    writeFileSync(join(data, "secrets", "test.json"), "private-test");
    const path = join(temp, "separate.db");
    const db = new Database(path);
    db.run("CREATE TABLE example (value TEXT)");
    db.close();
    const env = { PATH: process.env.PATH, HOME: temp, CHRONA_DATA_DIR: data, DATABASE_URL: `file:${path}` };
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "run", "apps/cli/src/index.ts", ...args], { env });
    const backup = join(temp, "backup.db");
    mkdirSync(join(data, "platform/gcroots/hash"), { recursive: true });
    symlinkSync("missing", join(data, "platform/gcroots/hash/package"));
    expect(run("backup", backup).exitCode).toBe(0);
    expect(existsSync(`${backup}.tar`)).toBe(true);
    const tar = readFileSync(backup + ".tar");
    expect(tar.includes("private-test")).toBe(false);
    writeFileSync(join(data, "secrets", "test.json"), "rotated");
    const preview = run("restore", backup, "--preview");
    expect(preview.exitCode).toBe(0);
    expect(JSON.parse(preview.stdout.toString())).toMatchObject({ excluded: ["secrets", ".env"], rebuild: ["platform/gcroots/hash/package"], missing: [] });
    writeFileSync(join(data, "platform", "content", "app", "README.md"), "changed");
    writeFileSync(join(data, "sessions", "session", "notes.md"), "changed");
    expect(run("restore", backup).exitCode).not.toBe(0);
    writeFileSync(backup + ".tar", Buffer.concat([tar, Buffer.from("unexpected")]));
    expect(run("restore", backup, "--force").stderr.toString()).toContain("digest mismatch");
    expect(readFileSync(join(data, "sessions", "session", "notes.md"), "utf8")).toBe("changed");
    writeFileSync(backup + ".tar", tar);
    expect(run("restore", backup, "--force").exitCode).toBe(0);
    expect(readFileSync(join(data, "platform", "content", "app", "README.md"), "utf8")).toBe("saved");
    expect(readFileSync(join(data, "sessions", "session", "notes.md"), "utf8")).toBe("session notes");
    expect(readFileSync(join(data, "secrets", "test.json"), "utf8")).toBe("rotated");
    symlinkSync("missing", join(data, "platform/content/app/user-file"));
    const incomplete = join(temp, "incomplete.db");
    expect(run("backup", incomplete).exitCode).toBe(0);
    expect(inspectBackup(incomplete)).toMatchObject({ missing: ["platform/content/app/user-file"] });
    expect(run("restore", incomplete, "--force").stderr.toString()).toContain("omits unclassified files");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

test("[CLI-044] [DB-051] transfers drafts, saved history, detached generation commits and kernel releases together", async () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-config-transfer-"));
  try {
    const data = join(root, "data"), configDir = join(root, "source-config"), archive = join(root, "backup.db");
    const target = join(root, "target-config"), targetData = join(root, "target-data");
    const source = join(root, "source.db"), destination = "file:" + join(root, "target.db");
    const binary = "fixture-kernel", mode = 0o755;
    const bundledGit = "resources/setup/git/bin", sample = "resources/.env.example";
    const cache = "resources/setup/build-cache/bun/" + sha("cache") + "/node_modules/example/" + "a".repeat(80);
    const identity = JSON.stringify({ schema: 1, files: [{ path: "chrona", mode, sha256: sha(binary) }, { path: cache, mode, sha256: sha(binary) },
      { path: sample, mode, sha256: sha("template") }, { path: bundledGit + "/git", mode, sha256: sha(binary) },
      { path: bundledGit + "/git-upload-pack", mode: 0o777, symlink: "git" }] });
    const kernelLock = { artifact: sha(identity) }, kernel = join("kernels", kernelLock.artifact);
    mkdirSync(join(data, kernel, bundledGit), { recursive: true });
    mkdirSync(join(data, kernel, cache, ".."), { recursive: true });
    writeFileSync(join(data, kernel, cache), binary);
    chmodSync(join(data, kernel, cache), mode);
    writeFileSync(join(data, kernel, sample), "template");
    chmodSync(join(data, kernel, sample), mode);
    writeFileSync(join(data, kernel, bundledGit, "git"), binary);
    chmodSync(join(data, kernel, bundledGit, "git"), mode);
    symlinkSync("git", join(data, kernel, bundledGit, "git-upload-pack"));
    writeFileSync(join(data, kernel, "release-identity.json"), identity);
    writeFileSync(join(data, kernel, "chrona"), binary);
    chmodSync(join(data, kernel, "chrona"), mode);
    mkdirSync(join(configDir, "modules"), { recursive: true });
    const snapshot = { sources: { "chrona.config.ts": "export const systemConfig = { modules: managedModules() };",
      "modules/web.ts": "export const moduleConfig = { settings: { title: text('title.txt') } };" },
      inputs: { "title.txt": "original" }, managed: { web: "modules/web.ts" } };
    const lock = { kernel: kernelLock, modules: {} };
    const head = await saveConfig(configDir, snapshot, lock, "first");
    snapshot.inputs["title.txt"] = "retained";
    const commit = await saveConfig(configDir, snapshot, lock, "retained");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: configDir, env: { PATH: process.env.PATH, HOME: root } });
    git("update-ref", "HEAD", head);
    git("config", "backup.fixture", "local-only-marker");
    for (const [name, text] of Object.entries({ ...snapshot.sources, "chrona.lock": JSON.stringify(lock), "title.txt": "draft",
      ".env": "local-only-marker", "credentials.json": "local-only-marker", "other.txt": "local-only-marker" })) writeFileSync(join(configDir, name), text);
    git("add", ".env");
    const bytes = JSON.stringify({ kernelLock, snapshot, lock: {} }), digest = sha(bytes);
    const files = [{ path: "module.json", bytes: Buffer.from("{}") },
      { path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ source: ["module.json"], artifacts: [] })) }];
    const artifact = moduleMaterialDigest(files);
    const index = files.map(({ path, bytes }) => ({ path, executable: false, sha256: sha(bytes.toString()) }));
    for (const { bytes } of files) {
      const dir = join(data, "platform/artifacts/sha256", sha(bytes.toString()));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "bytes"), bytes);
    }
    const material = join(data, "platform/materials/sha256", artifact);
    mkdirSync(material, { recursive: true });
    writeFileSync(join(material, "bytes"), JSON.stringify(index));
    const manifest = { selected: [{ name: "web", hash: artifact, artifact }], retainGenerations: 1 }, id = sha(JSON.stringify([digest, manifest]));
    const object = join(data, "platform/generations/sha256", digest);
    mkdirSync(object, { recursive: true });
    writeFileSync(join(object, "bytes"), bytes);
    ensureSqliteDatabase({ databaseUrl: "file:" + source, migrationsDir: resolve("packages/db/prisma/migrations") });
    const db = new Database(source);
    db.run("INSERT INTO Workspace(id,name,updatedAt,publicationId) VALUES ('ws','test',CURRENT_TIMESTAMP,'pub')");
    db.run("INSERT INTO Module(id,workspaceId,name,status,activationId) VALUES ('app','ws','web','paused','epoch')");
    db.run(`INSERT INTO ModuleVersion(id,moduleId,hash,manifest,intent,source,report,status)
      VALUES ('ver','app',?,'{}','{}','user','{}','approved')`, [artifact]);
    db.run("INSERT INTO Generation(id,workspaceId,revision,digest,manifest) VALUES (?,'ws','r',?,?)", [id, digest, JSON.stringify(manifest)]);
    // A was collected before reactivating B. Its history must not prevent backing up B.
    db.run("INSERT INTO Generation(id,workspaceId,revision,digest,manifest,createdAt) VALUES ('A','ws','a','a',?,0)",
      [JSON.stringify({ selected: [{ name: "web", hash: "collected" }] })]);
    db.run("INSERT INTO Publication(id,workspaceId,generationId,previousId,baseline,details,createdAt) VALUES ('first','ws',?,'A','base','{}',1)", [id]);
    db.run("INSERT INTO Publication(id,workspaceId,generationId,baseline,details) VALUES ('pub','ws',?,'base',?)", [id, JSON.stringify({ commit })]);
    db.close();
    const options = { preserveSecrets: true, manifest: true, configDir };
    backupSqliteDatabase("file:" + source, archive, data, undefined, options);
    expect(inspectBackup(archive)).toMatchObject({ config: { head }, retained: { commits: [commit], kernels: [kernelLock.artifact], materials: [artifact] } });
    expect(readFileSync(archive + ".tar").includes("local-only-marker")).toBe(false);
    mkdirSync(target);
    writeFileSync(join(target, ".env"), "target-local");
    writeFileSync(join(target, "chrona.config.ts"), "previous");
    const restore = { dataDir: targetData, configDir: target, preserveSecrets: true, verifyManifest: true };
    expect(() => restoreSqliteDatabase(destination, archive, restore)).toThrow("--force");
    expect(() => restoreSqliteDatabase(destination, archive, { ...restore, force: true, onRestoreStep(step) {
      if (step === "database_replaced") throw new Error("interrupted");
    } })).toThrow("interrupted");
    expect(readFileSync(join(target, "chrona.config.ts"), "utf8")).toBe("previous");
    expect(existsSync(join(targetData, kernel))).toBe(false);
    restoreSqliteDatabase(destination, archive, { ...restore, force: true });
    expect(readFileSync(join(target, ".env"), "utf8")).toBe("target-local");
    expect(readFileSync(join(target, "title.txt"), "utf8")).toBe("draft");
    expect(readFileSync(join(target, "modules/web.ts"), "utf8")).toBe(snapshot.sources["modules/web.ts"]);
    expect(JSON.parse(readFileSync(join(target, "chrona.lock"), "utf8"))).toEqual(lock);
    expect((await configHistory(target)).map(item => item.commit)).toEqual([head]);
    expect(await readConfigCommit(target, commit)).toEqual({ snapshot, lock });
    expect(readFileSync(join(targetData, kernel, "chrona"), "utf8")).toBe(binary);
    if (process.platform !== "win32") expect(statSync(join(targetData, kernel, "chrona")).mode & 0o777).toBe(mode);
    expect(readFileSync(join(targetData, kernel, bundledGit, "git-upload-pack"), "utf8")).toBe(binary);
    expect(readFileSync(join(targetData, kernel, sample), "utf8")).toBe("template");
    expect(readFileSync(join(targetData, kernel, cache), "utf8")).toBe(binary);
    expect(readFileSync(join(targetData, "platform/artifacts/sha256", sha("{}"), "bytes"), "utf8")).toBe("{}");
    git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--quiet", "-m", "invalid history");
    expect(() => backupSqliteDatabase("file:" + source, archive + ".unsafe", data, undefined, options)).toThrow("local credential files");
    rmSync(join(material, "bytes"));
    expect(() => backupSqliteDatabase("file:" + source, archive + ".bad-app", data, undefined, options)).toThrow("ENOENT");
    writeFileSync(join(data, kernel, "chrona"), "damaged");
    expect(() => backupSqliteDatabase("file:" + source, archive + ".bad", data, undefined, options)).toThrow("Damaged retained kernel");
    writeFileSync(join(object, "bytes"), "damaged");
    expect(() => backupSqliteDatabase("file:" + source, archive + ".bad-config", data, undefined, options)).toThrow("digest mismatch");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
