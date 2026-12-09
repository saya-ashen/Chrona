import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModulePackages } from "./module-packages";
import { recordNpmDependencies } from "./module-dependency-store";

test("a deleted installed package link makes an otherwise intact layout repairable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrona-dependency-inventory-"));
  try {
    const installed = join(dir, "node_modules"), entry = join(dir, "shared/node_modules/pkg");
    await mkdir(entry, { recursive: true });
    await writeFile(join(entry, "package.json"), '{"name":"pkg"}');
    await mkdir(join(installed, ".bun"), { recursive: true });
    await symlink(join(dir, "shared"), join(installed, ".bun/pkg@1.0.0"), "junction");
    await symlink(entry, join(installed, "pkg"), "junction");
    await recordNpmDependencies(dir);
    const packages = createModulePackages();
    expect(packages.installedNpmDependencies(dir)).toBe(true);
    await rm(join(installed, "pkg"));
    expect(packages.installedNpmDependencies(dir)).toBe(false);
    await symlink(entry, join(installed, "pkg"), "junction");
    await rm(join(entry, "package.json"));
    expect(packages.installedNpmDependencies(dir)).toBe(false);
    await writeFile(join(entry, "package.json"), '{"name":"pkg"}');
    for (const inventory of ["[", '{"paths":[]}']) {
      await writeFile(join(installed, ".chrona-install.json"), inventory);
      expect(packages.installedNpmDependencies(dir)).toBe(false);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an explicitly configured offline cache is protected even at Chrona's default path", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-explicit-dependency-cache-"));
  const previous = process.env.BUN_INSTALL_CACHE_DIR, cache = join(dataDir, "module-dependencies");
  try {
    await mkdir(cache);
    const download = join(cache, "preseeded.npm");
    await writeFile(download, "offline fixture");
    await utimes(download, new Date("2025-01-01"), new Date("2025-01-01"));
    process.env.BUN_INSTALL_CACHE_DIR = cache;
    expect(await createModulePackages({ dataDir }).collectUnusedNpmDependencies(new Set(), new Date("2025-03-01"))).toBe(0);
    expect(await readdir(cache)).toEqual(["preseeded.npm"]);
  } finally {
    if (previous === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
    else process.env.BUN_INSTALL_CACHE_DIR = previous;
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("shared dependency collection preserves checkout, staging and transitive references", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-shared-dependencies-"));
  try {
    const packages = createModulePackages({ dataDir }), links = join(dataDir, "module-dependencies", "links");
    for (const name of ["used", "transitive", "building", "obsolete"]) await mkdir(join(links, name, "node_modules"), { recursive: true });
    await symlink(join(links, "transitive", "node_modules"), join(links, "used", "node_modules", "dep"), "junction");
    await symlink(join(links, "used", "node_modules"), join(links, "transitive", "node_modules", "dep"), "junction");
    for (const [root, name] of [["store/active", "used"], ["store/rollback", "used"], ["staging/build", "building"],
      ["store/.restore-stale", "obsolete"]] as const) {
      const dir = join(dataDir, "platform", root), isolated = join(dir, "node_modules", ".bun");
      await mkdir(isolated, { recursive: true });
      await symlink(join(links, name), join(isolated, name), "junction");
      expect(packages.installedNpmDependencies(dir)).toBe(true);
    }
    const active = join(dataDir, "platform/store/active"), rollback = join(dataDir, "platform/store/rollback");
    const stagingRestore = join(dataDir, "platform/store/.restore-stale");
    expect(await packages.collectUnusedNpmDependencies(new Set([stagingRestore]))).toBe(0);
    expect(await packages.collectUnusedNpmDependencies()).toBe(1);
    await rm(active, { recursive: true });
    expect(await packages.collectUnusedNpmDependencies()).toBe(0);
    expect(packages.installedNpmDependencies(rollback)).toBe(true);
    await rm(rollback, { recursive: true });
    expect(await packages.collectUnusedNpmDependencies()).toBe(2);
    expect(await readdir(links)).toEqual(["building"]);
    const cache = join(dataDir, "module-dependencies"), old = new Date("2025-01-01"), now = new Date("2025-02-15");
    await mkdir(join(cache, "@scope", "old@1"), { recursive: true });
    await mkdir(join(cache, "@scope", "new@2"));
    await utimes(join(cache, "@scope", "old@1"), old, old);
    await utimes(join(cache, "@scope", "new@2"), now, now);
    await utimes(join(cache, "links", "building"), old, old);
    expect(await packages.collectUnusedNpmDependencies(new Set(), now)).toBe(1);
    expect(await readdir(join(cache, "@scope"))).toEqual(["new@2"]);
    expect(packages.installedNpmDependencies(join(dataDir, "platform/staging/build"))).toBe(true);
    await rm(join(links, "building"), { recursive: true });
    expect(packages.installedNpmDependencies(join(dataDir, "platform/staging/build"))).toBe(false);
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
