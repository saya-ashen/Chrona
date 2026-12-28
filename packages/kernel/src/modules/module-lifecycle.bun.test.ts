import { afterEach, expect, test } from "bun:test";
import { cp, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { callSync, type Caller } from "./module-calls";
import { registerSystemModules } from "../system/system-modules";
import { moduleSupervisor } from "./module-supervisor";
import { requestRemove } from "./module-remove";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import { installTestModuleVersion, seedTestModuleRelease, selectTestVersion } from "../__testing__/module-release-test-fixture";
import { moduleContext } from "./module-context";
import { propose } from "./module-proposal";
import type { StewardPorts } from "../ports";
import "./module-effects";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  registerSystemModules();
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-lifecycle-"));
  const workspace = await db.workspace.create({ data: { name: "lifecycle", settings: { notifications: { timezone: "UTC", dailyCap: 5, quietHours: { start: "23:00", end: "08:00" }, digestAt: "09:00" } } } });
  const peer = testModuleProcess(async () => ({ result: {} }));
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-05T12:00:00Z"), sandbox: { available: true, startModule: peer.startModule } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  async function app(name: string, uses: string[] = [], offlineRelease = false) {
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses, admin: uses.includes("*") });
    let module;
    if (offlineRelease) {
      const resources = join(dataDir, "external"), code = join(resources, name);
      await mkdir(code, { recursive: true });
      await writeFile(join(code, "module.json"), JSON.stringify(manifest));
      await writeFile(join(code, "index.ts"), "// Synthetic peer transport; never executed\n");
      await writeFile(join(code, "test.ts"), "// Synthetic release fixture\n");
      const material = await seedTestModuleRelease(resources, name);
      const candidate = await propose(moduleContext(ports, workspace.id), { root: resources, dir: name, expectedHash: material.hash, intent: { changes: ["Offline release fixture"] } }, "user");
      const moduleId = candidate.moduleId!, activeHash = candidate.hash;
      await db.moduleVersion.update({ where: { moduleId_hash: { moduleId, hash: activeHash } }, data: { status: "approved" } });
      await cp(code, join(dataDir, "platform/store", activeHash), { recursive: true });
      await selectTestVersion(ports, moduleId, activeHash);
      module = await db.module.findUniqueOrThrow({ where: { id: moduleId } });
    } else {
      module = await db.module.create({ data: { workspaceId: workspace.id, name } });
      module.activeHash = await installTestModuleVersion(ports, module, manifest);
    }
    const caller: Caller = { kind: "module", module: name, moduleId: module.id, hash: module.activeHash! };
    return { ...module, caller };
  }
  const entry = await app("web", ["*"]), target = await app("gmail");
  const call = async (name: string, args: Record<string, unknown>, caller: Caller = entry.caller) => (await callSync(ports, { workspaceId: workspace.id, caller, chain: [], path: [] }, name, args, { key: crypto.randomUUID() })).output;
  return { db, dataDir, ports, workspace, entry, target, app, call, processes: peer.processes };
}

test("application lifecycle writes and operation queries are not routed", async () => {
  const f = await fixture();
  for (const name of ["enable", "disable", "remove", "submit", "switch", "operation"]) {
    await expect(f.call("modules." + name, { moduleId: f.target.id })).rejects.toMatchObject({ code: "not_found" });
  }
  expect(await f.db.approval.count()).toBe(0);
});

test("ordinary modules and Provider cannot acquire owner lifecycle access", async () => {
  const f = await fixture(), ordinary = await f.app("ordinary", ["config.apply"]);
  const revision = "0".repeat(64);
  const input = { revision, baseline: revision, planId: revision, intent: { op: "disable", name: "gmail" } };
  await expect(f.call("config.apply", input, ordinary.caller)).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.call("config.apply", input, { kind: "system" as const, module: "agent" })).rejects.toMatchObject({ code: "forbidden" });
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.target.id } })).toMatchObject({ status: "active" });
});

test("web removal approval backs up data, removes the app and schedules, and cleans its registered page", async () => {
  const f = await fixture(), data = join(f.dataDir, "platform", "data", f.target.id);
  await mkdir(data, { recursive: true }); await writeFile(join(data, "mail.json"), "[1]");
  const timer = await f.db.timer.create({ data: { workspaceId: f.workspace.id, moduleId: f.target.id, timerId: "retained mail timer", rule: { kind: "every", minutes: 60 }, status: "active", nextAt: f.ports.now() } });
  const result = await requestRemove(moduleContext(f.ports, f.workspace.id), f.target.id, "用户在网页申请删除应用");
  expect(result.status).toBe("pending_approval");
  expect(await f.db.module.findUnique({ where: { id: f.target.id } })).not.toBeNull();
  expect(await f.db.timer.findUniqueOrThrow({ where: { id: timer.id } })).toMatchObject({ status: "active" });
  expect(await readFile(join(data, "mail.json"), "utf8")).toBe("[1]");
  expect(await f.db.approval.findUniqueOrThrow({ where: { id: result.approvalId } })).toMatchObject({ action: "delete_data", status: "open" });
  await f.call("approvals.resolve", { approval: result.approvalId, decision: "approve" });
  expect(await f.db.module.findUnique({ where: { id: f.target.id } })).toBeNull();
  expect(await f.db.timer.findUnique({ where: { id: timer.id } })).toBeNull();
  expect(await stat(data).catch(() => null)).toBeNull();
  const apps = (await f.call("modules.list", {}) as { items: { name: string; status: string }[] }).items;
  expect(apps.some(app => app.name === "gmail")).toBe(false);
  const audit = await f.db.audit.findFirstOrThrow({ where: { kind: "module_removed", subjectId: f.target.id } });
  expect(await readFile(join((audit.details as { backup: string }).backup, "data", "mail.json"), "utf8")).toBe("[1]");
  const pi = await f.app("pi", [], true);
  const removePi = await requestRemove(moduleContext(f.ports, f.workspace.id), pi.id, "remove ordinary Provider application");
  expect(removePi.status).toBe("pending_approval");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: pi.id } })).toMatchObject({ activeHash: pi.activeHash });
  expect(await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: pi.id, hash: pi.activeHash! } } })).toMatchObject({ source: "user", status: "approved", report: { tests: [] } });
  await f.call("approvals.resolve", { approval: removePi.approvalId, decision: "approve" });
  expect(await f.db.module.findUnique({ where: { id: pi.id } })).toBeNull();
  expect(await f.db.moduleVersion.count({ where: { moduleId: pi.id } })).toBe(0);
  expect(await f.db.audit.findFirstOrThrow({ where: { kind: "module_removed", subjectId: pi.id } })).toMatchObject({ details: { hash: pi.activeHash } });
  const owner: Caller = { kind: "owner", via: "test" };
  const removeWeb = await requestRemove(moduleContext(f.ports, f.workspace.id), f.entry.id, "remove ordinary application");
  expect(removeWeb.status).toBe("pending_approval");
  expect(await f.db.module.findUniqueOrThrow({ where: { id: f.entry.id } })).toMatchObject({ activeHash: f.entry.activeHash });
  await f.call("approvals.resolve", { approval: removeWeb.approvalId, decision: "approve" }, owner);
  expect(await f.db.module.findUnique({ where: { id: f.entry.id } })).toBeNull();
});
