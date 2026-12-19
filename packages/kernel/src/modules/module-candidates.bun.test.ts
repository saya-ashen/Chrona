import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { candidateAdmissionInputSchema, candidateSubmitInputSchema } from "../../../contracts/src/steward/module-candidates";
import type { Caller } from "./module-calls";
import { admitCandidates, candidateSource, checkCandidates, submitCandidates } from "./module-candidates";
import { moduleContext } from "./module-context";
import { assertCandidateSetIn, findCandidateSet } from "./module-candidate-records";
import { moduleMaterialDigest, snapshotModuleMaterial, storeVersionMaterial } from "./module-artifacts";
import { ModuleDirectory, type ModuleFile } from "./module-files";
import { seedTestModuleRelease } from "../__testing__/module-release-test-fixture";
import { buildPending } from "./module-build";
import { testModuleSandbox } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
const owner: Caller = { kind: "owner", via: null }, hash = "a".repeat(64);
const manifest = (name: string, admin = false) => moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], admin, uses: admin ? ["modules.*"] : [] });
async function fixture() {
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-candidates-"));
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "candidate fixture" } });
  const author = await db.module.create({ data: { workspaceId: workspace.id, name: "author", activeHash: hash } });
  await db.moduleVersion.create({ data: { moduleId: author.id, hash, manifest: manifest("author", true), intent: {}, report: {}, source: "user", status: "approved" } });
  const caller: Caller = { kind: "module", module: "author", moduleId: author.id, hash };
  const ports = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-08T12:00:00Z") };
  const context = moduleContext(ports, workspace.id), root = join(context.platform, "content", author.id);
  await mkdir(join(root, "alpha"), { recursive: true });
  await writeFile(join(root, "alpha/module.json"), JSON.stringify(manifest("alpha")));
  await writeFile(join(root, "alpha/index.ts"), "export {};");
  await writeFile(join(root, "alpha/test.ts"), "throw new Error('application test must not run during installation');");
  await seedTestModuleRelease(root, "alpha");
  const input = { requestKey: "admit-1", submitter: { moduleId: author.id, hash }, target: { name: "alpha", moduleId: null, expectedActiveHash: null } };
  const admission = await admitCandidates(ports, workspace.id, owner, input);
  const submission = { admissionId: admission.admissionId, requestKey: "submit-1", item: { name: "alpha", dir: "alpha", intent: { changes: ["Add fixture"], preserves: [] } } };
  return { db, dataDir, ports, workspace, author, caller, context, root, input, admission, submission };
}

test("single admission and submission reject plural inputs", async () => {
  const f = await fixture();
  expect(candidateAdmissionInputSchema.safeParse({ ...f.input, targets: [f.input.target] }).success).toBe(false);
  expect(candidateSubmitInputSchema.safeParse({ admissionId: f.admission.admissionId, requestKey: "old", items: [f.submission.item] }).success).toBe(false);
  expect(await admitCandidates(f.ports, f.workspace.id, owner, f.input)).toEqual(f.admission);
  await expect(admitCandidates(f.ports, f.workspace.id, owner, { ...f.input, target: { ...f.input.target, name: "beta" } })).rejects.toMatchObject({ code: "conflict" });
});

test("one fixed receipt survives a lost reply and removed submitted files", async () => {
  const f = await fixture(), receipt = await submitCandidates(f.ports, f.workspace.id, f.caller, f.submission);
  expect(receipt).toMatchObject({ state: "submitted", member: { name: "alpha", expectedActiveHash: null } });
  expect(receipt).not.toHaveProperty("members");
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { id: receipt.member.versionId } });
  expect((await findCandidateSet(f.context, version))?.receiptId).toBe(receipt.receiptId);
  await rm(join(f.root, "alpha"), { recursive: true });
  expect(await submitCandidates(f.ports, f.workspace.id, f.caller, f.submission)).toEqual(receipt);
  await expect(submitCandidates(f.ports, f.workspace.id, f.caller, { ...f.submission, item: { ...f.submission.item, dir: "changed" } })).rejects.toMatchObject({ code: "conflict" });
  await expect(submitCandidates(f.ports, f.workspace.id, f.caller, { ...f.submission, requestKey: "new-key" })).rejects.toMatchObject({ code: "conflict" });
  expect(await checkCandidates(f.ports, f.workspace.id, owner, { receiptId: receipt.receiptId })).toEqual(receipt);
  await expect(checkCandidates(f.ports, f.workspace.id, f.caller, { admissionId: receipt.admissionId, requestKey: "wrong" })).rejects.toMatchObject({ code: "conflict" });
});

