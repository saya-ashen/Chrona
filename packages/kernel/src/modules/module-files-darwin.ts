import { dlopen, FFIType as F, ptr, read, toBuffer, type Pointer } from "bun:ffi";
import { constants, closeSync, fchmodSync, fsyncSync, readSync, writeFileSync } from "node:fs";
import { constants as os } from "node:os";
import { getSystemErrorName } from "node:util";
import { StewardError } from "../errors";

const AT_FDCWD = -2, AT_SYMLINK_NOFOLLOW = 0x20, AT_REMOVEDIR = 0x80;
const O_CLOEXEC = 0x01000000;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | O_CLOEXEC;
const CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC;
const inode64 = (name: string) => process.arch === "x64" ? `${name}$INODE64` : name;
const cString = (value: string) => Buffer.from(`${value}\0`);
const unsafe = () => new StewardError("forbidden", "Unsafe module file");

const LIB_SYSTEM = "/usr/lib/libSystem.B.dylib";

function loadFiles() {
  const fstat = inode64("fstat"), fstatat = inode64("fstatat");
  const fdopendir = inode64("fdopendir"), readdir = inode64("readdir");
  const { symbols } = dlopen(LIB_SYSTEM, {
    [fstat]: { args: [F.i32, F.ptr], returns: F.i32 },
    [fstatat]: { args: [F.i32, F.ptr, F.ptr, F.i32], returns: F.i32 },
    [fdopendir]: { args: [F.i32], returns: F.ptr },
    [readdir]: { args: [F.ptr], returns: F.ptr },
    closedir: { args: [F.ptr], returns: F.i32 },
    readlinkat: { args: [F.i32, F.ptr, F.ptr, F.u64], returns: F.i64 },
    mkdirat: { args: [F.i32, F.ptr, F.u16], returns: F.i32 },
    renameat: { args: [F.i32, F.ptr, F.i32, F.ptr], returns: F.i32 },
    renameatx_np: { args: [F.i32, F.ptr, F.i32, F.ptr, F.u32], returns: F.i32 },
    unlinkat: { args: [F.i32, F.ptr, F.i32], returns: F.i32 },
    __error: { args: [], returns: F.ptr },
    dlopen: { args: [F.ptr, F.i32], returns: F.ptr },
    dlsym: { args: [F.ptr, F.ptr], returns: F.ptr },
    dlclose: { args: [F.ptr], returns: F.i32 },
  });
  return {
    ...symbols,
    fstat: symbols[fstat] as (fd: number, stat: Buffer) => number,
    fstatat: symbols[fstatat] as (fd: number, name: Buffer, stat: Buffer, flags: number) => number,
    fdopendir: symbols[fdopendir] as (fd: number) => Pointer | null,
    readdir: symbols[readdir] as (stream: Pointer) => Pointer | null,
  };
}
let files: ReturnType<typeof loadFiles> | undefined;
const api = () => files ??= loadFiles();
const errno = () => read.i32(api().__error()!);

function failure(operation: string, error = errno()) {
  return Object.assign(new Error(`${operation} failed (Darwin errno ${error})`), { code: getSystemErrorName(-error) });
}

function librarySymbols(library: string, names: string[]) {
  const native = api(), handle = native.dlopen(cString(library), 0x2 /* RTLD_NOW */);
  if (!handle) throw new StewardError("forbidden", `Cannot load module filesystem library ${library}`);
  try {
    return names.map(name => {
      const symbol = native.dlsym(handle, cString(name));
      if (!symbol) throw new StewardError("forbidden", `Module filesystem library ${library} lacks ${name}`);
      return symbol;
    });
  } finally { native.dlclose(handle); }
}

