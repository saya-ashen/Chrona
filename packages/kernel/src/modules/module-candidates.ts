import { MODULE_MATERIAL_FILE } from "../../../contracts/src/steward/module-material";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { matchesUse } from "@chrona/contracts/steward";
import { Prisma } from "@chrona/db";
import { candidateAdmissionInputSchema, candidateCheckInputSchema, candidateReceiptSchema, candidateSourceInputSchema,
  candidateSubmitInputSchema, fixedCandidateSubmitInputSchema, type CandidateReceipt, type CandidateSubmitInput, type CandidateAdmissionOutput,
  type CandidateSourceInput, type CandidateSourceOutput } from "../../../contracts/src/steward/module-candidates";
import type { Caller } from "./module-call-types";
import { CallError } from "./module-call-error";
import { audit } from "../audit";
import { assertExternalModule } from "./module-identity";
import { assertCompatible } from "./module-compatibility";
import { assertInitialInstallRetry } from "./module-proposal";
import { currentCallerManifest } from "./module-owner";
import type { StewardPorts } from "../ports";
import { parseInput, StewardError } from "../errors";
import { json, legacyVersionGit, moduleContext, moduleVersionGit, type BuildReport, type ModuleContext } from "./module-context";
import { publishModuleCheckout } from "./module-files";
import { assertPinnedCommit, createLocalGitBaseline, existingRepository, gitRef, moduleGit, moduleGitHash,
  moduleRepository, recordedUpstream, releaseUpstream, retainGitSource, withGitChanges, type GitChanges } from "./module-git";
import { materialManifest, readGitMaterial, readPinnedGitMaterial } from "./module-git-material";
import { readVersionMaterial } from "./module-source";
import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { storeVersionMaterial, restoreModuleArtifacts, readStoredVersionSource, withMaterialPublication } from "./module-artifacts";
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
  return { ...set, state, member, ...(activationFailed ? { activationFailed: true as const } : {}) };
}
async function replay(context: ModuleContext, db: CandidateDb, caller: Caller, input: CandidateSubmitInput) {
  const receiptId = candidateRequestId("submission", context.workspaceId, caller, input.requestKey);
  const row = await db.candidateReceipt.findFirst({ where: { id: receiptId, admission: { workspaceId: context.workspaceId } } });
  if (!row) return null;
  if (row.requestDigest !== candidateDigest(input)) throw new StewardError("conflict", "Submission request key was already used with different arguments");
  await authorizedAdmission(context, db, caller, input.admissionId);
  const set = (await readCandidateSetIn(context, db, receiptId))!;
  return receiptView(context, db, set);
}
function exactItem(admission: CandidateAdmissionRecord, input: CandidateSubmitInput) {
  if (admission.input.target.name !== input.item.name) throw new StewardError("conflict", "Submit exactly the admitted target");
}
/** Only the claimed system invocation can prove refusal; publication fences exclude competing direct calls. */
async function submissionRefusal<T>(proof: boolean, operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    if (proof && error instanceof StewardError && error.code !== "conflict" && !("reason" in error)) throw new CallError(error.code,
      error.message, "submission_refused");
    throw error;
  }
}
async function freezeItem(context: ModuleContext, admission: CandidateAdmissionRecord, input: CandidateSubmitInput, changes: GitChanges) {
  const item = input.item, target = admission.input.target;
  const root = await ownContent(context, admission.input.submitter.moduleId);
  const moduleId = target.moduleId ?? randomUUID(), versionId = randomUUID();
  if ("commit" in item) {
    const sourceCommit = item.commit;
    return retainGitSource(context, { moduleId, name: item.name, commit: sourceCommit, from: { root, dir: item.dir } }, changes, async repo => {
      const { files, digest } = await readGitMaterial(repo, sourceCommit);
      return { item, target, moduleId, versionId, sourceCommit, hash: moduleGitHash(moduleId, sourceCommit),
        materialDigest: digest, manifest: materialManifest(files, item.name), files };
    });
  }
  const files = await snapshotModuleMaterial(root, item.dir);
  const materialDigest = moduleMaterialDigest(files);
  if (item.materialDigest !== undefined && item.materialDigest !== materialDigest) throw new StewardError("invalid", "Candidate material changed before submission");
  return { item, target, manifest: materialManifest(files, item.name), files, moduleId, versionId, materialDigest,
    hash: materialDigest, sourceCommit: undefined };
}
async function submissionInvocation(db: CandidateDb, workspaceId: string, caller: Caller, input: CandidateSubmitInput) {
  if (caller.kind !== "module") return null;
  return db.moduleInvocation.findFirst({
    where: { workspaceId, caller: `module:${caller.moduleId}`, callerHash: caller.hash,
      targetIdentity: "system:modules", tool: "submit", key: input.requestKey, mode: "sync" },
    select: { id: true, status: true, errorReason: true },
  });
}
function submissionInput(workspaceId: string, caller: Caller, raw: unknown): { input: CandidateSubmitInput; inline?: CandidateAdmissionRecord } {
  if (!raw || typeof raw !== "object" || !("target" in raw)) return { input: parseInput(candidateSubmitInputSchema, raw) };
  const fixed = parseInput(fixedCandidateSubmitInputSchema, raw);
  if (caller.kind !== "module") throw new StewardError("forbidden", "Fixed submission requires a current module submitter");
  const inline: CandidateAdmissionRecord = {
    input: { requestKey: fixed.requestKey, target: fixed.target, submitter: { moduleId: caller.moduleId, hash: caller.hash } },
    issuer: caller, receiptId: null,
  };
  return { inline, input: { item: fixed.item, requestKey: fixed.requestKey,
    admissionId: candidateRequestId("admission", workspaceId, caller, `submit:${candidateDigest(inline.input)}`) } };
}

