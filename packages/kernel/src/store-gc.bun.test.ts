import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { backupSqliteDatabase, restoreSqliteDatabase } from "@chrona/db/sqlite-backup";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { collectSharedNpmDependencies, installedNpmDependencies } from "../../host/src/packages/module-dependency-store";
import { createScriptSandbox } from "../../host/src/runtime/script-sandbox";
import { collectStore } from "./store-gc";
import "./modules/module-effects";
import { moduleSupervisor } from "./modules/module-supervisor";
import * as moduleArtifacts from "./modules/module-artifacts";
import { moduleContext } from "./modules/module-context";
import { checkoutModule, type ModuleFile } from "./modules/module-files";
import { installExternal, installationId } from "./modules/module-install";
import { ensureVersionMaterial } from "./modules/module-source";
import type { StewardPorts } from "./ports";

const { readStoredVersionMaterial, storeVersionMaterial, withMaterialPublication } = moduleArtifacts;
const DAY_MS = 24 * 3600_000;
const now = new Date("2026-11-12T12:00:00Z");
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture(at = now) {
  const dataDir = await mkdtemp(join(tmpdir(), "store-gc-test-"));
  const databaseUrl = `file:${join(dataDir, "test.db")}`;
  const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  const ports: StewardPorts = { db, dataDir, now: () => at, publicUrl: null };
  cleanups.push(async () => {
    try { await moduleSupervisor(ports).stop(); }
    finally {
      await db.$disconnect();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  ensureSqliteDatabase({ databaseUrl, migrationsDir: join(import.meta.dir, "../../db/prisma/migrations") });
  const workspace = await db.workspace.create({ data: { name: "store-gc" } });
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "example" } });
  const platform = join(dataDir, "platform"), store = join(platform, "store");
  await mkdir(store, { recursive: true });
  async function material(name: string, manifest = {}, source = name, extraSource: ModuleFile[] = []) {
    const artifact = name === "unique" ? name : "shared artifact";
    const sources = [
      { path: "index.ts", bytes: Buffer.from(source) },
      { path: "module.json", bytes: Buffer.from(JSON.stringify(manifest)) },
      ...extraSource,
    ];
    const files = [
      ...sources,
      { path: "artifact", bytes: Buffer.from(artifact) },
      { path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({
        schema: 1, source: sources.map(file => file.path), artifacts: [{ path: "artifact", sha256: digest(artifact) }],
        build: { commands: ["true"], toolchain: "offline fixture", target: "fixture" },
      })) },
    ];
    const hash = await storeVersionMaterial(platform, files);
    if (!await Bun.file(join(store, hash, "module.json")).exists()) await checkoutModule(platform, `store/${hash}`, files);
    return hash;
  }
  async function version(name: string, { age = 31, status = "approved", manifest = {}, source = name, intent = {}, extraSource = [] as ModuleFile[] } = {}) {
    return db.moduleVersion.create({ data: { moduleId: module.id, hash: await material(name, manifest, source, extraSource), manifest, source: "user", intent, report: {},
      status, createdAt: new Date(at.getTime() - age * DAY_MS) } });
  }
  return { db, databaseUrl, ports, workspace, module, platform, store, version, material };
}

test("[KERNEL-217] unresolved calls retain both releases through restart until settlement", async () => {
  const f = await fixture();
  const caller = await f.version("origin"), target = await f.version("receiver");
  const row = await f.db.moduleInvocation.create({ data: { workspaceId: f.workspace.id, caller: "module:" + f.module.id,
    callerModuleId: f.module.id, callerHash: caller.hash, target: f.module.name, targetModuleId: f.module.id, targetHash: target.hash,
    mode: "async", tool: "deliver", args: {}, status: "unknown", key: "interrupted" } });
  await collectStore(f.ports, now);
  expect(await f.db.moduleVersion.count()).toBe(2);
  await f.db.moduleInvocation.update({ where: { id: row.id }, data: { status: "succeeded" } });
  await collectStore(f.ports, new Date(+now + DAY_MS));
  expect(await f.db.moduleVersion.count()).toBe(0);
});

