import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { approveCandidate, openActivation } from "./setup";
import { serviceLockError } from "./start-server";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { acquireSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { createSqliteAdapter } from "@chrona/db";
import { createSecrets, createStewardService, moduleSupervisor, refreshInstallationReceipts, type StewardPorts } from "@chrona/kernel";
import { getChronaDataDir } from "./start-server";
import { ensurePortableGit } from "./portable-git";
import { createModuleRuntimePorts } from "@chrona/host";
import { moduleInstallRequestSchema, moduleVersionHashSchema, type ModuleInstallRequest, type ModuleInstallResult } from "@chrona/contracts/steward";

export type AdminCommand = "diagnostics" | "modules" | "catalog" | "install" | "rollback" | "disable" | "enable" | "remove" | "approvals" | "approve" | "reject";
type AdminApi = ReturnType<ReturnType<typeof createStewardService>["forWorkspace"]>;
async function changeModule(db: PrismaClient, api: AdminApi, command: AdminCommand, args: string[]) {
  const workspaceId = "ws_default";
  if (!args[0]) throw new Error("Module name or id is required");
  const module = await db.module.findFirst({ where: { workspaceId, OR: [{ id: args[0] }, { name: args[0] }] } });
  if (!module) throw new Error("Module not found");
  if (command === "disable") return api.modules.disable(module.id, "cli");
  if (command === "enable") return api.modules.lifecycle("enable", module.id, { reason: "cli" }, true);
  if (command === "remove") return api.modules.lifecycle("remove", module.id, { reason: "Removal requested through stopped-service CLI administration" }, true);
  const parsedHash = moduleVersionHashSchema.safeParse(args[1]);
  if (!parsedHash.success) throw new Error("An approved external module version hash is required");
  const hash = parsedHash.data;
  const rollback = await api.modules.rollback(module.id, hash);
  // Local administration is a trusted approval source, including data-restore confirmations.
  const result = rollback.status === "pending_approval" ? (await api.approvals.resolve(rollback.approvalId, { decision: "approve", scope: "once" }, "cli")).approval : rollback;
  await db.audit.create({ data: { workspaceId, actorKey: "user", kind: "admin_rollback", subjectId: module.id, details: { source: "cli", hash } } });
  return result;
}
const pendingInstall = new Set(["pending", "building", "pending_approval"]);
async function isCurrentInstall(db: PrismaClient, previous: { mode: string; status: string; hash: string | null; moduleId: string | null },
  selection: ModuleInstallRequest, releaseHash: string) {
  if (previous.mode !== selection.mode || previous.status !== "installed" || previous.hash !== releaseHash || !previous.moduleId) return false;
  const module = await db.module.findUnique({ where: { id: previous.moduleId }, select: { activeHash: true } });
  return module?.activeHash === releaseHash;
}
async function automaticInstallSelection(api: AdminApi, db: PrismaClient, selection: ModuleInstallRequest): Promise<ModuleInstallRequest> {
  const head = await db.moduleInstallationHead.findUnique({ where: { workspaceId_package: { workspaceId: "ws_default", package: selection.package } },
    include: { installation: true } });
  const previous = head?.installation;
  if (previous?.mode === selection.mode && pendingInstall.has(previous.status)) return { ...selection, requestKey: previous.requestKey };
  const candidate = (await api.modules.catalog()).find(entry => entry.name === selection.package);
  if (!candidate?.releaseHash) throw new Error(`No fixed release material for ${selection.package}`);
  if (previous && await isCurrentInstall(db, previous, selection, candidate.releaseHash)) {
    return { ...selection, requestKey: previous.requestKey };
  }
  const attempt = createHash("sha256").update(`${candidate.releaseHash}:${previous?.id ?? "first"}`).digest("hex");
  return { ...selection, expectedReleaseHash: candidate.releaseHash, requestKey: `admin:${selection.mode}:${attempt}` };
}
async function confirmInstall(api: AdminApi, selection: ModuleInstallRequest, receipt: ModuleInstallResult) {
  if (receipt.status !== "pending_approval" || !process.stdin.isTTY || !process.stdout.isTTY) return receipt;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const approved = await approveCandidate(api, receipt, async candidate => {
      console.log(`${candidate.name} ${candidate.hash}\n${candidate.detail}`);
      return (await terminal.question("Approve activation? [y/N] ")).trim().toLowerCase() === "y";
    });
    return approved ? api.modules.install(selection) : receipt;
  } finally { terminal.close(); }
}
async function installApplication(api: AdminApi, db: PrismaClient, args: string[]) {
  if (args.length > 3) throw new Error("Invalid install arguments");
  const [name, mode, explicitKey] = args as [string | undefined, string | undefined, string | undefined];
  const selection = moduleInstallRequestSchema.parse({ package: name, mode, requestKey: explicitKey ?? "automatic" });
  if (explicitKey !== undefined) return api.modules.install(selection);
  const request = await automaticInstallSelection(api, db, selection);
  let receipt = await api.modules.install(request);
  if (receipt.status === "building" || receipt.status === "pending_approval" && !await openActivation(api, receipt)) {
    await api.modules.buildPending();
    receipt = await api.modules.install(request);
  }
  return confirmInstall(api, request, receipt);
}
function adminLocation(options: { dataDir?: string; databaseUrl?: string }) {
  const dataDir = options.dataDir ?? getChronaDataDir();
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? `file:${join(dataDir, "chrona.db")}`;
  return { dataDir, databaseUrl };
}
const readOnlyAdmin = (command: AdminCommand) => ["modules", "approvals", "diagnostics", "catalog"].includes(command);
async function adminPorts(db: PrismaClient, dataDir: string, command: AdminCommand): Promise<StewardPorts> {
  if (!["install", "catalog", "approve", "rollback"].includes(command)) return { db, dataDir, now: () => new Date(), publicUrl: null };
  await ensurePortableGit(dataDir);
  return createModuleRuntimePorts(db, { dataDir });
}
/** Local filesystem ownership, never API_KEY or Provider credentials, authorizes administration. */
export async function runAdmin(command: AdminCommand, args: string[] = [], options: { dataDir?: string; databaseUrl?: string } = {}) {
  const { dataDir, databaseUrl } = adminLocation(options);
  const path = sqlitePathFromFileUrl(databaseUrl);
  if (!path || !existsSync(path)) throw new Error("Chrona database not found. Start Chrona once before using chrona admin.");
  const readOnly = readOnlyAdmin(command);
  let lock: ReturnType<typeof acquireSqliteRuntimeLock> | undefined;
  if (!readOnly) {
    try { lock = acquireSqliteRuntimeLock(databaseUrl); }
    catch (error) { throw serviceLockError(error, `chrona admin ${command}`); }
  }
  const db = new PrismaClient({ adapter: createSqliteAdapter(databaseUrl) });
  let ports: StewardPorts = { db, dataDir, now: () => new Date(), publicUrl: null };
  try {
    ports = await adminPorts(db, dataDir, command);
    // Offline administration updates active versions without starting long-running modules.
    await moduleSupervisor(ports).stop();
    const workspaceId = "ws_default";
    const api = createStewardService(ports).forWorkspace(workspaceId);
    const handlers: Partial<Record<AdminCommand, () => Promise<unknown>>> = {
      modules: () => api.modules.list(),
      diagnostics: () => api.modules.diagnostics(args[0]),
      catalog: () => api.modules.catalog(),
      install: () => installApplication(api, db, args),
      approvals: () => api.approvals.list("open"),
      approve: async () => { const resolved = (await api.approvals.resolve(args[0]!, { decision: "approve", scope: "once" }, "cli")).approval; await refreshInstallationReceipts(ports, workspaceId); return resolved; },
      reject: async () => { const resolved = (await api.approvals.resolve(args[0]!, { decision: "deny", scope: "once" }, "cli")).approval; await refreshInstallationReceipts(ports, workspaceId); return resolved; },
    };
    const handler = Object.hasOwn(handlers, command) ? handlers[command] : undefined;
    const result = handler ? await handler() : await changeModule(db, api, command, args);
    console.log(JSON.stringify(result, null, 2));
    if (!readOnly) console.log("Restart Chrona after changes to start modules with their selected versions.");
    return result;
  } finally {
    await moduleSupervisor(ports).stop();
    await db.$disconnect();
    lock?.release();
  }
}

/** Module credentials (v2-16), written to `<dataDir>/secrets` with the same rules as the page; the value is never printed. */
export async function setSecret(name: string, input: string, options: { dataDir?: string } = {}) {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) throw new Error("Invalid credential name");
  let value: unknown;
  try { value = JSON.parse(input); } catch { throw new Error("stdin must be a JSON object of string fields"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length || !Object.values(value).every(field => typeof field === "string" && field.length > 0)) {
    throw new Error("stdin must be a JSON object of non-empty string fields");
  }
  await createSecrets(adminLocation(options).dataDir).write(name, value as Record<string, string>);
  console.log(`Saved credential ${name} (${Object.keys(value).join(", ")}).`);
}
export async function removeSecret(name: string, options: { dataDir?: string } = {}) {
  if (!/^[a-z][a-z0-9_]{1,40}$/.test(name)) throw new Error("Invalid credential name");
  await createSecrets(adminLocation(options).dataDir).remove(name);
  console.log(`Removed credential ${name}.`);
}
