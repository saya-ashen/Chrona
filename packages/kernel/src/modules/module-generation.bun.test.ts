import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { testDb } from "../__testing__/test-db";
import { moduleContext } from "./module-context";
import { activateIn } from "./module-generation";
import { ensureVersionMaterial } from "./module-source";
import { moduleEvolutionOutcomes } from "./module-evolution";
import { propose } from "./module-proposal";
import { seedTestModuleRelease, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture(name = "example", status = "active") {
  const db = testDb(), dataDir = await mkdtemp("/tmp/chrona-generation-");
  cleanup.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "activation" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name, status, runtimeHold: status === "paused" ? "fault" : null } });
  const context = moduleContext({ db, dataDir, publicUrl: null, now: () => new Date("2026-11-04T12:00:00Z") }, workspace.id);
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [] });
  const hash = await storeTestModuleMaterial(context.platform, manifest);
  return { db, workspace, module, context, manifest, hash };
}

test("[KERNEL-239] a resident listener can switch online without changing schema or storage", async () => {
  const { db, context, workspace, module, manifest } = await fixture("web");
  const { previewSource, switchSource } = await import("./generation-preview");
  const spec = moduleManifestSchema.parse({ ...manifest, listen: "/api/web", storage: { state: { kind: "kv" } },
    tools: [{ name: "save", description: "Save state", visibility: ["owner"], output: { type: "object", properties: {} }, parameters: { type: "object", properties: {} } }] });
  async function approve(candidate: typeof manifest, label: string) {
    const hash = await storeTestModuleMaterial(context.platform, candidate, label);
    await db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest: candidate, source: "user", status: "approved", intent: {}, report: {} } });
    return hash;
  }
  const first = await approve(spec, "first");
  await db.$transaction(tx => activateIn(context, tx, { moduleId: module.id, hash: first, reason: "activate" }));
  const { currentRelease, storedConfiguration } = await import("./generation-store");
  const current = await currentRelease(db, workspace.id);
  const { snapshot } = await storedConfiguration(context, current!.digest);
  const input = (web: string) => ({ ...snapshot, lock: { web } });
  for (const candidate of [{ ...spec, data: { ...spec.data, schema: spec.data.schema + 1 } }, { ...spec, storage: {} }]) {
    const hash = await approve(candidate, "maintenance");
    expect((await previewSource(context.ports, workspace.id, input(hash))).generation.maintenance).toBe(true);
  }
  const next = await approve(spec, "next");
  const { generation } = await previewSource(context.ports, workspace.id, input(next));
  expect(generation.maintenance).toBe(false);
  await switchSource(context.ports, workspace.id, input(next), generation.planId, "user");
  expect((await currentRelease(db, workspace.id))?.manifest.selected).toMatchObject([{ hash: next }]);
});

test("[KERNEL-244] a fault hold preserves declared dependencies and routes until an explicit disable", async () => {
  const { db, context, module, manifest, workspace } = await fixture();
  const { setStatusIn } = await import("./module-status");
  const { compatibilityError } = await import("./module-compatibility");
  const admit = async (id: string, spec: typeof manifest) => {
    const hash = await storeTestModuleMaterial(context.platform, spec);
    await db.moduleVersion.create({ data: { moduleId: id, hash, manifest: spec, status: "approved", source: "user", intent: {}, report: {} } });
    return db.$transaction(tx => activateIn(context, tx, { moduleId: id, hash, reason: "activate" }));
  };
  await admit(module.id, { ...manifest, provides: { api: "1.0.0" } });
  const add = (name: string) => db.module.create({ data: { workspaceId: workspace.id, name } });
  const consumer = await add("consumer"), other = await add("other");
  const listener = { ...manifest, name: other.name, listen: "/api/held" };
  await admit(consumer.id, { ...listener, name: consumer.name, requires: { "example.api": "^1" } });
  const pause = (id: string, reason: string) => db.$transaction(tx => setStatusIn(context, tx, id, "paused", reason));
  await pause(consumer.id, "automatic");
  expect(await compatibilityError(db, workspace.id, module.name)).toContain("example.api");
  await expect(pause(module.id, "owner")).rejects.toThrow("example.api");
  await expect(admit(other.id, listener)).rejects.toThrow("/api/held");
  expect(await db.publication.count()).toBe(2);
  await pause(consumer.id, "owner");
  await pause(module.id, "owner");
  expect(await db.publication.count()).toBe(2);
  expect(await db.generation.count()).toBe(2);
  expect(await db.module.findUniqueOrThrow({ where: { id: consumer.id } })).toMatchObject({ status: "paused", runtimeHold: null });
  for (const id of [module.id, consumer.id]) await db.$transaction(tx => setStatusIn(context, tx, id, "active", "owner"));
  expect(await db.module.findUniqueOrThrow({ where: { id: consumer.id } })).toMatchObject({ status: "active", runtimeHold: null });
});

