import { expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test.skipIf(process.platform !== "linux")("[REL-002] a compiled host installs locked dependencies and runs module tests without Bun on PATH", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-packaged-helper-"));
  try {
    const source = resolve(import.meta.dirname, "../../../.."), host = join(root, "host resources"), bin = join(root, "bin"), cwd = join(root, "unrelated cwd");
    await Promise.all([mkdir(host), mkdir(bin), mkdir(cwd)]);
    const helper = join(host, "guardian");
    await copyFile(join(source, `packages/process/bin/${process.platform}-${process.arch}/chrona-process-guardian`), helper);
    await chmod(helper, 0o755);
    const log = join(root, "installer.jsonl");
    await writeFile(join(bin, "uv"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), secret: process.env.CHRONA_HELPER_TEST_SECRET ?? null, helper: process.env.CHRONA_PROCESS_HELPER ?? null, loader: process.env.NIX_LD ?? null, bunMode: process.env.BUN_BE_BUN ?? null }) + "\\n");
`, { mode: 0o755 });
    const dep = join(cwd, "dependency");
    await mkdir(dep);
    await writeFile(join(dep, "package.json"), JSON.stringify({ name: "local-probe", version: "1.0.0", main: "index.js" }));
    await writeFile(join(dep, "index.js"), 'exports.value = "locked dependency";');
    await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "probe", dependencies: { "local-probe": "file:./dependency" } }));
    const lock = Bun.spawnSync([process.execPath, "install", "--lockfile-only", "--ignore-scripts"], { cwd });
    expect(lock.exitCode, lock.stderr.toString()).toBe(0);
    await writeFile(join(cwd, "test.ts"), 'import {value} from "local-probe"; import {processCapability} from "chrona/process"; console.log(value, typeof processCapability);');
    await symlink(process.execPath, join(bin, "python3"));
    const integration = join(source, "packages/host/src");
    const entry = join(root, "fixture.ts"), executable = join(root, "compiled-fixture");
    await writeFile(entry, `import { createModulePackages } from ${JSON.stringify(join(integration, "packages/module-packages.ts"))};
import { createScriptSandbox } from ${JSON.stringify(join(integration, "runtime/script-sandbox.ts"))};
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
const [helper] = process.argv.slice(2);
const dir = process.cwd();
await writeFile(join(dir, "pyproject.toml"), "[project]\\n");
await writeFile(join(dir, "uv.lock"), "version = 1\\n");
const installed = await createModulePackages({ processHelper: helper }).install({ dir, packages: [] });
const sandbox = createScriptSandbox({ processHelper: helper, moduleSdk: ${JSON.stringify(join(source, "packages/app-sdk"))} });
const result = await sandbox.runModule({ codeDir: dir, dataDir: dir, entry: "test.ts", input: null });
console.log(JSON.stringify({ installed, result, bunOnPath: Bun.which("bun"), bunMode: process.env.BUN_BE_BUN ?? null }));
`);
    const compiled = Bun.spawn([process.execPath, "build", "--compile", entry, "--outfile", executable], { cwd: source, stdout: "pipe", stderr: "pipe" });
    const [compileCode, compileError] = await Promise.all([compiled.exited, new Response(compiled.stderr).text(), new Response(compiled.stdout).text()]);
    expect(compileCode, compileError).toBe(0);
    const run = Bun.spawn([executable, helper], {
      cwd, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, PATH: bin, CHRONA_PROCESS_HELPER: join(root, "missing-ambient-guardian"), CHRONA_HELPER_TEST_SECRET: "must-not-reach-child" },
    });
    const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
    expect(code, stderr).toBe(0);
    const result = JSON.parse(stdout.trim());
    expect(result.installed).toEqual({ errors: [], installed: { npm: true, python: true, packages: {} } });
    expect(result).toMatchObject({ bunOnPath: null, bunMode: null, result: { status: "succeeded", output: "locked dependency function\n" } });
    expect(JSON.parse(await readFile(log, "utf8"))).toEqual({
      argv: ["sync", "--frozen", "--python", join(bin, "python3"), "--no-python-downloads"], cwd, secret: null, helper: null, loader: null, bunMode: null,
    });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);
