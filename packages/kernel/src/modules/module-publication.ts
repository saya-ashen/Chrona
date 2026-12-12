import { dlopen, FFIType as F, ptr, read } from "bun:ffi";
import { toNamespacedPath } from "node:path";
import { StewardError } from "../errors";

function publishWindows(source: string, destination: string) {
  const library = dlopen("kernel32.dll", {
    MoveFileExW: { args: [F.ptr, F.ptr, F.u32], returns: F.i32 },
    GetLastError: { args: [], returns: F.u32 },
  });
  try {
    const from = Buffer.from(`${toNamespacedPath(source)}\0`, "utf16le");
    const to = Buffer.from(`${toNamespacedPath(destination)}\0`, "utf16le");
    if (library.symbols.MoveFileExW(ptr(from), ptr(to), 0)) return true;
    const error = library.symbols.GetLastError();
    if (error === 80 || error === 183) return false;
    throw new StewardError("conflict", `Atomic artifact publication failed (Win32 ${error})`);
  } finally { library.close(); }
}

function publishPosix(source: Buffer, destination: Buffer) {
  if (process.platform === "darwin") {
    const library = dlopen("/usr/lib/libSystem.B.dylib", {
      renamex_np: { args: [F.ptr, F.ptr, F.u32], returns: F.i32 },
      __error: { args: [], returns: F.ptr },
    });
    try {
      if (library.symbols.renamex_np(ptr(source), ptr(destination), 4 /* RENAME_EXCL */) === 0) return true;
      if (read.i32(library.symbols.__error()!) === 17 /* EEXIST */) return false;
    } finally { library.close(); }
  } else if (process.platform === "linux") {
    const library = dlopen("libc.so.6", {
      renameat2: { args: [F.i32, F.ptr, F.i32, F.ptr, F.u32], returns: F.i32 },
      __errno_location: { args: [], returns: F.ptr },
    });
    try {
      const AT_FDCWD = -100;
      if (library.symbols.renameat2(AT_FDCWD, ptr(source), AT_FDCWD, ptr(destination), 1 /* RENAME_NOREPLACE */) === 0) return true;
      if (read.i32(library.symbols.__errno_location()!) === 17 /* EEXIST */) return false;
    } finally { library.close(); }
  }
  throw new StewardError("conflict", "Atomic artifact publication failed");
}

/** Standard rename can replace an empty directory. A competing publisher may keep even an empty destination. */
export function publishDirectory(source: string, destination: string) {
  if (process.platform === "win32") return publishWindows(source, destination);
  return publishPosix(Buffer.from(`${source}\0`), Buffer.from(`${destination}\0`));
}
