import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { capture } from "@chrona/runtime-config/workspace";
import { managedSystemSource, moduleSource } from "@chrona/runtime-config/declarations";
import { bundledNames, type SetupName } from "./setup-pins";
import { getChronaConfigDir, getChronaDataDir } from "./start-server";

const binding = () => join(getChronaDataDir(), "config-root");
export function configRoot() {
  if (!process.env.CHRONA_CONFIG_DIR && existsSync(binding())) return readFileSync(binding(), "utf8");
  return resolve(getChronaConfigDir());
}
export async function bindConfig(root: string) {
  process.env.CHRONA_CONFIG_DIR = await realpath(root);
}
export async function rememberConfig(root: string) {
  await bindConfig(root);
  await writeFile(binding(), process.env.CHRONA_CONFIG_DIR!, { mode: 0o600 });
}
export function registerInit(program: Command) {
  program.command("init [directory]")
    .description("Create configuration and local Git history with Web, Chat, Direct and Author enabled")
    .option("--minimal", "Configure only the kernel, with no applications")
    .action((root, options) => initConfig(root ?? configRoot(), options.minimal ? [] : bundledNames));
}
export async function initConfig(root: string, names: readonly SetupName[]) {
  for (const file of ["chrona.lock", "chrona.config.ts"]) {
    if (lstatSync(join(root, file), { throwIfNoEntry: false })) throw new Error(`${file} already exists`);
  }
  const modules = join(root, "modules");
  const existing = lstatSync(modules, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("Expected a modules directory");
    const file = (await readdir(modules)).find(name => name.endsWith(".ts"));
    if (file) throw new Error(`modules/${file} already exists`);
  }
  await (await import("./portable-git")).ensurePortableGit(getChronaDataDir());
  await mkdir(modules, { recursive: true, mode: 0o700 });
  const create = { flag: "wx", mode: 0o600 };
  await writeFile(join(root, "chrona.config.ts"), managedSystemSource(), create);
  for (const name of names) {
    await writeFile(join(modules, `${name}.ts`), moduleSource({}), create);
  }
  const lock = { modules: {} };
  await writeFile(join(root, "chrona.lock"), JSON.stringify(lock, null, 2) + "\n", create);
  await (await import("@chrona/runtime-config/history")).saveConfig(root, await capture(root, {}), lock, "Initial configuration");
}
