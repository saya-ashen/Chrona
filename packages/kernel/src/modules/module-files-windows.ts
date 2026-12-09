import { dlopen, FFIType as F, ptr } from "bun:ffi";
import { join, parse, resolve, toNamespacedPath } from "node:path";
import { lstat } from "node:fs/promises";
import { StewardError } from "../errors";

const DIRECTORY = 0x10;
const REPARSE_POINT = 0x400;
const READ_ATTRIBUTES = 0x80;
const READ_DATA = 1;
const GENERIC_WRITE = 0x40000000;
const DELETE = 0x10000;
const SYNCHRONIZE = 0x100000;
const SHARE_READ = 1;
const SHARE_WRITE = 2;
const FILE_OPEN = 1;
const FILE_CREATE = 2;
const FILE_OPEN_IF = 3;
const NOT_FOUND = new Set([2, 3]);
const ALREADY_EXISTS = new Set([80, 183]);

function loadWindowsFiles() {
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: [F.ptr, F.u32, F.u32, F.ptr, F.u32, F.u32, F.u64], returns: F.u64 },
    GetFileInformationByHandle: { args: [F.u64, F.ptr], returns: F.i32 },
    ReadFile: { args: [F.u64, F.ptr, F.u32, F.ptr, F.ptr], returns: F.i32 },
    WriteFile: { args: [F.u64, F.ptr, F.u32, F.ptr, F.ptr], returns: F.i32 },
    FlushFileBuffers: { args: [F.u64], returns: F.i32 },
    CloseHandle: { args: [F.u64], returns: F.i32 },
    GetLastError: { args: [], returns: F.u32 },
  });
  const nt = dlopen("ntdll.dll", {
    NtCreateFile: { args: [F.ptr, F.u32, F.ptr, F.ptr, F.ptr, F.u32, F.u32, F.u32, F.u32, F.ptr, F.u32], returns: F.i32 },
    NtQueryDirectoryFile: { args: [F.u64, F.u64, F.ptr, F.ptr, F.ptr, F.ptr, F.u32, F.u32, F.u8, F.ptr, F.u8], returns: F.i32 },
    NtSetInformationFile: { args: [F.u64, F.ptr, F.ptr, F.u32, F.u32], returns: F.i32 },
    RtlNtStatusToDosError: { args: [F.i32], returns: F.u32 },
  });
  return { ...kernel.symbols, ...nt.symbols };
}
let library: ReturnType<typeof loadWindowsFiles> | undefined;
const api = () => library ??= loadWindowsFiles();
const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const unsafe = () => new StewardError("forbidden", "Unsafe Windows module path");
function fileError(operation: string, error: number) {
  if (NOT_FOUND.has(error)) return Object.assign(new Error(`${operation} failed (Win32 ${error})`), { code: "ENOENT" });
  if (error === 1920 || error === 4395 || error === 267) return unsafe();
  return new StewardError("conflict", `${operation} failed (Win32 ${error})`);
}

