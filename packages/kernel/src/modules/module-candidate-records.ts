import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@chrona/db";
import { callerSchema, matchesUse, moduleManifestSchema } from "@chrona/contracts/steward";
import { candidateAdmissionInputSchema, candidateReceiptSchema } from "../../../contracts/src/steward/module-candidates";
import type { Caller } from "./module-call-types";
import { intentSchema, moduleVersionGit, type ModuleContext, type ModuleVersion } from "./module-context";
import { StewardError } from "../errors";
import { currentCallerManifest, isAdminCaller } from "./module-owner";
import { readStoredVersionMaterial, moduleMaterialDigest } from "./module-artifacts";
import { assertPinnedCommit, moduleGitHash } from "./module-git";
import { assertExternalModule, assertExternalName } from "./module-identity";

export type CandidateDb = Prisma.TransactionClient;
const admissionRecordSchema = z.object({ input: candidateAdmissionInputSchema, issuer: callerSchema, receiptId: z.string().nullable() }).strict();
export type CandidateAdmissionRecord = z.infer<typeof admissionRecordSchema>;
const candidateSetSchema = candidateReceiptSchema.omit({ member: true }).extend({ member: candidateReceiptSchema.shape.member.omit({
  status: true, selected: true }) }).strict();
export type CandidateSet = z.infer<typeof candidateSetSchema>;
export function candidateDigest(value: unknown) {
  const canonical = JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" &&
    !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  return createHash("sha256").update(canonical).digest("hex");
}
export function candidateRequestId(kind: "admission" | "submission", workspaceId: string, caller: Caller, requestKey: string) {
  return `candidate-${kind}:${candidateDigest({ workspaceId, caller, requestKey })}`;
}
export async function assertCandidateIssuer(db: CandidateDb, workspaceId: string, caller: Caller) {
  if (!await db.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } }) || !await isAdminCaller(db, workspaceId,
    caller)) throw new StewardError("forbidden", "Kernel admin authority required");
  if (caller.kind === "module") await assertExternalModule(db, workspaceId, caller.moduleId, "propose");
}
function matchesSubmitterCaller(caller: Caller | undefined, module: { id: string; name: string }, hash: string) {
  return !caller || (caller.kind === "module" && caller.moduleId === module.id && caller.hash === hash && caller.module === module.name);
}
export async function assertCandidateSubmitter(db: CandidateDb, workspaceId: string, submitter: CandidateSet["submitter"], caller?: Caller) {
  const module = await db.module.findFirst({ where: { id: submitter.moduleId, workspaceId, status: "active", activeHash: submitter.hash } });
  const version = module ? await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: module.id, hash: submitter.hash } } }) : null;
  const manifest = moduleManifestSchema.safeParse(version?.manifest).data;
  if (!module || !version || version.status !== "approved" || !manifest || manifest.name !== module.name || module.name === "agent" ||
    !matchesSubmitterCaller(caller, module, submitter.hash)) throw new StewardError("forbidden",
    "The admitted submitter identity is not current and approved");
  await assertExternalModule(db, workspaceId, module.id, "propose");
  return module;
}
export async function readCandidateAdmissionIn(context: ModuleContext, db: CandidateDb, admissionId: string) {
  const row = await db.candidateAdmission.findFirst({ where: { id: admissionId, workspaceId: context.workspaceId }, include: { receipt: {
    select: { id: true } } } });
  if (!row) throw new StewardError("not_found", "Candidate admission not found");
  const admission = admissionRecordSchema.parse({ input: { requestKey: row.requestKey, submitter: { moduleId: row.submitterModuleId,
    hash: row.submitterHash }, target: z.array(candidateAdmissionInputSchema.shape.target).length(1).parse(row.targets)[0] },
    issuer: row.issuer, receiptId: row.receipt?.id ?? null });
  // Replays read this record without repeating the baseline fence.
  return admission;
}
export async function assertCandidateAdmissionIn(context: ModuleContext, db: CandidateDb, admission: CandidateAdmissionRecord, caller?: Caller) {
  await assertCandidateIssuer(db, context.workspaceId, admission.issuer);
  await assertCandidateTargetIn(context, db, admission, caller);
}
export async function assertCandidateTargetIn(context: ModuleContext, db: CandidateDb, admission: CandidateAdmissionRecord, caller?: Caller) {
  await assertCandidateSubmitter(db, context.workspaceId, admission.input.submitter, caller);
  {
    const target = admission.input.target;
    const module = await assertExternalName(db, context.workspaceId, target.name, "propose");
    if (target.moduleId === null) {
      if (module) throw new StewardError("conflict", "A new candidate target name is already occupied");
    } else if (!module || module.id !== target.moduleId || module.activeHash !== target.expectedActiveHash ||
      module.status === "migrating") throw new StewardError("conflict", "Candidate target identity or active version changed");
  }
}
export async function readCandidateSetIn(context: ModuleContext, db: CandidateDb, receiptId: string): Promise<CandidateSet | null> {
  const row = await db.candidateReceipt.findFirst({ where: { id: receiptId, admission: { workspaceId: context.workspaceId } }, include: { admission: true } });
  return row ? candidateSetSchema.parse({ receiptId: row.id, admissionId: row.admissionId, requestKey: row.requestKey, submitter: {
    moduleId: row.admission.submitterModuleId, hash: row.admission.submitterHash }, state: row.state, approvalId: row.approvalId,
    ...(row.activationFailed ? { activationFailed: true } : {}),
    member: z.array(candidateSetSchema.shape.member).length(1).parse(row.members)[0] }) : null;
}
async function assertUnboundVersion(context: ModuleContext, id: string) {
  const stored = await context.db.moduleVersion.findFirst({ where: { id, module: { workspaceId: context.workspaceId } },
    select: { source: true, report: true } });
  if (stored?.source === "git" && moduleVersionGit(stored)?.initialMaterialDigest) return;
  if (stored?.source === "candidate" || stored?.source === "git") throw new StewardError("conflict", "Fixed candidate member binding is missing");
}
export async function findCandidateSet(context: ModuleContext, version: Pick<ModuleVersion, "id" | "moduleId" | "hash">): Promise<CandidateSet | null> {
  const binding = await context.db.candidateMember.findFirst({ where: { versionId: version.id, receipt: { admission: {
    workspaceId: context.workspaceId } } } });
  if (!binding) {
    await assertUnboundVersion(context, version.id);
    return null;
  }
  const ref = binding;
  const set = await readCandidateSetIn(context, context.db, ref.receiptId);
  if (!set || !(set.member.versionId === version.id && set.member.moduleId === version.moduleId &&
    set.member.hash === version.hash)) throw new StewardError("conflict", "Candidate set binding is missing");
  return set;
}
function matchesCandidateTarget(member: CandidateSet["member"], target: CandidateAdmissionRecord["input"]["target"] | undefined, module: {
  id: string; name: string; activeHash: string | null; status: string }) {
  return !!target && member.name === target.name && (target.moduleId === null || target.moduleId === module.id) &&
    module.name === member.name && module.activeHash === member.expectedActiveHash &&
    member.expectedActiveHash === target.expectedActiveHash && module.status !== "migrating";
}
async function assertCandidateMemberIn(context: ModuleContext, db: CandidateDb, set: CandidateSet, admission: CandidateAdmissionRecord,
  member: CandidateSet["member"]) {
  const module = await assertExternalModule(db, context.workspaceId, member.moduleId, "activate");
  const target = admission.input.target;
  const version = await db.moduleVersion.findUnique({ where: { id: member.versionId } });
  const binding = await db.candidateMember.findFirst({ where: { versionId: member.versionId, receipt: { admission: { workspaceId: context.workspaceId } } } });
  if (!matchesCandidateTarget(member, target, module) || !version || version.moduleId !== module.id || version.hash !== member.hash ||
    moduleVersionGit(version)?.commit !== member.sourceCommit || !binding || binding.receiptId !== set.receiptId) {
    throw new StewardError("conflict", "Candidate identity, baseline or member binding changed");
  }
  if (member.sourceCommit) {
    if (moduleGitHash(module.name, member.sourceCommit) !== member.hash) throw new StewardError("conflict", "Fixed Git candidate identity changed");
    await assertPinnedCommit(context, module.id, member.sourceCommit);
  } else if (moduleMaterialDigest(await readStoredVersionMaterial(context.platform, member.hash)) !== member.materialDigest) {
    throw new StewardError("conflict", "Fixed candidate material digest changed");
  }
}
// Only a frozen, owner-reviewed Git update can survive a change of its issuing application.
// The original caller still owns the receipt and cannot submit new work under its retired hash.
async function reviewedSuccessor(db: CandidateDb, workspaceId: string, issuer: Caller, set: CandidateSet) {
  if (issuer.kind !== "module" || issuer.moduleId !== set.submitter.moduleId || issuer.hash !== set.submitter.hash) return;
  const app = await db.module.findUnique({ where: { id: issuer.moduleId }, select: { activeHash: true } });
  if (!app?.activeHash || app.activeHash === issuer.hash) return;
  if (!await requiresReviewedUpdate(db, issuer, set)) return;
  const successor = { ...issuer, hash: app.activeHash };
  const current = await currentCallerManifest(db, workspaceId, successor);
  if (current?.admin && ["admit", "submit"].every(tool => matchesUse(current.uses, "modules", tool))) return successor;
}
async function requiresReviewedUpdate(db: CandidateDb, issuer: Extract<Caller, { kind: "module" }>, set: CandidateSet) {
  if (!set.member.sourceCommit || !set.member.expectedActiveHash) return false;
  const candidate = await db.moduleVersion.findUnique({ where: { id: set.member.versionId }, select: { intent: true } });
  if (!intentSchema.safeParse(candidate?.intent).data?.requireApproval) return;
  const previous = await db.moduleVersion.findFirst({ where: { moduleId: issuer.moduleId, hash: issuer.hash, status: "approved" },
    select: { manifest: true } });
  const original = moduleManifestSchema.safeParse(previous?.manifest).data;
  return original?.admin && original.name === issuer.module;
}
/** Final transaction fence, also called after a credential approval. */
export async function assertCandidateSetIn(context: ModuleContext, db: CandidateDb, set: CandidateSet) {
  const stored = await readCandidateSetIn(context, db, set.receiptId);
  if (!stored || stored.state === "approved" || stored.state === "rejected" ||
    candidateDigest(stored) !== candidateDigest(set)) throw new StewardError("conflict", "Candidate receipt is no longer actionable");
  const admission = await readCandidateAdmissionIn(context, db, set.admissionId);
  if (admission.receiptId !== set.receiptId ||
    candidateDigest(admission.input.submitter) !== candidateDigest(set.submitter)) throw new StewardError("conflict",
    "Candidate admission binding changed");
  const successor = await reviewedSuccessor(db, context.workspaceId, admission.issuer, set);
  await assertCandidateIssuer(db, context.workspaceId, successor ?? admission.issuer);
  await assertCandidateSubmitter(db, context.workspaceId, successor ?? set.submitter);
  await assertCandidateMemberIn(context, db, set, admission, set.member);
}
export async function setCandidateSetStateIn(context: ModuleContext, db: CandidateDb, set: CandidateSet, state: CandidateSet["state"],
  approvalId: string | null = null) {
  const stored = await readCandidateSetIn(context, db, set.receiptId);
  if (!stored) throw new StewardError("conflict", "Candidate receipt is missing");
  if (stored.state === "approved" || stored.state === "rejected") {
    if (state !== stored.state) throw new StewardError("conflict", "Candidate receipt is terminal");
    return;
  }
  const activationFailed = state === "rejected" && !!approvalId && !!await db.approval.findFirst({
    where: { id: approvalId, moduleId: set.member.moduleId, action: "activate_module", status: "approved" }, select: { id: true },
  });
  await db.candidateReceipt.update({ where: { id: set.receiptId }, data: { state, approvalId, activationFailed } });
  return activationFailed;
}

