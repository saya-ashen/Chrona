import { basename, dirname, join, relative } from "node:path";
import { constants, renameSync } from "node:fs";
import { chmod, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError } from "../errors";
import type { ModuleContext, ModuleVersion } from "./module-context";
import { readStoredVersionMaterial, moduleMaterialDigest, moduleSourceFiles, snapshotModuleMaterial } from "./module-artifacts";
import { checkoutModule, openModuleDirectory, publishModuleDirectory } from "./module-files";
import { installDependencies } from "./checks/module-dependencies";
import { buildOwnershipError } from "./checks/module-build-ownership";
import { moduleSupervisor } from "./module-supervisor";

export async function versionSource(context: ModuleContext, version: ModuleVersion) {
  const files = moduleSourceFiles(await readStoredVersionMaterial(context.platform, version.hash));
  return { files: files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) })) };
}

export async function readVersionSource(context: ModuleContext, moduleId: string, hash: string) {
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId, hash, module: { workspaceId: context.workspaceId } } });
  if (!version) throw new StewardError("not_found", "Module version not found");
  return (await versionSource(context, version)).files;
}

/** Rollback and source export read the retained CAS, independent of store copies. */
export async function versionMaterial(context: ModuleContext, version: ModuleVersion) {
  const files = await readStoredVersionMaterial(context.platform, version.hash);
  return { sourceFiles: moduleSourceFiles(files), files: files.map(file => ({ ...file, bytes: Buffer.from(file.bytes) })) };
}
/** Same no-replace directory publication used by the CAS; even an empty winner is preserved. */
export async function publishRestoredMaterial(store: string, staging: string, hash: string) {
  const parent = await open(store, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const source = await open(dirname(staging), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      publishModuleDirectory(parent, basename(staging), hash, source);
      await parent.sync();
    } finally { await source.close(); }
  } finally { await parent.close(); }
}
const dependencyRepairs = new Map<string, Promise<void>>();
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

async function prepareVersionCheckout(context: ModuleContext, version: ModuleVersion, source: Awaited<ReturnType<typeof versionMaterial>>,
  verify: (path: string) => Promise<void>, existing?: string) {
  const store = await openModuleDirectory(context.platform, relative(context.platform, context.store), true);
  await store.close();
  const staging = await mkdtemp(join(context.store, ".restore-"));
  ownedRestorations.add(staging);
  try {
    const stagingPath = relative(context.platform, staging);
    await checkoutModule(context.platform, stagingPath, source.files);
    const dependencies = await installDependencies(context, staging, moduleManifestSchema.parse(version.manifest), existing ? "npm" : undefined);
    if (dependencies?.errors.length) throw new StewardError("conflict", `Material dependency restoration failed: ${dependencies.errors.join("; ")}`);
    await verify(stagingPath);
    if (existing) {
      if (!context.ports.packages?.installedNpmDependencies?.(existing)) {
        if (moduleSupervisor(context.ports).hasProcessUsing(version.hash)) throw new StewardError("conflict", "Cannot replace npm dependencies while a module process is using this version");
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
  const source = await versionMaterial(context, version);
  const destination = join(context.store, version.hash), path = relative(context.platform, destination);
  let exists = true;
  try { await lstat(destination); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
  const expected = moduleMaterialDigest(source.files);
  const verify = async (path: string) => {
    if (moduleMaterialDigest(await snapshotModuleMaterial(context.platform, path, { verifyTree: true })) !== expected) throw new StewardError("conflict", "Installed material differs from its approved version; existing files preserved");
  };
  if (!exists) {
    if (!prepare) throw new StewardError("conflict", "Approved material needs preparation before switching versions");
    await prepareVersionCheckout(context, version, source, verify);
  }
  await verify(path);
  if (context.ports.packages?.installedNpmDependencies?.(destination) !== false) return;
  if (!source.files.some(file => file.path === "package.json")) return;
  if (!prepare) throw new StewardError("conflict", "Installed npm dependencies need preparation before switching versions");
  return repairNpmCheckout(context, version, source, verify, destination);
}

async function repairNpmCheckout(context: ModuleContext, version: ModuleVersion, source: Awaited<ReturnType<typeof versionMaterial>>,
  verify: (path: string) => Promise<void>, destination: string) {
  const pending = dependencyRepairs.get(destination);
  if (pending) return pending;
  const repair = prepareVersionCheckout(context, version, source, verify, destination);
  dependencyRepairs.set(destination, repair);
  try { await repair; }
  finally { dependencyRepairs.delete(destination); }
}
export async function readVersionMaterial(context: ModuleContext, moduleId: string, hash: string) {
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId, hash, module: { workspaceId: context.workspaceId } } });
  if (!version) throw new StewardError("not_found", "Module version not found");
  return (await versionMaterial(context, version)).files;
}