/** Retain verified material before exposing a runnable version to the checker. */
export async function submitCandidates(
  ports: StewardPorts, workspaceId: string, caller: Caller, raw: unknown,
  { invocationId }: { invocationId?: string } = {},
): Promise<CandidateReceipt> {
  const context = moduleContext(ports, workspaceId);
  const { input, inline } = submissionInput(workspaceId, caller, raw);
  const initial = await ports.db.$transaction(async tx => {
    const previous = await replay(context, tx, caller, input);
    if (previous) return { previous };
    if (invocationId) {
      const invocation = await submissionInvocation(tx, workspaceId, caller, input);
      if (invocation?.id !== invocationId || invocation.status !== "running") throw new StewardError("conflict",
        "Candidate submission invocation is not current");
    }
    const admission = inline ?? await submissionRefusal(!!invocationId, () => authorizedAdmission(context, tx, caller, input.admissionId));
    if (admission.receiptId) throw new StewardError("conflict", "Candidate admission was already consumed");
    exactItem(admission, input);
    await submissionRefusal(!!invocationId, () => assertCandidateAdmissionIn(context, tx, admission, caller));
    return { admission };
  });
  if (initial.previous) return initial.previous;
  // Classify explicit refusals before confinedMaterial translates raw I/O errors.
  const freeze = (changes: GitChanges) => confinedMaterial(() => submissionRefusal(!!invocationId,
    () => freezeItem(context, initial.admission!, input, changes)));
  if ("commit" in input.item) return withMaterialPublication(context.platform, () => withGitChanges(async changes => {
    const previous = await replay(context, ports.db, caller, input);
    if (previous) return previous;
    return publishCandidate(context, caller, input, await freeze(changes), { invocationId, inline });
  }));
  const frozen = await freeze([]);
  // Identity can change while application content is being read. No runnable rows exist yet.
  const completed = inline ? null : await ports.db.$transaction(async tx => {
    const previous = await replay(context, tx, caller, input);
    if (previous) return previous;
    const admission = await submissionRefusal(!!invocationId, () => authorizedAdmission(context, tx, caller, input.admissionId));
    if (admission.receiptId) throw new StewardError("conflict", "Candidate admission was already consumed");
    await submissionRefusal(!!invocationId, () => assertCandidateAdmissionIn(context, tx, admission, caller));
    return null;
  });
  if (completed) return completed;
  return withMaterialPublication(context.platform, async () => {
    await storeVersionMaterial(context.platform, frozen.files);
    return publishCandidate(context, caller, input, frozen, { invocationId, inline });
  });
}

type Frozen = Awaited<ReturnType<typeof freezeItem>>;

