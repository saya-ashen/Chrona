import { assertExactReleaseUpdateIn, ExactReleaseUpdateError } from "./module-exact-release";
import { storeReviewReason } from "./module-release-trust";
import { onApproved } from "./module-activation";
import { ExecutionModuleBusyError } from "../execution/execution-module-guard";
import { isKernelOnlyTool } from "./module-call-admission";
import { requiresCapabilityApproval } from "./module-owner";
import { activationNotice } from "./module-activation-notice";
import { fenceAgentVersionChange } from "../agent/module-drain";
import { StewardError } from "../errors";
import { ensureVersionMaterial, readVersionSource, versionSource } from "./module-source";
import { assertExternalModule, ModuleIdentityError } from "./module-identity";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@chrona/db";
import { join } from "node:path";
import { listenPaths, moduleManifestSchema, secretNames } from "@chrona/contracts/steward";
import { createApprovals } from "../approvals";
import { intentSchema, json, requireModule, expireModuleApprovals, type ModuleContext, type ModuleVersion, type BuildReport,
  type Proposal } from "./module-context";
import { CandidateIdentityError, assertCandidateVersionIn, refreshCandidateReceipt, setCandidateSetStateIn } from "./module-candidate-records";
import { recordApprovalFact } from "../notification-facts";
import { dataEmpty } from "./module-data";
import { redactSensitiveText } from "@chrona/logging/redaction";
import { activateIn } from "./module-generation";
import { ActivationConflict } from "./module-compatibility";
import { audit } from "../audit";
import { codeDifference, compactDiff, continuityPreview, insertCodeDiff } from "./module-preview";


type Review = { version: ModuleVersion; module: Awaited<ReturnType<typeof requireModule>>; report: BuildReport;
  files: import("./module-files").ModuleFile[]; needsMigration: boolean };
type ActivationBaseline = NonNullable<BuildReport["checkedActivation"]>;
const STALE_ACTIVATION = "Module activation changed during candidate drain; submit again";
class StaleActivationError extends StewardError {
  constructor() { super("conflict", STALE_ACTIVATION); }
}
function sameActivation(left: ActivationBaseline, right: ActivationBaseline) {
  return left.activeHash === right.activeHash && left.activationId === right.activationId;
}
function exposedTools(manifest: ReturnType<typeof moduleManifestSchema.parse>) {
  return manifest.tools.filter(tool => !isKernelOnlyTool(tool)).map(tool => tool.name);
}
function reviewPrefix(manifest: ReturnType<typeof moduleManifestSchema.parse>, report: BuildReport, diff: string) {
  const showList = (items: readonly string[]) => items.join("、") || "无";
  const libraries = [report.dependencies?.npm && "npm（bun.lock）", report.dependencies?.python && "Python（uv.lock）"].filter(Boolean).join("、");
  const exposed = exposedTools(manifest);
  const oauth = manifest.secrets.flatMap(secret => typeof secret === "object" && secret.oauth ? [secret.name] : []);
  const uses = manifest.uses.includes("*") ? "所有对该应用开放的工具（*）" : `${manifest.uses.length} 项`;
  return `内核权限：${manifest.admin ? "管理员" : "无"}\n凭据：${showList(secretNames(manifest))}；OAuth：${showList(oauth)}\n调用声明：${uses}；对外工具：${exposed.length} 项\n监听路径：${showList(listenPaths(manifest))}\n自行鉴权或公开回调入口：${showList(manifest.publicListen ?? [])}\n系统程序：${showList(manifest.packages)}；语言库：${libraries || "无"}\n${diff}\n`;
}
export function reviewManifest(value: unknown) {
  const digest = (part: unknown) => { const text = JSON.stringify(part);
    return `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 12)}（${text.length} 字符，完整内容见版本）`; };
  const manifest = value as { tools?: unknown } | null;
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.tools)) return JSON.stringify(value ?? "", null, 2);
  const tools = manifest.tools.map(tool => tool && typeof tool === "object"
    ? Object.fromEntries(Object.entries(tool).map(([key, part]) => [key, ["description", "parameters", "output", "examples"].includes(key) &&
      part != null ? digest(part) : part])) : tool);
  return JSON.stringify({ ...manifest, tools }, null, 2);
}
async function reviewPreview(context: ModuleContext, review: Review, active: Awaited<ReturnType<ModuleContext["db"]["moduleVersion"]["findUnique"]>>) {
  const { version, module, report, files, needsMigration } = review, { hash } = version;
  const manifest = moduleManifestSchema.parse(version.manifest), intent = intentSchema.parse(version.intent);
  const diff = ["--- active", "+++ proposed", ...compactDiff(active?.manifest ? reviewManifest(active.manifest) : "", reviewManifest(manifest))].join("\n");
  const excerpt = (label: string, value: string, limit: number) => value.length <= limit ? value
    : `${value.slice(0, limit)}\n…${label}已截断；完整版本可用 m_modules_checkout 检出 hash ${hash}`;
  const prefix = reviewPrefix(manifest, report, excerpt("清单差异", diff, 3_000));
  const suffix = `${continuityPreview(report.continuity!, needsMigration)}意图：${excerpt("意图", JSON.stringify(intent), 1_500)}\nhash: ${hash}`;
  const changes = codeDifference(module.activeHash ? await readVersionSource(context, module.id, module.activeHash) : [], files);
  return insertCodeDiff(prefix, suffix, changes, hash);
}
const SUPERSEDED = "Superseded by newer candidate ";
export const superseded = (report: unknown) => (report as BuildReport | null)?.errors?.[0]?.startsWith(SUPERSEDED) === true;
/** Expired approvals also reject their superseded candidates. */
async function supersedeCandidates(context: ModuleContext, moduleId: string, hash: string) {
  const { db } = context;
  for (const row of await db.moduleVersion.findMany({ where: { moduleId, status: "pending_review", hash: { not: hash } } })) {
    const report = row.report && typeof row.report === "object" && !Array.isArray(row.report) ? row.report : {};
    await db.moduleVersion.updateMany({ where: { id: row.id, status: "pending_review" }, data: { status: "rejected", report: json({
      ...report, errors: [`${SUPERSEDED}${hash}`] }) } });
  }
}
// Compare historical capability fields without reopening the old tool contract.
const previousCapabilities = z.object({ admin: moduleManifestSchema.shape.admin, secrets: moduleManifestSchema.shape.secrets,
  publicListen: moduleManifestSchema.shape.publicListen });

