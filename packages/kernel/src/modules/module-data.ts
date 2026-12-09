import { lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUN_LIMITS } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import type { ModuleContext } from "./module-context";
import { StewardError } from "../errors";

export async function dataEmpty(live: string) {
  try {
    if (!(await lstat(live)).isDirectory()) throw new Error("Unsafe data directory");
    return (await readdir(live)).length === 0;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return true; }
}
export async function copyData(live: string, data: string): Promise<boolean> {
  if (!(await lstat(live)).isDirectory()) throw new Error("Unsafe data directory");
  await mkdir(data, { recursive: true });
  let bytes = 0, count = 0;
  async function copy(relative: string): Promise<boolean> {
    for (const entry of await readdir(join(live, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name, source = join(live, path), target = join(data, path);
      if (entry.isDirectory()) { await mkdir(target); if (!await copy(path)) return false; }
      else if (entry.isFile()) {
        const info = await lstat(source);
        if (!info.isFile()) throw new Error("Unsafe data file");
        if (++count > 5000 || (bytes += info.size) > 50 * 1024 * 1024) return false;
        const content = await readFile(source);
        bytes += content.length - info.size;
        if (bytes > 50 * 1024 * 1024) return false;
        await writeFile(target, content);
      } else throw new Error("Unsafe data file");
    }
    return true;
  }
  return copy("");
}
export async function runOffline(ports: StewardPorts, codeDir: string, dataDir: string, entry: string, input: unknown) {
  return runOfflineLimited(ports, codeDir, dataDir, { entry, input });
}
async function runOfflineLimited(ports: StewardPorts, codeDir: string, dataDir: string, options: { entry: string; input: unknown; timeoutMs?: number }) {
  const { entry, input, timeoutMs = RUN_LIMITS.jobTimeoutMs } = options;
  if (!ports.sandbox?.available || !ports.sandbox.runModule) throw new Error("Sandbox unavailable");
  const result = await ports.sandbox.runModule({ codeDir, dataDir, entry, input, network: false, timeoutMs: Math.min(timeoutMs,
    RUN_LIMITS.jobTimeoutMs), maxOutputBytes: RUN_LIMITS.jobOutputBytes });
  const output = { stdout: result.output.slice(0, RUN_LIMITS.jobOutputBytes), stderr: (result.error ?? "").slice(0,
    RUN_LIMITS.jobOutputBytes), exitCode: result.exitCode ?? 1 };
  return { result, output, succeeded: result.status === "succeeded" && result.exitCode === 0 && Buffer.byteLength(result.output) <= RUN_LIMITS.jobOutputBytes };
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
  else if (!await copyData(live, backup)) throw new Error("Data too large");
  const source = restore ? join(platform, "snapshots", moduleId, `schema-${to}`) : backup;
  if (!await copyData(source, next)) throw new Error("Data too large");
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
