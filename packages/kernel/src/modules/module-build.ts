import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { installDependencies } from "./checks/module-dependencies";
import { assertBuildOwnership, buildOwnershipError } from "./checks/module-build-ownership";
import { StewardError } from "../errors";
import { checkoutModule, moduleRelativePath } from "./module-files";
import { publishGitRuntime, publishRestoredMaterial, versionMaterial } from "./module-source";
import { moduleModelSettings } from "../settings";
import { assertExternalModule, ModuleIdentityError } from "./module-identity";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { notifyLifecycle } from "../notify-user";
import { intentSchema, json, moduleVersionGit, requireModule, type ModuleContext, type ModuleVersion, type BuildReport, type Proposal } from "./module-context";
import { checkContinuity } from "./checks/module-continuity";
import { CandidateIdentityError, assertCandidateVersionIn, refreshCandidateReceipt, type CandidateSet } from "./module-candidate-records";
import { audit } from "../audit";
import { smokeRun } from "./checks/module-probe";
import { moduleToolExampleError } from "./module-tool-contract";
import { prepareGitRuntime, lockModuleFiles } from "./checks/module-git-build";

import { assertExactReleaseUpdateIn, ExactReleaseUpdateError } from "./module-exact-release";
import { requestReview, recoverReviews, superseded } from "./module-build-review";

async function stagingFiles(context: ModuleContext, version: ModuleVersion, report: BuildReport, receipt: CandidateSet | null) {
  try {
    const staging = join(context.platform, "staging", version.id);
    assertBuildOwnership(context, staging);
    const source = await versionMaterial(context, version);
    if ("declaration" in source && source.digest !== (receipt?.member.materialDigest ?? report.git?.initialMaterialDigest)) {
      throw new StewardError("conflict", "Git source differs from the fixed submission");
    }
    await rm(staging, { recursive: true, force: true });
    if ("declaration" in source) return source;
    await checkoutModule(context.platform, `staging/${version.id}`, source.files);
    const checked = await snapshotModuleMaterial(context.platform, `staging/${version.id}`, { verifyTree: true });
    if (moduleMaterialDigest(checked) !== moduleMaterialDigest(source.files)) throw new StewardError("conflict",
      "Module staging differs from its immutable material");
    await lockModuleFiles(staging, source.files);
    return source;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof StewardError)) throw error;
    report.tests.push({ stdout: "",
      stderr: error instanceof StewardError ? error.message : "Module source files are missing; build interrupted. Submit the module again.", exitCode: 1 });
    await context.db.moduleVersion.update({ where: { id: version.id }, data: { status: "rejected", report: json(report) } });
    return null;
  }
}
async function installBuild(context: ModuleContext, staging: string, version: ModuleVersion, runtimeHash?: string) {
  const files = await snapshotModuleMaterial(context.platform, moduleRelativePath(context.platform, staging), { verifyTree: true });
  if (runtimeHash && moduleMaterialDigest(files) !== runtimeHash) throw new StewardError("conflict", "Git runtime changed after its startup check");
  await mkdir(context.store, { recursive: true });
  if (version.source === "git") return publishGitRuntime(context, version, staging, files);
  if (moduleMaterialDigest(files) !== version.hash) throw new StewardError("conflict",
    "Checked material changed before installation; existing files preserved");
  await publishRestoredMaterial(context.store, staging, version.hash);
  if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, moduleRelativePath(context.platform, join(context.store, version.hash)), {
    verifyTree: true })) !== version.hash) throw new StewardError("conflict",
    "Installed material differs from its SHA256 identity; existing files preserved");
}
async function modelManifestError(context: ModuleContext, manifest: ReturnType<typeof moduleManifestSchema.parse>) {
  if (!manifest.model) return null;
  const workspace = await context.db.workspace.findUniqueOrThrow({ where: { id: context.workspaceId } });
  const limits = moduleModelSettings(workspace.settings);
  return !limits ? "Module model capability unavailable: configure kernel.moduleModel in the system source before building"
    : manifest.model.maxCalls > limits.maxCallsPerEvent ||
      manifest.model.maxOutputTokens > limits.maxOutputTokens ? "Module model limits exceed owner moduleModel settings" : null;
}
async function validateBuildManifest(context: ModuleContext, version: ModuleVersion,
  manifest: ReturnType<typeof moduleManifestSchema.parse>, report: BuildReport) {
  const { db } = context;
  let error = manifest.tools.map(moduleToolExampleError).find((value): value is string => value !== null) ?? null;
  if (!error) error = await modelManifestError(context, manifest);
  if (!error) return null;
  report.errors = [error];
  await db.moduleVersion.update({ where: { id: version.id }, data: { status: "rejected", report: json(report) } });
  return { moduleId: version.moduleId, hash: version.hash, status: "rejected" as const, report };
}
type BuildStage = "dependencies" | "artifacts" | "checks" | "save" | "review";
export type BuildProgress = (versionId: string, stage: BuildStage) => void;

