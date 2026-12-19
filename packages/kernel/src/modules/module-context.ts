import { join } from "node:path";
import { z } from "zod";
import { candidateIntentSchema, gitUpstreamSchema, moduleSourceCommitSchema } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "../ports";
import { StewardError } from "../errors";
import { assertExternalModule } from "./module-identity";
import { recordWithdrawal } from "../notification-facts";

export const intentSchema = candidateIntentSchema;
export type TestReport = { stdout: string; stderr: string; exitCode: number }[];
export type ContinuityReport = { status: "passed" | "failed" | "skipped"; reason?: string; fromSchema: number | null; toSchema: number; migrated: boolean };
const gitSourceSchema = z.object({ commit: moduleSourceCommitSchema, upstream: gitUpstreamSchema.optional() }).strict();
const legacyGitSchema = gitSourceSchema.extend({ seeded: z.boolean().optional() });
const gitVersionSchema = gitSourceSchema.extend({ runtimeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  prebuilt: z.literal(true).optional(), initialMaterialDigest: z.string().regex(/^[a-f0-9]{64}$/).optional() });
export type BuildReport = { git?: z.infer<typeof gitVersionSchema>; legacyGit?: z.infer<typeof legacyGitSchema>; exactReleaseUpdate?: import("./module-install-types").ExactReleaseBaseline; tests: TestReport;
  continuity?: ContinuityReport; migration?: TestReport[number]; errors?: string[];
  checkedActivation?: { activeHash: string | null; activationId: string | null };
  activationWait?: { activeHash: string | null; activationId: string | null };
  /** v2-6: what Chrona installed (lockfile libraries; system programs → store or host paths). */
  dependencies?: { npm: boolean; python: boolean; packages: Record<string, string[]> } };
export function publicBuildReport({ checkedActivation: _checked, activationWait: _wait, git: _git, legacyGit: _legacyGit, ...report }: BuildReport) {
  return report;
}
export type Proposal = { moduleId: string | null; hash: string; status: "building" | "testing" | "rejected" | "pending_review" | "approved";
  approvalId?: string; report: BuildReport };
export type ModuleSource = "provider" | "user" | "build";
export const json = (value: unknown) => value as Prisma.InputJsonValue;
export function moduleContext(ports: StewardPorts, workspaceId: string) {
  const platform = join(ports.dataDir, "platform");
  return { ports, workspaceId, db: ports.db, now: ports.now, platform, store: join(platform, "store") };
}
export type ModuleContext = ReturnType<typeof moduleContext>;
export type ModuleVersion = Awaited<ReturnType<ModuleContext["db"]["moduleVersion"]["findFirstOrThrow"]>>;
export function moduleVersionGit(version: Pick<ModuleVersion, "source" | "report">) {
  if (version.source !== "git") return;
  const git = gitVersionSchema.safeParse((version.report as BuildReport | null)?.git);
  if (!git.success) throw new StewardError("conflict", "Git application version metadata is missing or invalid");
  return git.data;
}
export function legacyVersionGit(version: Pick<ModuleVersion, "source" | "report">) {
  const legacy = (version.report as BuildReport | null)?.legacyGit;
  if (version.source === "git" || !legacy) return;
  return parseLegacyGit(legacy);
}
function parseLegacyGit(input: unknown) {
  const git = legacyGitSchema.safeParse(input);
  if (!git.success) throw new StewardError("conflict", "Application Git baseline metadata is invalid");
  return git.data;
}
export async function requireModule(context: ModuleContext, tx: Prisma.TransactionClient, id: string) {
  const row = await tx.module.findFirst({ where: { id, workspaceId: context.workspaceId } });
  if (!row) throw new StewardError("not_found", "Module not found");
  return row;
}
/** Approval restoration is a dynamic path; source hashes and restore payloads cannot grant release authority. */
export async function assertDynamicModuleActivation(tx: Prisma.TransactionClient, workspaceId: string, moduleId: string | null) {
  if (moduleId) await assertExternalModule(tx, workspaceId, moduleId, "activate");
}
export async function expireModuleApprovals(context: ModuleContext, moduleId: string, db?: Prisma.TransactionClient): Promise<void> {
  if (!db) return context.db.$transaction(tx => expireModuleApprovals(context, moduleId, tx));
  const { workspaceId, ports } = context;
  const open = await db.approval.findMany({ where: { workspaceId, action: "activate_module", status: "open" } });
  const covers = (payload: Prisma.JsonValue) => !!payload && typeof payload === "object" && !Array.isArray(payload)
    && payload.moduleId === moduleId;
  const ids = open.filter(row => covers(row.payload)).map(row => row.id);
  await db.approval.updateMany({ where: { id: { in: ids }, status: "open" }, data: { status: "expired", resolvedAt: ports.now() } });
  for (const id of ids) await recordWithdrawal(db, workspaceId, `approval:${id}`, ports.now());
}

export function bundledRuntime(version: Pick<ModuleVersion, "source" | "report">) {
  const git = moduleVersionGit(version);
  return !!git?.initialMaterialDigest && git.prebuilt === true;
}
