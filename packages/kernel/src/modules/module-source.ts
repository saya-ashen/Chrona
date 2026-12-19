import { bundledRuntime } from "./module-context";
import { basename, dirname, join } from "node:path";
import { lstatSync, renameSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError } from "../errors";
import { moduleVersionGit, type BuildReport, type ModuleContext, type ModuleVersion } from "./module-context";
import { readStoredVersionMaterial, moduleMaterialDigest, moduleSourceFiles, snapshotModuleMaterial } from "./module-artifacts";
import { checkoutModule, moduleRelativePath, openModuleDirectory, type ModuleFile } from "./module-files";
import { installDependencies } from "./checks/module-dependencies";
import { assertPinnedCommit } from "./module-git";
import { readPinnedGitMaterial } from "./module-git-material";
import { prepareGitRuntime, lockModuleFiles } from "./checks/module-git-build";
import { smokeRun } from "./checks/module-probe";
import { buildOwnershipError, holdBuildOwnership } from "./checks/module-build-ownership";
import { processUsesModule } from "./module-supervisor-state";

export async function versionSource(context: ModuleContext, version: ModuleVersion) {
  const { sourceFiles: files } = await versionMaterial(context, version);
  return { files: files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) })) };
}

export async function readVersionSource(context: ModuleContext, moduleId: string, hash: string) {
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId, hash, module: { workspaceId: context.workspaceId } } });
  if (!version) throw new StewardError("not_found", "Module version not found");
  return (await versionSource(context, version)).files;
}

/** Source and build inputs are independent of installed runtime material. */
export async function versionMaterial(context: ModuleContext, version: ModuleVersion) {
  const git = moduleVersionGit(version);
  if (git) return readPinnedGitMaterial(context, version.moduleId, git.commit);
  const files = await readStoredVersionMaterial(context.platform, version.hash);
  return { sourceFiles: moduleSourceFiles(files), files: files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) })) };
}
/** Same no-replace directory publication used by the CAS; even an empty winner is preserved. */
export async function publishRestoredMaterial(store: string, staging: string, hash: string) {
  const parent = await openModuleDirectory(store);
  const source = await openModuleDirectory(dirname(staging));
  await parent.publish(basename(staging), hash, source);
}
const dependencyRepairs = new Map<string, Promise<void>>();
const gitRestorations = new Map<string, Promise<void>>();
const ownedRestorations = new Set<string>();
export const restoringModuleCheckouts: ReadonlySet<string> = ownedRestorations;

// Keep this move indivisible with respect to the host's synchronous GC mark pass.
function publishNpmDependencies(staging: string, destination: string) {
  const installed = join(destination, "node_modules"), retired = join(staging, "previous-node_modules");
  let moved = false;
  try { renameSync(installed, retired); moved = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try { renameSync(join(staging, "node_modules"), installed); }
  catch (error) {
    if (moved) renameSync(retired, installed);
    throw error;
  }
}

async function prepareVersionCheckout(context: ModuleContext, version: ModuleVersion, source: { files: ModuleFile[] },
  verify: (path: string) => Promise<void>, existing?: string) {
  await openModuleDirectory(context.platform, moduleRelativePath(context.platform, context.store), true);
  const staging = await mkdtemp(join(context.store, ".restore-"));
  ownedRestorations.add(staging);
  try {
    const stagingPath = moduleRelativePath(context.platform, staging);
    await checkoutModule(context.platform, stagingPath, source.files);
    const dependencies = await installDependencies(context, staging, moduleManifestSchema.parse(version.manifest), existing ? "npm" : undefined);
    if (dependencies?.errors.length) throw new StewardError("conflict", `Material dependency restoration failed: ${dependencies.errors.join("; ")}`);
    await verify(stagingPath);
    if (existing) {
      if (!context.ports.packages?.installedNpmDependencies?.(existing)) {
        if (processUsesModule(context.ports, version.hash)) throw new StewardError("conflict", "Cannot replace npm dependencies while a module process is using this version");
        publishNpmDependencies(staging, existing);
      }
      return;
    }
    for (const file of source.files) await chmod(join(staging, file.path), file.executable ? 0o555 : 0o444);
    await publishRestoredMaterial(context.store, staging, version.hash);
  } finally {
    // An installer whose stop is unknown still owns its private directory.
    if (!buildOwnershipError(context, staging)) {
      ownedRestorations.delete(staging);
      await rm(staging, { recursive: true, force: true });
    }
  }
}

export async function ensureVersionMaterial(context: ModuleContext, version: ModuleVersion, { prepare = true } = {}) {
  if (version.source === "git") return ensureGitVersionMaterial(context, version, prepare);
  const source = await versionMaterial(context, version);
  const destination = join(context.store, version.hash), path = moduleRelativePath(context.platform, destination);
  const expected = moduleMaterialDigest(source.files);
  const verify = async (path: string) => {
    if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, path, { verifyTree: true })) !== expected) throw new StewardError("conflict", "Installed material differs from its approved version; existing files preserved");
  };
  if (!lstatSync(destination, { throwIfNoEntry: false })) {
    if (!prepare) throw new StewardError("conflict", "Approved material needs preparation before switching versions");
    await prepareVersionCheckout(context, version, source, verify);
  }
  await verify(path);
  if (context.ports.packages?.installedNpmDependencies?.(destination) !== false) return;
  if (!source.files.some(file => file.path === "package.json")) return;
  if (!prepare) throw new StewardError("conflict", "Installed npm dependencies need preparation before switching versions");
  return repairNpmCheckout(context, version, source, verify, destination);
}

