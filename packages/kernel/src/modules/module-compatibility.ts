import { planChanges, contractAppSchema, changeIssues, dependencyMessage, manifestHeaderError, moduleManifestSchema, type ModuleManifest } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import { StewardError } from "../errors";

async function activeContracts(tx: Prisma.TransactionClient, workspaceId: string) {
  const rows = await tx.module.findMany({ where: { workspaceId, status: "active", activeHash: { not: null } }, select: { id: true, activeHash: true } });
  if (!rows.length) return [];
  const versions = await tx.moduleVersion.findMany({
    where: { status: "approved", OR: rows.map(row => ({ moduleId: row.id, hash: row.activeHash! })) }, select: { manifest: true },
  });
  return versions.map(row => moduleManifestSchema.parse(row.manifest));
}
export async function compatibilityError(tx: Prisma.TransactionClient, workspaceId: string, name: string, next?: ModuleManifest) {
  const issues = changeIssues(await activeContracts(tx, workspaceId), name, next);
  const blocked = issues.find(issue => !issue.optional);
  return blocked ? dependencyMessage(blocked) : null;
}
export class ActivationConflict extends StewardError {
  constructor(message: string) { super("conflict", message); }
}
export async function assertCompatible(tx: Prisma.TransactionClient, workspaceId: string, name: string, next?: ModuleManifest) {
  const error = await compatibilityError(tx, workspaceId, name, next);
  if (error) throw new ActivationConflict(error);
}
export async function assertCanDisable(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  const app = await tx.module.findFirst({ where: { workspaceId, id, status: "active" }, select: { name: true } });
  if (app) await assertCompatible(tx, workspaceId, app.name);
}

/** Pure preflight: no candidate code, admission, approval, or material writes. */
export async function checkManifest(tx: Prisma.TransactionClient, workspaceId: string, args: Record<string, unknown>) {
  const raw = args.manifest, offline = args.offline === true;
  if (args.candidates !== undefined) {
    const candidates = contractAppSchema.array().min(1).max(128).parse(args.candidates);
    if (candidates.some(c => c.name === "kernel") || new Set(candidates.map(c => c.name)).size !== candidates.length) {
      throw new StewardError("invalid", "Online planning requires distinct application names");
    }
    return { blockers: [], warnings: [], plan: planChanges(await activeContracts(tx, workspaceId), candidates) };
  }
  const error = manifestHeaderError(raw, offline);
  if (error) return { blockers: [error], warnings: [] };
  const parsed = moduleManifestSchema.safeParse(raw);
  if (!parsed.success) return { blockers: parsed.error.issues.slice(0, 10).map(i => `${i.path.join(".")}: ${i.message}`), warnings: [] };
  const issues = offline ? [] : changeIssues(await activeContracts(tx, workspaceId), parsed.data.name, parsed.data);
  return { blockers: issues.filter(i => !i.optional).map(dependencyMessage), warnings: issues.filter(i => i.optional).map(dependencyMessage),
    ...(issues.some(i => !i.optional) ? { dependencyConflict: true } : {}) };
}
