import { basename, dirname, join } from "node:path";
import { lstatSync, renameSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError } from "../errors";
import { moduleVersionGit, type BuildReport, type ModuleContext, type ModuleVersion } from "./module-context";
import { readStoredVersionMaterial, moduleMaterialDigest, moduleSourceFiles, snapshotModuleMaterial, storeVersionMaterial, withMaterialPublication } from "./module-artifacts";
import { checkoutModule, moduleRelativePath, openModuleDirectory, type ModuleFile } from "./module-files";
import { installDependencies } from "./checks/module-dependencies";
import { readPinnedGitMaterial } from "./module-git-material";
import { lockModuleFiles } from "./checks/module-git-build";
import { buildOwnershipError } from "./checks/module-build-ownership";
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
  if (git) return { ...await readPinnedGitMaterial(context, version.moduleId, git.commit), runtimeDigest: git.runtimeDigest };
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
const ownedRestorations = new Set<string>();
export const restoringModuleCheckouts: ReadonlySet<string> = ownedRestorations;

// Keep this move indivisible with respect to the host's synchronous GC mark pass.
function publishDependencies(staging: string, destination: string, directory: string) {
  const installed = join(destination, directory), retired = join(staging, "previous-" + directory);
  let moved = false;
  try { renameSync(installed, retired); moved = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try { renameSync(join(staging, directory), installed); }
  catch (error) {
    if (moved) renameSync(retired, installed);
    throw error;
  }
}

async function prepareVersionCheckout(context: ModuleContext, version: ModuleVersion, source: { files: ModuleFile[] },
  verify: (path: string) => Promise<void>, repair?: { destination: string; only: "npm" | "python" }) {
  await openModuleDirectory(context.platform, moduleRelativePath(context.platform, context.store), true);
  const staging = await mkdtemp(join(context.store, ".restore-"));
  ownedRestorations.add(staging);
  try {
    const stagingPath = moduleRelativePath(context.platform, staging);
    await checkoutModule(context.platform, stagingPath, source.files);
    const dependencies = version.source === "git" ? undefined : await installDependencies(context, staging, moduleManifestSchema.parse(version.manifest), repair?.only);
    if (dependencies?.errors.length) throw new StewardError("conflict", `Material dependency restoration failed: ${dependencies.errors.join("; ")}`);
    await verify(stagingPath);
    if (repair) {
      const { destination: existing, only } = repair;
      if (processUsesModule(context.ports, version.hash)) throw new StewardError("conflict", `Cannot replace ${only} dependencies while a module process is using this version`);
      publishDependencies(staging, existing, only === "python" ? ".venv" : "node_modules");
      return;
    }
    await lockModuleFiles(staging, source.files);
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
  const git = moduleVersionGit(version);
  const expected = git ? git.runtimeDigest : version.hash;
  if (!expected) throw new StewardError("conflict", "Missing verified Git runtime digest");
  const destination = join(context.store, version.hash), path = moduleRelativePath(context.platform, destination);
  const verify = async (path: string) => {
    if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, path, { verifyTree: true })) !== expected) throw new StewardError("conflict", "Installed material differs from its approved version; existing files preserved");
  };
  const missing = !lstatSync(destination, { throwIfNoEntry: false });
  if (missing && !prepare) throw new StewardError("conflict", "Approved material needs preparation before switching versions");
  if (git && !missing) return verify(path);
  const source = { files: await readStoredVersionMaterial(context.platform, expected) };
  if (missing) {
    await prepareVersionCheckout(context, version, source, verify);
  }
  await verify(path);
  if (!git) return ensureDependencies(context, version, source, verify, prepare);
}

async function ensureDependencies(context: ModuleContext, version: ModuleVersion, source: { files: ModuleFile[] },
  verify: (path: string) => Promise<void>, prepare: boolean) {
  const destination = join(context.store, version.hash);
  const packages = context.ports.packages;
  for (const [name, file, check] of [["npm", "package.json", packages?.installedNpmDependencies],
    ["python", "pyproject.toml", packages?.installedPythonDependencies]] as const) {
    if (!source.files.some(item => item.path === file) || check?.(destination) !== false) continue;
    if (!prepare) throw new StewardError("conflict", `Installed ${name} dependencies need preparation before switching versions`);
    await repairCheckout(context, version, source, verify, name);
  }
}
async function repairCheckout(context: ModuleContext, version: ModuleVersion, source: { files: ModuleFile[] },
  verify: (path: string) => Promise<void>, only: "npm" | "python") {
  const destination = join(context.store, version.hash);
  const key = destination + ":" + only;
  const pending = dependencyRepairs.get(key);
  if (pending) return pending;
  const repair = prepareVersionCheckout(context, version, source, verify, { destination, only });
  dependencyRepairs.set(key, repair);
  try { await repair; }
  finally { dependencyRepairs.delete(key); }
}
export async function approvedRuntimeFiles(context: ModuleContext, version: ModuleVersion) {
  if (version.status !== "approved") throw new StewardError("conflict", "Expected approved material");
  return version.source === "git" ? verifiedGitRuntime(context, version) : readStoredVersionMaterial(context.platform, version.hash);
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
    if (!previous) await withMaterialPublication(context.platform, async () => {
      await storeVersionMaterial(context.platform, files);
      const updated = await context.db.$executeRaw`UPDATE "ModuleVersion" SET "report" = json_set("report", '$.git.runtimeDigest', ${digest})
        WHERE "id" = ${version.id} AND "source" = 'git' AND json_extract("report", '$.git.commit') = ${git.commit}`;
      if (!updated) throw new StewardError("conflict", "Git version changed before runtime publication");
    });
    await publishRestoredMaterial(context.store, staging, version.hash);
    version.report = { ...version.report as BuildReport, git: { ...git, runtimeDigest: digest } };
  }
  await verifiedGitRuntime(context, version);
}

export async function readVersionMaterial(context: ModuleContext, moduleId: string, hash: string, { runtime = false } = {}) {
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId, hash, module: { workspaceId: context.workspaceId } } });
  if (!version) throw new StewardError("not_found", "Module version not found");
  if (runtime && version.source === "git") return verifiedGitRuntime(context, version);
  return (await versionMaterial(context, version)).files;
}
