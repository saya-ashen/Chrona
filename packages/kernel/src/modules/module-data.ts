import { constants, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { copyFile, lstat, mkdir, opendir } from "node:fs/promises";
import { join } from "node:path";
import type { ModuleContext } from "./module-context";
import { StewardError } from "../errors";

export async function dataEmpty(live: string) {
  try {
    if (!(await lstat(live)).isDirectory()) throw new Error("Unsafe data directory");
    const directory = await opendir(live);
    try { return await directory.read() === null; } finally { await directory.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return true; }
}
async function copyData(live: string, data: string) {
  if (!(await lstat(live)).isDirectory()) throw new Error("Unsafe data directory");
  await mkdir(data, { recursive: true });
  for await (const entry of await opendir(live)) {
    const source = join(live, entry.name), target = join(data, entry.name);
    if (entry.isDirectory()) await copyData(source, target);
    else if (entry.isFile() && (await lstat(source)).isFile()) {
      await copyFile(source, target, constants.COPYFILE_EXCL);
    } else throw new Error("Unsafe data file");
  }
}

export function snapshotAt(context: ModuleContext, moduleId: string, schema: number) {
  try {
    const info = lstatSync(join(context.platform, "snapshots", moduleId, `schema-${schema}`));
    if (!info.isDirectory()) throw new StewardError("conflict", "Unsafe data snapshot");
    return info.mtime.toISOString();
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return null; }
}
function backupTime(context: ModuleContext, snapshots: string, restore: boolean) {
  let at = context.ports.now().toISOString();
  if (!restore) return at;
  const latest = readdirSync(snapshots).filter(name => name.startsWith("before-rollback-")).sort().at(-1);
  const previous = latest ? Date.parse(latest.slice("before-rollback-".length)) : NaN;
  if (Number.isFinite(previous)) at = new Date(Math.max(context.ports.now().getTime(), previous + 1)).toISOString();
  return at;
}
export type Restore = { schema: number; snapshotAt: string };
export function migrationDirectory(platform: string, moduleId: string, startedAt: Date) {
  return join(platform, "data-next", `${moduleId}.${startedAt.getTime()}`);
}
export async function prepareData(context: ModuleContext, moduleId: string, attempt: string, to: number, restore?: Restore) {
  const { platform } = context, live = join(platform, "data", moduleId);
  const backup = join(attempt, "backup"), next = join(attempt, "data");
  if (restore && snapshotAt(context, moduleId, to) !== restore.snapshotAt) throw new Error("Snapshot changed");
  // Copy only into this attempt's directory. Recovery and successors cannot publish its contents.
  if (restore && await dataEmpty(live)) await mkdir(backup, { recursive: true });
  else await copyData(live, backup);
  const source = restore ? join(platform, "snapshots", moduleId, `schema-${to}`) : backup;
  await copyData(source, next);
}
export function publishDataBackup(context: ModuleContext, moduleId: string, attempt: string,
  schema: { from: number | null; to: number }, restore?: Restore) {
  const snapshots = join(context.platform, "snapshots", moduleId);
  if (restore && snapshotAt(context, moduleId, schema.to) !== restore.snapshotAt) throw new Error("Snapshot changed");
  mkdirSync(snapshots, { recursive: true });
  const at = backupTime(context, snapshots, Boolean(restore));
  const name = restore ? `before-rollback-${at}` : `schema-${schema.from}`;
  const target = join(snapshots, name);
  // Move retired copies aside under ownership; recursive deletion happens with attempt cleanup.
  if (!restore) {
    try { renameSync(target, join(attempt, "retired-backup")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  renameSync(join(attempt, "backup"), target);
  if (restore) {
    const backups = readdirSync(snapshots).filter(entry => entry.startsWith("before-rollback-")).sort().reverse();
    for (const retired of backups.slice(3)) renameSync(join(snapshots, retired), join(attempt, retired));
  }
}
export function recoverDataBackup(platform: string, moduleId: string, attempt: string, from: number | null) {
  const target = join(platform, "snapshots", moduleId, `schema-${from}`);
  if (migrationPathExists(target)) return;
  const retired = join(attempt, "retired-backup");
  if (migrationPathExists(retired)) renameSync(retired, target);
}
export function migrationPathExists(path: string) {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}