test("admission and receipt access require current exact caller and owner identities", async () => {
  const f = await fixture();
  await expect(admitCandidates(f.ports, f.workspace.id, { kind: "system" as const, module: "agent" }, { ...f.input, requestKey: "bad" })).rejects.toMatchObject({ code: "forbidden" });
  await expect(admitCandidates(f.ports, f.workspace.id, owner, { ...f.input, requestKey: "agent", target: { ...f.input.target, name: "agent" } })).rejects.toMatchObject({ code: "forbidden" });
  for (const caller of [owner, { ...f.caller, module: "other" }, { ...f.caller, hash: "b".repeat(64) }]) await expect(submitCandidates(f.ports, f.workspace.id, caller as Caller, f.submission)).rejects.toMatchObject({ code: "forbidden" });
  const receipt = await submitCandidates(f.ports, f.workspace.id, f.caller, f.submission);
  const reader = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "reader", activeHash: hash } });
  await f.db.moduleVersion.create({ data: { moduleId: reader.id, hash, manifest: { ...manifest(reader.name), uses: ["modules.*"] },
    source: "user", intent: {}, report: {}, status: "approved" } });
  const recipient: Caller = { kind: "module", module: reader.name, moduleId: reader.id, hash };
  expect(await checkCandidates(f.ports, f.workspace.id, recipient, { receiptId: receipt.receiptId })).toEqual(receipt);
  await expect(checkCandidates(f.ports, f.workspace.id, recipient, { requestKey: receipt.requestKey })).rejects.toMatchObject({ code: "not_found" });
  const other = await f.db.workspace.create({ data: { name: "other" } });
  await expect(checkCandidates(f.ports, other.id, owner, { receiptId: receipt.receiptId })).rejects.toMatchObject({ code: "not_found" });
  const upgraded = { ...f.caller, hash: "b".repeat(64) };
  await f.db.moduleVersion.create({ data: { moduleId: f.author.id, hash: upgraded.hash, manifest: manifest("author", true),
    source: "user", intent: {}, report: {}, status: "approved" } });
  await f.db.module.update({ where: { id: f.author.id }, data: { activeHash: upgraded.hash } });
  expect(await checkCandidates(f.ports, f.workspace.id, upgraded, { receiptId: receipt.receiptId })).toEqual(receipt);
  expect(await checkCandidates(f.ports, f.workspace.id, upgraded, { requestKey: receipt.requestKey, admissionId: receipt.admissionId })).toEqual(receipt);
  await expect(submitCandidates(f.ports, f.workspace.id, upgraded, f.submission)).rejects.toMatchObject({ code: "forbidden" });
  await expect(checkCandidates(f.ports, f.workspace.id, f.caller, { receiptId: receipt.receiptId })).rejects.toMatchObject({ code: "forbidden" });
});

test.each(["name", "traversal", "symlink"])("invalid fixed material publishes nothing (%s)", async kind => {
  const f = await fixture();
  if (kind === "symlink") {
    await rm(join(f.root, "alpha/index.ts"));
    await symlink(join(f.root, "alpha/test.ts"), join(f.root, "alpha/index.ts"));
  }
  const item = { ...f.submission.item, ...(kind === "name" ? { name: "beta" } : kind === "traversal" ? { dir: "../alpha" } : {}) };
  await expect(submitCandidates(f.ports, f.workspace.id, f.caller, { ...f.submission, item })).rejects.toMatchObject({ code: kind === "name" ? "conflict" : kind === "traversal" ? "invalid" : "forbidden" });
  expect(await f.db.moduleVersion.count({ where: { source: "candidate" } })).toBe(0);
  expect(await f.db.candidateReceipt.count()).toBe(0);
});

test.each(["manifest-name", "entry", "migration"] as const)("fixed material requires its declared %s", async mismatch => {
  const f = await fixture();
  const submitted = manifest(mismatch === "manifest-name" ? "other" : "alpha");
  await writeFile(join(f.root, "alpha/module.json"), JSON.stringify({ ...submitted,
    entry: mismatch === "entry" ? "missing.ts" : submitted.entry,
    data: mismatch === "migration" ? { schema: 2, migrate: "migrate.ts" } : submitted.data,
  }));
  const files = await snapshotModuleMaterial(f.root, "alpha");
  const materialDigest = moduleMaterialDigest(files);
  await expect(submitCandidates(f.ports, f.workspace.id, f.caller, { ...f.submission, item: { ...f.submission.item, materialDigest } }))
    .rejects.toMatchObject({ code: "invalid", message: "Candidate name, entry or migration material does not match its manifest" });
  expect(await f.db.module.findFirst({ where: { workspaceId: f.workspace.id, name: "alpha" } })).toBeNull();
  await expect(stat(join(f.context.platform, "materials", "sha256", materialDigest))).rejects.toMatchObject({ code: "ENOENT" });
});