async function assertCheckedActivation(tx: Prisma.TransactionClient, version: ModuleVersion, current: ActivationBaseline) {
  const stored = await tx.moduleVersion.findUnique({ where: { id: version.id } });
  if (stored?.status !== "pending_review") throw new StewardError("conflict", "Module candidate is no longer pending review");
  const report = stored.report as BuildReport;
  const checked = report.checkedActivation ?? report.activationWait;
  if (checked && !sameActivation(checked, current)) throw new StaleActivationError();
}

/** Checks passed and nothing needs the owner: activate now and tell them afterwards. */
async function activateChecked(context: ModuleContext, { version, module, report }: Review, update: boolean) {
  const { hash } = version, manifest = moduleManifestSchema.parse(version.manifest);
  await ensureVersionMaterial(context, version);
  await fenceAgentVersionChange(context.ports, context.workspaceId, module.id, hash,
    async (tx, current) => {
      await assertCandidateVersionIn(context, tx, version);
      await assertExactReleaseUpdateIn(context, tx, module.id, report, current);
      if (!current || !sameActivation(current, module)) throw new StaleActivationError();
      if (current.status === "migrating") throw new StewardError("conflict", "Module is migrating");
      await assertCheckedActivation(tx, version, current);
    });
  await context.db.$transaction(async tx => {
    const receipt = await assertCandidateVersionIn(context, tx, version);
    const current = await assertExternalModule(tx, context.workspaceId, module.id, "activate");
    await assertExactReleaseUpdateIn(context, tx, module.id, report, current);
    await assertCheckedActivation(tx, version, current);
    if (!sameActivation(current, module)) throw new StaleActivationError();
    if (current.status === "migrating") throw new StewardError("conflict", "Module is migrating");
    await expireModuleApprovals(context, module.id, tx);
    await tx.moduleVersion.update({ where: { id: version.id }, data: { status: "approved" } });
    await tx.module.update({ where: { id: module.id }, data: { dataSchema: manifest.data.schema } });
    await activateIn(context, tx, { moduleId: module.id, hash, reason: "activate" });
    await audit(tx, { workspaceId: context.workspaceId, actor: "chrona", kind: "module_auto_activated", subjectId: module.id, details: {
      versionId: version.id, hash } });
    await activationNotice(context, tx, version, update);
    if (receipt) await setCandidateSetStateIn(context, tx, receipt, "approved");
  });
  await supersedeCandidates(context, module.id, hash);
}
async function reviewReasons(context: ModuleContext, review: Review, active: ModuleVersion | null,
  receipt: Awaited<ReturnType<typeof assertCandidateVersionIn>>) {
  const { version, report } = review;
  const reasons = activationApprovalReasons(review, active, !!receipt);
  const reason = receipt && await storeReviewReason(context, receipt.submitter);
  if (reason) reasons.push(reason);
  if ((receipt || report.git?.initialMaterialDigest) && intentSchema.parse(version.intent).requireApproval) reasons.push("提交者要求审批此版本");
  return reasons;
}

