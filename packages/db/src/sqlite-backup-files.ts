import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { RestoreConfig } from "./backup-config";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "./sqlite-url";

export const backupDataRoots = ["platform", "sessions", "secrets", "kernels"] as const;

// Installed module dependencies are reproducible, and may contain package-manager symlinks.
const installedDirs = ["node_modules", ".venv", ".chrona"];
// Installed module dependencies, and dependencies or browser profiles in session work directories.
function isReproducibleDirectory(parts: string[]): boolean {
  if (parts.length === 4 && parts[0] === "platform" && parts[1] === "store") return installedDirs.includes(parts[3]!);
  if (parts[0] !== "sessions" || parts.length < 2) return false;
  const name = parts[parts.length - 1]!;
  return name === "node_modules" || name === ".venv" || name.startsWith(".chrome-");
}

// Links and special files cannot be archived. In platform and sessions they point outside the data or are recreated
// (gcroots and package-manager bins), so they are left out and listed; credential roots refuse them.
function assertRegularTree(dataDir: string, path: string, files: string[], omitted: string[], excluded?: Set<string>): void {
  if (excluded && (path === "platform/runtime/git" || localOnly(path, excluded))) return;
  const stat = lstatSync(join(dataDir, path));
  const parts = path.split("/");
  if (stat.isDirectory() && isReproducibleDirectory(parts)) return;
  if (!stat.isDirectory() && !stat.isFile()) {
    if (parts[0] !== "secrets") { omitted.push(path); return; }
    throw new Error("Backup refuses symlinks and special files in secrets.");
  }
  if (!stat.isDirectory() || !kernelCache.test(path)) files.push(path);
  if (stat.isDirectory()) for (const name of readdirSync(join(dataDir, path))) assertRegularTree(dataDir, `${path}/${name}`, files, omitted, excluded);
}