function loadOpenAt() {
  // openat's promoted mode argument goes on the stack on arm64 Darwin. Apple's
  // public libffi handles that variadic ABI without a separate native helper.
  const path = "/usr/lib/libffi.dylib";
  const { symbols } = dlopen(path, {
    ffi_prep_cif_var: { args: [F.ptr, F.u32, F.u32, F.u32, F.ptr, F.ptr], returns: F.i32 },
    ffi_call: { args: [F.ptr, F.ptr, F.ptr, F.ptr], returns: F.void },
  });
  // The Bun bindings above and in loadFiles keep the two libraries loaded.
  const [openat] = librarySymbols(LIB_SYSTEM, ["openat"]);
  const [intType, pointerType] = librarySymbols(path, ["ffi_type_sint32", "ffi_type_pointer"]);
  // ffi_cif borrows the type array, so both share a single backing buffer.
  const cif = Buffer.alloc(40 + 32); // ffi_cif is at most 40 bytes, followed by 4 pointers.
  const types = new BigUint64Array(cif.buffer, cif.byteOffset + 40, 4);
  types.set([BigInt(intType!), BigInt(pointerType!), BigInt(intType!), BigInt(intType!)]);
  const abi = process.arch === "arm64" ? 1 /* FFI_SYSV */ : 2 /* FFI_UNIX64 */;
  if (symbols.ffi_prep_cif_var(cif, abi, 3, 4, intType!, types) !== 0) {
    throw new StewardError("forbidden", "Darwin libffi could not prepare openat for module files");
  }
  return (parent: number, name: string, flags: number, mode: number) => {
    const text = cString(name);
    // The pointer array, its four argument values and the name share one buffer.
    const args = Buffer.alloc(64 + text.length);
    args.writeInt32LE(parent, 32);
    args.writeBigUInt64LE(BigInt(ptr(args, 64)), 40);
    args.writeInt32LE(flags, 48);
    args.writeInt32LE(mode, 56);
    text.copy(args, 64);
    for (let offset = 0; offset < 32; offset += 8) args.writeBigUInt64LE(BigInt(ptr(args, 32 + offset)), offset);
    const result = Buffer.alloc(8); // libffi can write a full register for an integral return.
    symbols.ffi_call(cif, openat!, result, args);
    return result.readInt32LE();
  };
}
let nativeOpenAt: ReturnType<typeof loadOpenAt> | undefined;

function openAt(parent: number, name: string, flags: number, mode = 0) {
  const fd = (nativeOpenAt ??= loadOpenAt())(parent, name, flags, mode);
  if (fd >= 0) return fd;
  const error = errno();
  if (error === os.errno.ELOOP || error === os.errno.ENOTDIR) throw unsafe();
  throw failure("Opening module path", error);
}

function statAt(fd: number, name?: string) {
  // XNU sys/stat.h, __DARWIN_STRUCT_STAT64 on both 64-bit Mac architectures.
  const stat = Buffer.alloc(144), native = api();
  const result = name === undefined ? native.fstat(fd, stat) : native.fstatat(fd, cString(name), stat, AT_SYMLINK_NOFOLLOW);
  if (result < 0) throw failure("Inspecting module path");
  const mode = stat.readUInt16LE(4), type = mode & constants.S_IFMT;
  const timeNs = (offset: number) => stat.readBigInt64LE(offset) * 1_000_000_000n + stat.readBigInt64LE(offset + 8);
  return {
    dev: BigInt(stat.readInt32LE(0)), ino: stat.readBigUInt64LE(8), mode: BigInt(mode), nlink: BigInt(stat.readUInt16LE(6)),
    size: stat.readBigInt64LE(96), mtimeNs: timeNs(48), ctimeNs: timeNs(64),
    isDirectory: () => type === constants.S_IFDIR, isFile: () => type === constants.S_IFREG,
  };
}

class DarwinModuleFile {
  constructor(private fd: number) {}
  stat() { return statAt(this.fd); }
  read(bytes: Buffer, offset: number, length: number) { return { bytesRead: readSync(this.fd, bytes, offset, length, null) }; }
  writeFile(bytes: Uint8Array) { writeFileSync(this.fd, bytes); }
  chmod(mode: number) { fchmodSync(this.fd, mode); }
  sync() { fsyncSync(this.fd); }
  close() { closeSync(this.fd); }
}

/** Darwin's /dev/fd only duplicates descriptors. Walk and mutate one name at a time with *at APIs. */
export class DarwinModuleDirectory {
  private constructor(readonly fd: number) {}

