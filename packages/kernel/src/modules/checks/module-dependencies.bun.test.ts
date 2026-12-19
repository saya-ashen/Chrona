import { seedTestModuleRelease } from "../../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createModulePackages } from "../../../../host/src/packages/module-packages";
import { createScriptSandbox } from "../../../../host/src/runtime/script-sandbox";
import { createStewardService } from "../../runtime/service";
import { moduleSupervisor } from "../module-supervisor";
import { testDb } from "../../__testing__/test-db";
import type { StewardPorts } from "../../ports";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const intent = { changes: ["Format with a library"], preserves: [] };

test("lockfile libraries install at build time, never come from the submission, and checked changes activate automatically", async () => {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-deps-");
  const sandbox = createScriptSandbox({ dataDir }), packages = createModulePackages();
  const installing = Promise.withResolvers<string>(), resume = Promise.withResolvers<void>();
  let starts = 0;
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-10-23T04:00:00Z"), publicUrl: null,
    sandbox: { ...sandbox.health, isolated: true, runModule: sandbox.runModule, startModule(input) {
      starts++;
      return sandbox.startModule(input);
    } }, packages: { ...packages, async install(input) {
      if (existsSync(join(input.dir, "bun.lock"))) {
        installing.resolve(input.dir);
        await resume.promise;
      }
      return packages.install(input);
    } } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "deps" } });
  const service = createStewardService(ports).forWorkspace(workspace.id);
  const root = join(dataDir, "sessions", "s"), dir = join(root, "fmt"), dep = join(dataDir, "dep");
  await mkdir(dir, { recursive: true }); await mkdir(dep);
  await writeFile(join(dep, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0", main: "index.js" }));
  await writeFile(join(dep, "index.js"), "module.exports = { shout: s => s.toUpperCase() };");
  await writeFile(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "0.1.0", name: "fmt", entry: "index.ts", effects: [], tests: ["test.ts"],
    tools: [{ name: "shout", description: "Shout", output: { type: "string" }, parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] }));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fmt", dependencies: { dep: `file:${dep}` } }));
  await writeFile(join(dir, "index.ts"), `import { on } from "chrona"; import dep from "dep"; on("tool", ev => ({ result: dep.shout(String(ev.args.text)) }));`);
  await writeFile(join(dir, "test.ts"), `import dep from "dep"; if (dep.shout("a") !== "A") process.exit(1);`);
  const propose = async () => {
    await rm(join(dir, "chrona-material.json"), { force: true });
    await seedTestModuleRelease(root, "fmt");
    return service.modules.propose({ root, dir: "fmt", intent }, "provider");
  };
  const version = (result: Awaited<ReturnType<typeof propose>>) => db.moduleVersion.findUniqueOrThrow({
    where: { moduleId_hash: { moduleId: result.moduleId!, hash: result.hash } },
  });
  const store = join(dataDir, "platform", "store");
  const unlocked = await propose();
  await service.modules.buildPending();
  const rejected = await version(unlocked);
  expect(rejected.status).toBe("rejected");
  expect(JSON.stringify(rejected.report)).toContain("bun.lock");
  expect(starts).toBe(0);
  expect(existsSync(join(store, unlocked.hash))).toBe(false);

  expect(Bun.spawnSync(["bun", "install", "--ignore-scripts"], { cwd: dir }).exitCode).toBe(0);
  const submissionMarker = join("node_modules", "submission-only.txt");
  await writeFile(join(dir, submissionMarker), "submission fixture");
  const locked = await propose();
  const building = service.modules.buildPending();
  try {
    const staging = await Promise.race([installing.promise, building.then(() => "")]);
    expect(staging).toBe(join(dataDir, "platform", "staging", (await version(locked)).id));
    expect(await readFile(join(staging, "package.json"))).toEqual(await readFile(join(dir, "package.json")));
    expect(existsSync(join(staging, submissionMarker))).toBe(false);
    expect(existsSync(join(store, locked.hash))).toBe(false);
    expect(starts).toBe(0);
  } finally {
    resume.resolve();
    await building;
  }
  const first = await version(locked);
  expect(first.status).toBe("approved");
  expect(first.report).toMatchObject({ dependencies: { npm: true, python: false, packages: {} } });
  expect(existsSync(join(store, first.hash, submissionMarker))).toBe(false);
  expect(existsSync(join(store, first.hash, "node_modules", "dep"))).toBe(true);
  expect(await readFile(join(store, first.hash, "bun.lock"))).toEqual(await readFile(join(dir, "bun.lock")));
  expect(existsSync(join(dataDir, "platform", "staging", first.id))).toBe(false);
  expect(await db.approval.count()).toBe(0);
  expect(await service.modules.callTool("m_fmt_shout", { text: "hi" })).toEqual({ result: "HI" });
  // Same code, another checked library in the lockfile also activates automatically.
  const extra = join(dataDir, "extra"); await mkdir(extra);
  await writeFile(join(extra, "package.json"), JSON.stringify({ name: "extra", version: "1.0.0", main: "index.js" }));
  await writeFile(join(extra, "index.js"), "module.exports = {};");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "fmt", dependencies: { dep: `file:${dep}`, extra: `file:${extra}` } }));
  expect(Bun.spawnSync(["bun", "install", "--ignore-scripts"], { cwd: dir }).exitCode).toBe(0);
  const second = await propose();
  await service.modules.buildPending();
  expect((await version(second)).status).toBe("approved");
  expect(await db.approval.count()).toBe(0);
}, 120_000);