// Long build cache paths are already listed in the verified kernel release identity.
const kernelCache = new RegExp("^kernels/[a-f0-9]{64}/resources/setup/build-cache/");
function archiveName(path: string) {
  if (!kernelCache.test(path)) return path;
  const start = path.indexOf("resources/");
  return path.slice(0, start) + ".cache/" + createHash("sha256").update(path.slice(start)).digest("hex");
}
// ustar stores UTF-8 paths in a 100-byte name and an optional 155-byte directory prefix.
function archivePathFields(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  for (let split = path.lastIndexOf("/"); split > 0; split = path.lastIndexOf("/", split - 1)) {
    const prefix = path.slice(0, split), name = path.slice(split + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new Error(`Backup path exceeds ustar limits: ${path}`);
}

function archiveHeader(path: string, directory: boolean, size: number, mode: number): Buffer {
  const { name, prefix } = archivePathFields(path);
  if (!Number.isSafeInteger(size) || size < 0 || size > 0o77777777777) throw new Error("Backup file exceeds ustar size limits.");
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write(prefix, 345, 155);
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100);
  header.write("0000000\0", 108); // No host user/group identity is needed for private restores.
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.fill(32, 148, 156);
  header[156] = directory ? 53 : 48;
  header.write("ustar\0", 257);
  header.write("00", 263);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

// Kernel release identities include the complete permission mode.
function archiveMode(path: string, mode: number) {
  if (path.startsWith("kernels/")) return mode & 0o777;
  return mode & 0o111 ? 0o700 : 0o600;
}

function writeArchiveEntry(output: number, dataDir: string, path: string, buffer: Buffer, snapshot?: string): void {
  const source = snapshot ?? join(dataDir, path), stat = lstatSync(source);
  if (stat.isDirectory()) {
    writeFileSync(output, archiveHeader(path, true, 0, 0o700));
    return;
  }
  if (!stat.isFile()) throw new Error("Backup source is no longer a regular file.");
  // POSIX flags prevent following a final symlink or blocking on a FIFO swapped in after traversal.
  const flags = process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const input = openSync(source, flags);
  try {
    const opened = fstatSync(input);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Backup source changed while opening.");
    writeFileSync(output, archiveHeader(archiveName(path), false, opened.size, archiveMode(path, opened.mode)));
    let remaining = opened.size;
    while (remaining > 0) {
      const count = readSync(input, buffer, 0, Math.min(remaining, buffer.length), null);
      if (count === 0) throw new Error("Backup source changed while reading.");
      writeFileSync(output, buffer.subarray(0, count));
      remaining -= count;
    }
    const after = fstatSync(input);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error("Backup source changed while reading.");
    writeFileSync(output, Buffer.alloc((512 - opened.size % 512) % 512));
  } finally { closeSync(input); }
}

/** Private databases may still have committed WAL pages after process exit. Archive a
 * checked SQLite snapshot instead of copying a main file separately from its WAL. */
function snapshotDatabases(dataDir: string, files: string[], stage: string) {
  const snapshots = new Map<string, string>();
  for (const path of files) {
    const source = join(dataDir, path);
    if (!lstatSync(source).isFile() || !path.startsWith("platform/data/") || !/\.(db|sqlite|sqlite3)$/i.test(path)) continue;
    const destination = join(stage, String(snapshots.size));
    const db = new Database(source, { readonly: true });
    try { db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`); }
    finally { db.close(); }
    const snapshot = new Database(destination, { readonly: true });
    try {
      const checks = snapshot.query("PRAGMA quick_check").all() as { quick_check: string }[];
      if (checks.length !== 1 || checks[0]?.quick_check !== "ok") throw new Error(`SQLite backup integrity check failed: ${path}`);
    } finally { snapshot.close(); }
    snapshots.set(path, destination);
  }
  return snapshots;
}

const localWebFiles = ["web-host.json", "web-setup-origin.json", "web-setup.json", "secrets/browser-auth/state.json"];
function localOnly(path: string, ids: Set<string>) {
  if (/(?:^|\/)\.env(?:\.|$)/i.test(path) && !/^kernels\/[a-f0-9]{64}\/resources\/\.env\.example$/.test(path)) return true;
  const match = /^platform\/data\/([^/]+)\/(.+)$/.exec(path);
  if (!match || !ids.has(match[1]!)) return false;
  const name = match[2]!;
  return localWebFiles.includes(name) || /^secrets\/browser-auth(?:\/|$)|^\.setup-[\da-f-]{36}$/.test(name);
}
function webIdentities(database?: string) {
  const identities = new Map<string, string>();
  if (!database || !existsSync(database)) return identities;
  const db = new Database(database, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Module'").get()) return identities;
    for (const { id, workspaceId } of db.query<{ id: string; workspaceId: string }, []>("SELECT id,workspaceId FROM Module WHERE name='web'").all()) {
      if (!/^[\w-]+$/.test(id)) throw new Error("Invalid Web module identity");
      identities.set(id, workspaceId);
    }
    return identities;
  } finally { db.close(); }
}
function copyLocalState(dataDir: string, stage: string, relative: string) {
  const source = join(dataDir, relative), target = join(stage, relative);
  const info = lstatSync(source, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || realpathSync(source) !== resolve(source)) throw new Error("Unsafe local authentication state");
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, readFileSync(source), { flag: "wx", mode: 0o600 });
}
export function preserveWebState(files: RestoreDataFiles, source: string, destination: string) {
  const current = webIdentities(destination);
  for (const [id, workspace] of webIdentities(source)) {
    const root = "platform/data/" + id;
    const directory = join(files.stage, root);
    if (existsSync(directory)) for (const name of readdirSync(directory)) {
      if (/^\.setup-[\da-f-]{36}$/.test(name)) rmSync(join(directory, name));
    }
    rmSync(join(directory, "secrets/browser-auth"), { recursive: true, force: true });
    for (const name of localWebFiles) {
      const relative = root + "/" + name;
      rmSync(join(files.stage, relative), { force: true });
      if (current.get(id) === workspace) copyLocalState(files.dataDir, files.stage, relative);
    }
  }
}
// A local kernel trial snapshot rolls back its data, leaving the Manager's release store in place.
export function selectedDataRoots(preserveSecrets?: boolean, transfer?: boolean) {
  if (!preserveSecrets) return backupDataRoots;
  return backupDataRoots.filter(root => root !== "secrets" && (transfer || root !== "kernels"));
}
function collectDataFiles(dataDir: string, preserveSecrets: boolean, database?: string, transfer?: boolean) {
  const excluded = preserveSecrets ? new Set(webIdentities(database).keys()) : undefined;
  const present = selectedDataRoots(preserveSecrets, transfer).filter(root => lstatSync(join(dataDir, root), { throwIfNoEntry: false }) !== undefined);
  const files: string[] = [], omitted: string[] = [];
  for (const root of present) {
    if (!lstatSync(join(dataDir, root)).isDirectory()) throw new Error("Backup roots must be directories.");
    assertRegularTree(dataDir, root, files, omitted, excluded);
  }
  return { files, omitted };
}

function validatePaths(directory: string, files: string[]) {
  const seen = new Set<string>();
  for (const path of files) {
    if (!safePath(path, lstatSync(join(directory, path)).isDirectory(), seen)) throw new Error(`Invalid or unsafe backup path: ${path}`);
    seen.add(path);
    archivePathFields(archiveName(path));
  }
}

export function backupDataFiles(dataDir: string, archivePath: string, preserveSecrets = false, database?: string, configStage?: string): string[] {
  if (existsSync(archivePath)) throw new Error("Backup archive already exists.");
  const { files, omitted } = collectDataFiles(dataDir, preserveSecrets, database, !!configStage);
  validatePaths(dataDir, files);
  const configFiles: string[] = [];
  if (configStage && existsSync(join(configStage, "config"))) {
    assertRegularTree(configStage, "config", configFiles, omitted);
    validatePaths(configStage, configFiles);
  }
  // Secure the exclusively created output before writing any content, including on Windows.
  const output = openSync(archivePath, "wx", 0o600);
  let stage: string | undefined;
  try {
    secureGeneratedPrivateFile(archivePath);
    const buffer = Buffer.alloc(64 * 1024);
    stage = mkdtempSync(join(dirname(archivePath), ".sqlite-snapshots-"));
    const snapshots = snapshotDatabases(dataDir, files, stage);
    for (const path of files) {
      const main = path.replace(/-(wal|shm|journal)$/, "");
      if (main !== path && snapshots.has(main)) continue;
      writeArchiveEntry(output, dataDir, path, buffer, snapshots.get(path));
    }
    for (const path of configFiles) writeArchiveEntry(output, configStage!, path, buffer);
    writeFileSync(output, Buffer.alloc(1024));
  } catch (error) {
    rmSync(archivePath, { force: true });
    throw error;
  } finally {
    closeSync(output);
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
  return omitted;
}

type Entry = { path: string; directory: boolean; mode: number; content: Buffer };

function safePath(path: string, directory: boolean, seen: Set<string>): boolean {
  const parts = path.split("/");
  return (parts[0] === "config" || backupDataRoots.includes(parts[0] as typeof backupDataRoots[number]))
    && !parts.some(part => !part || part === "." || part === ".." || part.includes("\\"))
    && !seen.has(path) && (parts.length > 1 || directory);
}

function safeHeader(header: Buffer, sizeText: string, size: number, remaining: number): boolean {
  const checksum = Number.parseInt(header.subarray(148, 156).toString().split("\0")[0]!.trim(), 8);
  const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
  return checksum === actual && header.subarray(257, 262).toString() === "ustar"
    && /^[0-7]+$/.test(sizeText) && Number.isSafeInteger(size) && size >= 0 && size <= remaining
    && [0, 48, 53].includes(header[156]!) && (header[156] !== 53 || size === 0);
}

/** Only our portable ustar regular files/directories are accepted; no links or extensions. */
function entries(archivePath: string): Entry[] {
  const bytes = readFileSync(archivePath);
  const result: Entry[] = [];
  const seen = new Set<string>();
  let offset = 0;
  const text = (header: Buffer, start: number, length: number) => header.subarray(start, start + length).toString("utf8").split("\0")[0]!;
  for (; offset + 512 <= bytes.length; ) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const sizeText = text(header, 124, 12).trim();
    const size = Number.parseInt(sizeText, 8);
    const type = header[156];
    const prefix = text(header, 345, 155);
    const path = `${prefix ? `${prefix}/` : ""}${text(header, 0, 100)}`.replace(/\/$/, "");
    if (!safeHeader(header, sizeText, size, bytes.length - offset - 512) || !safePath(path, type === 53, seen)) {
      throw new Error("Invalid or unsafe Chrona data archive.");
    }
    seen.add(path);
    result.push({ path, directory: type === 53, mode: Number.parseInt(text(header, 100, 8), 8) & 0o777,
      content: bytes.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (bytes.length < offset + 1024 || !bytes.subarray(offset).every(byte => byte === 0)) throw new Error("Truncated Chrona data archive.");
  return result;
}

export function stageDataFiles(dataDir: string, archivePath: string): string {
  const files = entries(archivePath); // Validate everything before touching the destination.
  ensurePrivateDirectory(dataDir);
  const stage = mkdtempSync(join(dataDir, ".restore-files-"));
  try {
    for (const root of backupDataRoots) mkdirSync(join(stage, root), { mode: 0o700 });
    for (const file of files) {
      const target = join(stage, file.path);
      if (file.directory) mkdirSync(target, { recursive: true, mode: 0o700 });
      else {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, file.content, { flag: "wx", mode: file.mode & 0o111 ? 0o700 : 0o600 });
        if (file.path.startsWith("kernels/") && process.platform !== "win32") chmodSync(target, file.mode);
      }
    }
    return stage;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

export type RestoreDataFiles = {
  dataDir: string;
  stage: string;
  originalRoots: (typeof backupDataRoots[number])[];
  preserveSecrets?: boolean;
  config?: RestoreConfig;
  transfer?: boolean;
};

function* restoreRoots(files: RestoreDataFiles) {
  for (const root of selectedDataRoots(files.preserveSecrets, files.transfer)) {
    yield { root, target: join(files.dataDir, root), staged: join(files.stage, root),
      prior: `${files.stage}-prior-${root}`, original: files.originalRoots.includes(root) };
  }
  if (files.config) {
    const { target, stage, original } = files.config;
    yield { root: "config", target, staged: join(stage, "config"), prior: `${stage}-prior-config`, original };
  }
}

export function cleanupRestoreFiles(files: RestoreDataFiles) {
  if (files.config) rmSync(files.config.stage, { recursive: true, force: true });
  rmSync(files.stage, { recursive: true, force: true });
}

export function replaceDataFiles(files: RestoreDataFiles, onRenamed?: () => void): void {
  for (const { target, staged, prior, original } of restoreRoots(files)) {
    if (original) {
      renameSync(target, prior);
      onRenamed?.();
    }
    renameSync(staged, target);
    onRenamed?.();
  }
}

export function recoverDataFiles(files: RestoreDataFiles, onRenamed?: () => void): void {
  for (const { root, target, staged, prior, original } of restoreRoots(files)) {
    const hasPrior = lstatSync(prior, { throwIfNoEntry: false }) !== undefined;
    if (!original || hasPrior) {
      // A missing staged root means its rename completed, even if the process stopped before returning.
      if (!lstatSync(staged, { throwIfNoEntry: false })) {
        renameSync(target, staged);
        onRenamed?.();
      }
      if (hasPrior) {
        renameSync(prior, target);
        onRenamed?.();
      }
    } else if (!lstatSync(target, { throwIfNoEntry: false }) || !lstatSync(staged, { throwIfNoEntry: false })) {
      throw new Error(`Chrona restore recovery cannot find the original ${root} directory.`);
    }
  }
}
