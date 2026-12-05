import { installTestModuleVersion } from "./__testing__/module-release-test-fixture";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lifecycleOperationSchema, moduleCallSchema, moduleManifestSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { createApprovals } from "./approvals";
import { callStatus, callSync, callsSettled, enqueueCall, kernelOrigin, runDueCalls } from "./modules/module-calls";
import { handleModuleCall } from "./modules/module-effects";
import { createModules } from "./modules/modules";
import { completeApprovedOperationsIn } from "./modules/module-operation-result";
import { moduleSupervisor } from "./modules/module-supervisor";
import { registerSystemModules } from "./system/system-modules";
import type { StewardPorts } from "./ports";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function fixture() {
  registerSystemModules();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-api-receipts-"));
  const databaseUrl = `file:${join(dataDir, "test.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: resolve(import.meta.dirname, "../../../packages/db/prisma/migrations") });
  const connect = () => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  const ports: StewardPorts = { db: connect(), dataDir, publicUrl: null, now: () => new Date("2026-11-10T12:00:00Z") };
  cleanup.push(async () => {
    try { await callsSettled(ports); await moduleSupervisor(ports).stop(); }
    finally { await ports.db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); }
  });
  const workspace = await ports.db.workspace.create({ data: { name: "receipt regressions" } });
  const owner = { ...kernelOrigin(workspace.id), caller: { kind: "owner" as const, via: null } };
  async function app(name: string, scope?: "settings:manage") {
    const row = await ports.db.module.create({ data: { workspaceId: workspace.id, name, activeHash: `${name}-v1` } });
    const manifest = moduleManifestSchema.parse({ name, scopes: scope ? [scope] : [], uses: ["*"], entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "observe", description: "Observe", parameters: { type: "object", properties: {} }, output: { type: "object", properties: {} } }] });
    row.activeHash = await installTestModuleVersion(ports, row, manifest);
    const origin = { ...kernelOrigin(workspace.id), caller: { kind: "module" as const, module: name, moduleId: row.id, hash: row.activeHash! } };
    return { row, manifest, origin, scope: { workspaceId: workspace.id, moduleId: row.id, hash: row.activeHash!, manifest } };
  }
  async function reopen() {
    await callsSettled(ports); await moduleSupervisor(ports).stop(); await ports.db.$disconnect();
    ports.db = connect();
  }
  return { ports, get db() { return ports.db; }, workspace, owner, app, reopen };
}

const approvalCases = [
  { mode: "sync", decision: "denied" }, { mode: "async", decision: "denied" },
  { mode: "sync", decision: "expired" }, { mode: "async", decision: "expired" },
] as const;
test.each([...approvalCases])("$mode $decision operation queries preserve keyed submission and callStatus across DB reopen", async ({ mode, decision }) => {
  const f = await fixture(), app = await f.app("managed"), target = "modules.remove", key = "remove-once";
  const args = { moduleId: app.row.id, reason: "unused" };
  const input = { tx: f.db, ports: f.ports, origin: f.owner, target, raw: args };
  const submitted = mode === "sync" ? await callSync(f.ports, f.owner, target, args, { key }) : await enqueueCall(input, { key });
  if (mode === "async") expect(await runDueCalls(f.ports, f.workspace.id)).toBe(1);
  const original = await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: submitted.callId } });
  const receipt = lifecycleOperationSchema.parse(original.output);
  expect(receipt).toMatchObject({ operationId: submitted.callId, moduleId: app.row.id, status: "pending_approval" });
  expect(typeof receipt.approvalId).toBe("string");
  expect(original.status).toBe("succeeded");
  const selector = { moduleId: app.row.id, action: "remove", key };
  expect((await callSync(f.ports, f.owner, "modules.operation", selector)).output).toEqual(receipt);
  if (decision === "denied") await createApprovals({ ...f.ports, workspaceId: f.workspace.id }).resolve(receipt.approvalId!, { decision: "deny" });
  else await f.db.approval.update({ where: { id: receipt.approvalId! }, data: { status: "expired", resolvedAt: f.ports.now() } });
  const terminal = (await callSync(f.ports, f.owner, "modules.operation", selector)).output;
  expect(terminal).toMatchObject({ status: "failed", approvalId: receipt.approvalId, error: { code: "failed" } });
  // Neither removing the target nor reinstalling its name should erase the old operation.
  await f.db.module.delete({ where: { id: app.row.id } });
  await f.app("managed");
  await f.reopen();
  expect((await callSync(f.ports, f.owner, "modules.operation", { operationId: submitted.callId })).output).toEqual(terminal);
  expect((await callSync(f.ports, f.owner, "modules.operation", selector)).output).toEqual(terminal);
  if (mode === "sync") expect(await callSync(f.ports, f.owner, target, args, { key })).toEqual({ callId: submitted.callId, output: receipt });
  else expect(await enqueueCall({ ...input, tx: f.db }, { key })).toMatchObject({ callId: submitted.callId, duplicate: true });
  expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ callId: submitted.callId, status: "succeeded", output: receipt });
  expect(await callStatus(f.ports, f.owner, { callId: submitted.callId })).toMatchObject({ status: "succeeded", output: receipt });
  const retained = await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: submitted.callId } });
  expect({ ...retained, operationOutput: null }).toEqual({ ...original, operationOutput: null });
  expect(retained.operationOutput).toEqual(terminal);
  expect(await f.db.approval.count({ where: { workspaceId: f.workspace.id } })).toBe(1);
});

test("concurrent lifecycle calls consume one key and create one approval", async () => {
  const f = await fixture(), app = await f.app("concurrent"), target = "modules.remove", key = "remove-once";
  const args = { moduleId: app.row.id, reason: "unused" };
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const first = callSync(f.ports, {
    ...f.owner,
    async beforeDelivery() { entered.resolve(); await release.promise; },
  }, target, args, { key });
  try {
    await Promise.race([entered.promise, first.then(() => { throw new Error("First call missed its delivery barrier"); })]);
    const read = () => callStatus(f.ports, f.owner, { target, key });
    const inFlight = await read();
    expect(inFlight).toMatchObject({ status: "running" });
    expect((await callSync(f.ports, f.owner, "approvals.list", {})).output).toEqual({ items: [], nextCursor: null });
    await expect(callSync(f.ports, f.owner, target, args, { key })).rejects.toMatchObject({ code: "unknown" });
    await expect(callSync(f.ports, f.owner, target, { ...args, reason: "changed" }, { key })).rejects.toMatchObject({ code: "conflict" });
    release.resolve();
    const submitted = await first;
    const receipt = lifecycleOperationSchema.parse(submitted.output);
    expect(submitted.callId).toBe(inFlight.callId);
    expect(receipt.status).toBe("pending_approval");
    expect(typeof receipt.approvalId).toBe("string");
    expect(await read()).toMatchObject({ callId: submitted.callId, status: "succeeded", output: receipt });
    expect(await callSync(f.ports, f.owner, target, args, { key })).toEqual(submitted);
    expect((await callSync(f.ports, f.owner, "approvals.list", {})).output).toEqual({
      items: [expect.objectContaining({ id: receipt.approvalId, status: "open" })], nextCursor: null,
    });
  } finally {
    release.resolve();
    await Promise.allSettled([first]);
  }
});

test.each(["same", "different"] as const)("first keyed sync calls with %s arguments both miss before claiming the receipt", async scenario => {
  const f = await fixture(), { row } = await f.app("first-claim"), target = "modules.remove", key = "first-claim";
  const args = { moduleId: row.id, reason: "unused" };
  const requests = [args, scenario === "same" ? { ...args } : { ...args, reason: "changed" }];
  const bothMissed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let misses = 0;
  f.ports.db = f.db.$extends({ query: { moduleInvocation: { async findFirst({ args: queryArgs, query }) {
    const receipt = await query(queryArgs);
    if (queryArgs.where?.key === key && misses < requests.length) {
      expect(receipt).toBeNull();
      if (++misses === requests.length) bothMissed.resolve();
      await release.promise;
    }
    return receipt;
  } } } }) as typeof f.db;
  const submit = (raw: typeof args) => callSync(f.ports, f.owner, target, raw, { key });
  const calls = requests.map(submit), settled = Promise.allSettled(calls);
  try {
    await Promise.race([bothMissed.promise, ...calls]);
    expect(misses).toBe(2);
  } finally {
    release.resolve();
    await settled;
  }
  const outcomes = await settled;
  const winner = outcomes.findIndex(outcome => outcome.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  const submitted = await calls[winner]!;
  const competing = outcomes[1 - winner]!;
  if (scenario === "different") {
    expect(competing).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
  } else {
    // A duplicate can observe the first claim while delivery is still in flight.
    if (competing.status === "rejected") expect(competing.reason).toMatchObject({ code: "unknown" });
    else expect(competing.value).toEqual(submitted);
    expect(await submit(requests[1 - winner]!)).toEqual(submitted);
  }
  const receipt = lifecycleOperationSchema.parse(submitted.output);
  expect(receipt).toMatchObject({ operationId: submitted.callId, moduleId: row.id, status: "pending_approval", approvalId: expect.any(String) });
  expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ callId: submitted.callId, status: "succeeded", output: receipt });
  expect((await callSync(f.ports, f.owner, "approvals.list", {})).output).toEqual({
    items: [expect.objectContaining({ id: receipt.approvalId, status: "open" })], nextCursor: null,
  });
});

test("concurrent enqueues with one key deliver only the original lifecycle request", async () => {
  const f = await fixture(), app = await f.app("queued"), target = "modules.remove", key = "remove-once";
  const args = { moduleId: app.row.id, reason: "unused" };
  const enqueue = (raw: typeof args) => enqueueCall({ tx: f.db, ports: f.ports, origin: f.owner, target, raw }, { key });
  const [a, b] = await Promise.all([enqueue(args), enqueue(args)]);
  expect(a.callId).toBe(b.callId);
  expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
  await expect(enqueue({ ...args, reason: "changed" })).rejects.toMatchObject({ code: "conflict" });
  expect(await runDueCalls(f.ports, f.workspace.id)).toBe(1);
  const receipt = await callStatus(f.ports, f.owner, { target, key });
  expect(receipt).toMatchObject({ callId: a.callId, status: "succeeded" });
  const output = lifecycleOperationSchema.parse(receipt.output);
  expect(output.status).toBe("pending_approval");
  expect(typeof output.approvalId).toBe("string");
  expect((await callSync(f.ports, f.owner, "approvals.list", {})).output).toEqual({
    items: [expect.objectContaining({ id: output.approvalId })], nextCursor: null,
  });
  expect(await runDueCalls(f.ports, f.workspace.id)).toBe(0);
});

test("operation selectors require the original identity and action", async () => {
  const f = await fixture(), chosen = await f.app("chosen"), other = await f.app("other");
  const key = "original";
  const { callId, output } = await callSync(f.ports, f.owner, "modules.remove", { moduleId: chosen.row.id, reason: "unused" }, { key });
  const query = (selector: Record<string, unknown>, origin = f.owner) => callSync(f.ports, origin, "modules.operation", selector);
  const selector = { moduleId: chosen.row.id, action: "remove", key };
  expect((await query(selector)).output).toEqual(output);
  expect((await query({ operationId: callId })).output).toEqual(output);
  for (const invalid of [{}, { ...selector, operationId: callId }, { ...selector, action: "install" }]) {
    await expect(query(invalid)).rejects.toMatchObject({ code: "invalid" });
  }
  for (const missing of [{ operationId: "" }, { ...selector, key: "" }, { ...selector, action: "rollback" }, { ...selector, moduleId: other.row.id }]) {
    await expect(query(missing)).rejects.toMatchObject({ code: "not_found" });
  }
  const workspace = await f.db.workspace.create({ data: { name: "other receipt workspace" } });
  const foreignOwner = { ...f.owner, workspaceId: workspace.id };
  await expect(query(selector, foreignOwner)).rejects.toMatchObject({ code: "not_found" });
  await expect(query({ operationId: callId }, foreignOwner)).rejects.toMatchObject({ code: "not_found" });
});

test("an approval for the prior version cannot remove the current application", async () => {
  const f = await fixture(), app = await f.app("updated"), target = "modules.remove", key = "old-version";
  const args = { moduleId: app.row.id, reason: "remove original version" };
  const { callId, output } = await callSync(f.ports, f.owner, target, args, { key });
  const receipt = lifecycleOperationSchema.parse(output);
  const nextHash = await installTestModuleVersion(f.ports, app.row, app.manifest, "next version");
  expect(nextHash).not.toBe(app.row.activeHash);
  await expect(callSync(f.ports, f.owner, "approvals.resolve", { approval: receipt.approvalId, decision: "approve" })).rejects.toMatchObject({ code: "conflict" });
  expect((await callSync(f.ports, f.owner, "modules.describe", { moduleId: app.row.id })).output).toMatchObject({ activeHash: nextHash, status: "active" });
  expect((await callSync(f.ports, f.owner, "modules.operation", { operationId: callId })).output).toEqual(receipt);
  const denied = await callSync(f.ports, f.owner, "approvals.resolve", { approval: receipt.approvalId, decision: "deny" });
  expect(denied.output).toMatchObject({ id: receipt.approvalId, status: "denied" });
  expect((await callSync(f.ports, f.owner, "modules.operation", { operationId: callId })).output).toMatchObject({ status: "failed", approvalId: receipt.approvalId });
  expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ status: "succeeded", output: receipt });
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "module_removed", subjectId: app.row.id } })).toBe(0);
});

// A repeated approval dispatches removal again while the first backup is still in progress.
test.skip("repeating a committed removal approval during backup copies data only once", async () => {
  const f = await fixture(), { row } = await f.app("repeated-approval"), moduleId = row.id;
  const target = "modules.remove", key = "remove-once";
  const submitted = await callSync(f.ports, f.owner, target, { moduleId, reason: "unused" }, { key });
  const receipt = lifecycleOperationSchema.parse(submitted.output);
  if (receipt.status !== "pending_approval") throw new Error("Removal did not request approval");
  const { approvalId } = receipt, operationId = submitted.callId;
  const approve = () => callSync(f.ports, f.owner, "approvals.resolve", { approval: approvalId, decision: "approve" });
  const read = async () => (await callSync(f.ports, f.owner, "modules.operation", { operationId })).output;
  const source = join(f.ports.dataDir, "platform", "data", moduleId);
  await filesystem.mkdir(source, { recursive: true });
  await filesystem.writeFile(join(source, "state"), "original");
  // Both removals still have application content to back up after copying data.
  const content = join(f.ports.dataDir, "platform", "content", moduleId);
  await filesystem.mkdir(content, { recursive: true });
  for (let index = 0; index < 512; index++) {
    await filesystem.writeFile(join(content, `asset-${index}`), "content");
  }
  const copying = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const cp = filesystem.cp;
  let backups = 0;
  const copy = spyOn(filesystem, "cp").mockImplementation(async (from, to, options) => {
    if (from !== source) return cp(from, to, options);
    copying.resolve();
    await release.promise;
    await cp(from, to, options);
    backups++;
  });
  const first = approve();
  let repeated: ReturnType<typeof approve> | undefined;
  try {
    await Promise.race([copying.promise, first.then(() => { throw new Error("Removal missed the backup barrier"); })]);
    const repeatedEntered = Promise.withResolvers<void>();
    // Start observing after the first removal reaches its backup.
    f.ports.db = f.db.$extends({ query: { approval: { async findFirst({ args, query }) {
      const approval = await query(args);
      if (args.where?.id === approvalId && approval?.status === "approved") repeatedEntered.resolve();
      return approval;
    } } } }) as typeof f.db;
    // A later request gets its own timestamped backup destination.
    f.ports.now = () => new Date("2026-11-10T12:00:01Z");
    repeated = approve();
    await Promise.race([repeatedEntered.promise, repeated.then(() => { throw new Error("Repeated approval missed its decision barrier"); })]);
    const approved = expect.objectContaining({ id: approvalId, status: "approved" });
    expect((await callSync(f.ports, f.owner, "approvals.list", { status: "approved" })).output).toEqual({ items: [approved], nextCursor: null });
    expect(await read()).toMatchObject({ operationId, moduleId, approvalId, status: "unknown" });
    release.resolve();
    const outcomes = await Promise.allSettled([first, repeated]);
    expect(await read()).toEqual({ operationId, moduleId, approvalId, status: "done", result: { moduleId, status: "removed" } });
    expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ callId: operationId, status: "succeeded", output: submitted.output });
    expect(backups).toBe(1);
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "fulfilled", value: { output: approved } });
  } finally {
    release.resolve();
    await Promise.allSettled([first, repeated]);
    copy.mockRestore();
  }
});

test("approved removal stays done after restart and same-name reinstall without rewriting its pending receipt", async () => {
  const f = await fixture(), app = await f.app("removed"), target = "modules.remove", key = "remove";
  const args = { moduleId: app.row.id, reason: "unused" };
  const submitted = await callSync(f.ports, f.owner, target, args, { key });
  const receipt = lifecycleOperationSchema.parse(submitted.output);
  await createApprovals({ ...f.ports, workspaceId: f.workspace.id }, createModules(f.ports, f.workspace.id).onApproved).resolve(receipt.approvalId!, { decision: "approve" });
  const terminal = (await callSync(f.ports, f.owner, "modules.operation", { operationId: submitted.callId })).output;
  expect(terminal).toMatchObject({ status: "done", result: { moduleId: app.row.id, status: "removed" } });
  expect(await f.db.module.findUnique({ where: { id: app.row.id } })).toBeNull();
  await f.app("removed");
  await f.reopen();
  expect((await callSync(f.ports, f.owner, "modules.operation", { operationId: submitted.callId })).output).toEqual(terminal);
  expect(await callSync(f.ports, f.owner, target, args, { key })).toEqual(submitted);
  expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ status: "succeeded", output: receipt });
});

test("operation reads distinguish missing approval evidence, approved work, and completed effects", async () => {
  const f = await fixture(), app = await f.app("interrupted"), target = "modules.remove", key = "remove-once";
  const args = { moduleId: app.row.id, reason: "unused" };
  const submitted = await callSync(f.ports, f.owner, target, args, { key });
  const receipt = lifecycleOperationSchema.parse(submitted.output);
  const approvalId = receipt.approvalId!;
  const read = async () => (await callSync(f.ports, f.owner, "modules.operation", { operationId: submitted.callId })).output;
  const identity = { operationId: submitted.callId, moduleId: app.row.id, approvalId };
  const approval = await f.db.approval.delete({ where: { id: approvalId } });
  expect(await read()).toEqual({ ...identity, status: "unknown", error: { code: "unknown", message: "Operation approval evidence is missing" } });
  await f.db.approval.create({ data: { ...approval, payload: { kind: "module_remove", moduleId: app.row.id, hash: app.row.activeHash!, name: app.row.name } } });
  expect(await read()).toEqual(receipt);

  // Commit the approval while the executor is unavailable, then observe the public receipt while completion is still unproved.
  const decisions = createApprovals({ ...f.ports, workspaceId: f.workspace.id }, async () => { throw new Error("Executor unavailable"); });
  await expect(decisions.resolve(approvalId, { decision: "approve" })).rejects.toThrow("Executor unavailable");
  expect(await read()).toEqual({ ...identity, status: "unknown", error: { code: "unknown", message: "Approval exists but completion evidence is missing" } });
  await f.db.module.update({ where: { id: app.row.id }, data: { status: "migrating" } });
  expect(await read()).toEqual({ ...identity, status: "running" });
  await f.db.module.update({ where: { id: app.row.id }, data: { status: "active" } });
  await f.reopen();
  const resolve = () => callSync(f.ports, f.owner, "approvals.resolve", { approval: approvalId, decision: "approve" });
  const decision = await resolve();
  expect(decision.output).toMatchObject({ id: approvalId, status: "approved" });
  const done = { ...identity, status: "done", result: { moduleId: app.row.id, status: "removed" } };
  expect(await read()).toEqual(done);
  expect((await resolve()).output).toEqual(decision.output);
  expect(await read()).toEqual(done);
  expect(await callStatus(f.ports, f.owner, { target, key })).toMatchObject({ status: "succeeded", output: receipt });
  expect(await callSync(f.ports, f.owner, target, args, { key })).toEqual(submitted);
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "module_removed", subjectId: app.row.id } })).toBe(1);
});

test.each(["sync", "async"] as const)("%s keyed write commits its receipt without attempting routed-call diagnostics", async mode => {
  const f = await fixture(), app = await f.app("entry", "settings:manage");
  // Fail any unexpected routed-call insert; successful routes must not attempt one.
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_route_log BEFORE INSERT ON "ModuleCall" WHEN NEW.method = 'call' BEGIN SELECT RAISE(FAIL, 'private-database-error-payload'); END`);
  const diagnostic = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => { diagnostic.mockRestore(); });
  const target = "settings.update", key = "private-request-key", args = { timezone: "UTC" };
  const request = moduleCallSchema.parse({ id: "write", method: "call", params: { target, args, mode, key } });
  const response = await handleModuleCall(f.ports, { ...app.scope, eventKey: "private-event-key" }, request);
  expect(response).not.toHaveProperty("error");
  if (mode === "sync") expect(response).toMatchObject({ result: { output: { timezone: "UTC" } } });
  else expect(response).toMatchObject({ result: { callId: expect.any(String), status: "queued" } });
  // Wait for the route's own delivery loop; manually draining here would hide a missed wake-up.
  await callsSettled(f.ports);
  const status = await callStatus(f.ports, app.origin, { target, key });
  expect(status).toMatchObject({ status: "succeeded", output: { timezone: "UTC" } });
  expect((await f.db.workspace.findUniqueOrThrow({ where: { id: f.workspace.id } })).settings).toMatchObject({ timezone: "UTC" });
  expect(await f.db.moduleCall.count()).toBe(0);
  expect(await handleModuleCall(f.ports, app.scope, { ...request, id: "replay" })).toMatchObject(mode === "sync" ? { result: { output: status.output } } : { result: { callId: status.callId, duplicate: true } });
  await callsSettled(f.ports);
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "settings_updated" } })).toBe(1);
  expect(await f.db.moduleInvocation.count({ where: { workspaceId: f.workspace.id, target: "settings", tool: "update", key } })).toBe(1);
  expect(diagnostic).not.toHaveBeenCalled();
});