async function queueCandidate(db: CandidateDb, workspaceId: string, item: Frozen, report: BuildReport, createdAt: Date) {
  const { moduleId, hash, sourceCommit } = item;
  const retry = "retryReceiptId" in item.item ? item.item.retryReceiptId : undefined;
  const data = { id: item.versionId, moduleId, hash, source: sourceCommit ? "git" : "candidate",
    manifest: json(item.manifest), intent: json(item.item.intent), report: json(report), status: "building", createdAt };
  if (retry) {
    const version = await rejectedGitCandidate(db, item, retry);
    const runtimeDigest = moduleVersionGit(version)?.runtimeDigest;
    if (runtimeDigest && report.git) report.git.runtimeDigest = runtimeDigest;
    await audit(db, { workspaceId, actor: "chrona", kind: item.target.expectedActiveHash === null ? "module_install_retried" : "module_update_retried", subjectId: moduleId,
      details: { receiptId: retry, versionId: version.id, nextVersionId: item.versionId, hash,
        errors: (version.report as BuildReport).errors ?? [] } });
    // A new version ID keeps the original receipt terminal even when this hash becomes active.
    await db.moduleVersion.update({ where: { id: version.id, status: "rejected" }, data: { ...data, report: json(report) } });
    return;
  }
  if (item.target.moduleId === null) await db.module.create({ data: { id: moduleId, workspaceId, name: item.item.name } });
  else await assertNewCandidate(db, workspaceId, moduleId, hash);
  await db.moduleVersion.create({ data });
}

async function rejectedGitCandidate(db: CandidateDb, item: Frozen, retry: string) {
  const { moduleId, hash } = item;
  const version = await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } } });
  if (version?.status !== "rejected" || version.source !== "git" || !item.item.intent.requireApproval) {
    throw new StewardError("conflict", "Only a rejected Git version with a new review can be retried");
  }
  const binding = await db.candidateMember.findUnique({ where: { versionId: version.id }, include: { receipt: true } });
  if (!binding || binding.receipt.state !== "rejected" || binding.receiptId !== retry) {
    throw new StewardError("conflict", "The rejected installation changed or cannot be retried");
  }
  if (item.target.expectedActiveHash === null) {
    await assertInitialInstallRetry(db, await db.module.findUniqueOrThrow({ where: { id: moduleId } }));
  } else if (!retryableUpdate(binding.receipt, item)) {
    throw new StewardError("conflict", "Only failed validation or activation on the same baseline can be retried");
  }
  return version;
}

function retryableUpdate(receipt: { approvalId: string | null; activationFailed: boolean; members: unknown }, item: Frozen) {
  if (!Array.isArray(receipt.members)) return false;
  const previous = receipt.members[0] as CandidateSet["member"] | undefined;
  return previous?.expectedActiveHash === item.target.expectedActiveHash && (!receipt.approvalId || receipt.activationFailed);
}

async function assertNewCandidate(db: CandidateDb, workspaceId: string, moduleId: string, hash: string) {
  const version = await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } }, select: { id: true } });
  const archived = version ? [] : await db.$queryRaw<[{ id: string }] | []>(Prisma.sql`
    SELECT r."id" FROM "CandidateReceipt" r JOIN "CandidateAdmission" a ON a."id" = r."admissionId"
    WHERE a."workspaceId" = ${workspaceId} AND json_extract(r."members", '$[0].moduleId') = ${moduleId}
      AND json_extract(r."members", '$[0].hash') = ${hash} LIMIT 1`);
  if (version || archived.length) throw new StewardError("conflict", "Candidate version already exists; terminal versions cannot be resubmitted");
}

