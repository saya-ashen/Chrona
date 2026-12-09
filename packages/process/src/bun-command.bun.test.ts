import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("[CLI-009] source Bun can launch itself off PATH and honors a PATH override", async () => {
  const bin = await mkdtemp(join(tmpdir(), "chrona-bun-command-"));
  try {
    const probe = `
      import { bunCommand } from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
      const { program, env } = bunCommand();
      const child = Bun.spawnSync([program, "--version"], { env: { ...process.env, ...env } });
      if (child.exitCode !== 0) throw new Error(child.stderr.toString());
      console.log(JSON.stringify({ program, version: child.stdout.toString().trim(), env, bunMode: process.env.BUN_BE_BUN ?? null }));
    `;
    const run = () => {
      const result = Bun.spawnSync([process.execPath, "-e", probe], { cwd: bin, env: { PATH: bin } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString());
    };
    expect(run()).toEqual({ program: process.execPath, version: Bun.version, bunMode: null });

    const override = join(bin, "bun");
    await writeFile(override, `#!${process.execPath}\nconsole.log("PATH override");\n`, { mode: 0o700 });
    expect(run()).toEqual({ program: override, version: "PATH override", bunMode: null });
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});
