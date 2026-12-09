import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, type FileHandle } from "node:fs/promises";
import { join, parse, relative, resolve, sep } from "node:path";
import { MODULE_SOURCE_MAX_BYTES, MODULE_SOURCE_MAX_FILES } from "../../../contracts/src/steward/module-material";
import { StewardError } from "../errors";
import { DarwinModuleDirectory } from "./module-files-darwin";
import { assertWindowsModuleName, WindowsModuleDirectory } from "./module-files-windows";

type DirectoryHandle = FileHandle | DarwinModuleDirectory | WindowsModuleDirectory;
type ModuleFileStats = Pick<BigIntStats, "dev" | "ino" | "mode" | "nlink" | "size" | "mtimeNs" | "ctimeNs" | "isDirectory" | "isFile">;

export type ModuleFile = { path: string; bytes: Uint8Array; executable?: boolean };
export const moduleRelativePath = (root: string, path: string) => relative(root, path).split(sep).join("/");
function validatePath(path: string) {
  if (!path || path.startsWith("/") || path.includes("\\") || Array.from(path).some(char => char.charCodeAt(0) <= 31 ||
    char.charCodeAt(0) === 127) || path.split("/").some(part => !part || part === "." || part === ".." || part === ".git" ||
    part.includes(":"))) throw new StewardError("invalid", "Invalid module path");
  const parts = path.split("/");
  if (process.platform === "win32") parts.forEach(assertWindowsModuleName);
  if (process.platform === "darwin" && parts.some(part => part.toLowerCase() === ".git")) {
    throw new StewardError("invalid", "Invalid module path");
  }
  return parts;
}
const unsafe = () => new StewardError("forbidden", "Unsafe module file");
/** Directory descriptors anchor traversal even when a caller renames/replaces a parent. */
function descriptor(handle: FileHandle | WindowsModuleDirectory) {
  if (handle instanceof WindowsModuleDirectory) return handle.path;
  if (process.platform === "linux") return `/proc/self/fd/${handle.fd}`;
  throw new StewardError("forbidden", "Safe module file traversal is unavailable on this host");
}
async function openDirectory(path: string) {
  if (process.platform === "win32") return WindowsModuleDirectory.open(path);
  try { return await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
  catch (error) { if (["ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw unsafe(); throw error; }
}
async function createDirectory(path: string) {
  try { await mkdir(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}
type ReadableFile = Pick<FileHandle, "read"> | ReturnType<DarwinModuleDirectory["readFile"]>;
async function readBoundedBytes(file: ReadableFile, size: number) {
  // An extra byte detects growth without allocating an unbounded input.
  const bytes = Buffer.alloc(size + 1);
  let length = 0;
  while (length < bytes.length) {
    const read = await file.read(bytes, length, bytes.length - length, null);
    if (!read.bytesRead) break;
    length += read.bytesRead;
  }
  return bytes.subarray(0, length);
}
async function openReadFile(target: string) {
  try { return await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ELOOP") throw unsafe(); throw error; }
}
function boundedFileSize(stat: ModuleFileStats, limit: number) {
  if (stat.size > BigInt(limit)) throw new StewardError("invalid", "Module exceeds file limits");
  return Number(stat.size);
}
const regularFile = (stat: ModuleFileStats) => stat.isFile() && stat.nlink === 1n;
const sameFile = (a: ModuleFileStats, b: ModuleFileStats) => a.ino === b.ino && a.dev === b.dev;
const fingerprint = (stat: ModuleFileStats) => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
function assertStableRead(start: ModuleFileStats, end: ModuleFileStats, current: ModuleFileStats, length: number) {
  if (BigInt(length) !== start.size || !regularFile(end) || !regularFile(current) || fingerprint(start) !== fingerprint(end) ||
    fingerprint(start) !== fingerprint(current)) throw new StewardError("conflict", "Module file changed during snapshot");
}
/** Keep every selected file and its ancestors anchored until the complete read is verified. */
export class ModuleSnapshot {
  private directories = new Map<string, DirectoryHandle>();
  private checks = new Map<string, () => boolean | Promise<boolean>>();
  rememberWindowsFile(directory: WindowsModuleDirectory, name: string, identity: string) {
    const key = `file:${join(directory.path, name)}`;
    if (!this.checks.has(key)) this.checks.set(key, () => directory.matches(name, identity));
  }
  async directory(path: string, parent?: WindowsModuleDirectory, name?: string, create = false) {
    const cached = this.directories.get(path);
    if (cached) return cached;
    if (parent && name) {
      const handle = parent.directory(name, create);
      this.directories.set(path, handle);
      return handle;
    }
    const before = await lstat(path, { bigint: true }), handle = await openDirectory(path);
    const current = await handle.stat({ bigint: true });
    if (!before.isDirectory() || !sameFile(before, current)) { await handle.close(); throw unsafe(); }
    this.directories.set(path, handle);
    this.checks.set(path, async () => sameFile(current, await lstat(path, { bigint: true })));
    return handle;
  }
  darwinRoot() {
    const cached = this.directories.get("/");
    if (cached instanceof DarwinModuleDirectory) return cached;
    const handle = DarwinModuleDirectory.root();
    this.directories.set("/", handle);
    return handle;
  }
  darwinDirectory(parent: DarwinModuleDirectory, name: string) {
    const key = `fd:${parent.fd}/${name}`;
    const cached = this.directories.get(key);
    if (cached) return cached;
    const before = parent.stat(name), handle = parent.directory(name);
    try {
      const current = handle.stat();
      if (!before.isDirectory() || !sameFile(before, current)) throw unsafe();
      this.directories.set(key, handle);
      this.checks.set(key, () => sameFile(current, parent.stat(name)));
      return handle;
    } catch (error) { handle.close(); throw error; }
  }
  remember(path: string, stat: ModuleFileStats, current: () => ModuleFileStats | Promise<ModuleFileStats> = () => lstat(path, { bigint: true })) {
    // Retain the first fingerprint even if the same path is read again.
    const key = `file:${path}`;
    if (!this.checks.has(key)) this.checks.set(key, async () => fingerprint(stat) === fingerprint(await current()));
  }
  async verify() {
    for (const check of this.checks.values()) {
      let unchanged: boolean;
      try { unchanged = await check(); }
      catch (error) { throw Object.assign(new StewardError("conflict", "Module material changed during snapshot"), { cause: error }); }
      if (!unchanged) throw new StewardError("conflict", "Module material changed during snapshot");
    }
  }
  async close() { for (const handle of [...this.directories.values()].reverse()) await handle.close(); }
}
/** Native no-replace flags preserve even an empty existing winner for caller verification. */
function publishLinuxDirectory(parent: FileHandle, temporary: string, destination: string, sourceParent: FileHandle) {
  for (const name of process.platform === "linux" ? ["libc.so.6", "libc.so"] : []) {
    let library;
    try { library = dlopen(name, {
      renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      __errno_location: { args: [], returns: FFIType.ptr },
    }); } catch (error) {
      console.error(JSON.stringify({ component: "module-files", event: "publication.library_unavailable", library: name, error: String(error) }));
      continue;
    }
    try {
      const from = Buffer.from(`${temporary}\0`), to = Buffer.from(`${destination}\0`);
      if (library.symbols.renameat2(sourceParent.fd, ptr(from), parent.fd, ptr(to), 1) === 0) return;
      if (read.i32(library.symbols.__errno_location()!) === 17) return; // Caller verifies the complete existing winner.
      throw new StewardError("conflict", "Atomic artifact publication failed");
    } finally { library.close(); }
  }
  throw new StewardError("forbidden", "Atomic artifact publication is unavailable on this host");
}
export class ModuleDirectory {
  constructor(private handle: DirectoryHandle, private snapshot?: ModuleSnapshot) {}
  async publish(temporary: string, destination: string, source = this) {
    if (validatePath(temporary).length !== 1 || validatePath(destination).length !== 1) throw unsafe();
    if (this.handle instanceof WindowsModuleDirectory && source.handle instanceof WindowsModuleDirectory) {
      // Windows has no directory fsync. File contents are flushed before publication.
      return this.handle.publish(temporary, destination, source.handle);
    }
    if (this.handle instanceof WindowsModuleDirectory || source.handle instanceof WindowsModuleDirectory) throw unsafe();
    if (this.handle instanceof DarwinModuleDirectory && source.handle instanceof DarwinModuleDirectory) {
      this.handle.publish(temporary, destination, source.handle);
    } else {
      if (this.handle instanceof DarwinModuleDirectory || source.handle instanceof DarwinModuleDirectory) throw unsafe();
      publishLinuxDirectory(this.handle, temporary, destination, source.handle);
    }
    await this.handle.sync();
  }
  async close() { if (!this.snapshot) await this.handle.close(); }
  async directory(path: string, create = false): Promise<ModuleDirectory> {
    const parts = validatePath(path);
    let parent = this.handle, owned: DirectoryHandle | undefined;
    try {
      for (const part of parts) {
        const next = await this.openChild(parent, part, create);
        if (!this.snapshot) await owned?.close();
        parent = owned = next;
      }
      return new ModuleDirectory(owned!, this.snapshot);
    } catch (error) { if (!this.snapshot) await owned?.close(); throw error; }
  }
  private async openChild(parent: DirectoryHandle, name: string, create: boolean) {
    if (parent instanceof DarwinModuleDirectory) {
      if (create) parent.mkdir(name, 0o777, true);
      return this.snapshot ? this.snapshot.darwinDirectory(parent, name) : parent.directory(name);
    }
    const target = join(descriptor(parent), name);
    if (parent instanceof WindowsModuleDirectory) {
      return this.snapshot ? this.snapshot.directory(target, parent, name, create) : parent.directory(name, create);
    }
    if (create) await createDirectory(target);
    return this.snapshot ? this.snapshot.directory(target) : openDirectory(target);
  }
  async entries() {
    if (this.handle instanceof WindowsModuleDirectory) return this.handle.entries();
    if (this.handle instanceof DarwinModuleDirectory) {
      const handle = this.handle;
      if (this.snapshot) this.snapshot.remember(`fd:${handle.fd}/.`, handle.stat(), () => handle.stat());
      return handle.entries();
    }
    const target = `${descriptor(this.handle)}/.`;
    if (this.snapshot) this.snapshot.remember(target, await this.handle.stat({ bigint: true }));
    return readdir(target, { withFileTypes: true });
  }
  private async removeChild(name: string) {
    if (this.handle instanceof DarwinModuleDirectory) return this.handle.remove(name);
    await rm(join(descriptor(this.handle), name), { recursive: true, force: true });
  }
  private async renameChild(from: string, to: string) {
    if (this.handle instanceof DarwinModuleDirectory) return this.handle.rename(from, to);
    const parent = descriptor(this.handle);
    await rename(join(parent, from), join(parent, to));
  }
  async sweepDigests(keep: Set<string>) {
    const entries = (await this.entries()).filter(entry => entry.isDirectory());
    for (const entry of entries) {
      if (/^\.gc-[a-f0-9]{64}$/.test(entry.name)) await this.removeChild(entry.name);
    }
    let removed = 0;
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name) || keep.has(entry.name)) continue;
      const trash = `.gc-${entry.name}`;
      await this.renameChild(entry.name, trash);
      await this.removeChild(trash);
      removed++;
    }
    return removed;
  }
  async verifyTree(paths: Set<string>, prefix = "") {
    for (const entry of await this.entries()) {
      if (!prefix && INSTALLED_DIRS.has(entry.name) && entry.isDirectory()) continue;
      const path = prefix + entry.name;
      if (entry.isDirectory() && [...paths].some(selected => selected.startsWith(path + "/"))) {
        const child = await this.directory(entry.name);
        try { await child.verifyTree(paths, path + "/"); } finally { await child.close(); }
      } else if (!entry.isFile() || !paths.has(path)) throw new StewardError("conflict", "Installed material contains undeclared files");
    }
  }
  async read(path: string, limit: number): Promise<ModuleFile> {
    const parts = validatePath(path), name = parts.pop()!;
    if (!parts.length) return this.readFile(name, path, limit);
    const directory = await this.directory(parts.join("/"));
    try { return await directory.readFile(name, path, limit); } finally { await directory.close(); }
  }
  private async readFile(name: string, path: string, limit: number): Promise<ModuleFile> {
    const handle = this.handle;
    if (handle instanceof WindowsModuleDirectory) {
      const { bytes, identity } = handle.read(name, limit);
      this.snapshot?.rememberWindowsFile(handle, name, identity);
      return { path, bytes };
    }
    const target = handle instanceof DarwinModuleDirectory ? `fd:${handle.fd}/${name}` : join(descriptor(handle), name);
    const stat = () => handle instanceof DarwinModuleDirectory ? handle.stat(name) : lstat(target, { bigint: true });
    const before = await stat();
    if (!regularFile(before)) throw unsafe();
    const file = handle instanceof DarwinModuleDirectory ? handle.readFile(name) : await openReadFile(target);
    try {
      const start = await file.stat({ bigint: true });
      if (!regularFile(start) || !sameFile(start, before)) throw unsafe();
      const bytes = await readBoundedBytes(file, boundedFileSize(start, limit));
      const end = await file.stat({ bigint: true }), current = await stat();
      assertStableRead(start, end, current, bytes.length);
      this.snapshot?.remember(target, start, stat);
      return start.mode & 0o111n ? { path, bytes, executable: true } : { path, bytes };
    } finally { await file.close(); }
  }
  /** Prepare and sync privately; only a complete object can become the public winner. */
  async publishImmutable(name: string, bytes: Uint8Array) {
    if (!/^[a-f0-9]{64}$/.test(name)) throw new StewardError("invalid", "Invalid artifact digest");
    const temporary = `.artifact-${randomUUID()}`;
    if (this.handle instanceof WindowsModuleDirectory) this.handle.directory(temporary, true).close();
    else if (this.handle instanceof DarwinModuleDirectory) this.handle.mkdir(temporary, 0o700);
    else await mkdir(join(descriptor(this.handle), temporary), { mode: 0o700 });
    try {
      const directory = await this.directory(temporary);
      try {
        await directory.write({ path: "bytes", bytes }, 0o444);
        if (!(directory.handle instanceof WindowsModuleDirectory)) await directory.handle.sync();
      } finally { await directory.close(); }
      await this.publish(temporary, name);
    } finally { await this.removeChild(temporary); }
  }
  async write(file: ModuleFile, mode = file.executable ? 0o755 : 0o644) {
    if (process.platform === "win32" && file.executable) throw new StewardError("invalid", "Windows module materials cannot require POSIX executable bits");
    const parts = validatePath(file.path), name = parts.pop()!;
    const directory = parts.length ? await this.directory(parts.join("/"), true) : this;
    try {
      if (directory.handle instanceof WindowsModuleDirectory) return directory.handle.write(name, file.bytes);
      const handle = directory.handle instanceof DarwinModuleDirectory ? directory.handle.writeFile(name, mode) :
        await open(join(descriptor(directory.handle), name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
          constants.O_NOFOLLOW, mode);
      try { await handle.writeFile(file.bytes); await handle.chmod(mode); await handle.sync(); } finally { await handle.close(); }
    } finally { if (directory !== this) await directory.close(); }
  }
}
export async function openOptionalModuleDirectory(root: string, path: string) {
  try { return await openModuleDirectory(root, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function sweepModuleDirectories(root: string, path: string, keep: Set<string>) {
  const directory = await openOptionalModuleDirectory(root, path);
  if (!directory) return 0;
  try { return await directory.sweepDigests(keep); }
  finally { await directory.close(); }
}

async function openSnapshotRoot(base: string, snapshot: ModuleSnapshot) {
  const volume = parse(base).root;
  const anchor = new ModuleDirectory(await snapshot.directory(volume), snapshot);
  const relative = base.slice(volume.length).replaceAll(process.platform === "win32" ? "\\" : "/", "/");
  return relative ? anchor.directory(relative) : anchor;
}

async function openDarwinRoot(base: string, snapshot?: ModuleSnapshot) {
  const handle = snapshot ? snapshot.darwinRoot() : DarwinModuleDirectory.root();
  const root = new ModuleDirectory(handle, snapshot);
  if (base === "/") return root;
  try { return await root.directory(handle.rootPath(base)); } finally { await root.close(); }
}

async function openModuleRoot(base: string, snapshot?: ModuleSnapshot) {
  if (process.platform === "darwin") return openDarwinRoot(base, snapshot);
  if (snapshot) return openSnapshotRoot(base, snapshot);
  const before = await lstat(base, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink() || (process.platform !== "win32" && await realpath(base) !== base)) throw unsafe();
  const handle = await openDirectory(base), current = await handle.stat({ bigint: true });
  if (current.ino !== before.ino || current.dev !== before.dev) { await handle.close(); throw unsafe(); }
  return new ModuleDirectory(handle);
}

export async function openModuleDirectory(root: string, path?: string, create = false, snapshot?: ModuleSnapshot) {
  const directory = await openModuleRoot(resolve(root), snapshot);
  if (!path) return directory;
  try { return await directory.directory(path, create); } finally { await directory.close(); }
}
/** Installed by Chrona, never submitted, hashed or shown in source diffs. */
export const INSTALLED_DIRS = new Set(["node_modules", ".venv", ".chrona"]);
export async function snapshotModule(root: string, path: string): Promise<ModuleFile[]> {
  const directory = await openModuleDirectory(root, path), files: ModuleFile[] = [];
  let total = 0;
  async function walk(dir: ModuleDirectory, prefix: string): Promise<void> {
    for (const entry of await dir.entries()) {
      if (!prefix && (entry.name === ".git" || INSTALLED_DIRS.has(entry.name))) continue;
      validatePath(entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) {
        const child = await dir.directory(entry.name);
        try { await walk(child, relative + "/"); } finally { await child.close(); }
      } else {
        if (files.length >= MODULE_SOURCE_MAX_FILES) throw new StewardError("invalid", "Module exceeds file limits");
        const file = await dir.read(entry.name, MODULE_SOURCE_MAX_BYTES - total);
        total += file.bytes.byteLength;
        files.push({ ...file, path: relative });
      }
    }
  }
  try { await walk(directory, ""); } finally { await directory.close(); }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
export async function checkoutModule(root: string, path: string, files: ModuleFile[]) {
  // Validate every path before creating anything.
  const seen = new Set<string>();
  for (const file of files) {
    validatePath(file.path);
    if (seen.has(file.path)) throw new StewardError("invalid", "Duplicate module file");
    seen.add(file.path);
  }
  const directory = await openModuleDirectory(root, path, true);
  try {
    if ((await directory.entries()).length) throw new StewardError("conflict", "Checkout directory must be empty");
    for (const file of files) await directory.write(file);
  } finally { await directory.close(); }
}