test("[KERNEL-217] after C → B rollback, GC still retains A for the next rollback", async () => {
  const f = await fixture(), workspaceId = f.workspace.id;
  for (const id of ["A", "B", "C"]) {
    const { hash } = await f.version(id);
    await f.db.generation.create({ data: { id, workspaceId, digest: id, revision: id,
      manifest: { retainGenerations: 1, selected: [{ name: f.module.name, hash }] } } });
  }
  let previousId: string | null = null;
  for (const [index, generationId] of ["A", "B", "C", "B"].entries()) {
    await f.db.publication.create({ data: { id: String(index), workspaceId, generationId, previousId,
      baseline: generationId, details: {}, createdAt: new Date(index + 1) } });
    previousId = generationId;
  }
  await f.db.workspace.update({ where: { id: workspaceId }, data: { publicationId: "3" } });
  await collectStore(f.ports, now);
  expect(await f.db.moduleVersion.count()).toBe(3);
});

test("[KERNEL-217] retention counts distinct published generations rather than elapsed days", async () => {
  const f = await fixture(), workspaceId = f.workspace.id;
  const releases = await Promise.all(["expired", "third", "second", "current"].map(name => f.version(name)));
  for (const [index, release] of releases.entries()) {
    const id = String(index), createdAt = new Date(index + 1);
    await f.db.generation.create({ data: { id, workspaceId, digest: id, revision: id, createdAt,
      manifest: { retainGenerations: 3, selected: [{ hash: release.hash }] } } });
    await f.db.publication.create({ data: { id, workspaceId, generationId: id, baseline: id, details: {}, createdAt } });
  }
  await f.db.publication.create({ data: { id: "again", workspaceId, generationId: "3", baseline: "3", details: {}, createdAt: new Date(6) } });
  await f.db.workspace.update({ where: { id: workspaceId }, data: { publicationId: "again" } });
  await collectStore(f.ports, now);
  expect((await readdir(f.store)).sort()).toEqual(releases.slice(1).map(item => item.hash).sort());
});

test("[KERNEL-217] history pins previous, selected and unchanged material including expired Git checkouts", async () => {
  const f = await fixture(), prior = await f.version("prior"), next = await f.version("next"), unchanged = await f.version("unchanged");
  const expired = await f.version("expired");
  await f.db.generation.create({ data: { id: "expired", workspaceId: f.workspace.id, digest: "old", revision: "old",
    createdAt: new Date(0), manifest: { selected: [{ hash: expired.hash }] } } });
  await f.db.moduleVersion.update({ where: { id: unchanged.id }, data: { source: "git" } });
  await f.db.generation.create({ data: { id: "retained", createdAt: new Date(1), workspaceId: f.workspace.id, digest: "snapshot", revision: "revision",
    manifest: { selected: [prior, next, unchanged].map(item => ({ hash: item.hash })) } } });
  await collectStore(f.ports, now);
  expect((await readdir(f.store)).sort()).toEqual([prior.hash, next.hash, unchanged.hash].sort());
  expect(await f.db.moduleVersion.count()).toBe(3);
  expect(await readStoredVersionMaterial(f.platform, prior.hash)).toHaveLength(4);
});

