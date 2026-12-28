import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { candidateAdmissionInputSchema } from "../../../contracts/src/steward/module-candidates";
import type { Caller } from "./module-calls";
import { admitCandidates, candidateSource } from "./module-candidates";
import { moduleContext } from "./module-context";
import { moduleMaterialDigest, snapshotModuleMaterial, storeVersionMaterial } from "./module-artifacts";
import { ModuleDirectory, type ModuleFile } from "./module-files";
import { ensureVersionMaterial } from "./module-source";
import { installTestModuleVersion, seedTestGeneration, selectTestVersion } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
const owner: Caller = { kind: "owner", via: null };
const manifest = (name: string, admin = false) => moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], admin, uses: admin ? ["modules.*"] : [] });
async function fixture() {
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-candidates-"));
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "candidate fixture" } });
  const ports = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-08T12:00:00Z") };
  const author = await db.module.create({ data: { workspaceId: workspace.id, name: "author" } });
  const hash = await installTestModuleVersion(ports, author, manifest("author", true));
  const caller: Caller = { kind: "module", module: "author", moduleId: author.id, hash };
  const context = moduleContext(ports, workspace.id), root = join(context.platform, "content", author.id);
  const input = { requestKey: "admit-1", submitter: { moduleId: author.id, hash }, target: { name: "alpha", moduleId: null, expectedActiveHash: null } };
  const admission = await admitCandidates(ports, workspace.id, owner, input);
  return { db, dataDir, ports, workspace, author, caller, context, root, input, admission };
}

test("[KERNEL-104] single admission requests reject plural inputs", async () => {
  const f = await fixture();
  expect(candidateAdmissionInputSchema.safeParse({ ...f.input, targets: [f.input.target] }).success).toBe(false);
  expect(await admitCandidates(f.ports, f.workspace.id, owner, f.input)).toEqual(f.admission);
  await expect(admitCandidates(f.ports, f.workspace.id, owner, { ...f.input, target: { ...f.input.target, name: "beta" } })).rejects.toMatchObject({ code: "conflict" });
});

test("[KERNEL-107] source exports only the admitted baseline and preserves an occupied destination", async () => {
  const f = await fixture();
  const module = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "existing" } });
  const files: ModuleFile[] = [{ path: "module.json", bytes: Buffer.from(JSON.stringify(manifest("existing"))) },
    { path: "index.ts", bytes: Buffer.from("export const existing = true;"), executable: true }];
  files.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: files.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "host" } })) });
  const hash = await storeVersionMaterial(f.context.platform, files);
  const version = await f.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest: manifest("existing"), intent: {}, report: {}, source: "user", status: "approved" } });
  await ensureVersionMaterial(f.context, version);
  await selectTestVersion(f.ports, module.id, hash);
  const admission = await admitCandidates(f.ports, f.workspace.id, owner, { ...f.input, requestKey: "baseline", target: { name: "existing", moduleId: module.id, expectedActiveHash: hash } });
  const request = { admissionId: admission.admissionId, moduleId: module.id, hash: hash, to: "baseline" };
  const checkout = () => candidateSource(f.ports, f.workspace.id, f.caller, request);
  await mkdir(join(f.root, "baseline"), { recursive: true });
  const write = ModuleDirectory.prototype.write;
  const staging = spyOn(ModuleDirectory.prototype, "write").mockImplementation(async function (this: ModuleDirectory, file) {
    await write.call(this, file);
    await f.db.workspace.update({ where: { id: f.workspace.id }, data: { name: "write during checkout" } });
    throw new Error("injected disk failure while staging checkout");
  });
  try { await expect(checkout()).rejects.toMatchObject({ code: "invalid" }); }
  finally { staging.mockRestore(); }
  expect(await readdir(join(f.root, "baseline"))).toEqual([]);
  expect((await f.db.workspace.findUniqueOrThrow({ where: { id: f.workspace.id } })).name).toBe("write during checkout");

  const publication = spyOn(ModuleDirectory.prototype, "publish").mockRejectedValueOnce(new Error("injected checkout publication failure"));
  try { await expect(checkout()).rejects.toMatchObject({ code: "invalid" }); }
  finally { publication.mockRestore(); }
  expect(await readdir(join(f.root, "baseline"))).toEqual([]);
  expect((await readdir(f.root)).filter(name => name.startsWith(".checkout-"))).toEqual([]);

  expect(await checkout()).toEqual({ moduleId: module.id, hash, materialDigest: hash });
  expect(moduleMaterialDigest(await snapshotModuleMaterial(f.root, "baseline", { verifyTree: true }))).toBe(hash);
  const exported = join(f.root, "baseline/index.ts");
  expect((await stat(exported)).mode & 0o777).toBe(0o755);
  await writeFile(exported, "author's local edit");
  await expect(candidateSource(f.ports, f.workspace.id, f.caller, { moduleId: module.id, hash, to: "checkout" }))
    .rejects.toMatchObject({ code: "invalid" });
  await expect(candidateSource(f.ports, f.workspace.id, f.caller, request)).rejects.toMatchObject({ code: "conflict" });
  expect(await readFile(exported, "utf8")).toBe("author's local edit");
  await expect(candidateSource(f.ports, f.workspace.id, f.caller, { ...request, hash: "f".repeat(64), to: "other" })).rejects.toMatchObject({ code: "forbidden" });
  await seedTestGeneration(f.ports, f.workspace.id, [f.author.name]);
  await expect(candidateSource(f.ports, f.workspace.id, f.caller, { ...request, to: "stale" })).rejects.toMatchObject({ code: "conflict" });
  await expect(stat(join(f.root, "stale"))).rejects.toMatchObject({ code: "ENOENT" });
});
