#!/usr/bin/env bun

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { dependencyIssues, dependencyMessage, manifestFields } from "@chrona/contracts/steward";

import { backupSqliteDatabase, restoreSqliteDatabase } from "../packages/db/src/sqlite-backup";
import { inspectSqliteRuntimeLock } from "../packages/db/src/sqlite-runtime-lock";
import { checksumSql } from "../packages/db/src/sqlite-migrations";
import { sqlitePathFromFileUrl } from "../packages/db/src/sqlite-url";
import { verifyReleaseIdentity } from "./build/release-identity";
import { buildTargets, type BuildTargetName } from "./build/manifest";
import { smokeRelease } from "./build/release-smoke";
import { findResourceDir } from "../apps/cli/src/start-server";
import { moduleRequestDigest } from "../packages/kernel/src/modules/module-request-digest";

const TERMINAL_RUNS = ["finished", "failed", "cancelled", "timed_out", "provider_unavailable"];
const TERMINAL_INVOCATIONS = ["succeeded", "failed"];
const TERMINAL_CALLS = ["executed", "failed", "rejected"];
const REQUIRED_STATE_TABLES = ["_chrona_migrations", "Module", "Run", "ModuleInvocation", "ModuleCall", "AgentCommand", "AgentProvider", "AgentRunProvider"];

export type DeploymentCheck = { key: string; status: "ok" | "warning" | "error"; message: string; details?: unknown };
export type DeploymentReport = {
  schema: 1;
  operation: "preflight";
  releaseDir: string;
  dataDir: string;
  databasePath: string;
  process: { pid: number; executable: string; resourceRoot: string };
  service?: { unit: string; controlGroup: string; stopped: boolean };
  requiresStoppedCheck: boolean;
  activeModules: { name: string; activeHash: string | null; status: string }[];
  checks: DeploymentCheck[];
  passed: boolean;
};

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function required(args: string[], name: string): string {
  const value = option(args, name);
  if (!value || value.startsWith("--")) throw new Error(`Missing ${name}`);
  return value;
}

function absolute(value: string, label: string): string {
  if (!isAbsolute(value)) throw new Error(`${label} must be an absolute path`);
  return resolve(value);
}

function tables(db: Database): Set<string> {
  return new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
}

export type DataStateSummary = {
  unknownStops: number;
  unsettledRuns: number;
  unsettledInvocations: number;
  historicalAbortReceipts: number;
  historicalReleaseReceipts: number;
  historicalUnknownInvocations: { id: string; target: string; tool: string; evidence: string }[];
  unsettledCalls: number;
  unsettledCommands: number;
  pendingCallbacks: number;
};

function stoppedRunReleaseReceipts(db: Database) {
  const receipts = db.query<{ id: string; requestDigest: string }, []>(`SELECT i.id, i.requestDigest FROM "ModuleInvocation" i
    WHERE i.status = 'unknown' AND i.caller = 'kernel' AND i.mode = 'sync' AND i.targetBound = 1 AND i.runId IS NULL
      AND i.finishedAt IS NOT NULL AND i.leaseToken IS NULL AND i.leaseUntil IS NULL AND i.reply = 0 AND i.nextAttemptAt IS NULL AND i.requestDigest IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "AgentProvider" p WHERE p.workspaceId = i.workspaceId AND p.moduleId = i.targetModuleId
        AND json_extract(p.declaration, '$.endpoints.abort') = i.tool)`).all();
  const stopped = db.query<{ runId: string }, [string]>(`SELECT r.id AS runId FROM "ModuleInvocation" i
    JOIN "AgentRunProvider" p ON p.moduleId = i.targetModuleId AND p.hash = i.targetHash
    JOIN "Run" r ON r.id = p.runId AND r.workspaceId = i.workspaceId
    WHERE i.id = ? AND json_extract(p.declaration, '$.endpoints.release') = i.tool
      AND r.stopStatus = 'confirmed' AND r.endedAt IS NOT NULL
      AND r.status IN (${TERMINAL_RUNS.map(value => `'${value}'`).join(',')})`);
  return receipts.filter(receipt => stopped.all(receipt.id).some(({ runId }) =>
    moduleRequestDigest({ args: { operationId: runId }, mode: "sync" }) === receipt.requestDigest)).length;
}

