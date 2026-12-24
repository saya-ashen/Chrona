import { Database } from "bun:sqlite";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { fingerprint, liteGitLink, type verifyGenerations } from "./backup-generations";
import { secureGeneratedPrivateFile } from "./sqlite-url";

const checks = {
  Module: "status = 'active'", Timer: "status IN ('active','running','cancelling')", Run: "status IN ('queued','running')",
  ModuleInvocation: "status IN ('queued','running','waiting') OR (reply = 1 AND repliedAt IS NULL)", Approval: "status IN ('open','approved')",
  CandidateAdmission: "NOT EXISTS (SELECT 1 FROM CandidateReceipt WHERE admissionId=CandidateAdmission.id)",
  ModuleCallback: "1", RunInteraction: "status='pending'", AgentCommand: "settled=0",
  AgentContext: "toolAllowances IS NOT NULL", KernelFact: "consumedAt IS NULL",
};
function affected(db: Database) {
  const rows = Object.entries(checks).filter(([table]) => db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  return Object.fromEntries(rows.map(([table, where]) => [table, db.query<{ n: number }, []>(`SELECT count(*) AS n FROM "${table}" WHERE ${where}`).get()!.n]));
}
function inventory(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const has = (table: string) => db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    const modules = has("Module") && has("ModuleVersion") ? db.query(`SELECT m.id, m.name, m.workspaceId, m.activeHash, m.dataSchema, m.status,
      json_extract(v.manifest, '$.storage') AS storage FROM Module m LEFT JOIN ModuleVersion v ON v.moduleId=m.id AND v.hash=m.activeHash
      ORDER BY m.workspaceId, m.name`).all() : [];
    const configurations = has("Generation") ? db.query(`SELECT workspaceId, id, revision, digest FROM Generation ORDER BY createdAt, id`).all() : [];
    return { modules, configurations, affected: affected(db) };
  } finally { db.close(); }
}
function quarantineCapabilities(db: Database, pending: Record<string, number>, at: string) {
  if (pending.RunInteraction) db.run("UPDATE RunInteraction SET status='interrupted', settledAt=? WHERE status='pending'", [at]);
  if (pending.ModuleCallback) db.run("DELETE FROM ModuleCallback");
  if (pending.CandidateAdmission) db.run("DELETE FROM CandidateAdmission WHERE " + checks.CandidateAdmission);
}
/** Operate only on the private stage. Never consume an old approval or resume an old delivery. */
export function quarantineRestoredWork(path: string) {
  const db = new Database(path, { readwrite: true });
  try {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL");
    db.transaction(() => {
      const pending = affected(db), at = new Date().toISOString();
      if ("Module" in pending && db.query("SELECT 1 FROM Module WHERE status='migrating'").get()) throw new Error("Restore needs a settled data migration");
      if (pending.Module) db.run("UPDATE Module SET status='paused', runtimeHold='restore' WHERE status='active'");
      if (pending.Timer) db.run(`UPDATE Timer SET status=CASE WHEN status='active' THEN 'cancelled' ELSE 'unknown' END,
        nextAt=NULL WHERE status IN ('active','running','cancelling')`);
      if (pending.Run) db.run(`UPDATE Run SET stopStatus=CASE WHEN status='queued' THEN 'confirmed' ELSE 'unknown' END,
        status='cancelled', endedAt=?, leaseUntil=NULL, error='Stopped at backup restore' WHERE status IN ('queued','running')`, [at]);
      if (pending.ModuleInvocation) {
        db.run(`UPDATE ModuleInvocation SET status='unknown', error='Reconcile after backup restore', finishedAt=?,
          leaseToken=NULL, leaseUntil=NULL, nextAttemptAt=NULL WHERE status IN ('queued','running','waiting')`, [at]);
        db.run("UPDATE ModuleInvocation SET reply=0 WHERE reply=1 AND repliedAt IS NULL");
      }
      quarantineCapabilities(db, pending, at);
      if (pending.AgentContext) db.run("UPDATE AgentContext SET toolAllowances=NULL WHERE toolAllowances IS NOT NULL");
      if (pending.KernelFact) db.run("UPDATE KernelFact SET consumedBy='restore-quarantine', consumedAt=? WHERE consumedAt IS NULL", [at]);
      if (pending.Approval) {
        db.run(`INSERT INTO Audit (id, workspaceId, actorKey, kind, subjectId, details, createdAt)
          SELECT lower(hex(randomblob(16))), workspaceId, 'chrona', 'restored_approval', id, json_object('status',status,'resolvedAt',resolvedAt), ?
          FROM Approval WHERE status IN ('open','approved')`, [at]);
        db.run("UPDATE Approval SET status='expired', resolvedAt=COALESCE(resolvedAt, ?) WHERE status IN ('open','approved')", [at]);
      }
    })();
  } finally { db.close(); }
}
export function writeBackupManifest(path: string, omitted: string[], retained: ReturnType<typeof verifyGenerations>, config?: { head?: string }) {
  const manifest = { schema: 1, createdAt: new Date().toISOString(), platform: process.platform + "-" + process.arch, boundary: "stopped",
    roots: ["platform", "sessions", "kernels", ...(config ? ["config"] : [])], retained, config,
    excluded: ["secrets", ".env"], omitted, database: fingerprint(path), archive: fingerprint(path + ".tar"), ...inventory(path) };
  const target = path + ".manifest.json";
  writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  secureGeneratedPrivateFile(target);
}
function omissions(paths: string[]) {
  const rebuild: string[] = [], missing: string[] = [];
  for (const path of paths) {
    const generated = (/^kernels\/[a-f0-9]{64}\//.test(path) && path.endsWith("/" + liteGitLink)) ||
      /^platform\/(?:gcroots\/|store\/[^/]+\/(?:node_modules|\.venv|\.chrona)(?:\/|$))/.test(path) ||
      /^sessions\/[^/]+\/(?:node_modules|\.venv|\.chrome-[^/]+)(?:\/|$)/.test(path);
    (generated ? rebuild : missing).push(path);
  }
  return { rebuild, missing };
}
export function inspectBackup(path: string) {
  const target = path + ".manifest.json", info = lstatSync(target, { throwIfNoEntry: false });
  if (!info) throw new Error("Missing backup manifest.");
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Invalid backup manifest");
  const record = JSON.parse(readFileSync(target, "utf8"));
  if (record.schema !== 1 || !Array.isArray(record.omitted) || record.database?.sha256 !== fingerprint(path).sha256 ||
    record.archive?.sha256 !== fingerprint(path + ".tar").sha256) throw new Error("Backup manifest or digest mismatch");
  return { ...record, ...omissions(record.omitted), ...inventory(path), targetPlatform: process.platform + "-" + process.arch };
}
