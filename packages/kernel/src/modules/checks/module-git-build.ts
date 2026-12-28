import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { StewardError } from "../../errors";
import { readStoredVersionMaterial } from "../module-artifacts";
import type { ModuleContext } from "../module-context";
import { checkoutModule, moduleRelativePath, type ModuleFile } from "../module-files";

export async function lockModuleFiles(staging: string, files: ModuleFile[]) {
  await Promise.all(files.map(file => chmod(join(staging, file.path), file.executable ? 0o555 : 0o444)));
}

export async function prepareGitRuntime(context: ModuleContext, staging: string, digest?: string) {
  if (!digest) throw new StewardError("invalid", "Git installation requires a prebuilt runtime package");
  const files = await readStoredVersionMaterial(context.platform, digest);
  await checkoutModule(context.platform, moduleRelativePath(context.platform, staging), files);
  await lockModuleFiles(staging, files);
  return digest;
}