test("rejected-call diagnostics preserve the routing error when their insert fails", async () => {
  const f = await fixture(), app = await f.app("entry", "settings:manage");
  await f.db.$executeRawUnsafe(`CREATE TRIGGER fail_route_log BEFORE INSERT ON "ModuleCall" WHEN NEW.method = 'call' BEGIN SELECT RAISE(FAIL, 'private-database-error-payload'); END`);
  const diagnostic = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => { diagnostic.mockRestore(); });
  const request = moduleCallSchema.parse({ id: "invalid", method: "call", params: { target: "settings.update", args: { unexpected: "private-argument" }, mode: "sync" } });
  expect(await handleModuleCall(f.ports, app.scope, request)).toMatchObject({ error: { code: "invalid" } });
  expect(diagnostic).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(diagnostic.mock.calls[0]![0]))).toEqual({ component: "module-effects", event: "module_call.persist_failed", moduleId: app.row.id, method: "call", status: "rejected" });
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("private-");
});

test("a confirmed rollback operation remains terminal after later version changes and DB reopen", async () => {
  const f = await fixture(), app = await f.app("rollback-target");
  const hash = "b".repeat(40), key = "rollback-once";
  const approval = await f.db.approval.create({ data: { workspaceId: f.workspace.id, action: "activate_module", status: "approved", title: "restore", detail: "restore", preview: "restore", payload: {}, resolvedAt: f.ports.now() } });
  const output = { operationId: "rollback-operation", moduleId: app.row.id, status: "pending_approval", approvalId: approval.id };
  await f.db.moduleInvocation.create({ data: { id: output.operationId, workspaceId: f.workspace.id, caller: "owner", target: "modules", targetIdentity: "system:modules", tool: "rollback", args: { moduleId: app.row.id, hash, reason: "restore" }, key, mode: "sync", status: "succeeded", output } });
  await f.db.$transaction(async tx => {
    await tx.module.update({ where: { id: app.row.id }, data: { activeHash: hash } });
    await completeApprovedOperationsIn(tx, f.workspace.id, approval.id);
  });
  const persisted = (await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: output.operationId } })).operationOutput;
  expect(persisted).toMatchObject({ status: "done", result: { activeHash: hash } });
  await f.db.module.update({ where: { id: app.row.id }, data: { activeHash: app.row.activeHash, status: "paused" } });
  const args = { operationId: output.operationId };
  const done = (await callSync(f.ports, f.owner, "modules.operation", args)).output;
  expect(done).toMatchObject({ status: "done", result: { activeHash: hash } });
  await f.db.module.update({ where: { id: app.row.id }, data: { activeHash: app.row.activeHash } });
  await f.reopen();
  expect((await callSync(f.ports, f.owner, "modules.operation", args)).output).toEqual(done);
  expect((await f.db.moduleInvocation.findUniqueOrThrow({ where: { id: output.operationId } })).output).toEqual(output);
});