type StopCheck = "online" | "stopped";

function historicalUnknownInvocations(db: Database, bootTimeSeconds: number | null, stopCheck: StopCheck | null) {
  return db.query<DataStateSummary["historicalUnknownInvocations"][number], [number | null, StopCheck | null]>(`SELECT i.id, i.target, i.tool,
    CASE WHEN i.runId IS NOT NULL THEN 'run_stopped'
         WHEN CAST(strftime('%s', i.finishedAt) AS INTEGER) < ?1 THEN 'host_rebooted'
         WHEN ?2 = 'stopped' THEN 'service_stopped' ELSE 'needs_stopped_check' END AS evidence
    FROM "ModuleInvocation" i LEFT JOIN "Run" r ON r.id = i.runId AND r.workspaceId = i.workspaceId
    WHERE i.status = 'unknown' AND i.finishedAt IS NOT NULL AND i.nextAttemptAt IS NULL
      AND i.leaseToken IS NULL AND i.leaseUntil IS NULL AND (i.reply = 0 OR i.repliedAt IS NOT NULL)
      AND ((r.stopStatus = 'confirmed' AND r.endedAt IS NOT NULL
        AND r.status IN (${TERMINAL_RUNS.map(value => `'${value}'`).join(",")}))
        OR (i.runId IS NULL AND i.mode = 'sync' AND i.targetBound = 1 AND i.caller <> 'kernel'
          AND (CAST(strftime('%s', i.finishedAt) AS INTEGER) < ?1 OR ?2 IS NOT NULL)))
    ORDER BY i.id`).all(bootTimeSeconds, stopCheck);
}

