import { readdir } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import type { StewardPorts } from "../ports";
import { runtimeMembers } from "../modules/generation-runtime";
import { moduleContext } from "../modules/module-context";
import { ensureVersionMaterial } from "../modules/module-source";

// PATH exposes a whole directory, not individual files. Never add a general asset directory.
export async function verifiedBin(store: string, hash: string, names: string[]) {
  const dir = resolve(store, hash, "bin");
  if (dir.includes(delimiter) || dir.length > 8192) throw Error("Invalid CLI directory");
  const files = await readdir(dir, { withFileTypes: true });
  if (files.length !== names.length || files.some(file => !file.isFile() || !names.includes(file.name) ||
    !Bun.which(file.name, { PATH: dir }))) throw Error("CLI directory must contain exactly the declared executables");
  return dir;
}

export async function moduleCliDirs(ports: StewardPorts, workspaceId: string) {
  const context = moduleContext(ports, workspaceId);
  const modules = (await runtimeMembers(ports.db, { workspaceId })).filter(m => m.manifest.cli);
  const names = modules.flatMap(m => m.manifest.cli!);
  const dirs: string[] = [];
  for (const { id, name, hash, manifest } of modules) {
    const commands = manifest.cli!;
    try {
      if (commands.some(cmd => names.indexOf(cmd) !== names.lastIndexOf(cmd))) throw Error("Duplicate module command");
      if (dirs.length >= 128) throw Error("Too many module command directories");
      const version = await ports.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: id, hash } } });
      await ensureVersionMaterial(context, version, { prepare: false });
      dirs.push(await verifiedBin(context.store, hash, commands));
    } catch (error) {
      console.warn({ component: "module-cli", event: "skipped", module: name, reason: String(error) });
    }
  }
  return dirs;
}
