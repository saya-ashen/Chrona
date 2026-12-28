import { seedTestModuleRelease } from "../__testing__/module-release-test-fixture";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { testDb } from "../__testing__/test-db";
import { externalPackageCatalog } from "./module-install";
import { resolveExternalRelease } from "./module-release";
import { moduleContext } from "./module-context";
import { propose } from "./module-proposal";
import { testModuleSandbox } from "../__testing__/module-test-process";
import type { StewardPorts } from "../ports";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const dataDir = await mkdtemp("/tmp/chrona-install-test-"), db = testDb({ injectedAgent: false });
  cleanups.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const w = await db.workspace.create({ data: { name: "Install" } });
  let executions = 0;
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-11-05T12:00:00Z"), publicUrl: null, moduleExternalResources: join(dataDir, "external"), sandbox: testModuleSandbox(async () => { executions++; return { status: "succeeded", exitCode: 0, output: "{}", error: null }; }) };
  async function resource(name: string, extra: Record<string, unknown> = {}) {
    const dir = join(ports.moduleExternalResources!, name); await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "module.json"), JSON.stringify(moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [], ...extra })));
    await writeFile(join(dir, "index.ts"), "// synthetic fixture\n");
    await writeFile(join(dir, "test.ts"), "// offline fixture\n");
    await seedTestModuleRelease(ports.moduleExternalResources!, name);
    return dir;
  }
  await resource("files");
  return { ports, db, workspaceId: w.id, resource, executions: () => executions };
}

test("catalog lists only explicitly configured application sources", async () => {
  const f = await fixture();
  await f.resource("custom-entry");
  const catalog = await externalPackageCatalog(f.ports, f.workspaceId);
  expect(new Set(catalog.map(item => item.name))).toEqual(new Set(["files", "custom-entry"]));
  expect(catalog.every(item => item.available)).toBe(true);
  expect(await f.db.module.count()).toBe(0);
});

test("catalog sorts valid directory names and marks incomplete releases unavailable", async () => {
  const f = await fixture();
  await f.resource("aaa-entry");
  await mkdir(join(f.ports.moduleExternalResources!, "zzz-incomplete"));
  await mkdir(join(f.ports.moduleExternalResources!, "Invalid Name"));
  await writeFile(join(f.ports.moduleExternalResources!, "ordinary-file"), "fixture");
  const catalog = await externalPackageCatalog(f.ports, f.workspaceId);
  expect(catalog.map(item => item.name)).toEqual(["aaa-entry", "files", "zzz-incomplete"]);
  expect(catalog[2]).toMatchObject({ available: false, releaseHash: null, moduleId: null, error: expect.any(String) });
  expect(catalog.slice(0, 2).every(item => item.available)).toBe(true);
  expect(await externalPackageCatalog({ ...f.ports, moduleExternalResources: undefined }, f.workspaceId)).toEqual([]);
  expect(f.executions()).toBe(0);
});

test("identical local source and an external release share the same material hash", async () => {
  const f = await fixture(), release = await resolveExternalRelease(f.ports, "files");
  const result = await propose(moduleContext(f.ports, f.workspaceId), { root: f.ports.moduleExternalResources!, dir: "files", intent: { changes: ["Owner local source"] } }, "user");
  expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(result.hash).toBe(release.hash);
});
