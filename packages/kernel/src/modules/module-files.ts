import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { join, parse, relative, resolve, sep } from "node:path";
import { MODULE_SOURCE_MAX_BYTES, MODULE_SOURCE_MAX_FILES } from "../../../contracts/src/steward/module-material";
import { StewardError } from "../errors";
import { publishDirectory } from "./module-publication";

export type ModuleFile = { path: string; bytes: Uint8Array; executable?: boolean };
export const moduleRelativePath = (root: string, path: string) => relative(root, path).split(sep).join("/");
const windows = process.platform === "win32";
const darwin = process.platform === "darwin";
const unsafe = () => new StewardError("forbidden", "Unsafe module file");
const stats = (path: string) => lstat(path, { bigint: true });

function validatePath(path: string) {
  const parts = path.split("/");
  if (path.includes("\\") || Array.from(path).some(char => char.charCodeAt(0) <= 31 || char.charCodeAt(0) === 127) ||
    parts.some(part => !part || part === "." || part === ".." || part.includes(":"))) throw new StewardError("invalid", "Invalid module path");
  for (const part of parts) {
    if (part === ".git" || (windows || darwin) && part.toLowerCase() === ".git") throw new StewardError("invalid", "Invalid module path");
    const stem = part.split(".", 1)[0]!.trimEnd();
    if (windows && (/[<>"|?*]|[ .]$/.test(part) || /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/i.test(stem))) {
      throw new StewardError("invalid", "Invalid Windows module path");
    }
  }
  return parts;
}

function sameEntry(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}
function unchanged(a: BigIntStats, b: BigIntStats) {
  return sameEntry(a, b) && a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
const changed = () => new StewardError("conflict", "Module material changed during snapshot");

/** Detect edits to selected files or replacement of their parent paths during a material read. */
export class ModuleSnapshot {
  constructor(readonly authorDelivery = false) {}
  private checks = new Map<string, () => Promise<boolean>>();
  remember(path: string, stat: BigIntStats, compare = unchanged, key = path) {
    if (!this.checks.has(key)) this.checks.set(key, async () => compare(stat, await stats(path)));
  }
  async verify() {
    for (const check of this.checks.values()) {
      if (!await check().catch(error => { throw Object.assign(changed(), { cause: error }); })) throw changed();
    }
  }
}

async function openDirectory(path: string, create: boolean, snapshot?: ModuleSnapshot) {
  if (create) {
    await mkdir(path).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
  }
  const stat = await stats(path);
  if (!stat.isDirectory()) throw unsafe();
  snapshot?.remember(path, stat, sameEntry);
}

async function syncDirectory(path: string) {
  if (windows) return;
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await file.sync(); } finally { await file.close(); }
}

async function readBoundedBytes(file: Awaited<ReturnType<typeof open>>, size: bigint, limit: number) {
  if (size > BigInt(limit)) throw new StewardError("invalid", "Module exceeds file limits");
  const bytes = Buffer.alloc(Number(size) + 1);
  let length = 0;
  while (length < bytes.length) {
    const read = await file.read(bytes, length, bytes.length - length, null);
    if (!read.bytesRead) break;
    length += read.bytesRead;
  }
  return bytes.subarray(0, length);
}

export class ModuleDirectory {
  constructor(private path: string, private snapshot?: ModuleSnapshot) {}
  async publish(temporary: string, destination: string, source = this) {
    if (validatePath(temporary).length !== 1 || validatePath(destination).length !== 1) throw unsafe();
    const published = publishDirectory(join(source.path, temporary), join(this.path, destination));
    // Persist the winner even when another publisher performed the rename.
    await syncDirectory(this.path);
    return published;
  }
  async directory(path: string, create = false) {
    let target = this.path;
    for (const part of validatePath(path)) {
      target = join(target, part);
      await openDirectory(target, create, this.snapshot);
    }
    return new ModuleDirectory(target, this.snapshot);
  }
  async entries() {
    if (this.snapshot) this.snapshot.remember(this.path, await stats(this.path), unchanged, `${this.path}/.`);
    if (this.snapshot?.authorDelivery) {
      const handle = await open(this.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const pinned = `/proc/self/fd/${handle.fd}`;
        if (await realpath(pinned) !== this.path) throw unsafe();
        return await readdir(pinned, { withFileTypes: true });
      } finally { await handle.close(); }
    }
    return readdir(this.path, { withFileTypes: true });
  }
  async removeEmptyDirectory(name: string) {
    if (validatePath(name).length !== 1) throw unsafe();
    await rmdir(join(this.path, name));
  }
  async sweepDigests(keep: Set<string>) {
    const entries = (await this.entries()).filter(entry => entry.isDirectory());
    for (const entry of entries) {
      if (/^\.gc-[a-f0-9]{64}$/.test(entry.name)) await rm(join(this.path, entry.name), { recursive: true, force: true });
    }
    let removed = 0;
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name) || keep.has(entry.name)) continue;
      const trash = join(this.path, `.gc-${entry.name}`);
      await rename(join(this.path, entry.name), trash);
      await rm(trash, { recursive: true, force: true });
      removed++;
    }
    return removed;
  }
  async verifyTree(paths: Set<string>, prefix = "") {
    for (const entry of await this.entries()) {
      if (!prefix && INSTALLED_DIRS.has(entry.name) && entry.isDirectory()) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory() && [...paths].some(selected => selected.startsWith(path + "/"))) {
        await (await this.directory(entry.name)).verifyTree(paths, path + "/");
      } else if (!entry.isFile() || !paths.has(path)) throw new StewardError("conflict", "Installed material contains undeclared files");
    }
  }
  private async checkOpenedFile(file: Awaited<ReturnType<typeof open>>, target: string, before: BigIntStats) {
    const start = await file.stat({ bigint: true });
    if (!start.isFile() || !sameEntry(before, start)) throw unsafe();
    // Check the opened object before reading: O_NOFOLLOW only guards the last component.
    if (this.snapshot?.authorDelivery && (start.nlink !== 1n || await realpath(`/proc/self/fd/${file.fd}`) !== target)) throw unsafe();
    return start;
  }
  async read(path: string, limit: number): Promise<ModuleFile> {
    const parts = validatePath(path), name = parts.pop()!;
    const directory = parts.length ? await this.directory(parts.join("/")) : this;
    const target = join(directory.path, name);
    const before = await stats(target);
    if (!before.isFile()) throw unsafe();
    const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = await open(target, flags).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw unsafe();
      throw error;
    });
    try {
      const start = await this.checkOpenedFile(file, target, before);
      const bytes = await readBoundedBytes(file, start.size, limit);
      const end = await file.stat({ bigint: true }), current = await stats(target);
      if (BigInt(bytes.length) !== start.size || !unchanged(start, end) || !unchanged(start, current)) throw changed();
      this.snapshot?.remember(target, start);
      return !windows && (start.mode & 0o111n) ? { path, bytes, executable: true } : { path, bytes };
    } finally { await file.close(); }
  }
  /** Prepare and sync privately; only a complete object can become the public winner. */
  async publishImmutable(name: string, bytes: Uint8Array) {
    if (!/^[a-f0-9]{64}$/.test(name)) throw new StewardError("invalid", "Invalid artifact digest");
    const temporary = `.artifact-${randomUUID()}`, path = join(this.path, temporary);
    await mkdir(path, { mode: 0o700 });
    try {
      await new ModuleDirectory(path).write({ path: "bytes", bytes }, 0o444);
      await syncDirectory(path);
      await this.publish(temporary, name);
    } finally { await rm(path, { recursive: true, force: true }); }
  }
  async replace(name: string, bytes: Uint8Array) {
    if (validatePath(name).length !== 1) throw unsafe();
    const path = ".progress-" + randomUUID();
    try {
      await this.write({ path, bytes }, 0o600);
      await rename(join(this.path, path), join(this.path, name));
      await syncDirectory(this.path);
    } finally { await rm(join(this.path, path), { force: true }); }
  }
  async write(file: ModuleFile, mode = file.executable ? 0o755 : 0o644) {
    if (windows && file.executable) throw new StewardError("invalid", "Windows module materials cannot require POSIX executable bits");
    const parts = validatePath(file.path), name = parts.pop()!;
    const directory = parts.length ? await this.directory(parts.join("/"), true) : this;
    const handle = await open(join(directory.path, name), "wx", windows ? 0o644 : mode);
    try {
      await handle.writeFile(file.bytes);
      if (!windows) await handle.chmod(mode);
      await handle.sync();
    } finally { await handle.close(); }
  }
}

