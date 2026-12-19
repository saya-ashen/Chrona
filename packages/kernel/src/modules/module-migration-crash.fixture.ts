import { spyOn } from "bun:test";
import * as filesystem from "node:fs";
import * as asyncFilesystem from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lifecycleOperationSchema, moduleManifestSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { createStewardService } from "../runtime/service";
import type { StewardPorts } from "../ports";
import { callSync, kernelOrigin } from "./module-calls";
import { migrationDirectory } from "./module-data";

const initialTime = "2026-11-05T12:00:00.000Z";
const databaseUrl = (dataDir: string) => `file:${join(dataDir, "test.db")}`;
const connect = (dataDir: string) => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl(dataDir) }) });
export const migrationCrashExit = 73;
export type MigrationCrashStage = "script partial" | "prepared" | "live moved" | "new live" | "committed";

function migrationScript(to: 2 | 3, interruption?: "script partial") {
  const from = to - 1, before = from === 1 ? "original" : "migrated", after = to === 2 ? "migrated" : "migrated again";
  return `
import { appendFile, readFile, writeFile } from "node:fs/promises";
const { migrate } = JSON.parse(process.argv[2]);
const path = "state";
if (await readFile(path, "utf8") !== "${before}" || migrate.from !== ${from} || migrate.to !== ${to}) throw new Error("unexpected migration input");
${interruption ? `await writeFile(path, "partial");\nprocess.exit(${migrationCrashExit});` : `await writeFile(path, "${after}");\nawait appendFile("migration-effects", "${from}→${to}\\n");`}
`;
}

function migrationSandbox(journal: string, interruption?: "script partial"): NonNullable<StewardPorts["sandbox"]> {
  return { available: true, isolated: false, async runModule(input) {
    await appendFile(journal, `${input.entry}\n`);
    const child = Bun.spawn([process.execPath, "--no-install", join(input.codeDir, input.entry), JSON.stringify(input.input)], {
      cwd: input.dataDir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, output, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    // End the approval worker before it can compensate the interrupted script.
    if (interruption && exitCode === migrationCrashExit && !stderr) process.exit(migrationCrashExit);
    return { status: exitCode === 0 ? "succeeded" : "failed", output, error: stderr || null, exitCode };
  } };
}

function migrationPaths(dataDir: string, moduleId: string) {
  const platform = join(dataDir, "platform");
  return {
    platform, live: join(platform, "data", moduleId), next: (startedAt: Date) => join(migrationDirectory(platform, moduleId, startedAt), "data"),
    old: (startedAt: Date) => join(migrationDirectory(platform, moduleId, startedAt), "old"), snapshots: join(platform, "snapshots", moduleId),
  };
}

export async function migrationFixture(onClose: (close: () => Promise<void>) => void, interruption?: "script partial") {
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-migration-lifecycle-"));
  const now = new Date(initialTime), journal = join(dataDir, "migration-processes");
  let db: PrismaClient | undefined;
  onClose(async () => { try { await db?.$disconnect(); } finally { await rm(dataDir, { recursive: true, force: true }); } });
  ensureSqliteDatabase({ databaseUrl: databaseUrl(dataDir), migrationsDir: resolve(import.meta.dirname, "../../../db/prisma/migrations") });
  const ports: StewardPorts = {
    db: db = connect(dataDir), dataDir, publicUrl: null, now: () => now,
    sandbox: migrationSandbox(journal),
  };
  const { id: workspaceId } = await db.workspace.create({ data: { name: "application data migration" } });
  const { id: moduleId, name } = await db.module.create({ data: { workspaceId, name: "sample", dataSchema: 1 } });
  const paths = migrationPaths(dataDir, moduleId);
  const v1 = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", data: { schema: 1 },
    tools: [{ name: "observe", description: "Observe data", parameters: { type: "object", properties: {} }, output: { type: "object", properties: {} } }] });
  const originalHash = await storeTestModuleMaterial(paths.platform, v1);
  await db.moduleVersion.create({ data: { moduleId, hash: originalHash, manifest: v1, source: "user", status: "approved", intent: {}, report: {} } });
  const addUpgrade = async (schema: 2 | 3) => {
    const manifest = moduleManifestSchema.parse({ ...v1, data: { schema, migrate: "index.ts" } });
    const hash = await storeTestModuleMaterial(paths.platform, manifest, "migration", migrationScript(schema, schema === 2 ? interruption : undefined));
    await ports.db.moduleVersion.create({ data: { moduleId, hash, manifest, source: "user", status: "pending_review", intent: {}, report: {} } });
    return hash;
  };
  const upgradeHash = await addUpgrade(2);
  await db.module.update({ where: { id: moduleId }, data: { activeHash: originalHash } });
  await mkdir(join(paths.live, "nested"), { recursive: true });
  await writeFile(join(paths.live, "state"), "original");
  const originalBytes = Buffer.from([0, 0xff, 0x80, 42]);
  await writeFile(join(paths.live, "nested", "bytes"), originalBytes);
  await writeFile(journal, "");

  const api = () => createStewardService(ports).forWorkspace(workspaceId);
  const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
  const request = { moduleId, hash: originalHash, reason: "restore original data" };
  const key = "restore-once";
  const submitRollback = async () => {
    const { output } = await callSync(ports, owner, "modules.rollback", request, { key });
    return lifecycleOperationSchema.parse(output);
  };
  const readOperation = async (operationId?: string) => {
    const selector = operationId ? { operationId } : { action: "rollback", moduleId, key };
    const { output } = await callSync(ports, owner, "modules.operation", selector);
    return lifecycleOperationSchema.parse(output);
  };
  const requestUpgrade = (hash = upgradeHash) => api().approvals.create({ moduleId, action: "activate_module", title: "upgrade", detail: "", preview: "",
    payload: { kind: "activate_module", moduleId, hash } });
  const approve = (id: string) => api().approvals.resolve(id, { decision: "approve" });
  return {
    ...paths, ports, api, now, dataDir, workspaceId, moduleId, originalHash, upgradeHash, originalBytes, addUpgrade, requestUpgrade, approve,
    submitRollback, readOperation, processRuns: () => readFile(journal, "utf8"),
    async reopen() { await ports.db.$disconnect(); ports.db = db = connect(dataDir); },
  };
}

