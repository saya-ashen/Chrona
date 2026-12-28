import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { matchesUse } from "@chrona/contracts/steward";
import { candidateAdmissionInputSchema, candidateCheckInputSchema, candidateReceiptSchema, candidateSourceInputSchema,
  type CandidateReceipt, type CandidateAdmissionOutput,
  type CandidateSourceInput, type CandidateSourceOutput } from "../../../contracts/src/steward/module-candidates";
import type { Caller } from "./module-call-types";
import { CallError } from "./module-call-error";
import { assertExternalModule } from "./module-identity";
import { currentCallerManifest } from "./module-owner";
import type { StewardPorts } from "../ports";
import { parseInput, StewardError } from "../errors";
import { json, moduleContext, moduleVersionGit, type ModuleContext } from "./module-context";
import { openModuleDirectory, publishModuleCheckout } from "./module-files";
import { existingRepository, moduleRepository, recordedUpstream } from "./module-git";
import { previewGitMaterial, readPinnedGitMaterial } from "./module-git-material";
import { readVersionMaterial } from "./module-source";
import { moduleMaterialDigest } from "./module-artifacts";
import { assertCandidateAdmissionIn, assertCandidateIssuer, assertCandidateSubmitter, assertCandidateTargetIn, candidateDigest, candidateRequestId,
  readCandidateAdmissionIn, readCandidateSetIn, type CandidateAdmissionRecord, type CandidateDb,
  setCandidateSetStateIn, type CandidateSet } from "./module-candidate-records";

async function confinedMaterial<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof StewardError || error instanceof CallError) throw error;
    console.error(JSON.stringify({ component: "module-candidates", event: "material.unavailable", error: String(error) }));
    const code = (error as NodeJS.ErrnoException).code;
    throw new StewardError(code === "ENOENT" ? "not_found" : "invalid", "Candidate material is unavailable or unsafe");
  }
}
async function ownContent(context: ModuleContext, moduleId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(moduleId)) throw new StewardError("forbidden", "Unsafe content identity");
  for (const directory of [context.platform, join(context.platform, "content"), join(context.platform, "content", moduleId)]) {
    await mkdir(directory, { recursive: true });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() ||
      await realpath(directory) !== resolve(directory)) throw new StewardError("forbidden", "Unsafe content directory");
  }
  return join(context.platform, "content", moduleId);
}
/** Owner grants exactly one complete material submission to an approved application identity. */
export async function admitCandidates(ports: StewardPorts, workspaceId: string, caller: Caller, raw: unknown): Promise<CandidateAdmissionOutput> {
  const input = parseInput(candidateAdmissionInputSchema, raw), context = moduleContext(ports, workspaceId);
  const admissionId = candidateRequestId("admission", workspaceId, caller, input.requestKey);
  return ports.db.$transaction(async tx => {
    await assertCandidateIssuer(tx, workspaceId, caller);
    const previous = await tx.candidateAdmission.findFirst({ where: { id: admissionId, workspaceId } });
    if (previous) {
      const stored = await readCandidateAdmissionIn(context, tx, admissionId);
      if (candidateDigest(stored.input) !== candidateDigest(input)) throw new StewardError("conflict",
        "Admission request key was already used with different arguments");
      await assertCandidateSubmitter(tx, workspaceId, input.submitter);
      return { admissionId, ...input };
    }
    const admission: CandidateAdmissionRecord = { input, issuer: caller, receiptId: null };
    await assertCandidateTargetIn(context, tx, admission);
    await createAdmission(context, tx, admissionId, admission);
    return { admissionId, ...input };
  });
}
function createAdmission(context: ModuleContext, db: CandidateDb, id: string, { input, issuer }: CandidateAdmissionRecord) {
  return db.candidateAdmission.create({ data: { id, workspaceId: context.workspaceId, requestKey: input.requestKey,
    submitterModuleId: input.submitter.moduleId, submitterHash: input.submitter.hash, targets: json([input.target]), issuer: json(issuer),
    createdAt: context.ports.now() } });
}