test("daily collection expires old version records and reclaims both checkout and unshared material", async () => {
  const f = await fixture();
  const unique = await f.version("unique"), shared = await f.version("shared"), kept = await f.version("keep", { age: 30 });
  const orphan = await f.material("orphan");
  await mkdir(join(f.store, ".restore-in-progress"));
  await writeFile(join(f.store, "ordinary-file"), "preserve");
  let dependencyPasses = 0;
  f.ports.packages = {
    install: async () => { throw new Error("Unexpected dependency install during collection"); },
    collectUnusedNpmDependencies: async () => {
      expect(await readdir(f.store)).not.toContain(unique.hash);
      return ++dependencyPasses === 1 ? 1 : 0;
    },
  };
  expect(await collectStore(f.ports, now)).toMatchObject({ versionsRemoved: 2, checkoutsRemoved: 3, indexesRemoved: 3, dependenciesRemoved: 1 });
  expect(await f.db.moduleVersion.findMany({ select: { hash: true } })).toEqual([{ hash: kept.hash }]);
  expect((await readdir(f.store)).sort()).toEqual([".restore-in-progress", kept.hash, "ordinary-file"].sort());
  expect(await readdir(join(f.platform, "materials/sha256"))).toEqual([kept.hash]);
  const objects = await readdir(join(f.platform, "artifacts/sha256"));
  expect(objects).not.toContain(digest("unique"));
  expect(objects).not.toContain(digest("orphan"));
  expect(objects).toContain(digest("shared artifact"));
  for (const hash of [unique.hash, shared.hash, orphan]) await expect(readStoredVersionMaterial(f.platform, hash)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readStoredVersionMaterial(f.platform, kept.hash)).map(file => file.path)).toContain("artifact");
  expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS - 1))).toBeUndefined();
  expect(dependencyPasses).toBe(1);
  expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS))).toMatchObject({ versionsRemoved: 1, checkoutsRemoved: 1 });
  expect(await readdir(join(f.platform, "artifacts/sha256"))).toEqual([]);
  expect(await collectStore(f.ports, new Date(now.getTime() + 2 * DAY_MS)))
    .toEqual({ versionsRemoved: 0, checkoutsRemoved: 0, indexesRemoved: 0, objectsRemoved: 0, dependenciesRemoved: 0 });
  expect(dependencyPasses).toBe(3);
  expect((await readdir(f.store)).sort()).toEqual([".restore-in-progress", "ordinary-file"]);
});

test("[KERNEL-217] stable generation survives but activation history alone does not retain material", async () => {
  const f = await fixture(), active = await f.version("active"), previous = await f.version("previous");
  const pending = await f.version("pending", { status: "pending_review" }), restore = await f.version("restore");
  const migration = await f.version("migration"), installation = await f.version("installation"), obsolete = await f.version("obsolete");
  const recovery = await f.version("recovery", { status: "rejected" }), peer = await f.version("restore-peer");
  const moduleId = f.module.id, workspaceId = f.workspace.id;
  await f.db.module.update({ where: { id: moduleId }, data: { activeHash: active.hash, status: "migrating" } });
  await f.db.generation.create({ data: { id: "restore", workspaceId, digest: "target", revision: "restore", createdAt: new Date(0),
    manifest: { selected: [{ hash: restore.hash }, { hash: peer.hash }] } } });
  await f.db.generation.create({ data: { id: "stable", workspaceId, digest: "snapshot", revision: "stable", createdAt: new Date(0),
    manifest: { selected: [{ hash: previous.hash }] } } });
  await f.db.workspace.update({ where: { id: workspaceId }, data: { stableGenerationId: "stable" } });
  const activation = { moduleId, candidateHash: active.hash, previousHash: obsolete.hash,
    activatedAt: now.toISOString(), status: "awaiting-verification", changes: [], checks: {}, observedCapabilities: [], dataHandling: "",
    nextAction: "", rollback: {}, createdAt: now, updatedAt: now };
  await f.db.moduleActivation.create({ data: { activationId: "latest", ...activation } });
  await f.db.moduleMigration.create({ data: { moduleId, hash: migration.hash, toSchema: 2, previousStatus: "active", createdAt: now } });
  await f.db.approval.create({ data: { workspaceId, moduleId, action: "activate_module", title: "Restore", detail: "", preview: "",
    payload: { kind: "activate_module", moduleId, hash: restore.hash, restore: { schema: 1, target: { generationId: "restore" } } }, status: "approved", resolvedAt: now } });
  await f.db.moduleInstallation.create({ data: { id: "install", workspaceId, moduleId, requestKey: "install", package: f.module.name, hash: installation.hash,
    status: "building", mode: "update" } });
  await f.db.moduleInstallation.create({ data: { id: "recover", workspaceId, requestKey: "recover", package: f.module.name,
    status: "pending", mode: "update", submission: { create: { id: "submission", hash: recovery.hash, phase: "proposing",
      existingVersionId: recovery.id, marker: "marker" } } } });
  const request = { package: f.module.name, requestKey: "marker-recovery", mode: "install" as const };
  const receiptId = installationId(workspaceId, request.requestKey);
  const marker = `Official installation ${receiptId}`;
  const marked = await f.version("marker-recovery", { status: "rejected", intent: { changes: [marker], preserves: [] } });
  await f.db.moduleInstallation.create({ data: { id: receiptId, workspaceId, ...request, status: "pending", submission: { create: {
    id: `${receiptId}:submission`, hash: marked.hash, phase: "proposing", existingVersionId: null, marker,
  } } } });
  expect(await collectStore(f.ports, now)).toEqual({ versionsRemoved: 1, checkoutsRemoved: 1, indexesRemoved: 1, objectsRemoved: 1 });
  const pendingRecovery = [pending, restore, peer, migration, installation, recovery, marked];
  const hashes = [active, previous, ...pendingRecovery].map(version => version.hash).sort();
  expect((await readdir(f.store)).sort()).toEqual(hashes);
  for (const hash of hashes) expect(await readStoredVersionMaterial(f.platform, hash)).toHaveLength(4);
  expect(await f.db.moduleVersion.findUnique({ where: { id: obsolete.id } })).toBeNull();
  expect(await installExternal(f.ports, workspaceId, request)).toMatchObject({
    package: request.package, requestKey: request.requestKey, status: "failed", moduleId, hash: marked.hash,
    error: { reason: "installation_rejected" },
  });

  const settledAt = new Date(now.getTime() + 1);
  await f.db.$transaction([
    f.db.moduleVersion.update({ where: { id: pending.id }, data: { status: "rejected" } }),
    f.db.module.update({ where: { id: moduleId }, data: { status: "active" } }),
    f.db.moduleInstallation.updateMany({ where: { id: { in: ["install", "recover"] } }, data: { status: "failed" } }),
    f.db.moduleActivation.create({ data: { ...activation, activationId: "successor", createdAt: settledAt, updatedAt: settledAt } }),
  ]);
  expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS))).toEqual({ versionsRemoved: 7, checkoutsRemoved: 7, indexesRemoved: 7, objectsRemoved: 7 });
  expect((await readdir(f.store)).sort()).toEqual([active.hash, previous.hash].sort());
  for (const version of pendingRecovery) await expect(readStoredVersionMaterial(f.platform, version.hash)).rejects.toMatchObject({ code: "ENOENT" });
});