// Abrupt process exit preserves the interrupted filesystem state for the next service instance.
if (import.meta.main) {
  const [dataDir, workspaceId, moduleId, approvalId, now, stage] = process.argv.slice(2) as [string, string, string, string, string, MigrationCrashStage];
  const paths = migrationPaths(dataDir, moduleId);
  const rename = filesystem.renameSync, remove = asyncFilesystem.rm;
  const startedAt = new Date(now);
  let swapped = false;
  spyOn(filesystem, "renameSync").mockImplementation((from, to) => {
    if (from === paths.live && to === paths.old(startedAt) && stage === "prepared") process.exit(migrationCrashExit);
    rename(from, to);
    if (from === paths.live && to === paths.old(startedAt) && stage === "live moved") process.exit(migrationCrashExit);
    if (from === paths.next(startedAt) && to === paths.live) {
      swapped = true;
      if (stage === "new live") process.exit(migrationCrashExit);
    }
  });
  spyOn(asyncFilesystem, "rm").mockImplementation(async (path, options) => {
    if (swapped && path === migrationDirectory(paths.platform, moduleId, startedAt) && stage === "committed") process.exit(migrationCrashExit);
    return remove(path, options);
  });
  const db = connect(dataDir);
  try {
    const sandbox = stage === "script partial" ? migrationSandbox(join(dataDir, "migration-processes"), stage) : undefined;
    const service = createStewardService({ db, dataDir, publicUrl: null, now: () => new Date(now), sandbox });
    await service.forWorkspace(workspaceId).approvals.resolve(approvalId, { decision: "approve" });
    throw new Error(`Approval finished without reaching the ${stage} crash boundary`);
  } finally { await db.$disconnect(); }
}