async function publishCandidate(context: ModuleContext, caller: Caller, input: CandidateSubmitInput,
  frozen: Awaited<ReturnType<typeof freezeItem>>,
  { invocationId, inline }: { invocationId?: string; inline?: CandidateAdmissionRecord }) {
  const { ports, workspaceId } = context;
  const commit = frozen.sourceCommit;
  const upstream = commit ? await releaseUpstream(context, frozen.item.name, commit) ??
    (frozen.target.moduleId ? await recordedUpstream(context, frozen.target.moduleId) : undefined) : undefined;
  const git = commit ? { commit, ...(upstream ? { upstream } : {}) } : undefined;
  const report: BuildReport = { tests: [], ...(git ? { git } : {}) };
  const sourceMetadata = git ? { sourceCommit: git.commit } : {};
  return ports.db.$transaction(async tx => {
    const previous = await replay(context, tx, caller, input);
    if (previous) return previous;
    // The routed invocation owns this key until a terminal outcome, and after a
    // proven refusal. Run interruption can leave its handler executing as unknown.
    // Fence publication so direct calls already freezing cannot invalidate proof.
    const invocation = await submissionInvocation(tx, workspaceId, caller, input);
    if (invocation && invocation.id !== invocationId && (
      invocation.status !== "succeeded" && invocation.status !== "failed" || invocation.errorReason === "submission_refused"
    )) throw new StewardError("conflict", "Candidate submission belongs to a routed invocation");
    const admission = inline ?? await authorizedAdmission(context, tx, caller, input.admissionId);
    if (admission.receiptId) throw new StewardError("conflict", "Candidate admission was already consumed");
    await assertCandidateAdmissionIn(context, tx, admission, caller);
    await submissionRefusal(!!invocationId, () => assertCompatible(tx, workspaceId, frozen.manifest.name, frozen.manifest));
    if (inline) await createAdmission(context, tx, input.admissionId, inline);
    const receiptId = candidateRequestId("submission", workspaceId, caller, input.requestKey);
    const set: CandidateSet = {
      receiptId, admissionId: input.admissionId, requestKey: input.requestKey,
      submitter: admission.input.submitter, member: { name: frozen.item.name, moduleId: frozen.moduleId, hash: frozen.hash,
        versionId: frozen.versionId, materialDigest: frozen.materialDigest, expectedActiveHash: frozen.target.expectedActiveHash,
        ...sourceMetadata },
        state: "submitted", approvalId: null,
    };
    await queueCandidate(tx, workspaceId, frozen, report, ports.now());
    await tx.candidateReceipt.create({ data: { id: receiptId, admissionId: input.admissionId, requestKey: input.requestKey,
      requestDigest: candidateDigest(input), state: set.state, approvalId: null, createdAt: ports.now(), members: json([set.member]),
      memberBindings: { create: { versionId: set.member.versionId } } } });
    return receiptView(context, tx, set);
  });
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
async function openGitSource(context: ModuleContext, caller: Caller, input: Extract<CandidateSourceInput, { format: "git" }>) {
  const { db, workspaceId, platform } = context, { moduleId, hash, admissionId, seed } = input;
  const authorize = async (tx: CandidateDb) => {
    await assertCandidateIssuer(tx, workspaceId, caller);
    const module = await assertExternalModule(tx, workspaceId, moduleId, "propose");
    const version = await tx.moduleVersion.findFirst({ where: { moduleId, hash, status: "approved" } });
    if (!version) throw new StewardError("not_found", "Approved application source version not found");
    if (caller.kind === "owner" && !admissionId && !seed) return { module, version };
    if (!admissionId) throw new StewardError("forbidden", "A Git workspace import by an application requires an exact admission");
    const admission = await authorizedAdmission(context, tx, caller, admissionId);
    await assertCandidateAdmissionIn(context, tx, admission, caller);
    if (admission.input.target.moduleId !== moduleId || admission.input.target.expectedActiveHash !== hash || admission.receiptId) {
      throw new StewardError("forbidden", "Git workspace is outside this admission's exact target");
    }
    return { module, version, submitter: admission.input.submitter.moduleId };
  };
  return withMaterialPublication(platform, () => withGitChanges(async changes => {
    const { module, version, submitter } = await db.$transaction(authorize);
    const git = moduleVersionGit(version);
    const baseline = legacyVersionGit(version);
    const selected = await confinedMaterial(async () => {
      if (git) {
        if (seed) throw new StewardError("invalid", "This version already has a Git source commit");
        return git;
      }
      if (module.activeHash !== hash) throw new StewardError("conflict", "Select the active material version for Git onboarding");
      if (baseline && (!seed || seed.commit === baseline.commit)) return baseline;
      if (baseline?.seeded) throw new StewardError("conflict", "Application material already has a verified Git seed");
      const importSource = seed ? { ...seed, root: await ownContent(context, submitter!) } : undefined;
      const commit = await onboardLegacySource(context, { ...module, hash }, changes, importSource);
      const upstream = await releaseUpstream(context, module.name, commit);
      return { commit, ...(importSource ? { seeded: true } : {}), ...(upstream ? { upstream } : {}) };
    });
    const sourceCommit = selected.commit;
    const repository = moduleRepository(platform, moduleId);
    const { digest: materialDigest } = await readPinnedGitMaterial(context, moduleId, sourceCommit, { allowMissingArtifacts: !git });
    const upstream = selected.upstream ?? await recordedUpstream(context, moduleId);
    await db.$transaction(async tx => {
      const { module: current, version: latest } = await authorize(tx);
      if (git || selected === baseline) return;
      if (current.activeHash !== hash) throw new StewardError("conflict", "Select the active material version for Git onboarding");
      const report = { ...(latest.report as BuildReport), legacyGit: selected };
      await tx.moduleVersion.update({ where: { id: latest.id }, data: { report: json(report) } });
    });
    return { moduleId, hash, repository, sourceCommit, materialDigest, ...(upstream ? { upstream } : {}) };
  }));
}

async function onboardLegacySource(context: ModuleContext, module: { id: string; name: string; hash: string }, changes: GitChanges,
  seed?: { root: string; dir: string; commit: string }) {
  const { id: moduleId, hash, name } = module, ref = `refs/chrona/baselines/${hash}`;
  const current = await existingRepository(context, moduleId);
  const baseline = current && await gitRef(current, ref);
  if (seed && seed.commit !== baseline) {
    const files = await retainedLegacySource(context.platform, hash, true);
    return importLegacyGitSeed(context, { moduleId, name, ref: baseline ? undefined : ref }, files, seed, changes);
  }
  if (baseline) {
    await assertPinnedCommit(context, moduleId, baseline);
    const source = await retainedLegacySource(context.platform, hash, true);
    const material = await readGitMaterial(current, baseline, { allowMissingArtifacts: true });
    assertLegacyGitMatch(source, material.sourceFiles);
    return baseline;
  }
  const files = await retainedLegacySource(context.platform, hash, false);
  return createLocalGitBaseline(context, moduleId, ref, files, changes);
}

async function retainedLegacySource(platform: string, hash: string, sourceOnly: boolean) {
  try {
    const source = await readStoredVersionSource(platform, hash);
    if (sourceOnly) return source;
    try {
      const files = await restoreModuleArtifacts(platform, source);
      if (moduleMaterialDigest(files) !== hash) throw new StewardError("conflict", "Retained material differs from the active version");
      return files;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      console.error(JSON.stringify({ component: "module-candidates", event: "legacy.artifact.missing", hash, error: String(error) }));
      return source;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw Object.assign(new StewardError("not_found", "Retained source is missing for this active material version"), { cause: error });
  }
}

type LegacySource = Awaited<ReturnType<typeof readStoredVersionSource>>;
function assertLegacyGitMatch(retained: LegacySource, git: LegacySource) {
  const sourceDigest = (source: LegacySource) => moduleMaterialDigest(source.filter(file => file.path !== MODULE_MATERIAL_FILE));
  if (sourceDigest(retained) !== sourceDigest(git)) throw new StewardError("conflict", "Git baseline does not match the retained active application source");
}

async function importLegacyGitSeed(context: ModuleContext, { moduleId, name, ref }: { moduleId: string; name: string; ref?: string },
  files: LegacySource, seed: { root: string; dir: string; commit: string }, changes: GitChanges) {
  const current = await existingRepository(context, moduleId);
  return retainGitSource(context, { moduleId, name, commit: seed.commit, from: seed }, changes, async repo => {
    const git = await readGitMaterial(repo, seed.commit, { allowMissingArtifacts: true });
    assertLegacyGitMatch(files, git.sourceFiles);
    if (ref) {
      await moduleGit(repo, ["update-ref", ref, seed.commit, "0".repeat(seed.commit.length)]);
      if (current) changes.push(() => moduleGit(repo, ["update-ref", "-d", ref, seed.commit]));
    }
    return seed.commit;
  });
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