async function repairNpmCheckout(context: ModuleContext, version: ModuleVersion, source: { files: ModuleFile[] },
  verify: (path: string) => Promise<void>, destination: string) {
  const pending = dependencyRepairs.get(destination);
  if (pending) return pending;
  const repair = prepareVersionCheckout(context, version, source, verify, destination);
  dependencyRepairs.set(destination, repair);
  try { await repair; }
  finally { dependencyRepairs.delete(destination); }
}
async function verifiedGitRuntime(context: ModuleContext, version: ModuleVersion) {
  const path = moduleRelativePath(context.platform, join(context.store, version.hash));
  const files = await snapshotModuleMaterial(context.platform, path, { verifyTree: true });
  if (moduleMaterialDigest(files) !== moduleVersionGit(version)?.runtimeDigest) throw new StewardError("conflict", "Installed Git runtime differs from its verified material; existing files preserved");
  return files;
}

export async function publishGitRuntime(context: ModuleContext, version: ModuleVersion, staging: string, files: ModuleFile[]) {
  const digest = moduleMaterialDigest(files);
  const previous = moduleVersionGit(version)?.runtimeDigest;
  if (previous && digest !== previous) throw new StewardError("conflict", "Rebuilt Git runtime differs from its verified material");
  const destination = join(context.store, version.hash);
  if (!lstatSync(destination, { throwIfNoEntry: false })) {
    await lockModuleFiles(staging, files);
    const git = moduleVersionGit(version)!;
    const updated = await context.db.$executeRaw`UPDATE "ModuleVersion" SET "report" = json_set("report", '$.git.runtimeDigest', ${digest})
      WHERE "id" = ${version.id} AND "source" = 'git' AND json_extract("report", '$.git.commit') = ${git.commit}`;
    if (!updated) throw new StewardError("conflict", "Git version changed before runtime publication");
    await publishRestoredMaterial(context.store, staging, version.hash);
    version.report = { ...version.report as BuildReport, git: { ...git, runtimeDigest: digest } };
  }
  await verifiedGitRuntime(context, version);
}

async function restoreGitRuntime(context: ModuleContext, version: ModuleVersion) {
  const source = await versionMaterial(context, version), manifest = moduleManifestSchema.parse(version.manifest);
  if (processUsesModule(context.ports, version.hash)) throw new StewardError("conflict", "Cannot rebuild runtime while a process is using this application version");
  await openModuleDirectory(context.platform, "store", true);
  const staging = await mkdtemp(join(context.store, ".restore-"));
  const path = moduleRelativePath(context.platform, staging);
  ownedRestorations.add(staging);
  try {
    await checkoutModule(context.platform, path, source.files);
    const dependencies = bundledRuntime(version) ? undefined : await installDependencies(context, staging, manifest);
    if (dependencies?.errors.length) throw new StewardError("conflict", `Git runtime dependency restoration failed: ${dependencies.errors.join("; ")}`);
    const files = await prepareGitRuntime(context, staging, source.sourceFiles, manifest.name, moduleVersionGit(version)!);
    const errors = await smokeRun(context, staging, manifest, { moduleId: version.moduleId, hash: version.hash });
    if (errors.length) throw new StewardError("conflict", `Git runtime restoration failed: ${errors.join("; ")}`);
    if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, path, { verifyTree: true })) !== moduleMaterialDigest(files)) {
      throw new StewardError("conflict", "Git runtime changed after its startup check");
    }
    await publishGitRuntime(context, version, staging, files);
  } finally {
    if (!buildOwnershipError(context, staging)) {
      ownedRestorations.delete(staging);
      await rm(staging, { recursive: true, force: true });
    }
  }
}

async function prepareMissingGitRuntime(context: ModuleContext, version: ModuleVersion, destination: string) {
  const pending = gitRestorations.get(destination);
  if (pending) return pending;
  if (lstatSync(destination, { throwIfNoEntry: false })) return;
  const owned = buildOwnershipError(context, destination);
  if (owned) throw owned;
  const restoration = restoreGitRuntime(context, version);
  gitRestorations.set(destination, restoration);
  try { await restoration; }
  catch (error) { holdBuildOwnership(context, destination, error); throw error; }
  finally { gitRestorations.delete(destination); }
}

async function ensureGitVersionMaterial(context: ModuleContext, version: ModuleVersion, prepare: boolean) {
  await assertPinnedCommit(context, version.moduleId, moduleVersionGit(version)!.commit);
  const destination = join(context.store, version.hash);
  if (prepare) {
    await prepareMissingGitRuntime(context, version, destination);
    const current = await context.db.moduleVersion.findUniqueOrThrow({ where: { id: version.id }, select: { report: true } });
    version.report = current.report;
  } else if (!lstatSync(destination, { throwIfNoEntry: false })) {
    throw new StewardError("conflict", "Approved Git runtime needs preparation before switching versions");
  }
  const files = await verifiedGitRuntime(context, version);
  if (bundledRuntime(version) || !files.some(file => file.path === "package.json") || context.ports.packages?.installedNpmDependencies?.(destination) !== false) return;
  if (!prepare) throw new StewardError("conflict", "Installed npm dependencies need preparation before switching versions");
  const verify = async (path: string) => {
    if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, path, { verifyTree: true })) !== moduleVersionGit(version)?.runtimeDigest) {
      throw new StewardError("conflict", "Installed Git runtime differs from its verified material");
    }
  };
  return repairNpmCheckout(context, version, { files }, verify, destination);
}

export async function readVersionMaterial(context: ModuleContext, moduleId: string, hash: string, { runtime = false } = {}) {
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId, hash, module: { workspaceId: context.workspaceId } } });
  if (!version) throw new StewardError("not_found", "Module version not found");
  if (runtime && version.source === "git") return verifiedGitRuntime(context, version);
  return (await versionMaterial(context, version)).files;
}