async function authorizedAdmission(context: ModuleContext, db: CandidateDb, caller: Caller, admissionId: string) {
  const admission = await readCandidateAdmissionIn(context, db, admissionId);
  await assertCandidateIssuer(db, context.workspaceId, caller);
  await assertCandidateSubmitter(db, context.workspaceId, admission.input.submitter, caller);
  if (candidateDigest(caller) !== candidateDigest(admission.issuer)) await assertCandidateIssuer(db, context.workspaceId, admission.issuer);
  return admission;
}
/** The terminal receipt can outlive its version. */
async function receiptMemberView(context: ModuleContext, db: CandidateDb, state: CandidateSet["state"],
  member: CandidateSet["member"]): Promise<CandidateReceipt["member"]> {
  const version = await db.moduleVersion.findUnique({ where: { id: member.versionId } });
  const module = await db.module.findFirst({ where: { id: member.moduleId, workspaceId: context.workspaceId } });
  if ((!version || !module) && (state === "approved" || state === "rejected")) return { ...member, status: state, selected: false };
  if (!version || !module) throw new StewardError("conflict", "Fixed candidate member is missing");
  if (version.moduleId !== member.moduleId || version.hash !== member.hash) throw new StewardError("conflict", "Fixed candidate member changed");
  return { ...member, status: candidateReceiptSchema.shape.member.shape.status.parse(version.status), selected: module.activeHash === member.hash };
}
async function receiptView(context: ModuleContext, db: CandidateDb, set: CandidateSet): Promise<CandidateReceipt> {
  const member = await receiptMemberView(context, db, set.state, set.member);
  const rejected = member.status === "rejected";
  const approved = member.status === "approved";
  let state = set.state;
  if (state !== "approved" && state !== "rejected") {
    if (rejected) state = "rejected";
    else if (approved) state = "approved";
  }
  // The stable receipt carries a persistent final result; selected remains a current projection.
  const activationFailed = state !== set.state && await setCandidateSetStateIn(context, db, set, state, set.approvalId);
  const review = state === 'pending_approval' && set.approvalId ? await db.approval.findFirst({
    where: { workspaceId: context.workspaceId, moduleId: member.moduleId, id: set.approvalId, action: 'activate_module', status: 'open' },
    select: { detail: true },
  }) : null;
  return { ...set, state, member, ...(review?.detail ? { reviewReason: review.detail.slice(0, 4000) } : {}),
    ...(activationFailed ? { activationFailed: true as const } : {}) };
}
/** Export only the admitted active baseline into the fixed submitter's content. */
export async function candidateSource(ports: StewardPorts, workspaceId: string, caller: Caller, raw: unknown): Promise<CandidateSourceOutput> {
  const input = parseInput(candidateSourceInputSchema, raw), context = moduleContext(ports, workspaceId);
  if ("format" in input) return openGitSource(context, caller, input);
  const authorize = async (db: CandidateDb) => {
    const admission = await authorizedAdmission(context, db, caller, input.admissionId);
    if (admission.receiptId) throw new StewardError("conflict", "Candidate admission was already consumed");
    await assertCandidateAdmissionIn(context, db, admission, caller);
    if (admission.input.target.moduleId !== input.moduleId || admission.input.target.expectedActiveHash !== input.hash) {
      throw new StewardError("forbidden", "Source is outside this admission's exact target");
    }
    const submitterId = admission.input.submitter.moduleId;
    const version = await db.moduleVersion.findFirst({ where: { moduleId: input.moduleId, hash: input.hash, status: "approved",
      module: { workspaceId, activeHash: input.hash } } });
    if (!version) throw new StewardError("conflict", "The source version is no longer active");
    return submitterId;
  };
  const submitterId = await ports.db.$transaction(authorize);
  const files = await confinedMaterial(() => readVersionMaterial(context, input.moduleId, input.hash, { runtime: true }));
  const root = await confinedMaterial(() => ownContent(context, submitterId));
  await confinedMaterial(() => publishModuleCheckout(root, input.to, files, () => ports.db.$transaction(authorize)));
  return { moduleId: input.moduleId, hash: input.hash, materialDigest: moduleMaterialDigest(files) };
}
export async function previewGit(context: ModuleContext, caller: Caller, input: { commit: string } & ({ dir: string } | { moduleId: string })) {
  if (caller.kind !== "module") throw new StewardError("forbidden", "Expected an application caller");
  let repository: string;
  if ("dir" in input) {
    const root = await ownContent(context, caller.moduleId);
    await openModuleDirectory(root, input.dir);
    repository = join(root, input.dir);
  } else {
    await assertExternalModule(context.db, context.workspaceId, input.moduleId, "propose");
    const repo = await existingRepository(context, input.moduleId);
    if (!repo) throw new StewardError("not_found", "Application Git repository is missing");
    repository = repo;
  }
  return confinedMaterial(() => previewGitMaterial(repository, input.commit));
}

