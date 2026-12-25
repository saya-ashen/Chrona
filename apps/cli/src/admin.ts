import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { approveCandidate, openActivation } from "./setup";
import { serviceLockError } from "./start-server";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { acquireSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { createSqliteAdapter } from "@chrona/db";
import type { SystemLock } from "@chrona/runtime-config/workspace";
import { configRoot, rememberConfig, resolvePlan } from "./config";
import { isDeepStrictEqual } from "node:util";
import { applySettings, configFor, configView, restoreVersion, saveVersion, recoveryTarget,
  currentRelease, storedConfiguration, installedGeneration,
  generationProgress, trackGeneration, trialPages, generationHistory, generationPreview, moduleContext,
  activateGeneration, buildGeneration, migrateApprovedData, buildPending, createSecrets, createStewardService, rejectionSummary,
  moduleSupervisor, refreshInstallationReceipts, type StewardPorts } from "@chrona/kernel";
import { getChronaDataDir } from "./start-server";
import { ensurePortableGit } from "./portable-git";
import { createModuleRuntimePorts } from "@chrona/host";
import { moduleInstallRequestSchema, moduleVersionHashSchema, type ModuleInstallRequest, type ModuleInstallResult } from "@chrona/contracts/steward";


export type AdminCommand = "config-view" | "config-save" | "config-restore" | "active-lock" | "kernel-lock" | "rollback-target" | "submit" | "activate-generation" | "build" | "propose" | "history" | "trial" | "prepare-plan" | "switch" | "generation" | "prepare" | "diagnostics" | "modules" | "catalog" | "install" | "disable" | "enable" |
  "remove" | "approvals" | "approve" | "reject";
type AdminApi = ReturnType<ReturnType<typeof createStewardService>["forWorkspace"]>;
export async function changeModule(db: PrismaClient, api: AdminApi, command: AdminCommand, args: string[]) {
  const workspaceId = "ws_default";
  if (!args[0]) throw new Error("Module name or id is required");
  const module = await db.module.findFirst({ where: { workspaceId, OR: [{ id: args[0] }, { name: args[0] }] } });
  if (!module) throw new Error("Module not found");
  if (command === "disable") return api.modules.disable(module.id, "cli");
  if (command === "enable") return api.modules.lifecycle("enable", module.id, { reason: "cli" }, true);
  if (command === "remove") return api.modules.lifecycle("remove", module.id, { reason: "Removal requested through stopped-service CLI administration", deleteData: args[1] === "--delete-data" }, true);
  const parsedHash = moduleVersionHashSchema.safeParse(args[1]);
  if (!parsedHash.success) throw new Error("An approved external module version hash is required");
  const hash = parsedHash.data;
  return api.modules.prepare(module.id, hash);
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
async function submitPackage(api: AdminApi, context: ReturnType<typeof moduleContext>, directory: string) {
  const path = resolve(directory), dir = basename(path);
  const proposed = await api.modules.propose({ root: dirname(path), dir, intent: { changes: ["Prepare runtime package"], prepare: {} } }, "user");
  const { moduleId, hash } = proposed;
  if (!moduleId || proposed.status === "rejected") throw new Error(rejectionSummary(proposed.report));
  const where = { moduleId_hash: { moduleId, hash } };
  const { db, workspaceId } = context;
  const version = await db.moduleVersion.findUniqueOrThrow({ where });
  if (version.status === "approved") return { moduleId, hash, status: version.status };
  if (!(version.intent as Record<string, unknown>).prepare) throw new Error("Package is already pending activation");
  await buildPending(context, undefined, undefined, version.id);
  const built = await db.moduleVersion.findUniqueOrThrow({ where });
  if (built.status === "rejected") throw new Error(rejectionSummary(built.report));
  const approval = await db.approval.findFirstOrThrow({ where: { workspaceId, moduleId, action: "activate_module", status: "open",
    payload: { path: "$.hash", equals: hash } } });
  return { moduleId, hash, status: built.status, approvalId: approval.id };
}
function adminLocation(options: { dataDir?: string; databaseUrl?: string }) {
  const dataDir = options.dataDir ?? getChronaDataDir();
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? `file:${join(dataDir, "chrona.db")}`;
  return { dataDir, databaseUrl };
}
const readOnlyAdmin = (command: AdminCommand) => ["config-view", "config-save", "active-lock", "kernel-lock", "rollback-target", "modules", "approvals", "diagnostics", "catalog", "generation", "history", "propose"].includes(command);
async function adminPorts(db: PrismaClient, dataDir: string, command: AdminCommand): Promise<StewardPorts> {
  if (["config-view", "config-save", "config-restore", "activate-generation", "switch", "remove"].includes(command)) await ensurePortableGit(dataDir);
  if (["activate-generation", "build", "switch", "enable", "trial", "submit"].includes(command)) return createModuleRuntimePorts(db, { dataDir });
  if (!["install", "catalog", "approve", "prepare", "prepare-plan"].includes(command)) return { db, dataDir, now: () => new Date(), publicUrl: null };
  await ensurePortableGit(dataDir);
  return createModuleRuntimePorts(db, { dataDir });
}
export async function activeLock() {
  return await runAdmin("active-lock", [], { quiet: true }) as { lock: SystemLock; baseline: string } | null;
}
export async function applyManaged(root: string, hashes: Record<string, string>, kernel: Record<string, unknown>, baseline?: string) {
  const catalog = await runAdmin("generation", ["catalog"], { quiet: true });
  const { plan } = await resolvePlan(root, { hashes, kernel }, catalog);
  if (baseline && plan.baseline !== baseline) throw new Error("Installed generation changed during review");
  if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
  for (const warning of plan.warnings) console.warn(warning);
  const result = await runAdmin("switch", [], { quiet: true, config: { root, hashes, kernel, plan: plan.planId } });
  await rememberConfig(root);
  return result;
}
function adminConfig(options: { config?: SwitchOptions; configDir?: string; dataDir?: string }) {
  return options.config?.root ?? (options.dataDir ? options.configDir : configRoot());
}
type SwitchOptions = Parameters<typeof import("./config").prepareSwitch>[1] & { root: string; plan: string };
async function activeConfiguration(context: ReturnType<typeof moduleContext>) {
  const current = await currentRelease(context.db, context.workspaceId);
  return current && storedConfiguration(context, current.digest);
}
export async function applyConfiguration(ports: StewardPorts, workspaceId: string, operation: "build" | "prepare" | "switch" | "trial", options?: SwitchOptions) {
  if (!options) throw new Error("Missing configuration selection");
  const { prepareSwitch } = await import("./config");
  const catalog = await generationPreview(ports, workspaceId, "catalog");
  const prepared = await prepareSwitch(options.root, options, catalog, options.plan, operation === "prepare" || operation === "trial");
  const { baseline, record } = prepared;
  if (operation === "switch" && record.plan.changes.every(item => item.before === item.after)) {
    const context = moduleContext(ports, workspaceId);
    const active = await activeConfiguration(context);
    if (active && (!options.kernel || isDeepStrictEqual(active.kernelLock, options.kernel))) {
      return applySettings(context, record.snapshot, record.plan.lock!, baseline, { draft: record.draft, planId: options.plan,
        restart: record.plan.impacts.filter(item => item.apply === "restart").map(item => item.module) });
    }
  }
  const total = operation === "trial" ? 1 : record.plan.buildOrder.length + Number(operation !== "prepare");
  return trackGeneration(ports, workspaceId, { operation, baseline, total, planId: record.plan.planId }, (operationId, advance) =>
    executePlan(ports, workspaceId, operation, prepared, { operationId, advance, options }));
}
async function executePlan(ports: StewardPorts, workspaceId: string, operation: "build" | "prepare" | "switch" | "trial",
  { baseline, record, trial }: Awaited<ReturnType<typeof import("./config").prepareSwitch>>,
  { operationId, advance, options }: { options: SwitchOptions; operationId: string; advance: (completed: number) => Promise<void> }) {
  if (operation === "trial") return trialPages(moduleContext(ports, workspaceId), record.plan.enabled, record.plan.settings);
  {
    const target = new Map(Object.entries(record.plan.lock!));
    const api = createStewardService(ports).forWorkspace(workspaceId);
    const results = [];
    for (const name of record.plan.buildOrder) {
      if (operation === "switch" && !record.plan.changes.some(change => change.name === name && change.before !== change.after)) continue;
      const module = await ports.db.module.findUniqueOrThrow({ where: { workspaceId_name: { workspaceId, name } } });
      results.push(await api.modules.prepare(module.id, target.get(name)!, target));
      await advance(results.length);
    }
    if (operation === "prepare") return { status: "prepared", baseline, results, pending: record.plan.pending, replan: record.plan.pending.length > 0 };
  }
  const { prepareSwitch, writeLock } = await import("./config");
  await prepareSwitch(options.root, options, await generationPreview(ports, workspaceId, "catalog"), options.plan);
  const context = moduleContext(ports, workspaceId);
  if (operation === "build" && trial) await trialPages(context, trial.enabled, trial.settings);
  const kernel = options.kernel ?? (await activeConfiguration(context))?.kernelLock;
  const target = await buildGeneration(context, record.snapshot, record.plan.lock!, ports.db, { trial: !!trial, kernelLock: kernel });
  if (operation === "build") {
    await writeLock(options.root, (await configFor(context, ports.db, target)).lock);
    return { status: "built", generationId: target.id, revision: target.revision };
  }
  const activation = { operationId, planId: record.plan.planId, configured: Object.keys(record.plan.writes) };
  const migration = record.plan.changes.find(item => item.migration);
  if (migration) return migrateApprovedData(context, migration.name, { ...activation, generationId: target.id, baseline });
  return activateGeneration(context, target.id, baseline, { ...activation, draft: record.draft });
}
function printResult(result: unknown, command: AdminCommand) {
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  if ((result as { status?: string } | null)?.status === "pending_approval" && command === "switch") {
    console.log("Keep Chrona stopped. Review the snapshot and possible data loss with chrona admin approvals before confirming.");
  } else if (!readOnlyAdmin(command) && !["trial", "build", "submit"].includes(command)) console.log("Restart Chrona after changes to start modules with their selected versions.");
}

/** Local filesystem ownership, never API_KEY or Provider credentials, authorizes administration. */
export async function runAdmin(command: AdminCommand, args: string[] = [],
  options: { dataDir?: string; configDir?: string; databaseUrl?: string; quiet?: boolean; config?: SwitchOptions;
    proposal?: Parameters<typeof import("./config-candidate").proposeConfiguration>[2] } = {}) {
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
    ports.configDir = adminConfig(options);
    // Offline administration updates active versions without starting long-running modules.
    await moduleSupervisor(ports).stop();
    const workspaceId = "ws_default";
    const api = createStewardService(ports).forWorkspace(workspaceId);
    const context = moduleContext(ports, workspaceId);
    const handlers: Partial<Record<AdminCommand, () => Promise<unknown>>> = {
      "config-view": () => configView(context, args[0]),
      "config-save": () => saveVersion(context, args[0] ?? ""),
      "config-restore": () => restoreVersion(context, args[0]!, args[1]!),
      "active-lock": () => db.$transaction(async tx => {
        const current = await currentRelease(tx, workspaceId);
        if (!current) return null;
        const { lock } = await configFor(context, tx, current);
        return { lock, baseline: (await installedGeneration(tx, workspaceId)).baseline };
      }),
      "kernel-lock": async () => (await activeConfiguration(context))?.kernelLock,
      "rollback-target": () => db.$transaction(async tx => {
        const generationId = args[0]!;
        const state = await installedGeneration(tx, workspaceId);
        if (args[1] && state.publicationId !== args[1]) throw new Error("Installed generation changed");
        const published = await tx.publication.findFirst({ where: { workspaceId, generationId }, select: { id: true } });
        if (!published) throw new Error("No matching previous generation");
        const target = await recoveryTarget(tx, workspaceId, generationId);
        const { kernelLock } = await storedConfiguration(context, target.digest);
        return { kernel: kernelLock, baseline: state.baseline };
      }),
      propose: async () => {
        const proposal = options.proposal;
        if (!proposal) throw new Error("Missing proposal");
        if ("digest" in proposal.change) {
          const row = await db.generation.findFirst({ where: { workspaceId, digest: proposal.change.digest }, select: { id: true } });
          if (!row) throw new Error("Unknown historical configuration");
        }
        return (await import("./config-candidate")).proposeConfiguration(dataDir, await generationPreview(ports, workspaceId, "catalog"), proposal);
      },
      submit: () => submitPackage(api, moduleContext(ports, workspaceId), args[0]!),
      history: () => generationHistory(db, workspaceId),
      build: () => applyConfiguration(ports, workspaceId, "build", options.config),
      "prepare-plan": () => applyConfiguration(ports, workspaceId, "prepare", options.config),
      trial: () => applyConfiguration(ports, workspaceId, "trial", options.config),
      switch: () => applyConfiguration(ports, workspaceId, "switch", options.config),
      generation: () => args[0] === "progress" ? generationProgress(ports, workspaceId) : generationPreview(ports, workspaceId, args[0]),
      "activate-generation": () => activateGeneration(moduleContext(ports, workspaceId), args[0]!, args[1]),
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
    if (!options.quiet) printResult(result, command);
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