test("GC retains a superseded checkout through event drain and shutdown until exit is confirmed", async () => {
  const f = await fixture();
  const sandbox = createScriptSandbox({ dataDir: f.ports.dataDir });
  const closeWaitingForExit = Promise.withResolvers<ReturnType<typeof sandbox.startModule>>();
  const allowExitEvidence = Promise.withResolvers<void>();
  f.ports.sandbox = { ...sandbox.health, startModule(input) {
    const process = sandbox.startModule(input);
    const exited = process.exited.then(async exit => { await allowExitEvidence.promise; return exit; });
    let waitingForCloseExitRead = false;
    return {
      ...process,
      kill() {
        process.kill();
        waitingForCloseExitRead = true;
      },
      get exited() {
        // Startup also reads exited. After a successful delivery, close reads it after closing the channel.
        if (waitingForCloseExitRead) {
          waitingForCloseExitRead = false;
          closeWaitingForExit.resolve(process);
        }
        return exited;
      },
    };
  } };
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: f.module.name, entry: "index.ts", effects: [], tests: [], tools: [{
    name: "read", description: "Read a fixture artifact", visibility: ["owner"], parameters: { type: "object", properties: {} },
    output: { type: "string" },
  }] });
  const version = await f.version("unique", { manifest, source: `
    import { on } from "chrona";
    const data = process.env.CHRONA_DATA;
    on("tool", async () => {
      await Bun.write(data + "/reading", "started");
      while (!await Bun.file(data + "/release").exists()) await Bun.sleep(10);
      return { result: await Bun.file(new URL("./artifact", import.meta.url)).text() };
    });
  ` });
  const next = await f.version("next", { manifest });
  const { selectTestVersion } = await import("./__testing__/module-release-test-fixture");
  await selectTestVersion(f.ports, f.module.id, version.hash);
  const supervisor = moduleSupervisor(f.ports), timestamp = now.toISOString();
  const data = join(f.platform, "data", f.module.id), ready = Bun.file(join(data, "reading"));
  const delivery = supervisor.deliver(f.module.id, version.hash, {
    trigger: { kind: "tool", id: "read", firedAt: timestamp, args: {} }, now: timestamp, params: {},
  });
  let stopped: Promise<void> | undefined;
  try {
    const entered = (async () => {
      for (let attempt = 0; attempt < 500; attempt++) {
        if (await ready.exists()) return;
        await Bun.sleep(10);
      }
      throw new Error("Module did not reach the artifact read barrier");
    })();
    await Promise.race([entered, delivery.then(() => { throw new Error("Module replied before GC"); })]);
    // Advance past both retention and the immediate predecessor while the old event is in flight.
    const { buildGeneration } = await import("./modules/generation-store");
    const { activateGeneration } = await import("./modules/module-generation");
    const context = moduleContext(f.ports, f.workspace.id);
    for (const retainGenerations of [2, 1]) {
      const target = await buildGeneration(context, { sources: {
        "chrona.config.ts": `export const systemConfig = {modules:{example:{}},retainGenerations:${retainGenerations}};`,
      } }, { example: next.hash });
      await activateGeneration(context, target.id);
    }
    stopped = supervisor.settleModule(f.module.id);
    expect(await collectStore(f.ports, now)).toEqual({ versionsRemoved: 0, checkoutsRemoved: 0, indexesRemoved: 0, objectsRemoved: 0 });
    expect(await Bun.file(join(f.store, version.hash, "artifact")).text()).toBe("unique");
    expect(await readStoredVersionMaterial(f.platform, version.hash)).toHaveLength(4);

    await Bun.write(join(data, "release"), "go");
    expect(await delivery).toMatchObject({ result: { result: "unique" } });
    const process = await Promise.race([closeWaitingForExit.promise, stopped.then(() => { throw new Error("Shutdown settled before exit evidence"); })]);
    await process.exited;
    expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS)))
      .toEqual({ versionsRemoved: 0, checkoutsRemoved: 0, indexesRemoved: 0, objectsRemoved: 0 });
    expect(await Bun.file(join(f.store, version.hash, "artifact")).text()).toBe("unique");
    expect(await readStoredVersionMaterial(f.platform, version.hash)).toHaveLength(4);
  } finally {
    allowExitEvidence.resolve();
    await mkdir(data, { recursive: true });
    await Bun.write(join(data, "release"), "go");
    await Promise.allSettled([delivery, stopped]);
  }
  await stopped;
  expect(await collectStore(f.ports, new Date(now.getTime() + 2 * DAY_MS)))
    .toEqual({ versionsRemoved: 1, checkoutsRemoved: 1, indexesRemoved: 1, objectsRemoved: 3 });
  await expect(readStoredVersionMaterial(f.platform, version.hash)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(f.store)).toEqual([next.hash]);
});

