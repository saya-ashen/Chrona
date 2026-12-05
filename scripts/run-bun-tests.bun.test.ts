import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

async function fixture(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "chrona-test-runner-"));
  try {
    for (const dir of ["scripts/build", "packages/process/scripts", "packages/logging/src", "apps/server/src/__tests__/api", "apps/server/src/config", "apps/server/src/middleware"]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    for (const file of ["run-bun-tests.ts", "run-api-tests.ts"]) {
      await cp(join(import.meta.dir, file), join(root, "scripts", file));
    }
    await cp(join(import.meta.dir, "../packages/logging/src/redaction-text.ts"), join(root, "packages/logging/src/redaction-text.ts"));
    await writeFile(join(root, "packages/process/scripts/build-helper.ts"), `
      import { writeFileSync } from "node:fs";
      export function buildProcessHelper(output: string) { writeFileSync("helper-built", output); }
    `);
    await writeFile(join(root, "scripts/init-sqlite-db.ts"), `
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      if (process.env.DATABASE_URL !== "file:" + process.argv[2] || process.env.NODE_ENV !== "test") process.exit(9);
      if (existsSync("fail-initialization")) {
        appendFileSync("init-attempts", "failed\\n");
        process.exit(9);
      }
      writeFileSync(process.argv[2], "isolated test fixture");
    `);
    await check(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function run(root: string, suite: string, args: string[]) {
  const child = Bun.spawn([process.execPath, `scripts/run-${suite}-tests.ts`, ...args], {
    cwd: root,
    env: { ...process.env, CHRONA_TEST_CONCURRENCY: "2", CHRONA_TEST_RETRY_FLAKY: "0" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { stdout, stderr, code };
}

test("both --list commands preserve discovery without helper builds or database initialization", async () => {
  await fixture(async root => {
    const bunFiles = [
      "apps/cli/src/probe.bun.test.tsx", "examples/probe.bun.test.ts",
      "packages/logging/src/probe.bun.test.ts", "scripts/build/probe.bun.test.ts",
    ];
    const apiFiles = [
      "apps/server/src/__tests__/api/probe.bun.test.ts", "apps/server/src/__tests__/probe.bun.test.ts",
      "apps/server/src/probe.bun.test.tsx", "apps/server/src/config/probe.bun.test.ts", "apps/server/src/middleware/probe.bun.test.ts",
    ];
    const excluded = [
      "scripts/build/ignored.test.ts", "scripts/build/dist/ignored.bun.test.ts", "packages/tools/build/ignored.bun.test.ts",
      "packages/tools/coverage/ignored.bun.test.ts", "packages/tools/node_modules/ignored.bun.test.ts",
      "apps/server/src/config/nested/ignored.bun.test.ts", "apps/server/src/__tests__/fixtures/ignored.bun.test.ts",
      "apps/server/ignored.bun.test.ts", "stray.bun.test.ts",
    ];
    for (const file of [...bunFiles, ...apiFiles, ...excluded]) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), 'throw new Error("list must not evaluate tests");');
    }
    for (const [suite, expected] of [["bun", bunFiles], ["api", apiFiles]] as const) {
      const result = await run(root, suite, ["--list"]);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(expected);
    }
    expect(existsSync(join(root, ".tmp"))).toBe(false);
    expect(existsSync(join(root, "helper-built"))).toBe(false);
  });
});

for (const [suite, before, moved, otherSuite] of [
  ["bun", "scripts/before.bun.test.ts", "scripts/build/moved test.bun.test.tsx", "apps/server/src/elsewhere.bun.test.ts"],
  ["api", "apps/server/src/before.bun.test.ts", "apps/server/src/config/moved test.bun.test.tsx", "scripts/elsewhere.bun.test.ts"],
] as const) {
  test(`${suite} lists and accepts a moved test at its current path`, async () => {
    await fixture(async root => {
      await writeFile(join(root, before), "");
      await writeFile(join(root, otherSuite), "");
      await rename(join(root, before), join(root, moved));
      for (const args of [["--list"], ["--list", `./${moved}`]]) {
        const result = await run(root, suite, args);
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([moved]);
      }
      for (const file of [before, otherSuite]) {
        const result = await run(root, suite, ["--list", file]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(file);
      }
    });
  });

  test(`${suite} exits successfully for an empty suite without building or initializing`, async () => {
    await fixture(async root => {
      const list = await run(root, suite, ["--list"]);
      expect(list.code, list.stderr).toBe(0);
      expect(JSON.parse(list.stdout)).toEqual([]);
      const result = await run(root, suite, []);
      expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(existsSync(join(root, "helper-built"))).toBe(false);
      expect(existsSync(join(root, ".tmp"))).toBe(false);
    });
  });

  test(`${suite} currently treats --coverage as a requested file and emits no merged report`, async () => {
    await fixture(async root => {
      await writeFile(join(root, before), "");
      const result = await run(root, suite, ["--coverage", before]);
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/Invalid (Bun test file\(s\)|API test file): --coverage/u);
      expect(existsSync(join(root, "coverage"))).toBe(false);
      expect(existsSync(join(root, ".tmp"))).toBe(false);
    });
  });

  test(`${suite} execution keeps per-file environments, reports failure and cleans up after both children finish`, async () => {
    await fixture(async root => {
      const prefix = suite === "bun" ? "scripts" : "apps/server/src";
      const files = [`${prefix}/first.bun.test.ts`, `${prefix}/second.bun.test.ts`];
      for (const [index, file] of files.entries()) {
        await writeFile(join(root, file), `
          import { expect, test } from "bun:test";
          import { existsSync, writeFileSync } from "node:fs";
          test("isolated environment", async () => {
            await Bun.sleep(${index * 100});
            const db = process.env.DATABASE_URL!.slice(5);
            expect(existsSync(db)).toBe(true);
            expect(process.env.NODE_ENV).toBe("test");
            expect(process.env.CHRONA_PROCESS_HELPER).toContain("chrona-process-guardian");
            writeFileSync("result-${index}.json", JSON.stringify({ db, data: process.env.CHRONA_DATA_DIR }));
            expect(${index}).toBe(1);
          });
        `);
      }
      const result = await run(root, suite, files);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`${files[0]} (exit 1)`);
      const entries = await Promise.all([0, 1].map(async index => JSON.parse(await readFile(join(root, `result-${index}.json`), "utf8")) as { db: string; data: string }));
      expect(entries[0]!.db).not.toBe(entries[1]!.db);
      expect(entries[0]!.data).not.toBe(entries[1]!.data);
      for (const entry of entries) {
        expect(dirname(entry.db)).toBe(dirname(entry.data));
        expect(existsSync(dirname(entry.db))).toBe(false);
      }
      expect(await readdir(join(root, ".tmp"))).toEqual([]);
    });
  });
}

// Reproduced with `run-api-tests.ts --list apps/server/src/config/env.ts`.
test.todo("API rejects existing source files passed as explicit test paths", async () => {
  await fixture(async root => {
    const source = "apps/server/src/config/probe.ts";
    await writeFile(join(root, source), "");
    const result = await run(root, "api", ["--list", source]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Invalid API test file: ${source}`);
  });
});

test("a failed database initializer preserves its exit code, skips the test and cleans up", async () => {
  await fixture(async root => {
    const file = "scripts/build/probe.bun.test.ts";
    await writeFile(join(root, file), 'console.log("TEST FILE LOADED");');
    await writeFile(join(root, "fail-initialization"), "");
    const result = await run(root, "bun", [file]);
    expect(result.code).toBe(9);
    expect(result.stderr).toContain(`${file} (exit 9)`);
    expect(result.stdout).not.toContain("TEST FILE LOADED");
    expect(await readFile(join(root, "init-attempts"), "utf8")).toBe("failed\n".repeat(3));
    expect(await readdir(join(root, ".tmp"))).toEqual([]);
  });
});
