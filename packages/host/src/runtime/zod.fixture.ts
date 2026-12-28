import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inputKey, publish } from "./bun-dependencies";

// Seed only the locked workspace dependency, without running an installer in tests.
export async function writeZodFixture(root: string, cache: string, name: string) {
  const zod = dirname(require.resolve("zod/package.json"));
  const { version } = await Bun.file(join(zod, "package.json")).json();
  const lock = Bun.JSONC.parse(await Bun.file(join(import.meta.dir, "../../../../bun.lock")).text()) as { packages: { zod: unknown[] } };
  if (lock.packages.zod[0] !== `zod@${version}`) throw new Error("Installed zod does not match bun.lock");
  const pkg = { name, dependencies: { zod: version } };
  await writeFile(join(root, "package.json"), JSON.stringify(pkg));
  await writeFile(join(root, "bun.lock"), JSON.stringify({ lockfileVersion: 1, configVersion: 1,
    workspaces: { "": pkg }, packages: { zod: lock.packages.zod } }));
  const tool = execFileSync(process.execPath, ["--revision"], { encoding: "utf8" }).trim();
  const key = inputKey(root, ["bun.lock", "package.json"], tool);
  const dir = join(cache, "bun");
  await mkdir(dir, { recursive: true });
  const home = await mkdtemp(join(dir, ".fixture-")), project = join(home, "project");
  try {
    await cp(zod, join(project, "node_modules/zod"), { recursive: true });
    await publish(project, join(dir, key), key);
  } finally { await rm(home, { recursive: true, force: true }); }
}
