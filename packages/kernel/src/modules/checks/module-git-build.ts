import { chmod, rm } from "node:fs/promises";
import { join } from "node:path";
import { StewardError } from "../../errors";
import { moduleMaterialDigest, readStoredVersionMaterial, snapshotModuleMaterial } from "../module-artifacts";
import { moduleVersionGit, type ModuleContext } from "../module-context";
import { checkoutModule, moduleRelativePath, type ModuleFile } from "../module-files";
import type { readGitMaterial } from "../module-git-material";

export async function targetWebSdk(context: ModuleContext) {
  const provider = await context.db.module.findUnique({ where: { workspaceId_name: { workspaceId: context.workspaceId, name: "web" } } });
  const hash = context.buildTarget ? context.buildTarget.get("web") : provider?.activeHash;
  if (!provider || !hash) throw new StewardError("conflict", "Target Web SDK is missing");
  const version = await context.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: provider.id, hash } } });
  if (version?.status !== "approved") throw new StewardError("conflict", "Target SDK version is not approved");
  const files = await snapshotModuleMaterial(context.platform, join("store", hash), { verifyTree: true });
  if (moduleMaterialDigest(files) !== (moduleVersionGit(version)?.runtimeDigest ?? hash)) {
    throw new StewardError("conflict", "Application build SDK differs from its approved material");
  }
  return join(context.store, hash, "sdk/build-page.js");
}

export async function lockModuleFiles(staging: string, files: ModuleFile[]) {
  await Promise.all(files.map(file => chmod(join(staging, file.path), file.executable ? 0o555 : 0o444)));
}

export async function prepareGitRuntime(context: ModuleContext, staging: string, source: Awaited<ReturnType<typeof readGitMaterial>>, digest?: string) {
  if (digest) {
    const files = await readStoredVersionMaterial(context.platform, digest);
    await checkoutModule(context.platform, moduleRelativePath(context.platform, staging), files);
    await lockModuleFiles(staging, files);
    return digest;
  }
  const build = context.ports.packages?.build;
  if (!build) throw new StewardError("conflict", "Standard package builder unavailable");
  const root = staging + "-source";
  try {
    const webSdk = source.declaration.build.some(step => step.type === "page") ? await targetWebSdk(context) : undefined;
    await rm(root, { recursive: true, force: true });
    await checkoutModule(context.platform, moduleRelativePath(context.platform, root), source.files);
    await build(root, staging, source.declaration, webSdk);
    return moduleMaterialDigest(await snapshotModuleMaterial(context.platform, moduleRelativePath(context.platform, staging), { verifyTree: true }));
  } catch (error) {
    throw new StewardError("invalid", error instanceof Error ? error.message : String(error));
  } finally { await rm(root, { recursive: true, force: true }); }
}