test("backup cannot overlap runtime GC and completed archives restore the matching material generation", async () => {
  const f = await fixture(new Date()), dataDir = f.ports.dataDir;
  const original = await f.version("unique");
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: original.hash } });
  const before = join(dataDir, "before.db"), after = join(dataDir, "after.db");
  expect(backupSqliteDatabase(f.databaseUrl, before, dataDir).omitted).toEqual([]);
  const archive = await Bun.file(`${before}.tar`).bytes();
  const current = await f.version("current");
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: current.hash } });

  await f.db.$disconnect();

  const swept = Promise.withResolvers<unknown>();
  const child = Bun.spawn([process.execPath, "-e", `
    import { prepareChronaRuntime } from "./apps/cli/src/runtime";
    const runtime = await prepareChronaRuntime({ databaseUrl: process.env.DATABASE_URL });
    try {
      const finish = new Promise(resolve => process.once("message", resolve));
      const packages = runtime.steward.ports.packages;
      runtime.steward.ports.packages = { ...packages, async collectUnusedNpmDependencies(restoring, now) {
        process.send("swept");
        await finish;
        return packages.collectUnusedNpmDependencies(restoring, now);
      } };
      await runtime.steward.tickOnce();
      await runtime.steward.service.tick.settled();
    } finally { await runtime.stop(); process.disconnect(); }
  `], {
    env: { PATH: process.env.PATH, NODE_ENV: "test", DATABASE_URL: f.databaseUrl, CHRONA_DATA_DIR: dataDir,
      CHRONA_CONFIG_DIR: join(dataDir, "config") },
    ipc: message => swept.resolve(message), stdout: "ignore", stderr: "pipe", timeout: 10_000,
  });
  const stderr = new Response(child.stderr).text();
  try {
    expect(await Promise.race([swept.promise, child.exited.then(async code => {
      throw new Error(`Runtime exited before GC reached the dependency sweep (${code}): ${await stderr}`);
    })])).toBe("swept");
    expect(await readdir(f.store)).toEqual([current.hash]);
    expect(() => backupSqliteDatabase(f.databaseUrl, after, dataDir)).toThrow("already in use by another running process");
    expect(await Bun.file(after).exists()).toBe(false);
    expect(await Bun.file(`${after}.tar`).exists()).toBe(false);
  } finally {
    if (child.exitCode === null) child.send("finish");
    await child.exited;
  }
  expect(await child.exited, await stderr).toBe(0);
  expect(await Bun.file(`${before}.tar`).bytes()).toEqual(archive);
  expect(backupSqliteDatabase(f.databaseUrl, after, dataDir).omitted).toEqual([]);

  for (const [backup, expected, absent, artifact] of [
    [before, original.hash, current.hash, "unique"], [after, current.hash, original.hash, "shared artifact"],
  ] as const) {
    const restored = await mkdtemp(join(dataDir, "restored-"));
    const url = `file:${join(restored, "restored.db")}`;
    restoreSqliteDatabase(url, backup, { dataDir: restored });
    const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url }) });
    try {
      expect(await db.module.findUniqueOrThrow({ where: { id: f.module.id } })).toMatchObject({ activeHash: expected });
    } finally { await db.$disconnect(); }
    const platform = join(restored, "platform");
    const material = await readStoredVersionMaterial(platform, expected);
    expect(material.find(file => file.path === "artifact")?.bytes).toEqual(Buffer.from(artifact));
    expect(await Bun.file(join(platform, "store", expected, "artifact")).text()).toBe(artifact);
    await expect(readStoredVersionMaterial(platform, absent)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

test("dependency GC retains links from a restoration until its checkout is published", async () => {
  const f = await fixture();
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: f.module.name, entry: "index.ts", effects: [], tests: [], keepAlive: true });
  const version = await f.version("restore-with-dependency", { manifest, age: 0, extraSource: [
    { path: "package.json", bytes: Buffer.from('{"dependencies":{"fixture":"1.0.0"}}') },
  ] });
  const checkout = join(f.store, version.hash);
  await rm(checkout, { recursive: true });

  const cache = join(f.ports.dataDir, "module-dependencies"), links = join(cache, "links");
  const shared = join(links, "fixture@1.0.0"), pkg = join(shared, "node_modules", "fixture");
  const dependency = "node_modules/fixture/package.json", metadata = '{"name":"fixture","version":"1.0.0"}';
  await mkdir(pkg, { recursive: true });
  await mkdir(join(links, "obsolete"));
  await writeFile(join(pkg, "package.json"), metadata);

  let staging: string | undefined;
  const verified = Promise.withResolvers<string>(), publish = Promise.withResolvers<void>();
  f.ports.packages = {
    installedNpmDependencies,
    collectUnusedNpmDependencies: (restoring, at) => collectSharedNpmDependencies(f.ports.dataDir, cache, restoring, at),
    async install({ dir }) {
      // Reproduce Bun's shared-store layout without a registry or a preseeded package cache.
      const isolated = join(dir, "node_modules", ".bun");
      await mkdir(isolated, { recursive: true });
      await symlink(shared, join(isolated, "fixture@1.0.0"), "junction");
      await symlink(pkg, join(dir, "node_modules", "fixture"), "junction");
      staging = dir;
      return { errors: [], installed: { npm: true, python: false, packages: {} } };
    },
  };
  const snapshot = moduleArtifacts.snapshotModuleMaterial;
  const barrier = spyOn(moduleArtifacts, "snapshotModuleMaterial").mockImplementation(async (root, path, options) => {
    const files = await snapshot(root, path, options);
    const checkoutPath = join(root, path);
    if (checkoutPath === staging) {
      verified.resolve(checkoutPath);
      await publish.promise;
    }
    return files;
  });
  const restoration = ensureVersionMaterial(moduleContext(f.ports, f.workspace.id), version);
  try {
    const unpublished = await Promise.race([verified.promise, restoration.then(() => { throw new Error("Checkout published before GC"); })]);
    expect(await Bun.file(join(checkout, "module.json")).exists()).toBe(false);
    expect(await collectStore(f.ports, now)).toMatchObject({ dependenciesRemoved: 1 });
    expect(await Bun.file(join(unpublished, dependency)).text()).toBe(metadata);
  } finally {
    publish.resolve();
    try { await restoration; }
    finally { barrier.mockRestore(); }
  }
  expect(await readdir(links)).toEqual(["fixture@1.0.0"]);
  expect(await readdir(f.store)).toEqual([version.hash]);
  expect(await Bun.file(join(checkout, dependency)).text()).toBe(metadata);
});