export function summarizeDataState(db: Database, bootTimeSeconds: number | null = null, stopCheck: StopCheck | null = null): DataStateSummary {
  const present = tables(db);
  const missing = REQUIRED_STATE_TABLES.filter(table => !present.has(table));
  if (missing.length) throw new Error(`Database is missing required Chrona state table(s): ${missing.join(", ")}`);
  const count = (table: string, where: string) => Number((db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM "${table}" WHERE ${where}`).get()?.count ?? 0));
  const unknownStops = count("Run", `"stopStatus" = 'unknown'`);
  const invocations = db.query<{ unsettled: number; abortReceipts: number }, []>(`SELECT COUNT(*) AS unsettled,
    COUNT(*) FILTER (WHERE i."status" = 'unknown' AND i."caller" = 'kernel' AND i."mode" = 'sync' AND i."targetBound" = 1
      AND i."runId" IS NULL AND i."finishedAt" IS NOT NULL AND i."leaseToken" IS NULL AND i."leaseUntil" IS NULL AND i."reply" = 0 AND i."nextAttemptAt" IS NULL
      AND (EXISTS (SELECT 1 FROM "AgentProvider" p WHERE p."workspaceId" = i."workspaceId"
        AND p."moduleId" = i."targetModuleId" AND json_extract(p."declaration", '$.endpoints.abort') = i."tool")
        OR EXISTS (SELECT 1 FROM AgentRunProvider p JOIN Run r ON r.id = p.runId
          WHERE r.workspaceId = i.workspaceId AND p.moduleId = i.targetModuleId AND p.hash = i.targetHash
            AND r.stopStatus = 'confirmed' AND r.endedAt IS NOT NULL AND json_extract(p.declaration, '$.endpoints.abort') = i.tool))) AS abortReceipts
    FROM "ModuleInvocation" i WHERE i."status" NOT IN (${TERMINAL_INVOCATIONS.map(value => `'${value}'`).join(",")})`).get()!;
  const historicalReleaseReceipts = stoppedRunReleaseReceipts(db);
  const historical = historicalUnknownInvocations(db, bootTimeSeconds, stopCheck);
  return {
    unknownStops,
    unsettledRuns: count("Run", `"status" NOT IN (${TERMINAL_RUNS.map(value => `'${value}'`).join(",")})`),
    unsettledInvocations: invocations.unsettled - invocations.abortReceipts - historicalReleaseReceipts - historical.length,
    historicalReleaseReceipts,
    historicalUnknownInvocations: historical,
    historicalAbortReceipts: invocations.abortReceipts,
    unsettledCalls: count("ModuleCall", `"status" NOT IN (${TERMINAL_CALLS.map(value => `'${value}'`).join(",")})
      OR ("status" = 'failed' AND "error" IN ('unknown', 'internal'))`),
    unsettledCommands: count("AgentCommand", `"settled" = 0`),
    pendingCallbacks: count("ModuleInvocation", `"reply" = 1 AND "repliedAt" IS NULL`),
  };
}

function processObservation(pid: number): DeploymentReport["process"] {
  if (process.platform !== "linux") throw new Error("Deployment preflight requires Linux /proc process evidence");
  const processRoot = `/proc/${pid}`;
  if (!existsSync(processRoot)) throw new Error(`Process ${pid} does not exist`);
  const executable = readlinkSync(`${processRoot}/exe`);
  const cwd = readlinkSync(`${processRoot}/cwd`);
  const environment = readFileSync(`${processRoot}/environ`).toString().split("\0").filter(Boolean);
  const envValue = (key: string) => environment.find(value => value.startsWith(`${key}=`))?.slice(key.length + 1);
  const command = readFileSync(`${processRoot}/cmdline`).toString().split("\0").filter(Boolean);
  const sourceEntry = command.map(value => resolve(cwd, value)).find(value => value.endsWith("/apps/cli/src/bun-entry.ts"));
  const packageDir = envValue("CHRONA_PACKAGE_DIR") ?? (sourceEntry ? resolve(dirname(sourceEntry), "../../..") : undefined);
  const resourceRoot = resolve(cwd, findResourceDir({
    cwd, executable, argv0: command[0] ?? executable, resourceDir: envValue("CHRONA_RESOURCE_DIR"), packageDir,
  }));
  return { pid, executable, resourceRoot };
}

function candidateMigrations(releaseDir: string): { name: string; checksum: string }[] {
  const directory = join(releaseDir, "resources/prisma/migrations");
  if (!existsSync(directory)) throw new Error(`Release migrations missing: ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => ({
    name: entry.name,
    checksum: checksumSql(readFileSync(join(directory, entry.name, "migration.sql"), "utf8")),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

function installedRequirements(row: { name: string; manifest: string }) {
  const manifest = JSON.parse(row.manifest);
  if (manifest.manifestVersion !== 1) throw new Error(`Unsupported installed manifest for ${row.name}`);
  return manifestFields.requires.parse(manifest.requires);
}

export function assertKernelCompatibility(db: Database, release: string) {
  const rows = db.query<{ name: string; manifest: string }, []>(
    "SELECT m.name, v.manifest FROM Module m JOIN ModuleVersion v ON v.moduleId=m.id AND v.hash=m.activeHash WHERE m.status='active'"
  ).all();
  if (!rows.length) return;
  const path = join(release, "resources/kernel-contracts.json");
  const candidate = existsSync(path) && JSON.parse(readFileSync(path, "utf8"));
  if (candidate?.manifestVersion !== 1 || !candidate.provides) throw new Error("Candidate lacks Manifest 1 contract metadata");
  for (const row of rows) {
    const requires = installedRequirements(row);
    const issue = dependencyIssues([{ name: row.name, requires }], candidate.provides).find(i => i.contract.startsWith("kernel."));
    if (issue) throw new Error(dependencyMessage(issue));
  }
}

export function migrationCheck(db: Database, releaseDir: string, reversible = false): DeploymentCheck {
  const present = tables(db);
  if (!present.has("_chrona_migrations")) return { key: "migrationCompatibility", status: "error", message: "Database has no tracked Chrona migration baseline; deployment refuses an untracked database." };
  const applied = db.query<{ name: string; checksum: string }, []>('SELECT name, checksum FROM "_chrona_migrations" ORDER BY name').all();
  const candidate = candidateMigrations(releaseDir);
  for (const [index, prior] of applied.entries()) {
    const expected = candidate.at(index);
    if (expected === undefined || expected.name !== prior.name || expected.checksum !== prior.checksum) {
      return { key: "migrationCompatibility", status: "error", message: `Applied migration ${prior.name} is incompatible with the candidate; one-off storage conversion is not automatic.` };
    }
  }
  if (reversible && candidate.length !== applied.length) return { key: "migrationCompatibility", status: "error", message: "Joint update requires reversible storage" };
  return { key: "migrationCompatibility", status: "ok", message: `${candidate.length - applied.length} candidate migration(s) remain; no conversion or replay is performed.` };
}

function serviceState(unit: string) {
  if (!/^[\w.@-]+\.service$/.test(unit) || unit.startsWith("-")) throw new Error("Expected a systemd service unit name");
  const result = Bun.spawnSync(["systemctl", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID",
    "-p", "ControlGroup", "-p", "KillMode"]);
  if (result.exitCode !== 0) throw new Error(`Unable to inspect systemd unit ${unit}`);
  const properties = Object.fromEntries(result.stdout.toString().trim().split("\n").map(line => line.split("=", 2)));
  if (properties.LoadState !== "loaded" || properties.KillMode !== "control-group") throw new Error(`Expected a loaded unit with KillMode=control-group: ${unit}`);
  return properties;
}

function checkStoppedGroup(unit: string, controlGroup: string, state: Record<string, string>) {
  if (state.ActiveState !== "inactive" || state.MainPID !== "0" || (state.ControlGroup && state.ControlGroup !== controlGroup)) {
    throw new Error(`${unit} has not stopped`);
  }
  const cgroupRoot = "/sys/fs/cgroup";
  const groupPath = join(cgroupRoot, controlGroup);
  if (!existsSync(join(cgroupRoot, "cgroup.controllers"))) throw new Error("Expected a cgroup v2 mount");
  if (existsSync(groupPath) && !/^populated 0$/m.test(readFileSync(join(groupPath, "cgroup.events"), "utf8"))) {
    throw new Error(`${unit} control group still has processes`);
  }
}

function checkActiveGroup(unit: string, controlGroup: string, pid: number, state: Record<string, string>) {
  const current = /^0::(\/.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
  if (state.ActiveState !== "active" || Number(state.MainPID) !== pid || (current !== controlGroup && !current?.startsWith(`${controlGroup}/`))) {
    throw new Error(`PID ${pid} is not the active main process of ${unit}`);
  }
}

function checkService(unit: string, pid: number, prior?: Pick<DeploymentReport, "service">): NonNullable<DeploymentReport["service"]> {
  const state = serviceState(unit);
  const controlGroup = (prior ? prior.service?.controlGroup : state.ControlGroup) ?? "";
  if (!/^\/(?:[\w.@\\-]+\/)*[\w.@\\-]+\.service$/.test(controlGroup) || controlGroup.split("/").at(-1) !== unit) {
    throw new Error(`Invalid control group for ${unit}`);
  }
  if (prior) checkStoppedGroup(unit, controlGroup, state);
  else checkActiveGroup(unit, controlGroup, pid, state);
  return { unit, controlGroup, stopped: Boolean(prior) };
}

// eslint-disable-next-line complexity -- this is the single read-only deployment gate aggregating independent evidence.
export async function runPreflight(args: string[]): Promise<DeploymentReport> {
  const releaseDir = absolute(required(args, "--release-dir"), "release directory");
  const dataDir = absolute(required(args, "--data-dir"), "data directory");
  const databaseUrl = required(args, "--database-url");
  const databasePath = sqlitePathFromFileUrl(databaseUrl);
  if (!databasePath || databasePath === ":memory:") throw new Error("--database-url must be a persistent SQLite file URL");
  const resolvedDatabasePath = resolve(databasePath);
  const priorPath = option(args, "--stopped-after");
  const prior: (Omit<DeploymentReport, "schema" | "operation"> & { schema: unknown; operation: unknown }) | undefined = priorPath ? JSON.parse(readFileSync(absolute(priorPath, "online report"), "utf8")) : undefined;
  const unit = option(args, "--service");
  const pid = prior ? prior.process.pid : Number(required(args, "--pid"));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("--pid must be a positive process id");
  const activeResourceRoot = prior ? prior.process.resourceRoot : absolute(required(args, "--active-resource-root"), "active resource root");
  await verifyReleaseIdentity(releaseDir);
  const lock = inspectSqliteRuntimeLock(databaseUrl);
  if (prior) {
    if (prior.schema !== 1 || prior.operation !== "preflight" || prior.passed !== true || !unit || prior.service?.unit !== unit || prior.service.stopped !== false
      || prior.releaseDir !== releaseDir || prior.dataDir !== dataDir || prior.databasePath !== resolvedDatabasePath) {
      throw new Error("Stopped check requires the passing online report for the same unit, release and database");
    }
    if (lock.state !== "missing") throw new Error("Database runtime lock was not released");
  } else if (lock.state !== "live" || lock.pid !== pid) throw new Error(`Database runtime lock is not owned by requested process ${pid}`);
  const service = unit ? checkService(unit, pid, prior) : undefined;
  const process = prior?.process ?? processObservation(pid);
  if (!existsSync(resolvedDatabasePath)) throw new Error(`Chrona database was not found: ${resolvedDatabasePath}`);
  const db = new Database(resolvedDatabasePath, { readonly: true });
  try {
    const checks: DeploymentCheck[] = [];
    checks.push({ key: "releaseIdentity", status: "ok", message: "Candidate release identity and payload bytes match." });
    checks.push({ key: "processResourceRoot", status: process.resourceRoot === activeResourceRoot ? "ok" : "error", message: process.resourceRoot === activeResourceRoot ? `PID ${pid} uses the expected resource root.` : `PID ${pid} uses ${process.resourceRoot}, expected ${activeResourceRoot}.` });
    checks.push({ key: "databaseOwner", status: "ok", message: prior ? "Database runtime lock is released." : `Database ${resolvedDatabasePath} is owned by PID ${pid}.` });
    if (prior) checks.push({ key: "serviceStopped", status: "ok", message: "The service is inactive and its control group is empty." });
    checks.push(migrationCheck(db, releaseDir));
    assertKernelCompatibility(db, releaseDir);
    const bootTime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
    const state = summarizeDataState(db, bootTime ? Number(bootTime) : null, service ? (prior ? "stopped" : "online") : null);
    const requiresStoppedCheck = state.historicalUnknownInvocations.some(row => row.evidence === "needs_stopped_check");
    checks.push({ key: "unknownStops", status: state.unknownStops === 0 ? "ok" : "error", message: state.unknownStops === 0 ? "No unknown Run stop is retained." : `${state.unknownStops} unknown stop/effect record(s) remain; deployment is blocked.` });
    const unsettled = state.unsettledRuns + state.unsettledInvocations + state.unsettledCalls
      + state.unsettledCommands + state.pendingCallbacks;
    checks.push({ key: "unsettledWork", status: unsettled === 0 ? "ok" : "error", message: unsettled === 0 ? "Runs, invocations, calls, commands and callbacks are settled." : `${unsettled} unsettled row(s) remain; deployment is blocked.` , details: state });
    if (state.historicalAbortReceipts > 0) checks.push({ key: "historicalAbortReceipts", status: "warning",
      message: `${state.historicalAbortReceipts} finished Provider abort call(s) have unknown replies. Their receipts are retained. Run stop confirmation is checked separately.` });
    if (state.historicalReleaseReceipts > 0) checks.push({ key: "historicalReleaseReceipts", status: "warning",
      message: `${state.historicalReleaseReceipts} Provider release replies are unknown. Original receipts and confirmed Run stops are retained.` });
    if (state.historicalUnknownInvocations.length) checks.push({ key: "historicalUnknownInvocations", status: "warning",
      message: requiresStoppedCheck ? "Historical unknown outcomes require a stopped-service check before switching. Original receipts are retained." :
        `${state.historicalUnknownInvocations.length} stopped tool invocation(s) have unknown outcomes. Original receipts are retained.`,
      details: state.historicalUnknownInvocations });
    const activeModules = db.query<{ name: string; activeHash: string | null; status: string }, []>('SELECT name, activeHash, status FROM "Module" ORDER BY name').all();
    checks.push({ key: "activeHashes", status: "ok", message: "Active module versions were read from the target database.", details: activeModules.map(module => ({ name: module.name, activeHash: module.activeHash, status: module.status })) });
    const report: DeploymentReport = { schema: 1, operation: "preflight", releaseDir, dataDir, databasePath: resolvedDatabasePath, process, service, requiresStoppedCheck, activeModules, checks, passed: checks.every(check => check.status !== "error") };
    const reportPath = option(args, "--report");
    if (reportPath) {
      const destination = absolute(reportPath, "report path");
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    }
    return report;
  } finally { db.close(); }
}

export async function acceptRelease(args: string[]) {
  const releaseDir = absolute(required(args, "--release-dir"), "release directory");
  const target = required(args, "--target") as BuildTargetName;
  if (!(target in buildTargets)) throw new Error(`Unknown release target: ${target}`);
  const expectedDir = resolve(dirname(releaseDir), buildTargets[target].releaseName);
  if (releaseDir !== expectedDir) throw new Error(`Release directory must be the standard target directory: ${expectedDir}`);
  await smokeRelease(target, { releaseRoot: dirname(releaseDir), runtime: args.includes("--runtime") });
  return { schema: 1, operation: "offline-acceptance", releaseDir, target, runtime: args.includes("--runtime"), passed: true };
}

function usage(): never {
  throw new Error("Usage: bun scripts/deployment-controls.ts <preflight|backup|accept> ...");
}

async function runBackup(args: string[]) {
  const databaseUrl = required(args, "--database-url");
  const dataDir = absolute(required(args, "--data-dir"), "data directory");
  const output = absolute(required(args, "--output"), "backup output");
  const result = backupSqliteDatabase(databaseUrl, output, dataDir);
  const verificationRoot = mkdtempSync(join(dirname(output), ".chrona-backup-check-"));
  try {
    restoreSqliteDatabase(`file:${join(verificationRoot, "chrona.db")}`, output, { dataDir: verificationRoot });
  } finally { rmSync(verificationRoot, { recursive: true, force: true }); }
  return { schema: 1, operation: "backup-and-restore-check", ...result, archive: `${result.backupPath}.tar`, verified: true };
}

async function main() {
  const command = process.argv[2];
  const args = process.argv.slice(3);
  if (command === "preflight") {
    const report = await runPreflight(args);
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } else if (command === "backup") console.log(JSON.stringify(await runBackup(args), null, 2));
  else if (command === "accept") console.log(JSON.stringify(await acceptRelease(args), null, 2));
  else usage();
}

if (import.meta.main) main().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  if (process.argv[2] === "preflight") console.log(JSON.stringify({ schema: 1, operation: "preflight", passed: false, error: message }, null, 2));
  console.error(JSON.stringify({ component: "deployment-controls", event: "command_failed", error: message }));
  process.exitCode = 1;
});
