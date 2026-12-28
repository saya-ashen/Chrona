import { MODULE_SOURCE_MAX_BYTES, MODULE_SOURCE_MAX_FILES } from "../../../contracts/src/steward/module-material";
import { StewardError } from "../errors";
import { INSTALLED_DIRS, ModuleSnapshot, openModuleDirectory, type ModuleDirectory, type ModuleFile } from "../modules/module-files";

/** Test trees can be incomplete; production packages require a material record. */
export async function snapshotModule(root: string, path: string): Promise<ModuleFile[]> {
  const snapshot = new ModuleSnapshot();
  const directory = await openModuleDirectory(root, path, false, snapshot), files: ModuleFile[] = [];
  let total = 0;
  async function walk(dir: ModuleDirectory, prefix: string): Promise<void> {
    for (const entry of await dir.entries()) {
      if (!prefix && (entry.name === ".git" || INSTALLED_DIRS.has(entry.name))) continue;
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await walk(await dir.directory(entry.name), relative + "/");
      else {
        if (files.length >= MODULE_SOURCE_MAX_FILES) throw new StewardError("invalid", "Module exceeds file limits");
        const file = await dir.read(entry.name, MODULE_SOURCE_MAX_BYTES - total);
        total += file.bytes.byteLength;
        files.push({ ...file, path: relative });
      }
    }
  }
  await walk(directory, "");
  await snapshot.verify();
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