test("a name occupied during material retention prevents publishing the new candidate", async () => {
  const f = await fixture();
  const files = await snapshotModuleMaterial(f.root, "alpha"), materialDigest = moduleMaterialDigest(files);
  const retained = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const publish = ModuleDirectory.prototype.publishImmutable;
  const spy = spyOn(ModuleDirectory.prototype, "publishImmutable").mockImplementation(async function (this: ModuleDirectory, name, bytes) {
    const result = await publish.call(this, name, bytes);
    if (name === materialDigest) {
      retained.resolve();
      await resume.promise;
    }
    return result;
  });
  const submission = submitCandidates(f.ports, f.workspace.id, f.caller, { ...f.submission, item: { ...f.submission.item, materialDigest } });
  const outcome = submission.then(value => ({ value }), (error: unknown) => ({ error }));
  try {
    expect(await Promise.race([retained.promise, outcome])).toBeUndefined();
    const existing = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "alpha" } });
    resume.resolve();
    expect(await outcome).toMatchObject({ error: { code: "conflict", message: "A new candidate target name is already occupied" } });
    expect(await f.db.module.findFirst({ where: { workspaceId: f.workspace.id, name: "alpha" } })).toMatchObject({ id: existing.id, activeHash: null });
    expect(await f.db.moduleVersion.count({ where: { moduleId: existing.id } })).toBe(0);
    const { admissionId, requestKey } = f.submission;
    await expect(checkCandidates(f.ports, f.workspace.id, f.caller, { admissionId, requestKey })).rejects.toMatchObject({ code: "not_found" });
  } finally {
    resume.resolve();
    await outcome;
    spy.mockRestore();
  }
});

test("[KERNEL-107] source exports only the admitted baseline and preserves an occupied destination", async () => {
  const f = await fixture();
  const module = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "existing" } });
  const files: ModuleFile[] = [{ path: "module.json", bytes: Buffer.from(JSON.stringify(manifest("existing"))) },
    { path: "index.ts", bytes: Buffer.from("export const existing = true;"), executable: true }];
  files.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: files.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "host" } })) });
  const hash = await storeVersionMaterial(f.context.platform, files);
  await f.db.moduleVersion.create({ data: { moduleId: module.id, hash: hash, manifest: manifest("existing"), intent: {}, report: {}, source: "user", status: "approved" } });
  await f.db.module.update({ where: { id: module.id }, data: { activeHash: hash } });
  const admission = await admitCandidates(f.ports, f.workspace.id, owner, { ...f.input, requestKey: "baseline", target: { name: "existing", moduleId: module.id, expectedActiveHash: hash } });
  const request = { admissionId: admission.admissionId, moduleId: module.id, hash: hash, to: "baseline" };
  const checkout = () => candidateSource(f.ports, f.workspace.id, f.caller, request);
  await mkdir(join(f.root, "baseline"));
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
  await f.db.module.update({ where: { id: module.id }, data: { activeHash: null } });
  await expect(candidateSource(f.ports, f.workspace.id, f.caller, { ...request, to: "stale" })).rejects.toMatchObject({ code: "conflict" });
  await expect(stat(join(f.root, "stale"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("fixed candidates use installation startup checks without running application tests", async () => {
  const f = await fixture(), receipt = await submitCandidates(f.ports, f.workspace.id, f.caller, f.submission);
  let applicationRuns = 0;
  const ports = { ...f.ports, sandbox: testModuleSandbox(async () => { applicationRuns++; throw new Error("application tests must stay in the application repository"); }) };
  await buildPending(moduleContext(ports, f.workspace.id));
  expect(await checkCandidates(ports, f.workspace.id, f.caller, { receiptId: receipt.receiptId })).toMatchObject({
    state: "pending_approval", approvalId: expect.any(String), member: { selected: false },
  });
  expect(applicationRuns).toBe(0);
});

test("fixed baseline and missing version binding cannot become standalone activation", async () => {
  const f = await fixture(), receipt = await submitCandidates(f.ports, f.workspace.id, f.caller, f.submission);
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { id: receipt.member.versionId } });
  const set = (await findCandidateSet(f.context, version))!;
  await f.db.module.update({ where: { id: receipt.member.moduleId }, data: { activeHash: "changed" } });
  await expect(assertCandidateSetIn(f.context, f.db, set)).rejects.toMatchObject({ code: "conflict" });
  await f.db.candidateMember.deleteMany({ where: { versionId: version.id } });
  await expect(findCandidateSet(f.context, version)).rejects.toMatchObject({ code: "conflict" });
});
