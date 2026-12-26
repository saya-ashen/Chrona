import { lstatSync, type Stats } from "node:fs";
import { mkdir, open, realpath, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { authoredModule, declarationInputs, type Snapshot, validInputPath } from "./declarations";
type Options = { module?: boolean };
export async function readInput(path: string, stat: Stats) {
  const file = await open(path, "r");
  try {
    const opened = await file.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw new Error("Input changed during capture");
    const bytes = Buffer.alloc(opened.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== opened.size || (await file.stat()).mtimeMs !== stat.mtimeMs) throw new Error("Input changed during capture");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead));
  } finally { await file.close(); }
}
async function managedFiles(root: string) {
  const path = join(root, "modules"), info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error("Unsafe managed directory");
  return (await readdir(path)).filter(name => /^[a-z][a-z0-9-]{1,40}\.ts$/.test(name)).sort();
}
function rejectGeneratedManifests(directory: string) {
  for (const file of ["module.json", "meta.json", "chrona-material.json"]) {
    if (lstatSync(join(directory, file), { throwIfNoEntry: false })) throw new Error("Conflicting " + file + " and module.config.ts sources");
  }
}
export async function capture(root: string, options: Options) {
  const directory = await realpath(root);
  const sources: Record<string, string> = Object.create(null), inputs: Record<string, string> = Object.create(null);
  const managed: Record<string, string> = Object.create(null);
  let remaining = 4_000_000, count = 0;
  function checkPath(name: string, text: boolean) {
    if (!validInputPath(name) || (!text && !name.endsWith(".ts")) || name in sources || name in inputs || ++count > 128) {
      throw new Error(`Invalid or duplicate snapshot path: ${name}`);
    }
  }
  async function include(name: string, optional = false, text = false) {
    checkPath(name, text);
    const path = join(directory, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && optional) return;
    if (!stat?.isFile() || stat.size > remaining || await realpath(path) !== path) throw new Error(`Missing, linked or oversized input: ${name}`);
    remaining -= stat.size;
    (text ? inputs : sources)[name] = await readInput(path, stat);
  }
  if (options.module) {
    await include("module.config.ts");
    rejectGeneratedManifests(directory);
    if (authoredModule(sources["module.config.ts"]!)) return { sources, inputs, managed };
    for (const path of ["settings.config.ts", "storage.config.ts", "build.config.ts"]) await include(path, true);
  } else await include("chrona.config.ts");
  const queue = new Set(Object.keys(sources));
  for (const name of queue) {
    const edges = declarationInputs(name, sources[name]!);
    if (edges.managed && !options.module) for (const file of await managedFiles(directory)) {
      const path = "modules/" + file;
      managed[file.slice(0, -3)] = path;
      edges.imports.add(path);
    }
    for (const path of edges.imports) if (!queue.has(path)) {
      await include(path);
      queue.add(path);
    }
    for (const path of edges.texts) if (!Object.hasOwn(inputs, path)) await include(path, false, true);
  }
  return { sources, inputs, managed };
}
export type ApplicationLock = { hash: string; version: string; source: unknown; artifact: string; platform: string; commit?: string };
export type SystemLock = { kernel?: Record<string, unknown>; modules: Record<string, ApplicationLock> };
export function pins(lock: SystemLock) {
  return Object.fromEntries(Object.entries(lock.modules).map(([name, value]) => [name, value.hash]));
}
export async function readLock(root: string) {
  const path = join(await realpath(root), "chrona.lock"), stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 256_000 || await realpath(path) !== path) throw new Error("Unsafe chrona.lock");
  return JSON.parse(await readInput(path, stat)) as SystemLock;
}
export async function lockedCatalog(root: string, catalog: unknown) {
  const lock = await readLock(root);
  return lock ? { ...catalog as object, lock: pins(lock) } : catalog;
}
export async function writeLock(root: string, lock: object) {
  await replaceFile(join(await realpath(root), "chrona.lock"), JSON.stringify(lock, null, 2) + "\n");
}
async function replaceFile(path: string, content: string) {
  const temp = path + "." + crypto.randomUUID();
  try {
    await writeFile(temp, content, { mode: 0o600, flag: "wx", flush: true });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function validateChanges(dir: string, changes: string[], old: Record<string, string>) {
  for (const name of changes) {
    const path = join(dir, name);
    if (!validInputPath(name)) throw new Error("Invalid configuration path " + name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(path)) !== dirname(path)) throw new Error("Linked configuration directory " + name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat ? !stat.isFile() || !Object.hasOwn(old, name) || await readInput(path, stat) !== old[name] : Object.hasOwn(old, name)) {
      throw new Error("Configuration file changed: " + name);
    }
  }
}
export async function writeWorkspace(root: string, before: Snapshot | undefined, snapshot: Snapshot, lock: SystemLock) {
  const dir = await realpath(root);
  const old = { ...before?.sources, ...before?.inputs }, files = { ...snapshot.sources, ...snapshot.inputs };
  const changes = [...new Set([...Object.keys(old), ...Object.keys(files)])].filter(name => old[name] !== files[name]);
  await validateChanges(dir, changes, old);
  const written = [];
  const existing = await readLock(dir);
  try {
    for (const name of changes) {
      if (Object.hasOwn(files, name)) await replaceFile(join(dir, name), files[name]!);
      else await rm(join(dir, name));
      written.push(name);
    }
    if (JSON.stringify(existing) !== JSON.stringify(lock)) await writeLock(dir, lock);
  } catch (error) {
    for (const name of written.reverse()) {
      if (Object.hasOwn(old, name)) await replaceFile(join(dir, name), old[name]!);
      else await rm(join(dir, name));
    }
    throw error;
  }
}