  static root() { return new DarwinModuleDirectory(openAt(AT_FDCWD, "/", DIRECTORY_FLAGS)); }
  stat(name?: string) { return statAt(this.fd, name); }
  sync() { fsyncSync(this.fd); }
  close() { closeSync(this.fd); }

  rootPath(absolute: string) {
    const path = absolute.slice(1), name = path.split("/", 1)[0]!;
    if (name !== "tmp" && name !== "var" && name !== "etc") return path;
    // Apple's files/Makefile installs these exact top-level links on macOS.
    const target = Buffer.alloc(64);
    const length = Number(api().readlinkat(this.fd, cString(name), target, target.length));
    if (length < 0) {
      const error = errno();
      if (error === os.errno.EINVAL || error === os.errno.ENOENT) return path;
      throw failure("Reading macOS root alias", error);
    }
    const destination = target.toString("utf8", 0, length);
    if (destination !== `private/${name}` && destination !== `/private/${name}`) throw unsafe();
    return `private/${path}`;
  }

  mkdir(name: string, mode: number, existing = false) {
    if (api().mkdirat(this.fd, cString(name), mode) === 0) return;
    const error = errno();
    if (!existing || error !== os.errno.EEXIST) throw failure("Creating module directory", error);
  }
  directory(name: string) { return new DarwinModuleDirectory(openAt(this.fd, name, DIRECTORY_FLAGS)); }
  readFile(name: string) {
    return new DarwinModuleFile(openAt(this.fd, name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC));
  }
  writeFile(name: string, mode: number) {
    return new DarwinModuleFile(openAt(this.fd, name, CREATE_FLAGS, mode));
  }

  entries() {
    const native = api();
    // A fresh open file description gives each listing an independent offset.
    const fd = openAt(this.fd, ".", DIRECTORY_FLAGS), stream = native.fdopendir(fd);
    if (!stream) {
      const error = failure("Opening module directory stream");
      closeSync(fd);
      throw error;
    }
    try {
      const entries: { name: string; isDirectory(): boolean; isFile(): boolean }[] = [];
      const errorSlot = toBuffer(native.__error()!, 0, 4);
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      for (;;) {
        errorSlot.writeInt32LE(0);
        const entry = native.readdir(stream);
        if (!entry) {
          const error = errorSlot.readInt32LE();
          if (error) throw failure("Listing module directory", error);
          return entries;
        }
        // XNU sys/dirent.h, __DARWIN_STRUCT_DIRENTRY. DT_UNKNOWN needs stat.
        const name = decoder.decode(toBuffer(entry, 21, read.u16(entry, 18)));
        if (name === "." || name === "..") continue;
        const type = read.u8(entry, 20);
        entries.push(type ? { name, isDirectory: () => type === 4, isFile: () => type === 8 } : { name, ...this.stat(name) });
      }
    } finally {
      if (native.closedir(stream) < 0) {
        console.error(JSON.stringify({ component: "module-files-darwin", event: "closedir.failed", error: String(failure("Closing module directory stream")) }));
      }
    }
  }

  publish(temporary: string, destination: string, source: DarwinModuleDirectory) {
    if (api().renameatx_np(source.fd, cString(temporary), this.fd, cString(destination), 0x4 /* RENAME_EXCL */) === 0) return;
    const error = errno();
    if (error !== os.errno.EEXIST) throw new StewardError("conflict", `Atomic artifact publication failed (errno ${error})`);
  }
  rename(from: string, to: string) {
    if (api().renameat(this.fd, cString(from), this.fd, cString(to)) < 0) throw failure("Renaming module directory");
  }
  remove(name: string) {
    try {
      const stat = this.stat(name);
      if (stat.isDirectory()) {
        const child = this.directory(name);
        try {
          const opened = child.stat();
          if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw unsafe();
          for (const entry of child.entries()) child.remove(entry.name);
        } finally { child.close(); }
      }
      if (api().unlinkat(this.fd, cString(name), stat.isDirectory() ? AT_REMOVEDIR : 0) < 0) {
        throw failure("Removing module path");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