export function assertWindowsModuleName(name: string) {
  const stem = name.split(".", 1)[0]!.trimEnd();
  if (/[<>:"|?*]|[ .]$/.test(name) || name.toLowerCase() === ".git" || /^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/i.test(stem)) {
    throw new StewardError("invalid", "Invalid Windows module path");
  }
}

function fileInformation(handle: bigint) {
  const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
  if (!api().GetFileInformationByHandle(handle, info)) throw fileError("Inspecting module path", api().GetLastError());
  return info;
}

function checkedHandle(handle: bigint, directory: boolean) {
  try {
    const info = fileInformation(handle), attributes = info.readUInt32LE(0);
    if (attributes & REPARSE_POINT || !!(attributes & DIRECTORY) !== directory) throw unsafe();
    if (!directory && info.readUInt32LE(40) !== 1) throw unsafe();
    return handle;
  } catch (error) { api().CloseHandle(handle); throw error; }
}

/** Resolve one component against a handle with OBJ_DONT_REPARSE. Layouts are Windows x64. */
function openAt(parent: bigint, name: string, directory: boolean, disposition: number, access: number) {
  const text = wide(name), unicode = Buffer.alloc(16), attributes = Buffer.alloc(48);
  unicode.writeUInt16LE(text.length - 2, 0);
  unicode.writeUInt16LE(text.length, 2);
  unicode.writeBigUInt64LE(BigInt(ptr(text)), 8);
  attributes.writeUInt32LE(attributes.length, 0);
  attributes.writeBigUInt64LE(parent, 8);
  attributes.writeBigUInt64LE(BigInt(ptr(unicode)), 16);
  attributes.writeUInt32LE(0x1040 /* OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE */, 24);
  const handle = Buffer.alloc(8), statusBlock = Buffer.alloc(16);
  const options = 0x00200020 /* FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT */ |
    (directory ? 1 /* FILE_DIRECTORY_FILE */ : 0x40 /* FILE_NON_DIRECTORY_FILE */);
  const sharing = directory ? SHARE_READ | SHARE_WRITE : SHARE_READ;
  const native = api();
  const status = native.NtCreateFile(handle, access | READ_ATTRIBUTES | SYNCHRONIZE, attributes, statusBlock,
    null, 0, sharing, disposition, options, null, 0);
  // Both buffers are referenced by native pointers stored in `attributes`.
  if ((status >>> 0) === 0xc000050b /* STATUS_REPARSE_POINT_ENCOUNTERED */) throw unsafe();
  if (status < 0) throw fileError("Opening module path", native.RtlNtStatusToDosError(status));
  return checkedHandle(handle.readBigUInt64LE(), directory);
}

function fingerprint(info: Buffer) {
  // Reading may change the last-access time. The remaining fields bind identity, size, links and modification time.
  return info.subarray(0, 12).toString("hex") + info.subarray(20).toString("hex");
}

type DirectoryPin = { handle: bigint; references: number };

export class WindowsModuleDirectory {
  private constructor(readonly path: string, private pins: DirectoryPin[]) {}

  private get handle() { return this.pins.at(-1)!.handle; }

  static open(path: string) {
    const absolute = resolve(path), root = parse(absolute).root;
    if (!/^[a-z]:\\$/i.test(root)) throw new StewardError("forbidden", "Windows module storage requires a local drive path");
    const native = api();
    const handle = native.CreateFileW(wide(toNamespacedPath(root)), READ_DATA | READ_ATTRIBUTES, SHARE_READ | SHARE_WRITE,
      null, 3 /* OPEN_EXISTING */, 0x02200000 /* BACKUP_SEMANTICS | OPEN_REPARSE_POINT */, 0n);
    if (handle === 0xffff_ffff_ffff_ffffn) throw fileError("Opening module volume", native.GetLastError());
    let current = new WindowsModuleDirectory(root, [{ handle: checkedHandle(handle, true), references: 1 }]);
    try {
      for (const part of absolute.slice(root.length).split("\\").filter(Boolean)) {
        assertWindowsModuleName(part);
        const next = current.directory(part);
        current.close();
        current = next;
      }
      return current;
    } catch (error) { current.close(); throw error; }
  }

  close() {
    for (const pin of this.pins.splice(0).reverse()) {
      if (--pin.references === 0) api().CloseHandle(pin.handle);
    }
  }
  stat() { return lstat(this.path, { bigint: true }); }
  directory(name: string, create = false) {
    const handle = openAt(this.handle, name, true, create ? FILE_OPEN_IF : FILE_OPEN, READ_DATA);
    for (const pin of this.pins) pin.references++;
    return new WindowsModuleDirectory(join(this.path, name), [...this.pins, { handle, references: 1 }]);
  }

  entries() {
    const entries: { name: string; isDirectory(): boolean; isFile(): boolean }[] = [];
    const native = api(), buffer = Buffer.alloc(64 * 1024), io = Buffer.alloc(16);
    let restart = 1;
    for (;;) {
      const status = native.NtQueryDirectoryFile(this.handle, 0n, null, null, io, buffer,
        buffer.length, 1 /* FileDirectoryInformation */, 0, null, restart);
      if ((status >>> 0) === 0x80000006 /* STATUS_NO_MORE_FILES */) return entries;
      if ((status >>> 0) === 0xc000000f /* STATUS_NO_SUCH_FILE */ && restart) return entries;
      if (status < 0) throw fileError("Listing module directory", native.RtlNtStatusToDosError(status));
      restart = 0;
      for (let offset = 0;;) {
        const next = buffer.readUInt32LE(offset);
        const attributes = buffer.readUInt32LE(offset + 56), length = buffer.readUInt32LE(offset + 60);
        const name = buffer.toString("utf16le", offset + 64, offset + 64 + length);
        if (name !== "." && name !== "..") entries.push({ name,
          isDirectory: () => !!(attributes & DIRECTORY) && !(attributes & REPARSE_POINT),
          isFile: () => !(attributes & (DIRECTORY | REPARSE_POINT)),
        });
        if (!next) break;
        offset += next;
      }
    }
  }

  read(name: string, limit: number) {
    const handle = openAt(this.handle, name, false, FILE_OPEN, READ_DATA);
    const native = api();
    try {
      const info = fileInformation(handle);
      const size = (BigInt(info.readUInt32LE(32)) << 32n) | BigInt(info.readUInt32LE(36));
      if (size > BigInt(limit)) throw new StewardError("invalid", "Module exceeds file limits");
      const buffer = Buffer.alloc(Number(size) + 1), read = Buffer.alloc(4);
      if (size > 0n && !native.ReadFile(handle, buffer, buffer.length, read, null)) throw fileError("Reading module file", native.GetLastError());
      const identity = fingerprint(info);
      if (read.readUInt32LE(0) !== Number(size) || fingerprint(fileInformation(handle)) !== identity) {
        throw new StewardError("conflict", "Module file changed during snapshot");
      }
      return { bytes: buffer.subarray(0, Number(size)), identity };
    } finally { native.CloseHandle(handle); }
  }

  matches(name: string, identity: string) {
    const handle = openAt(this.handle, name, false, FILE_OPEN, READ_DATA);
    try { return fingerprint(fileInformation(handle)) === identity; } finally { api().CloseHandle(handle); }
  }

  write(name: string, bytes: Uint8Array) {
    const handle = openAt(this.handle, name, false, FILE_CREATE, GENERIC_WRITE);
    const native = api();
    try {
      const written = Buffer.alloc(4);
      if (bytes.length && !native.WriteFile(handle, bytes, bytes.length, written, null)) throw fileError("Writing module file", native.GetLastError());
      if (written.readUInt32LE(0) !== bytes.length) throw new StewardError("conflict", "Incomplete module file write");
      if (!native.FlushFileBuffers(handle)) throw fileError("Flushing module file", native.GetLastError());
    } finally { native.CloseHandle(handle); }
  }

  publish(temporary: string, destination: string, source: WindowsModuleDirectory) {
    const handle = openAt(source.handle, temporary, true, FILE_OPEN, DELETE);
    const native = api();
    try {
      const name = wide(destination);
      // FILE_RENAME_INFORMATION keeps ReplaceIfExists false and binds the target to this directory handle.
      const info = Buffer.alloc(Math.max(24, 20 + name.length));
      info.writeBigUInt64LE(this.handle, 8);
      info.writeUInt32LE(name.length - 2, 16);
      name.copy(info, 20);
      const status = native.NtSetInformationFile(handle, Buffer.alloc(16), info, info.length, 10 /* FileRenameInformation */);
      if (status >= 0) return;
      const error = native.RtlNtStatusToDosError(status);
      if (!ALREADY_EXISTS.has(error)) throw fileError("Publishing module directory", error);
    } finally { native.CloseHandle(handle); }
  }
}