export class CandidateIdentityError extends StewardError {
  constructor(message: string) { super("conflict", message); }
}
async function assertInitialGitVersion(context: ModuleContext, db: CandidateDb, version: Pick<ModuleVersion, "id" | "moduleId" | "hash">) {
  const stored = await db.moduleVersion.findUnique({ where: { id: version.id }, select: { source: true, report: true, intent: true } });
  if (!stored) return;
  const git = moduleVersionGit(stored);
  if (!git?.initialMaterialDigest) return;
  const module = await assertExternalModule(db, context.workspaceId, version.moduleId, "activate");
  const bootstrap = !intentSchema.parse(stored.intent).prepare;
  if (bootstrap && (module.activeHash || module.dataSchema !== null) || moduleGitHash(module.name, git.commit) !== version.hash) {
    throw new StewardError("conflict", "Git bootstrap activation baseline changed");
  }
  await assertPinnedCommit(context, module.id, git.commit);
}
export async function assertCandidateVersionIn(context: ModuleContext, db: CandidateDb, version: Pick<ModuleVersion, "id" | "moduleId" | "hash">) {
  try {
    const receipt = await findCandidateSet({ ...context, db: db as ModuleContext["db"] }, version);
    if (receipt) await assertCandidateSetIn(context, db, receipt);
    else await assertInitialGitVersion(context, db, version);
    return receipt;
  } catch (error) {
    if (!(error instanceof StewardError)) throw error;
    throw new CandidateIdentityError(error.message);
  }
}
export async function refreshCandidateReceipt(context: ModuleContext, version: Pick<ModuleVersion, "id" | "moduleId" | "hash">) {
  return context.db.$transaction(async tx => {
    const receipt = await findCandidateSet({ ...context, db: tx as ModuleContext["db"] }, version);
    if (!receipt || receipt.state === "approved" || receipt.state === "rejected") return receipt;
    const stored = await tx.moduleVersion.findUnique({ where: { id: version.id } });
    const module = await tx.module.findUnique({ where: { id: version.moduleId } });
    const approval = receipt.approvalId ? await tx.approval.findUnique({ where: { id: receipt.approvalId } }) : null;
    if (stored?.status === "approved" && module?.activeHash === version.hash) {
      await setCandidateSetStateIn(context, tx, receipt, "approved", receipt.approvalId);
      return { ...receipt, state: "approved" as const };
    }
    if (candidateRejected(stored, receipt, approval)) {
      if (stored && ["building", "testing", "pending_review"].includes(stored.status)) await tx.moduleVersion.update({ where: {
        id: version.id }, data: { status: "rejected" } });
      await setCandidateSetStateIn(context, tx, receipt, "rejected", receipt.approvalId);
      return { ...receipt, state: "rejected" as const };
    }
    return receipt;
  });
}

function candidateRejected(stored: { status: string } | null, receipt: { state: string }, approval: { status: string } | null) {
  return stored?.status === "rejected" || receipt.state === "pending_approval" && (!approval || ["denied", "expired"].includes(approval.status));
}