test("a new publication wins against the collector and pins a shared version hash", async () => {
  const f = await fixture(), expired = await f.version("same");
  const other = await f.db.module.create({ data: { workspaceId: f.workspace.id, name: "other" } });
  const publicationStarted = Promise.withResolvers<void>(), publicationMayFinish = Promise.withResolvers<void>();
  const publication = withMaterialPublication(f.platform, async () => {
    const hash = await f.material("same");
    publicationStarted.resolve();
    await publicationMayFinish.promise;
    return f.db.moduleVersion.create({ data: { moduleId: other.id, hash, manifest: {}, source: "user", intent: {}, report: {},
      status: "building", createdAt: now } });
  });
  await Promise.race([publicationStarted.promise, publication]);
  const collection = collectStore(f.ports, now);
  publicationMayFinish.resolve();
  await publication;
  expect(await collection).toMatchObject({ versionsRemoved: 1, checkoutsRemoved: 0, indexesRemoved: 0, objectsRemoved: 0 });
  expect(await f.db.moduleVersion.findUnique({ where: { id: expired.id } })).toBeNull();
  expect(await readStoredVersionMaterial(f.platform, expired.hash)).toHaveLength(4);
});

test.each(["missing", "changed"])("a %s retained index leaves shared objects for a later pass", async damage => {
  const f = await fixture(), retained = await f.version("retained", { age: 0 });
  await f.material("unique");
  const index = join(f.platform, "materials/sha256", retained.hash, "bytes");
  const text = await Bun.file(index).text();
  await rm(index);
  if (damage === "changed") await writeFile(index, text.replace(digest("retained"), digest("unique")));
  await expect(collectStore(f.ports, now)).rejects.toThrow("Cannot verify retained material");
  const objects = await readdir(join(f.platform, "artifacts/sha256"));
  expect(objects).toContain(digest("unique"));
  expect(objects).toContain(digest("retained"));
  expect(await readdir(f.store)).toEqual([retained.hash]);

  await rm(index, { force: true });
  await writeFile(index, text);
  expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS)))
    .toEqual({ versionsRemoved: 0, checkoutsRemoved: 0, indexesRemoved: 0, objectsRemoved: 2 });
  expect(await readStoredVersionMaterial(f.platform, retained.hash)).toHaveLength(4);
  expect(await readdir(join(f.platform, "artifacts/sha256"))).not.toContain(digest("unique"));
});

test("protected rows do not consume the daily deletion batch", async () => {
  const f = await fixture(), createdAt = new Date(now.getTime() - 60 * DAY_MS);
  const row = { moduleId: f.module.id, manifest: {}, intent: {}, source: "user", report: {}, status: "approved", createdAt };
  await f.db.moduleVersion.create({ data: { ...row, hash: "active", createdAt: new Date(0) } });
  await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: "active" } });
  await f.db.moduleVersion.createMany({ data: Array.from({ length: 201 }, (_, index) => ({ ...row, hash: `old-${index}` })) });
  expect(await collectStore(f.ports, now)).toMatchObject({ versionsRemoved: 200 });
  expect(await collectStore(f.ports, new Date(now.getTime() + DAY_MS))).toMatchObject({ versionsRemoved: 1 });
  expect(await f.db.moduleVersion.findMany({ select: { hash: true } })).toEqual([{ hash: "active" }]);
});