function buildHasErrors(report: BuildReport) { return Boolean(report.errors?.length); }
async function checkBuildCandidate({ context, module, version, manifest, staging, report, source, progress }: { context: ModuleContext;
  module: Awaited<ReturnType<typeof requireModule>>; version: ModuleVersion; manifest: ReturnType<typeof moduleManifestSchema.parse>;
  staging: string; report: BuildReport; progress: (stage: BuildStage) => void;
  source: NonNullable<Awaited<ReturnType<typeof stagingFiles>>> }): Promise<{ passed: boolean; needsMigration: boolean }> {
  let runtimeHash: string | undefined;
  if ("declaration" in source) {
    progress("artifacts");
    try {
      runtimeHash = await prepareGitRuntime(context, staging, source, source.runtimeDigest);
    } catch (error) {
      if (!(error instanceof StewardError)) throw error;
      console.error(JSON.stringify({ component: "module-build", event: "git_runtime.failed", versionId: version.id, error: error.message }));
      report.errors = [error.message];
      return { passed: false, needsMigration: false };
    }
  } else {
    progress("dependencies");
    const dependencies = await installDependencies(context, staging, manifest);
    if (dependencies) report.dependencies = dependencies.installed;
    if (dependencies?.errors.length) {
      report.errors = dependencies.errors.map(error => error.slice(0, 4000));
      return { passed: false, needsMigration: false };
    }
  }
  progress("checks");
  const continuity = { status: "skipped" as const, reason: "no data", fromSchema: module.dataSchema, toSchema: manifest.data.schema, migrated: false };
  report.continuity = continuity;
  const continuityResult = await checkContinuity(context, staging, module, manifest, continuity);
  let { passed } = continuityResult;
  const { needsMigration } = continuityResult;
  if (passed) report.errors = await smokeRun(context, staging, manifest, { moduleId: module.id, hash: version.hash });
  if (buildHasErrors(report)) passed = false; else delete report.errors;
  // Only engine-owned immutable copies are tested, hashed and installed.
  if (passed) {
    progress("save");
    try { await installBuild(context, staging, version, runtimeHash); }
    catch (error) {
      if (!(error instanceof StewardError)) throw error;
      passed = false; report.errors = [error.message];
    }
  }
  return { passed, needsMigration };
}
async function finishBuild(input: { context: ModuleContext; module: Awaited<ReturnType<typeof requireModule>>; version: ModuleVersion;
  manifest: ReturnType<typeof moduleManifestSchema.parse>; report: BuildReport; checks: Awaited<ReturnType<typeof checkBuildCandidate>>;
  files: NonNullable<Awaited<ReturnType<typeof stagingFiles>>>["sourceFiles"] }): Promise<Proposal> {
  const { context, module, version, report, checks, files } = input;
  const { db } = context, { hash } = version;
  const { passed } = checks;
  const { needsMigration } = checks;
  const status = passed ? "pending_review" : "rejected";
  if (passed) report.checkedActivation = { activeHash: module.activeHash, activationId: module.activationId };
  if (report.git) report.git = moduleVersionGit(version);
  await db.moduleVersion.update({ where: { id: version.id }, data: { report: json(report), status } });
  if (!passed) return { moduleId: module.id, hash, status, report };
  return requestReview(context, { version, module, report, files, needsMigration });
}
async function buildVersion(context: ModuleContext, version: ModuleVersion, progress: (stage: BuildStage) => void): Promise<Proposal> {
  const { db, platform } = context, { hash } = version;
  const staging = join(platform, "staging", version.id);
  const { exactReleaseUpdate } = version.report as BuildReport;
  const git = moduleVersionGit(version);
  const report: BuildReport = { tests: [], ...(exactReleaseUpdate ? { exactReleaseUpdate } : {}), ...(git ? { git } : {}) };
  assertBuildOwnership(context, staging);
  try {
    const module = await assertExternalModule(db, context.workspaceId, version.moduleId, "build");
    await assertExactReleaseUpdateIn(context, db, module.id, report, module);
    const receipt = await assertCandidateVersionIn(context, db, version);
    const manifest = moduleManifestSchema.parse(version.manifest);
    const { prepare } = intentSchema.parse(version.intent);
    const source = await stagingFiles(context, version, report, receipt);
    if (!source) return { moduleId: module.id, hash, status: "rejected", report };
    // Manifest capabilities are checked before dependencies or code can run.
    const invalidManifest = await validateBuildManifest(context, version, manifest, report);
    if (invalidManifest) return invalidManifest;
    const target = prepare ? { ...context, buildTarget: new Map(Object.entries(prepare)) } : context;
    const checks = await checkBuildCandidate({ context: target, module, version, manifest, staging, report, source, progress });
    if (checks.passed) progress("review");
    return await finishBuild({ context, module, version, manifest, report, checks, files: source.sourceFiles });
  } finally { if (!buildOwnershipError(context, staging)) await rm(staging, { recursive: true, force: true }); }
}
async function recoverBuilds(context: ModuleContext, now: Date, lockedVersion?: string) {
  const { db, workspaceId } = context;
  // Audit claim time keeps submission timestamps intact and out of public output.
  await db.$transaction(async tx => {
    const testing = await tx.moduleVersion.findMany({ where: { id: lockedVersion, module: { workspaceId }, status: "testing" } });
    for (const version of testing) {
      if (buildOwnershipError(context, join(context.platform, "staging", version.id))) continue;
      const claim = await tx.audit.findFirst({ where: { workspaceId, kind: "module_build_started", subjectId: version.id }, orderBy: { createdAt: "desc" } });
      // Only setup and stopped-service submission hold the exclusive runtime lock for a specific version.
      if (!lockedVersion && (claim?.createdAt ?? version.createdAt).getTime() > now.getTime() - 15 * 60_000) continue;
      await tx.moduleVersion.updateMany({ where: { id: version.id, status: "testing" }, data: { status: "building" } });
    }
  });
}
async function reportFailure(context: ModuleContext, version: ModuleVersion, result: Proposal) {
  const { db, ports, workspaceId } = context;
  const module = await requireModule(context, db, version.moduleId);
  const versions = await db.moduleVersion.findMany({ where: { moduleId: module.id, status: { in: ["rejected", "pending_review",
    "approved"] } }, orderBy: { createdAt: "desc" } });
  let failures = 0;
  // A superseded version passed its checks: it ends a failure streak like a pending one.
  for (const row of versions) { if (row.status !== "rejected" || superseded(row.report)) break; failures++; }
  if (failures >= 3) {
    // Key streak by preceding successful build; failures may share timestamps.
    await notifyLifecycle(db, ports, workspaceId, `module-build-failed:${module.id}:${versions[failures]?.id ?? "initial"}`, {
      kind: "module-build-failed", app: module.name, module: module.id });
  } else {
    // Keep continuity diagnostics visible even when successful tests printed a lot.
    const summary = result.report.continuity ? { continuity: result.report.continuity } : result.report;
    const publicReport = JSON.stringify(summary, (key, value: unknown) => ["stdout", "stderr"].includes(key) &&
      typeof value === "string" ? value.slice(0, 1500) : value);
    await audit(db, { workspaceId, actor: "chrona", kind: "module_build_failed", subjectId: module.id, details: { versionId: version.id,
      hash: version.hash, report: publicReport.slice(0, 8000) } });
  }
}
export async function buildPending(context: ModuleContext, now = context.ports.now(), progress: BuildProgress = () => {}, versionId?: string) {
  const { db, workspaceId } = context;
  await recoverBuilds(context, now, versionId);
  await recoverReviews(context, versionId);
  const pending = await db.moduleVersion.findMany({ where: { id: versionId, module: { workspaceId }, status: "building" }, orderBy: { createdAt: "asc" }, take: 3 });
  for (const version of pending) {
    const claimed = await db.$transaction(async tx => {
      const changed = await tx.moduleVersion.updateMany({ where: { id: version.id, status: "building" }, data: { status: "testing" } });
      if (changed.count) await tx.audit.create({ data: { workspaceId, actorKey: "chrona", kind: "module_build_started",
        subjectId: version.id, details: {}, createdAt: now } });
      return changed.count > 0;
    });
    if (!claimed) continue;
    let result: Proposal, identityRejected = false;
    try { result = await buildVersion(context, version, progress.bind(null, version.id)); }
    catch (error) {
      if (!(error instanceof ModuleIdentityError || error instanceof ExactReleaseUpdateError || error instanceof CandidateIdentityError)) throw error;
      identityRejected = true;
      console.error(JSON.stringify({ component: "module-build", event: "candidate.rejected", versionId: version.id, error: error.message }));
      const report: BuildReport = { ...(version.report as BuildReport), tests: [], errors: [String(error).slice(0, 4000)] };
      await db.moduleVersion.update({ where: { id: version.id }, data: { status: "rejected", report: json(report) } });
      result = { moduleId: version.moduleId, hash: version.hash, status: "rejected", report };
    }
    await refreshCandidateReceipt(context, version);
    if (result.status === "rejected" && version.source === "provider" && !identityRejected) await reportFailure(context, version, result);
  }
}