export async function requestReview(context: ModuleContext, review: Review): Promise<Proposal> {
  const { db } = context, { version, module, report } = review, { hash } = version;
  await assertExactReleaseUpdateIn(context, db, module.id, report);
  const receipt = await assertCandidateVersionIn(context, db, version);
  const active = module.activeHash ? await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: module.id, hash: module.activeHash } } }) : null;
  await assertExternalModule(db, context.workspaceId, module.id, "activate");
  const reasons = await reviewReasons(context, review, active, receipt);
  if (!reasons.length) {
    try { await activateChecked(context, review, !!active); }
    catch (error) {
      if (error instanceof StaleActivationError) return rejectStaleActivation(context, version, report);
      if (error instanceof ExecutionModuleBusyError) return rememberDrain(context, review);
      throw error;
    }
    return { moduleId: module.id, hash, status: "approved", report };
  }
  try { return await createActivationReview(context, review, active, reasons); }
  catch (error) {
    if (error instanceof StaleActivationError) return rejectStaleActivation(context, version, report);
    throw error;
  }
}

async function rememberDrain(context: ModuleContext, { version, module, report }: Review): Promise<Proposal> {
  const activationWait = { activeHash: module.activeHash, activationId: module.activationId };
  // The failed switch itself proves the wait. A new idle check would race with Provider exit.
  await context.db.moduleVersion.updateMany({ where: { id: version.id, status: "pending_review", report: { equals: json(report) } },
    data: { report: json({ ...report, activationWait }) } });
  return { moduleId: module.id, hash: version.hash, status: "pending_review", report };
}

function activationApprovalReasons({ version, module, needsMigration }: Review, active: ModuleVersion | null, fixed: boolean) {
  const manifest = moduleManifestSchema.parse(version.manifest);
  const previous = active ? previousCapabilities.parse(active.manifest) : null;
  // The current application can write data after the build's empty-directory check.
  const schemaChanges = fixed && module.dataSchema !== null && manifest.data.schema > module.dataSchema;
  return [
    ...(fixed && !module.activeHash ? ["此应用尚未启用"] : []),
    ...(needsMigration ? ["此版本需要迁移已有数据"] : schemaChanges ? ["此版本将升级数据格式，启用时可能需要迁移数据"] : []),
    ...(requiresCapabilityApproval(manifest, previous) ? ["此版本申请新的凭据、内核权限或公网入口"] : []),
  ];
}