export async function openOptionalModuleDirectory(root: string, path: string) {
  try { return await openModuleDirectory(root, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

export async function sweepModuleDirectories(root: string, path: string, keep: Set<string>) {
  const directory = await openOptionalModuleDirectory(root, path);
  return directory ? directory.sweepDigests(keep) : 0;
}

export async function openModuleDirectory(root: string, path?: string, create = false, snapshot?: ModuleSnapshot) {
  let base = resolve(root);
  if (darwin && /^\/(?:tmp|var|etc)(?:\/|$)/.test(base)) base = `/private${base}`;
  const volume = parse(base).root, tail = moduleRelativePath(volume, base);
  if (windows && !/^[a-z]:\\$/i.test(volume)) throw new StewardError("forbidden", "Windows module storage requires a local drive path");
  const anchor = new ModuleDirectory(volume, snapshot);
  const directory = tail ? await anchor.directory(tail) : anchor;
  return path ? directory.directory(path, create) : directory;
}

/** Installed by Chrona, never submitted, hashed or shown in source diffs. */
export const INSTALLED_DIRS = new Set(["node_modules", ".venv", ".chrona"]);
export async function snapshotModule(root: string, path: string): Promise<ModuleFile[]> {
  const snapshot = new ModuleSnapshot();
  const directory = await openModuleDirectory(root, path, false, snapshot), files: ModuleFile[] = [];
  let total = 0;
  async function walk(dir: ModuleDirectory, prefix: string): Promise<void> {
    for (const entry of await dir.entries()) {
      if (!prefix && (entry.name === ".git" || INSTALLED_DIRS.has(entry.name))) continue;
      validatePath(entry.name);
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

/** Write the complete export before rechecking authority and publishing it. */
export async function publishModuleCheckout(root: string, path: string, files: ModuleFile[], authorize: () => Promise<unknown>) {
  const parts = validatePath(path), destination = parts.pop()!;
  const staging = await mkdtemp(join(root, ".checkout-"));
  const temporary = moduleRelativePath(root, staging);
  try {
    await checkoutModule(root, temporary, files);
    const source = await openModuleDirectory(root);
    const parent = parts.length ? await source.directory(parts.join("/"), true) : source;
    const existing = await parent.directory(destination).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    });
    if (existing && (await existing.entries()).length) throw new StewardError("conflict", "Checkout directory must be empty");
    await authorize();
    if (existing) await parent.removeEmptyDirectory(destination);
    try {
      if (!await parent.publish(temporary, destination, source)) throw new StewardError("conflict", "Checkout destination was occupied during publication");
    } catch (error) {
      if (existing) {
        try { await parent.directory(destination, true); }
        catch (restoreError) {
          throw new AggregateError([error, restoreError], "Checkout failed and the empty destination could not be restored", { cause: restoreError });
        }
      }
      throw error;
    }
  } finally { await rm(staging, { recursive: true, force: true }); }
}

export async function checkoutModule(root: string, path: string, files: ModuleFile[]) {
  const seen = new Set<string>();
  for (const file of files) {
    validatePath(file.path);
    if (seen.has(file.path)) throw new StewardError("invalid", "Duplicate module file");
    seen.add(file.path);
  }
  const directory = await openModuleDirectory(root, path, true);
  if ((await directory.entries()).length) throw new StewardError("conflict", "Checkout directory must be empty");
  for (const file of files) await directory.write(file);
}
