import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { explicitModuleCommand, moduleEntryFile } from "./module-entry";

test("entry paths resolve regular files and explicit argv preserves argument boundaries", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona entry "));
  try {
    const path = "nested/启动 script.ts";
    await mkdir(join(root, "nested"));
    await writeFile(join(root, path), "");
    const file = await realpath(join(root, path));
    const args = ["", "hello world", "$(literal)", ...Array<string>(28).fill("x"), "z".repeat(2048)];
    expect(moduleEntryFile(root, path)).toBe(file);
    const bun = Bun.which("bun");
    if (!bun) throw new Error("The test runner requires bun on PATH");
    expect(explicitModuleCommand(root, { path, runtime: "bun", args })).toEqual({ program: bun, argv: [...args, file] });
    for (const invalid of [[...args, "extra"], ["x".repeat(2049)], ["x\0y"]]) {
      expect(() => explicitModuleCommand(root, { path, args: invalid })).toThrow("Invalid module entry arguments");
    }
    for (const runtime of ["", "bun run", "../bun", "x".repeat(129)]) {
      expect(() => explicitModuleCommand(root, { path, runtime })).toThrow("Invalid module runtime program name");
    }
    expect(() => explicitModuleCommand(root, { path, runtime: "chrona-fixture-missing-runtime" })).toThrow("Required host program unavailable");
    if (process.platform !== "win32") {
      await chmod(file, 0o600);
      expect(() => explicitModuleCommand(root, { path })).toThrow("not executable");
      await chmod(file, 0o700);
      expect(explicitModuleCommand(root, { path })).toEqual({ program: file, argv: [] });
      await symlink("nested", join(root, "linked"));
      await symlink(file, join(root, "linked.ts"));
      for (const invalid of ["linked/启动 script.ts", "linked.ts"]) {
        expect(() => moduleEntryFile(root, invalid)).toThrow("without symlinks");
      }
    }
    for (const invalid of ["", "/absolute", "C:/entry", "nested\\entry", "nested//entry", "nested/", "./entry", "nested/../entry", ".GiT/entry", "a\n.ts", "x".repeat(1025)]) {
      expect(() => moduleEntryFile(root, invalid)).toThrow("Invalid module entry path");
    }
    for (const invalid of ["nested", `${path}/entry`]) {
      expect(() => moduleEntryFile(root, invalid)).toThrow("confined regular file");
    }
    expect(() => moduleEntryFile(root, "missing.ts")).toThrow("ENOENT");
    if (process.platform !== "win32") {
      const long = [...Array<string>(5).fill("a".repeat(200)), "b".repeat(19)].join("/");
      expect(long).toHaveLength(1024);
      const parent = join(root, long, "..");
      await mkdir(parent, { recursive: true });
      await writeFile(join(root, long), "");
      expect(moduleEntryFile(root, long)).toBe(await realpath(join(root, long)));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