test("[KERNEL-244] managed admission cannot skip an unchanged revoked member or publish a partial selection", async () => {
  const f = await fixture();
  const add = async (moduleId: string, name: string) => {
    const manifest = { ...f.manifest, name };
    const hash = await storeTestModuleMaterial(f.context.platform, manifest);
    await f.db.moduleVersion.create({ data: { moduleId, hash, manifest, status: "approved", source: "user", intent: {}, report: {} } });
    return () => f.db.$transaction(tx => activateIn(f.context, tx, { moduleId, hash, reason: "activate" }));
  };
  const first = await add(f.module.id, f.module.name);
  await first();
  const other = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "other" } });
  const second = await add(other.id, other.name);
  await f.db.moduleVersion.updateMany({ where: { moduleId: f.module.id }, data: { status: "rejected" } });
  await expect(second()).rejects.toThrow("not approved");
  expect(await f.db.publication.count()).toBe(1);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ activeHash: null, dataSchema: null });
  await f.db.moduleVersion.updateMany({ where: { moduleId: f.module.id }, data: { status: "approved" } });
  await second();
  expect(await f.db.publication.count()).toBe(2);
  const { setStatusIn } = await import("./module-status");
  await f.db.$transaction(tx => setStatusIn(f.context, tx, f.module.id, "paused", "automatic"));
  await f.db.$transaction(tx => setStatusIn(f.context, tx, f.module.id, "active", "owner"));
  expect(await f.db.publication.count()).toBe(2);
});

test("[KERNEL-244] managed edits cannot adopt projection drift, revive another failure or enable a disabled update", async () => {
  const f = await fixture(), { db, context } = f, moduleId = f.module.id;
  const { setStatusIn } = await import("./module-status");
  const { currentRelease } = await import("./generation-store");
  const choose = (hash: string) => db.$transaction(tx => activateIn(context, tx, { moduleId, hash, reason: "activate" }));
  const status = (value: "active" | "paused") => db.$transaction(tx => setStatusIn(context, tx, moduleId, value, "owner"));
  const next = await storeTestModuleMaterial(context.platform, f.manifest, "next");
  for (const hash of [f.hash, next]) await db.moduleVersion.create({ data: { moduleId, hash, manifest: f.manifest,
    source: "user", status: "approved", intent: {}, report: {} } });
  await choose(f.hash);
  await db.module.update({ where: { id: moduleId }, data: { activeHash: next } });
  await expect(status("paused")).rejects.toThrow("current generation");
  await expect(status("active")).rejects.toThrow("current generation");
  expect(await db.publication.count()).toBe(1);
  await db.module.update({ where: { id: moduleId }, data: { activeHash: f.hash } });
  await status("paused");
  const updated = await choose(next);
  const { generationHistory } = await import("./generation-preview");
  expect(updated.candidateHash).toBe(next);
  expect((await generationHistory(db, f.workspace.id))[0]).toMatchObject({ status: "configured", observations: [],
    details: { activations: {}, registrations: [], configured: [] } });
  expect((await currentRelease(db, f.workspace.id))?.manifest.selected).toMatchObject([{ enabled: false, hash: next }]);
  expect(await db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ status: "paused", activeHash: next });
  await status("active");
  await db.$transaction(tx => setStatusIn(context, tx, moduleId, "paused", "automatic"));
  const other = await db.module.create({ data: { workspaceId: f.workspace.id, name: "other" } });
  const manifest = { ...f.manifest, name: other.name }, hash = await storeTestModuleMaterial(context.platform, manifest);
  await db.moduleVersion.create({ data: { moduleId: other.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await db.$transaction(tx => activateIn(context, tx, { moduleId: other.id, hash, reason: "activate" }));
  expect((await currentRelease(db, f.workspace.id))?.manifest.selected[0]).toMatchObject({ name: f.module.name, hash: next, enabled: true });
  expect(await db.module.findUniqueOrThrow({ where: { id: moduleId } })).toMatchObject({ status: "paused", runtimeHold: "fault" });
});

test("[CLI-057] [KERNEL-246] applying settings preserves the committed switch and reports the effective revision", async () => {
  const { db, context, workspace, module, manifest, hash } = await fixture();
  const { activateGeneration, applySettings, installedGeneration } = await import("./module-generation");
  const { buildGeneration } = await import("./generation-store");
  const { currentGeneration } = await import("./generation-preview");
  const { trackGeneration } = await import("./generation-progress");
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  await db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest, source: "user", status: "approved", intent: { prepare: true }, report: {} } });
  const snapshot = (timezone: string) => ({ sources: {
    "chrona.config.ts": `export default {modules:{example:{}}, kernel:{timezone:"${timezone}"}};`,
  } });
  const lock = { example: hash }, target = await buildGeneration(context, snapshot("UTC"), lock);
  const { baseline } = await installedGeneration(db, workspace.id), planId = "a".repeat(64);
  const switched = await trackGeneration(context.ports, workspace.id, { operation: "switch", planId, baseline, total: 1 },
    operationId => activateGeneration(context, target.id, baseline, { operationId, planId }));
  const next = snapshot("Asia/Tokyo"), revision = evaluateDeclarations(next).revision;
  await applySettings(context, next, lock, switched.baseline, { planId: "b".repeat(64) });
  expect(await currentGeneration(context.ports, workspace.id)).toMatchObject({ generationId: target.id,
    progress: { state: "committed", selected: target.id, planId }, last: { current: true, planId, revision } });
  await expect(applySettings(context, next, lock, switched.baseline, {})).rejects.toThrow("Installed generation changed");
});