async function openGitSource(context: ModuleContext, caller: Caller, input: Extract<CandidateSourceInput, { format: "git" }>) {
  const { db, workspaceId, platform } = context, { moduleId, hash, admissionId } = input;
  const authorize = async (tx: CandidateDb) => {
    await assertCandidateIssuer(tx, workspaceId, caller);
    await assertExternalModule(tx, workspaceId, moduleId, "propose");
    const version = await tx.moduleVersion.findFirst({ where: { moduleId, hash, status: "approved" } });
    if (!version) throw new StewardError("not_found", "Approved application source version not found");
    if (caller.kind === "owner" && !admissionId) return version;
    if (!admissionId) throw new StewardError("forbidden", "A Git workspace import by an application requires an exact admission");
    const admission = await authorizedAdmission(context, tx, caller, admissionId);
    await assertCandidateAdmissionIn(context, tx, admission, caller);
    if (admission.input.target.moduleId !== moduleId || admission.input.target.expectedActiveHash !== hash || admission.receiptId) {
      throw new StewardError("forbidden", "Git workspace is outside this admission's exact target");
    }
    return version;
  };
  const git = moduleVersionGit(await db.$transaction(authorize));
  if (!git) throw new StewardError("not_found", "This installed package has no Git source");
  const repository = moduleRepository(platform, moduleId);
  const { digest: materialDigest } = await readPinnedGitMaterial(context, moduleId, git.commit, git.runtimeDigest);
  const upstream = git.upstream ?? await recordedUpstream(context, moduleId);
  return { moduleId, hash, repository, sourceCommit: git.commit, materialDigest, ...(upstream ? { upstream } : {}) };
}

async function assertCandidateReceiptReader(tx: CandidateDb, workspaceId: string, caller: Caller, set: CandidateSet) {
  if (caller.kind === "owner") return;
  if (caller.kind === "module") {
    if (caller.moduleId === set.submitter.moduleId && caller.hash === set.submitter.hash) {
      await assertCandidateSubmitter(tx, workspaceId, set.submitter, caller);
      return;
    }
    const manifest = await currentCallerManifest(tx, workspaceId, caller);
    if (manifest && matchesUse(manifest.uses, "modules", "receipt")) return;
  }
  throw new StewardError("forbidden", "Candidate receipt lookup requires an explicit modules.receipt declaration");
}
/** Query a fixed receipt. This never selects latest, retries a build or authorizes execution. */
export async function checkCandidates(ports: StewardPorts, workspaceId: string, caller: Caller, raw: unknown): Promise<CandidateReceipt> {
  const input = parseInput(candidateCheckInputSchema, raw), context = moduleContext(ports, workspaceId);
  return ports.db.$transaction(async tx => {
    let set: CandidateSet | null;
    if ("receiptId" in input) set = await readCandidateSetIn(context, tx, input.receiptId);
    else if (!("admissionId" in input)) {
      if (caller.kind !== "module") throw new StewardError("forbidden", "A submitter identity is required to query by key");
      set = await readCandidateSetIn(context, tx, candidateRequestId("submission", workspaceId, caller, input.requestKey));
    } else {
      const admission = await readCandidateAdmissionIn(context, tx, input.admissionId);
      set = admission.receiptId ? await readCandidateSetIn(context, tx, admission.receiptId) : null;
      if (set && set.requestKey !== input.requestKey) throw new StewardError("conflict", "Submission request key does not match the fixed receipt");
    }
    if (!set) throw new StewardError("not_found", "Candidate receipt not found");
    await assertCandidateReceiptReader(tx, workspaceId, caller, set);
    return receiptView(context, tx, set);
  });
}
