import { expect, spyOn, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runTypecheckStep } from "./verify-slice";

const outside = "packages/other/src/file.ts(1,1): error TS2322: Type mismatch.";
const inside = "scripts/example.ts(1,1): error TS2322: Type mismatch.\n  Assignment details.";

for (const { output, scoped, expected } of [
  { output: outside, scoped: true, expected: outside },
  { output: `${outside}\n${inside}`, scoped: true, expected: inside },
  { output: `${outside}\n${inside}`, scoped: false, expected: `${outside}\n${inside}` },
  { output: "error TS5058: The specified path does not exist.", scoped: true, expected: "error TS5058: The specified path does not exist." },
  { output: "", scoped: true, expected: "" },
]) {
  test(`typecheck failure remains a failure with scoped=${scoped}: ${output || "no diagnostics"}`, () => {
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => ({
      exitCode: 2,
      stdout: Buffer.from(output),
      stderr: Buffer.alloc(0),
    }) as ReturnType<typeof Bun.spawnSync>);
    try {
      const result = runTypecheckStep(["scripts/"], scoped);
      expect(result.ok).toBe(false);
      expect(result.details).toBe(expected);
      expect(result.summary).not.toContain("pre-existing");
      expect(spawn).toHaveBeenCalledWith(["bunx", "tsc", "--noEmit", "--pretty", "false"], expect.any(Object));
    } finally {
      spawn.mockRestore();
    }
  });
}

test("successful typecheck remains successful", () => {
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => ({
    exitCode: 0,
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
  }) as ReturnType<typeof Bun.spawnSync>);
  try {
    expect(runTypecheckStep(["scripts/"], true).ok).toBe(true);
  } finally {
    spawn.mockRestore();
  }
});

async function sliceFixture(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "chrona-verify-slice-"));
  try {
    await mkdir(join(root, "scripts"));
    await cp(join(import.meta.dirname, "verify-slice.ts"), join(root, "scripts/verify-slice.ts"));
    await writeFile(join(root, "scripts/check-guardrails.ts"), `
      export const selectGuardrailChecksForPaths = () => [];
      export const runGuardrails = () => [];
    `);
    await writeFile(join(root, "preload.ts"), `
      import { appendFileSync } from "node:fs";
      Bun.spawnSync = command => {
        appendFileSync("calls.log", JSON.stringify(command) + "\\n");
        const failed = command.includes(process.env.FAIL_COMMAND);
        return {
          exitCode: failed ? 7 : 0,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(failed ? "fixture failed: " + command.join(" ") : ""),
        };
      };
    `);
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runSlice(root: string, paths: string[], failedCommand?: string) {
  const child = Bun.spawn([process.execPath, "--preload", "./preload.ts", "scripts/verify-slice.ts", ...paths], {
    cwd: root, env: { ...process.env, FAIL_COMMAND: failedCommand }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  const calls = (await readFile(join(root, "calls.log"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { stdout, stderr, code, calls };
}

test("verify-slice selects each relocated co-located test once and propagates a runner failure", async () => {
  await sliceFixture(async root => {
    const oldTest = "packages/old/routes.bun.test.ts";
    const movedSource = "apps/server/src/config/moved route.ts";
    const movedTest = "apps/server/src/config/moved route.bun.test.tsx";
    const bunTest = "scripts/probe.bun.test.ts";
    const ignoredTest = "apps/server/src/config/dist/old.bun.test.ts";
    for (const file of [oldTest, movedSource, bunTest, ignoredTest]) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), "");
    }
    await rename(join(root, oldTest), join(root, movedTest));
    const result = await runSlice(root, [oldTest, movedSource, "apps/server/src/config", bunTest], "scripts/run-bun-tests.ts");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("test failure across 2 matched test file(s)");
    expect(result.stderr).toContain(`fixture failed: bun run scripts/run-bun-tests.ts ${bunTest}`);
    expect(result.calls).toEqual([
      ["bun", "run", "scripts/lint-ratchet.ts", movedTest, movedSource, bunTest],
      ["bunx", "tsc", "--noEmit", "--pretty", "false"],
      ["bun", "run", "scripts/run-bun-tests.ts", bunTest],
      ["bun", "run", "scripts/run-api-tests.ts", movedTest],
    ]);
  });
});

test("verify-slice skips lint and test subprocesses for an empty code selection", async () => {
  await sliceFixture(async root => {
    await writeFile(join(root, "notes.md"), "");
    const result = await runSlice(root, ["notes.md", "missing.ts"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("no lintable code files in slice");
    expect(result.stdout).toContain("no co-located .bun.test.{ts,tsx} files matched");
    expect(result.calls).toEqual([["bunx", "tsc", "--noEmit", "--pretty", "false"]]);
  });
});