async function createActivationReview(context: ModuleContext, review: Review, active: ModuleVersion | null, reasons: string[]): Promise<Proposal> {
  const { version, module, report } = review, { hash } = version;
  const preview = await reviewPreview(context, review, active);
  const card = { moduleId: module.id, action: "activate_module" as const, title: `启用模块 ${module.name}`,
    detail: reasons.join("。"), payload: {
      kind: "activate_module" as const, moduleId: module.id, hash }, preview };
  await supersedeCandidates(context, module.id, hash);
  const approval = await context.db.$transaction(async tx => {
    const receipt = await assertCandidateVersionIn(context, tx, version);
    await assertExactReleaseUpdateIn(context, tx, module.id, report);
    const candidate = await tx.moduleVersion.findUnique({ where: { id: version.id } });
    if (candidate?.status !== "pending_review") throw new StewardError("conflict", "Module candidate is no longer pending review");
    const current = await assertExternalModule(tx, context.workspaceId, module.id, "activate");
    if (!sameActivation(current, module)) throw new StaleActivationError();
    await assertCheckedActivation(tx, version, current);
    await expireModuleApprovals(context, module.id, tx);
    const row = await tx.approval.create({ data: { ...card, workspaceId: context.workspaceId, createdAt: context.now() } });
    await recordApprovalFact(tx, row);
    await audit(tx, { workspaceId: context.workspaceId, actor: "chrona", kind: "approval_created", subjectId: row.id, details: { action: card.action } });
    if (receipt) await setCandidateSetStateIn(context, tx, receipt, "pending_approval", row.id);
    return row;
  });
  return { moduleId: module.id, hash, status: "pending_review", approvalId: approval.id, report };
}
function approvalCoversVersion(payload: unknown, version: ModuleVersion) {
  const single = payload as { hash?: unknown } | null;
  return single?.hash === version.hash;
}
async function rejectStaleActivation(context: ModuleContext, version: ModuleVersion, report: BuildReport): Promise<Proposal> {
  const rejected = { ...report, errors: [STALE_ACTIVATION] };
  const changed = await context.db.moduleVersion.updateMany({ where: { id: version.id, status: "pending_review", report: { equals: json(report) } },
    data: { status: "rejected", report: json(rejected) } });
  if (!changed.count) return { moduleId: version.moduleId, hash: version.hash, status: "pending_review", report };
  await refreshCandidateReceipt(context, version);
  return { moduleId: version.moduleId, hash: version.hash, status: "rejected", report: rejected };
}
function staleReview(report: BuildReport, module: Review["module"]) {
  const checked = report.checkedActivation ?? report.activationWait;
  return Boolean(checked && !sameActivation(checked, module)) || Boolean(report.activationWait && !module.executionFenceAt);
}
async function recoverReview(context: ModuleContext, version: ModuleVersion) {
  const { db, workspaceId } = context;
  const fixed = await refreshCandidateReceipt(context, version);
  if (fixed?.state === "approved" || fixed?.state === "rejected") return;
  const module = await assertExternalModule(db, workspaceId, version.moduleId, "activate");
  if (module.status === "migrating") return;
  const report = version.report as BuildReport;
  await assertExactReleaseUpdateIn(context, db, module.id, report, module);
  if (staleReview(report, module)) {
    await rejectStaleActivation(context, version, report);
    return;
  }
  if (version.status !== "pending_review") return;
  const approvals = await db.approval.findMany({ where: { workspaceId, action: "activate_module" } });
  const covering = approvals.filter(row => row.moduleId === version.moduleId && approvalCoversVersion(row.payload, version) && (!fixed ||
    row.id === fixed.approvalId));
  if (covering.length) {
    const approved = covering.find(row => row.status === "approved");
    if (approved) await createApprovals(context, action => onApproved(context, action)).resolve(approved.id, { decision: "approve" }, "recovery");
    return;
  }
  if (!await canRecoverReview(context, version, module, !!fixed)) return;
  const review = await recoveredReviewMaterial(context, version, module);
  if (review) await requestReview(context, review);
}
async function recoveredReviewMaterial(context: ModuleContext, version: ModuleVersion, module: Review["module"]): Promise<Review | null> {
  const report = version.report as BuildReport | null;
  if (!report?.continuity) return null;
  const source = await versionSource(context, version);
  const files = source.files;
  const manifest = moduleManifestSchema.parse(version.manifest);
  const needsMigration = module.dataSchema !== null && manifest.data.schema > module.dataSchema && !await dataEmpty(join(context.platform, "data", module.id));
  return { version, module, report, files, needsMigration };
}
function terminalReviewError(error: unknown): error is StewardError {
  return error instanceof ModuleIdentityError || error instanceof ExactReleaseUpdateError ||
    error instanceof CandidateIdentityError || error instanceof ActivationConflict;
}
const recoveringReviews = new WeakMap<ModuleContext["db"], Set<string>>();
/** Resume exact approved effects or repair never-created reviews; denied/expired cards stay resolved. */
export async function recoverReviews(context: ModuleContext) {
  const { db, workspaceId } = context;
  let running = recoveringReviews.get(db);
  if (!running) { running = new Set(); recoveringReviews.set(db, running); }
  if (running.has(workspaceId)) return;
  running.add(workspaceId);
  try {
    const candidates = await db.moduleVersion.findMany({ where: { module: { workspaceId }, status: { in: ["pending_review", "rejected"] } } });
    for (const version of candidates) {
      try {
        if (version.status === "rejected") { await refreshCandidateReceipt(context, version); continue; }
        await recoverReview(context, version);
      } catch (error) {
        if (terminalReviewError(error)) {
          console.error(JSON.stringify({ component: "module-build", event: "review.rejected", versionId: version.id, error: error.message }));
          await db.$transaction(async tx => {
            const changed = await tx.moduleVersion.updateMany({ where: { id: version.id, status: "pending_review" }, data: { status: "rejected",
              report: json({ ...(version.report as BuildReport), errors: [error.message] }) } });
            if (changed.count) await expireModuleApprovals(context, version.moduleId, tx);
          });
          await refreshCandidateReceipt(context, version);
          continue;
        }
        console.error(JSON.stringify({ level: "error", component: "module-build", event: "review.recovery_failed", versionId: version.id,
          name: redactSensitiveText(error instanceof Error ? error.name : typeof error),
          message: redactSensitiveText(error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error") }));
      }
    }
  } finally { running.delete(workspaceId); }
}

async function canRecoverReview(context: ModuleContext, version: ModuleVersion, module: Review["module"], fixed: boolean) {
  const waiting = (version.report as BuildReport | null)?.activationWait;
  const latest = await context.db.moduleVersion.findFirst({ where: { moduleId: version.moduleId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  if (!fixed && !waiting && latest?.id !== version.id) return false;
  if (module.activeHash === version.hash) return false;
  return true;
}