test("approved application activation returns its own activation without creating calendar work", async () => {
  const f = await fixture();
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: f.hash, manifest: f.manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await ensureVersionMaterial(f.context, await f.db.moduleVersion.findFirstOrThrow({ where: { moduleId: f.module.id } }));
  const activation = await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash: f.hash, reason: "activate" }));
  expect(activation).toMatchObject({ moduleId: f.module.id, previousHash: null, candidateHash: f.hash, status: "awaiting-verification" });
  expect(activation).not.toHaveProperty("generationId");
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.module.id)).toEqual([activation]);
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "active", activeHash: f.hash });
  expect(await f.db.timer.count()).toBe(0);
  expect(await f.db.moduleInvocation.count()).toBe(0);
});

test("activation preserves app and timer pause without parsing a dormant rule", async () => {
  const f = await fixture("example", "paused");
  const timer = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId: f.module.id, status: "paused", rule: {}, timerId: "retired calendar",} });
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: f.hash, manifest: f.manifest, source: "user", status: "approved", intent: {}, report: {} } });
  await ensureVersionMaterial(f.context, await f.db.moduleVersion.findFirstOrThrow({ where: { moduleId: f.module.id } }));
  await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash: f.hash, reason: "activate" }));
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ status: "paused", activeHash: f.hash });
  expect(await f.db.timer.findMany()).toEqual([expect.objectContaining({ id: timer.id, status: "paused" })]);
  expect(await f.db.moduleInvocation.count()).toBe(0);
});

test("removing calendar setup retains the approved-version guard", async () => {
  const f = await fixture();
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: f.hash, manifest: f.manifest, source: "user", status: "pending_review", intent: {}, report: {} } });
  await expect(f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash: f.hash, reason: "activate" }))).rejects.toThrow("not approved");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: null });
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.module.id)).toEqual([]);
});

test("approved ordinary Pi release activates once and proposal replay creates no calendar work or duplicate activation", async () => {
  const f = await fixture("pi"), resources = join(f.context.ports.dataDir, "external"), code = join(resources, "pi");
  await mkdir(code, { recursive: true });
  await writeFile(join(code, "module.json"), JSON.stringify(f.manifest));
  await writeFile(join(code, "index.ts"), "export {};\n");
  await writeFile(join(code, "test.ts"), "export {};\n");
  const release = await seedTestModuleRelease(resources, "pi");
  const input = { root: resources, dir: "pi", expectedHash: release.hash, intent: { changes: ["Offline Pi release"] } };
  const candidate = await propose(f.context, input, "user"), hash = candidate.hash;
  expect(candidate).toMatchObject({ moduleId: f.module.id, hash: release.hash, status: "building" });
  await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.module.id, hash } }, data: { status: "approved" } });
  // Provide the exact runtime material so activation never restores dependencies.
  await cp(code, join(f.context.store, hash), { recursive: true });
  const first = await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash, reason: "activate" }));
  expect(await propose(f.context, input, "user")).toMatchObject({ moduleId: f.module.id, hash, status: "approved" });
  expect(await moduleEvolutionOutcomes(f.db, f.workspace.id, f.module.id)).toEqual([first]);
  expect(first).toMatchObject({ moduleId: f.module.id, previousHash: null, candidateHash: hash });
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ name: "pi", status: "active", activeHash: hash });
  expect(await f.db.moduleVersion.count({ where: { moduleId: f.module.id } })).toBe(1);
  expect(await f.db.timer.count()).toBe(0);
  expect(await f.db.moduleInvocation.count()).toBe(0);
});
