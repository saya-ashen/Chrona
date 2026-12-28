import { afterEach, expect, test } from "bun:test";
import fc from "fast-check";
import { testDb } from "./__testing__/test-db";
import { createApprovals } from "./approvals";
import { pruneHistory } from "./retention";
import { CallError, callStatus, callSync, runDueCalls } from "./modules/module-calls";
import { acknowledgeKernelFacts, factConsumer, readKernelFacts, recordApprovalFact, recordKernelFact, recordWithdrawal, selectFactConsumer } from "./notification-facts";
import { factIntegrationFixture, privateFacts } from "./__testing__/notification-facts.fixture";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function fixture() {
  const db = testDb(); cleanups.push(() => db.$disconnect());
  const workspaceId = (await db.workspace.create({ data: { name: "facts" } })).id;
  async function app(name: string) {
    const row = await db.module.create({ data: { workspaceId, name, activeHash: `${name}-hash` } });
    return { kind: "module" as const, module: row.name, moduleId: row.id, hash: row.activeHash! };
  }
  const first = await app("first"), second = await app("second"), now = new Date("2026-11-08T00:00:00Z");
  await selectFactConsumer(db, workspaceId, first.moduleId, now);
  return { db, workspaceId, first, second, now };
}
test("facts outlive a paused or absent consumer, require current identity and keep one global consumption receipt", async () => {
  const f = await fixture(), { db, workspaceId, first, second, now } = f;
  const fact = await recordKernelFact(db, workspaceId, "result", { type: "lifecycle", data: { key: "result", fact: { kind: "module-paused", app: "result" } } }, now);
  await expect(readKernelFacts(db, workspaceId, second)).rejects.toThrow("Only the selected");
  await expect(readKernelFacts(db, workspaceId, { ...first, hash: "stale" })).rejects.toThrow("no longer active");
  await expect(selectFactConsumer(db, workspaceId, second.moduleId, now)).rejects.toThrow("Pause");
  await db.module.update({ where: { id: first.moduleId }, data: { status: "paused" } });
  await expect(readKernelFacts(db, workspaceId, first)).rejects.toThrow("no longer active");
  const selection = await selectFactConsumer(db, workspaceId, second.moduleId, now);
  expect((await readKernelFacts(db, workspaceId, second)).facts.map(row => row.id)).toEqual([fact.id]);
  await expect(acknowledgeKernelFacts(db, workspaceId, second, "old", [fact.id])).rejects.toThrow("changed");
  expect(await acknowledgeKernelFacts(db, workspaceId, second, selection.revision, [fact.id])).toEqual({ acknowledged: [fact.id] });
  expect(await acknowledgeKernelFacts(db, workspaceId, second, selection.revision, [fact.id])).toEqual({ acknowledged: [fact.id] });
  expect((await readKernelFacts(db, workspaceId, second)).facts).toEqual([]);
  await db.module.update({ where: { id: second.moduleId }, data: { status: "paused" } });
  await db.module.update({ where: { id: first.moduleId }, data: { status: "active" } });
  const back = await selectFactConsumer(db, workspaceId, first.moduleId, now);
  expect(await acknowledgeKernelFacts(db, workspaceId, first, back.revision, [fact.id])).toEqual({ acknowledged: [] });
  expect((await recordKernelFact(db, workspaceId, "result", { type: "lifecycle", data: { key: "result", fact: { kind: "module-paused", app: "result" } } }, now)).consumedBy).toBe(second.moduleId);
  expect(await db.moduleInvocation.count({ where: { workspaceId } })).toBe(0);
});
test("an explicit no-consumer selection preserves pending facts", async () => {
  const { db, workspaceId, first, now } = await fixture();
  const fact = await recordKernelFact(db, workspaceId, "pending", { type: "withdraw", data: { key: "pending" } }, now);
  await db.module.update({ where: { id: first.moduleId }, data: { status: "paused" } });
  const selected = await selectFactConsumer(db, workspaceId, null, now);
  expect(await factConsumer(db, workspaceId)).toEqual(selected);
  expect(await selectFactConsumer(db, workspaceId, null, now)).toEqual(selected);
  await expect(readKernelFacts(db, workspaceId, first)).rejects.toThrow("Only the selected");
  await db.module.update({ where: { id: first.moduleId }, data: { status: "active" } });
  await selectFactConsumer(db, workspaceId, first.moduleId, now);
  expect((await readKernelFacts(db, workspaceId, first)).facts.map(row => row.id)).toEqual([fact.id]);
});
test("approval facts and withdrawal commit with state, exclude private payload and redact bounded text", async () => {
  const { db, workspaceId, first, now } = await fixture();
  const input = { workspaceId, id: "approval-a", title: "批准", action: "activate_module", detail: "x".repeat(9000), preview: "safe", moduleId: null, createdAt: now };
  await expect(db.$transaction(async tx => { await recordApprovalFact(tx, input); throw new Error("rollback"); })).rejects.toThrow("rollback");
  expect((await readKernelFacts(db, workspaceId, first)).facts).toEqual([]);
  await db.$transaction(async tx => { await recordApprovalFact(tx, input); await recordWithdrawal(tx, workspaceId, "approval:approval-a", now); });
  const facts = (await readKernelFacts(db, workspaceId, first)).facts;
  expect(facts).toHaveLength(2);
  expect(facts.find(row => row.type === "approval")?.data).toMatchObject({ approval: "approval-a", detail: "x".repeat(4000) });
  expect(JSON.stringify(facts)).not.toContain("payload");
  expect(facts.find(row => row.type === "withdraw")?.data).toEqual({ key: "approval:approval-a" });
});
const providerNotice = { type: "notice" as const, data: { key: "provider", kind: "provider-input-required" as const, run: "run-a", questionId: "question-a", session: "session-a" } };
const pausedLifecycle = { type: "lifecycle" as const, data: { key: "paused", module: "module-a", session: "session-a", fact: { kind: "module-paused" as const, app: "app-a" } } };
const policyFields = { title: "title", body: "body", level: "now", app: "app", approval: "approval", scoped: true, urgent: true, responds: true, recipient: "recipient", policy: "now" };
for (const base of [providerNotice, pausedLifecycle]) {
  for (const [field, value] of Object.entries(policyFields)) test(`${base.type} rejects policy field ${field} before persistence`, async () => {
    const { db, workspaceId, first, now } = await fixture();
    const invalid = { ...base, data: { ...base.data, [field]: value } };
    expect(() => recordKernelFact(db, workspaceId, "invalid", invalid as unknown as Parameters<typeof recordKernelFact>[3], now)).toThrow();
    expect(await db.kernelFact.count({ where: { workspaceId } })).toBe(0);
    expect((await readKernelFacts(db, workspaceId, first)).facts).toEqual([]);
  });
}
const invalidFacts: [string, unknown][] = [
  ["notice without questionId", { type: "notice", data: { key: "provider", kind: "provider-input-required", run: "run-a", session: "session-a" } }],
  ["notice module", { ...providerNotice, data: { ...providerNotice.data, module: "module-a" } }],
  ["configure", { type: "configure", data: { "daily-cap": 8, timezone: "UTC", "digest-at": "18:00", at: "2026-11-08T00:00:00Z" } }],
  ...[
    { kind: "reflection-retired", reflection: true, mind: "mind", healthFixes: null },
    { kind: "background-result", title: "title", body: "body" },
    { kind: "run-paused", uncertain: true, status: "failed", error: null },
  ].map(fact => [fact.kind, { type: "lifecycle", data: { key: "retired", fact } }] as [string, unknown]),
  ["unknown notice kind", { ...providerNotice, data: { ...providerNotice.data, kind: "arbitrary" } }],
  ["notice envelope", { ...providerNotice, arbitrary: true }],
  ["notice data", { ...providerNotice, data: { ...providerNotice.data, arbitrary: true } }],
  ["lifecycle envelope", { ...pausedLifecycle, arbitrary: true }],
  ["lifecycle data", { ...pausedLifecycle, data: { ...pausedLifecycle.data, arbitrary: true } }],
  ...[
    { kind: "module-paused", app: "app-a" },
    { kind: "module-build-failed", app: "app-a" },
    { kind: "module-activated", app: "app-a", update: true, hash: "hash-a" },
    { kind: "module-migration-failed", app: "app-a", restore: false },
    { kind: "schedule-failed", target: "target", status: "failed" },
  ].map(fact => [`${fact.kind} arbitrary field`, { type: "lifecycle", data: { key: "arbitrary", fact: { ...fact, arbitrary: true } } }] as [string, unknown]),
  ["unknown lifecycle kind", { type: "lifecycle", data: { key: "unknown", fact: { kind: "arbitrary" } } }],
  ...["changes", "preserves"].map(field => ["activation " + field, { type: "lifecycle", data: { key: "activation", fact: { kind: "module-activated", app: "app-a", update: true, hash: "hash-a", [field]: [] } } }] as [string, unknown]),
  ["schedule status", { type: "lifecycle", data: { key: "schedule", fact: { kind: "schedule-failed", target: "target", status: "succeeded" } } }],
  ["approval data", { type: "approval", data: { approval: "a", title: "title", action: "activate_module", detail: "detail", preview: "preview", arbitrary: true } }],
  ["approval envelope", { type: "approval", data: { approval: "a", title: "title", action: "activate_module", detail: "detail", preview: "preview" }, arbitrary: true }],
  ["withdraw data", { type: "withdraw", data: { key: "a", arbitrary: true } }],
  ["withdraw envelope", { type: "withdraw", data: { key: "a" }, arbitrary: true }],
];
for (const [name, invalid] of invalidFacts) test(`rejects ${name} before persistence`, async () => {
  const { db, workspaceId, first, now } = await fixture();
  expect(() => recordKernelFact(db, workspaceId, "invalid", invalid as Parameters<typeof recordKernelFact>[3], now)).toThrow();
  expect(await db.kernelFact.count({ where: { workspaceId } })).toBe(0);
  expect((await readKernelFacts(db, workspaceId, first)).facts).toEqual([]);
});
test("provider input notice roundtrips its structural references", async () => {
  const { db, workspaceId, first, now } = await fixture();
  const saved = await recordKernelFact(db, workspaceId, providerNotice.data.key, providerNotice, now);
  expect(saved.payload).toEqual(providerNotice);
  expect((await readKernelFacts(db, workspaceId, first)).facts).toEqual([{ id: saved.id, at: now.toISOString(), ...providerNotice }]);
});
test("technical schedule errors are bounded and redacted before persistence and remain readable", async () => {
  const { db, workspaceId, first, now } = await fixture();
  for (const [index, error] of ["x".repeat(9000), `Authorization: Bearer ${"s".repeat(80)} ${"y".repeat(9000)}`].entries()) {
    const saved = await recordKernelFact(db, workspaceId, `error-${index}`, { type: "lifecycle", data: { key: `error-${index}`, fact: { kind: "schedule-failed", target: "target", status: "failed", error } } }, now);
    expect(JSON.stringify(saved.payload)).not.toContain("s".repeat(80));
  }
  const page = await readKernelFacts(db, workspaceId, first);
  expect(page.facts).toHaveLength(2);
  for (const fact of page.facts) {
    expect(fact.type).toBe("lifecycle");
    if (fact.type === "lifecycle" && fact.data.fact.kind === "schedule-failed") expect(fact.data.fact.error!.length).toBeLessThanOrEqual(4000);
  }
});
test("bounded facts page and workspace identity do not expose other audits or arbitrary details", async () => {
  const { db, workspaceId, first, now } = await fixture();
  await db.audit.create({ data: { workspaceId, kind: "private", actorKey: "kernel", details: { password: "private" } } });
  for (let n = 0; n < 51; n++) await recordWithdrawal(db, workspaceId, `question:${n}`, now);
  const page = await readKernelFacts(db, workspaceId, first);
  expect(page.facts).toHaveLength(50);
  expect(JSON.stringify(page)).not.toContain("password");
  const other = (await db.workspace.create({ data: { name: "other" } })).id;
  await expect(readKernelFacts(db, other, first)).rejects.toThrow("Only the selected");
});

test("activity validates batch bounds and keeps foreign or unknown fact ids out of acknowledgements", async () => {
  const f = await factIntegrationFixture(cleanups), consumer = await f.app("consumer");
  const other = await f.app("other"), reader = await f.app("reader", ["activity.consumer"]);
  expect((await callSync(f.ports, reader.origin, "activity.consumer", {})).output).toEqual({ moduleId: null, revision: "unselected" });
  await expect(callSync(f.ports, reader.origin, "activity.consumer", { moduleId: consumer.row.id })).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.select("missing")).rejects.toMatchObject({ code: "not_found" });
  const { revision } = await f.select(consumer.row.id);
  const foreignWorkspace = await f.db.workspace.create({ data: { name: "foreign notifications" } });
  const foreign = await recordWithdrawal(f.db, foreignWorkspace.id, "foreign", f.ports.now());
  const local = await recordWithdrawal(f.db, f.workspaceId, "local", f.ports.now());
  await expect(f.facts(f.owner)).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.ack(other.origin, revision, [local.id])).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.withdrawals(other.origin, revision, ["local"])).rejects.toMatchObject({ code: "forbidden" });
  for (const size of [0, 101]) {
    await expect(f.ack(consumer.origin, revision, Array<string>(size).fill(local.id))).rejects.toMatchObject({ code: "invalid" });
    await expect(f.withdrawals(consumer.origin, revision, Array<string>(size).fill("local"))).rejects.toMatchObject({ code: "invalid" });
  }
  await expect(f.ack(consumer.origin, "", [local.id])).rejects.toMatchObject({ code: "invalid" });
  await expect(f.ack(consumer.origin, revision, [""])).rejects.toMatchObject({ code: "invalid" });
  await expect(f.withdrawals(consumer.origin, revision, ["x".repeat(4001)])).rejects.toMatchObject({ code: "invalid" });
  expect((await f.facts(consumer.origin)).facts.map(fact => fact.id)).toEqual([local.id]);
  const unknown = Array.from({ length: 97 }, (_, n) => `missing-${n}`);
  expect(await f.ack(consumer.origin, revision, [local.id, local.id, foreign.id, ...unknown])).toEqual({ acknowledged: [local.id] });
  expect(await f.withdrawals(consumer.origin, revision, ["local", "local", "foreign", ...unknown])).toEqual({ withdrawn: ["local"] });
  expect((await f.facts(consumer.origin)).facts).toEqual([]);
});

test("a fact insert failure rolls back approval creation and resolution before any external effect", async () => {
  const f = await factIntegrationFixture(cleanups), consumer = await f.app("consumer");
  await f.select(consumer.row.id);
  const effects: string[] = [];
  const approvals = createApprovals({ db: f.db, workspaceId: f.workspaceId, now: f.ports.now }, async action => { effects.push(action.approvalId); });
  const create = () => approvals.create({ action: "modify_external", title: "Commit together", detail: "", preview: "", payload: { privateInput: "hidden" } });
  const abortFactInsert = () => f.db.$executeRawUnsafe(`CREATE TRIGGER fail_fact_insert BEFORE INSERT ON "KernelFact"
    BEGIN SELECT RAISE(ABORT, 'synthetic fact write failure'); END`);
  const restoreFactInsert = () => f.db.$executeRawUnsafe("DROP TRIGGER fail_fact_insert");
  await abortFactInsert();
  await expect(create()).rejects.toThrow();
  expect(await approvals.list("open")).toEqual([]);
  expect((await f.facts(consumer.origin)).facts).toEqual([]);
  await restoreFactInsert();

  const approval = await create();
  const resolve = () => approvals.resolve(approval.id, { decision: "approve" });
  const page = await f.facts(consumer.origin);
  expect(page.facts).toEqual([expect.objectContaining({ type: "approval", data: expect.objectContaining({ approval: approval.id }) })]);
  await abortFactInsert();
  await expect(resolve()).rejects.toThrow();
  expect(await approvals.list("open")).toEqual([approval]);
  expect(await f.facts(consumer.origin)).toEqual(page);
  expect(effects).toEqual([]);
  await restoreFactInsert();

  expect((await resolve()).approval.status).toBe("approved");
  await resolve();
  expect(await approvals.list("open")).toEqual([]);
  expect((await f.facts(consumer.origin)).facts).toEqual(expect.arrayContaining([
    page.facts[0]!, expect.objectContaining({ type: "withdraw", data: { key: `approval:${approval.id}` } }),
  ]));
  expect((await f.facts(consumer.origin)).facts).toHaveLength(2);
  expect(effects).toEqual([approval.id]);
});

async function reconcileAckAfterRestart(interruption: "lost reply" | "interrupted receipt") {
  const f = await factIntegrationFixture(cleanups), consumer = await f.app("consumer");
  const { target, received } = await f.channel();
  await f.select(consumer.row.id);
  const saved = await recordKernelFact(f.db, f.workspaceId, providerNotice.data.key, providerNotice, f.ports.now());
  const local = { id: saved.id, key: providerNotice.data.key };
  const spool = () => privateFacts(f.dataDir);
  expect(() => spool().persist(local, () => { throw new Error("private commit interrupted"); })).toThrow("private commit interrupted");
  expect(spool().pending()).toEqual([]);
  const { revision, facts } = await f.facts(consumer.origin);
  expect(facts.map(fact => fact.id)).toEqual([local.id]);
  expect(received).toEqual([]);

  spool().persist(local);
  await f.reopen();
  expect(spool().pending()).toEqual([local]);
  expect((await f.facts(consumer.origin)).facts).toEqual(facts);
  expect(received).toEqual([]);

  const request = { target: "activity.ack", key: "original-ack" };
  if (interruption === "interrupted receipt") await f.crashDuringAck(consumer.origin, revision, [local.id], request.key);
  else {
    await f.ack(consumer.origin, revision, [local.id], request.key);
    const { consumedAt } = await f.db.kernelFact.findUniqueOrThrow({ where: { id: local.id } });
    const afterRetention = new Date(consumedAt!.getTime() + 8 * 24 * 3_600_000);
    expect(await pruneHistory(f.db, afterRetention)).toMatchObject({ facts: 1 });
    await f.reopen();
    expect((await f.db.kernelFact.findUniqueOrThrow({ where: { id: local.id } })).payload).toEqual({});
  }
  expect(await runDueCalls(f.ports, f.workspaceId)).toBe(0);
  expect(spool().pending()).toEqual([local]);
  expect(await f.facts(consumer.origin)).toEqual({ revision, facts: [] });
  const receipt = await callStatus(f.ports, consumer.origin, request);
  expect(typeof receipt.callId).toBe("string");
  expect(receipt).not.toHaveProperty("output");
  await expect(f.ack(consumer.origin, revision, [local.id], request.key)).rejects.toMatchObject({ code: "unknown" });
  expect(received).toEqual([]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await f.ack(consumer.origin, revision, [local.id])).toEqual({ acknowledged: [local.id] });
  }
  expect(await f.facts(consumer.origin)).toEqual({ revision, facts: [] });
  expect(await f.withdrawals(consumer.origin, revision, [local.key])).toEqual({ withdrawn: [] });

  const send = () => callSync(f.ports, consumer.origin, target, { key: local.key }, { key: local.id });
  const sent = await send();
  expect(sent.output).toEqual({ key: local.key, status: "sent" });
  await f.reopen();
  expect(await send()).toEqual(sent);
  expect(await callStatus(f.ports, consumer.origin, request)).toEqual(receipt);
  expect(await callStatus(f.ports, consumer.origin, { callId: receipt.callId })).toEqual(receipt);
  expect(received).toEqual([local.key]);
  return receipt;
}

test("[KERNEL-083] ack with a lost reply reconciles private persistence and delivery after restart and payload expiry", async () => {
  expect(await reconcileAckAfterRestart("lost reply")).toMatchObject({ status: "succeeded" });
});

test("ack with an interrupted receipt reconciles private persistence and delivery after restart", async () => {
  const receipt = await reconcileAckAfterRestart("interrupted receipt");
  expect(["running", "unknown"]).toContain(receipt.status);
});

test.todo("the original interrupted ack receipt settles as unknown after restart", async () => {
  expect(await reconcileAckAfterRestart("interrupted receipt")).toMatchObject({ status: "unknown" });
});

test.each(["paused", "replacement", "reselected"] as const)("in-flight ack after %s cannot confirm pending facts", async change => {
  const f = await factIntegrationFixture(cleanups), consumer = await f.app("consumer");
  await f.select(consumer.row.id);
  const pending = await recordWithdrawal(f.db, f.workspaceId, "pending", f.ports.now());
  const { revision } = await f.facts(consumer.origin);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delayed = callSync(f.ports, { ...consumer.origin, async beforeDelivery() { entered.resolve(); await release.promise; } },
    "activity.ack", { revision, ids: [pending.id] });
  try {
    await Promise.race([entered.promise, delayed.then(() => { throw new Error("Ack missed the pre-commit barrier"); })]);
    let current = consumer.origin;
    if (change === "replacement") current = await consumer.replaceVersion();
    else {
      await f.db.module.update({ where: { id: consumer.row.id }, data: { status: "paused" } });
      if (change === "reselected") {
        await f.select(null);
        await f.db.module.update({ where: { id: consumer.row.id }, data: { status: "active" } });
        await f.select(consumer.row.id);
      }
    }
    release.resolve();
    await expect(delayed).rejects.toMatchObject({ code: change === "reselected" ? "conflict" : "forbidden" });
    if (change === "paused") await f.db.module.update({ where: { id: consumer.row.id }, data: { status: "active" } });
    if (change === "replacement") {
      await expect(f.facts(consumer.origin)).rejects.toMatchObject({ code: "forbidden" });
      await expect(f.withdrawals(consumer.origin, revision, ["pending"])).rejects.toMatchObject({ code: "forbidden" });
    }
    const page = await f.facts(current);
    expect(page.facts.map(fact => fact.id)).toEqual([pending.id]);
    expect(page.revision === revision).toBe(change !== "reselected");
    expect(await f.ack(current, page.revision, [pending.id])).toEqual({ acknowledged: [pending.id] });
  } finally {
    release.resolve();
    await Promise.allSettled([delayed]);
  }
});

test("withdrawal reconciles across a consumer switch and survives a late channel receipt", async () => {
  const f = await factIntegrationFixture(cleanups), original = await f.app("consumer"), successor = await f.app("successor");
  const arrived = Promise.withResolvers<void>(), respond = Promise.withResolvers<void>();
  const { target, received } = await f.channel({ async onReceive() { arrived.resolve(); await respond.promise; } });
  const approvals = createApprovals({ db: f.db, workspaceId: f.workspaceId, now: f.ports.now });
  const approval = await approvals.create({ action: "modify_external", title: "Confirm operation", detail: "", preview: "", payload: { privateInput: "hidden" } });
  const { revision } = await f.select(original.row.id);
  const key = `approval:${approval.id}`;
  const page = await f.facts(original.origin);
  expect(page.facts).toEqual([expect.objectContaining({ type: "approval", data: {
    approval: approval.id, action: "modify_external", title: "Confirm operation", detail: "", preview: "",
  } })]);
  const id = page.facts[0]!.id;
  const spool = () => privateFacts(f.dataDir);
  const saved = await recordKernelFact(f.db, f.workspaceId, providerNotice.data.key, providerNotice, f.ports.now());
  const unwithdrawn = { id: saved.id, key: providerNotice.data.key };
  spool().persist({ id, key });
  spool().persist(unwithdrawn);
  const accepted = await f.ack(original.origin, revision, [id, unwithdrawn.id]) as { acknowledged: string[] };
  expect(accepted.acknowledged.sort()).toEqual([id, unwithdrawn.id].sort());
  expect(await f.withdrawals(original.origin, revision, [key, unwithdrawn.key])).toEqual({ withdrawn: [] });
  const send = (notificationKey: string, attempt: string) => callSync(f.ports, original.origin, target, { key: notificationKey }, { key: attempt });
  const status = (attempt: string) => callStatus(f.ports, original.origin, { target, key: attempt });
  const delivery = send(key, "before-withdrawal");
  try {
    await Promise.race([arrived.promise, delivery.then(() => { throw new Error("Delivery missed the local channel barrier"); })]);
    expect(received).toEqual([key]);
    const originalReceipt = await status("before-withdrawal");
    expect(originalReceipt).toMatchObject({ status: "running" });
    expect(originalReceipt).not.toHaveProperty("output");
    await approvals.resolve(approval.id, { decision: "deny" });
    await f.db.module.update({ where: { id: original.row.id }, data: { status: "paused" } });
    const next = await f.select(successor.row.id);
    const withdrawn = await f.facts(successor.origin);
    expect(withdrawn.facts).toEqual([expect.objectContaining({ type: "withdraw", data: { key } })]);
    expect(await f.ack(successor.origin, next.revision, [id, withdrawn.facts[0]!.id])).toEqual({ acknowledged: [withdrawn.facts[0]!.id] });
    respond.resolve();
    const late = await delivery;
    expect(late).toEqual({ callId: originalReceipt.callId, output: { key, status: "sent" } });

    await f.reopen();
    await f.db.module.update({ where: { id: successor.row.id }, data: { status: "paused" } });
    await f.db.module.update({ where: { id: original.row.id }, data: { status: "active" } });
    const current = await f.select(original.row.id);
    await expect(f.withdrawals(original.origin, revision, [key])).rejects.toMatchObject({ code: "conflict" });
    expect(await f.facts(original.origin)).toEqual({ revision: current.revision, facts: [] });
    const pending = spool().pending();
    expect(pending).toHaveLength(2);
    expect(pending).toEqual(expect.arrayContaining([{ id, key }, unwithdrawn]));
    const tombstone = await f.withdrawals(original.origin, current.revision, pending.map(fact => fact.key)) as { withdrawn: string[] };
    expect(tombstone).toEqual({ withdrawn: [key] });
    for (const local of pending.filter(fact => !tombstone.withdrawn.includes(fact.key))) {
      await send(local.key, `recovered:${local.id}`);
    }
    await expect(status(`recovered:${id}`)).rejects.toMatchObject({ code: "not_found" });
    expect(await status(`recovered:${unwithdrawn.id}`)).toMatchObject({ status: "succeeded", output: { key: unwithdrawn.key, status: "sent" } });
    expect<unknown>(await status("before-withdrawal")).toEqual({ ...late, status: "succeeded" });
    expect(received).toEqual([key, unwithdrawn.key]);
  } finally {
    respond.resolve();
    await Promise.allSettled([delivery]);
  }
});

test("explicit channel retry with the same arguments preserves the original unknown receipt", async () => {
  const f = await factIntegrationFixture(cleanups), consumer = await f.app("consumer");
  const { target, received } = await f.channel({ loseFirstReply: true });
  await f.select(consumer.row.id);
  const saved = await recordKernelFact(f.db, f.workspaceId, providerNotice.data.key, providerNotice, f.ports.now());
  const key = providerNotice.data.key;
  privateFacts(f.dataDir).persist({ id: saved.id, key });
  const { revision } = await f.facts(consumer.origin);
  expect(await f.ack(consumer.origin, revision, [saved.id])).toEqual({ acknowledged: [saved.id] });
  const args = { key };
  const send = (attempt: string) => callSync(f.ports, consumer.origin, target, args, { key: attempt });
  const status = (attempt: string) => callStatus(f.ports, consumer.origin, { target, key: attempt });
  const beforeWrite = { ...consumer.origin, async beforeDelivery() { throw new CallError("unavailable", "Channel write interrupted"); } };
  await expect(callSync(f.ports, beforeWrite, target, args, { key: "never-sent" }))
    .rejects.toMatchObject({ code: "unavailable", reason: "not_dispatched" });
  expect(await status("never-sent")).toMatchObject({ status: "failed" });
  expect(received).toEqual([]);
  await expect(send("first")).rejects.toMatchObject({ code: "unknown" });
  expect(received).toEqual([key]);
  const lost = await status("first");
  expect(lost).toMatchObject({ status: "unknown" });
  expect(lost).not.toHaveProperty("output");

  await f.reopen();
  expect(await runDueCalls(f.ports, f.workspaceId)).toBe(0);
  expect((await f.facts(consumer.origin)).facts).toEqual([]);
  expect(await f.ack(consumer.origin, revision, [saved.id])).toEqual({ acknowledged: [saved.id] });
  expect(await f.withdrawals(consumer.origin, revision, [key])).toEqual({ withdrawn: [] });
  expect(await status("first")).toEqual(lost);
  await expect(send("first")).rejects.toMatchObject({ code: "unknown" });
  expect(received).toEqual([key]);

  const retry = await send("explicit-retry");
  expect(retry.callId).not.toBe(lost.callId);
  expect<unknown>(await status("explicit-retry")).toEqual({ ...retry, status: "succeeded" });
  expect(retry.output).toEqual({ key, status: "sent" });
  expect(await send("explicit-retry")).toEqual(retry);
  expect(await status("first")).toEqual(lost);
  expect(received).toEqual([key, key]);
});

test("duplicate writes and acknowledgements preserve original projection and drain the stable 50-fact page", async () => {
  const { db, workspaceId, first, now } = await fixture();
  const base = Array.from({ length: 51 }, (_, n) => n);
  const batch = fc.tuple(fc.array(fc.nat(58), { minLength: 1, maxLength: 15 }), fc.array(fc.nat(50), { minLength: 1, maxLength: 8 }));
  await fc.assert(fc.asyncProperty(batch, async ([writes, repeats]) => {
    const workspace = await db.workspace.create({ data: { name: workspaceId } });
    try {
      const consumer = await db.module.create({ data: { workspaceId: workspace.id, name: first.module, activeHash: first.hash } });
      const caller = { ...first, moduleId: consumer.id };
      const { revision } = await selectFactConsumer(db, workspace.id, caller.moduleId, now);
      const write = (value: number, run: string) => recordKernelFact(db, workspace.id, `key:${value}`,
        { type: "notice", data: { key: `key:${value}`, kind: "provider-input-required", run, questionId: `question:${value}` } }, now);
      const originals = new Map<string, number>();
      for (const [index, value] of [...base, ...writes].entries()) {
        const { id } = await write(value, `run:${index}`);
        if (!originals.has(id)) originals.set(id, index);
      }
      expect(originals.size).toBe(new Set([...base, ...writes]).size);
      const read = () => readKernelFacts(db, workspace.id, caller);
      const ack = (ids: string[]) => acknowledgeKernelFacts(db, workspace.id, caller, revision, ids);
      const order = [...originals.keys()].sort();
      const page = await read();
      expect(page.facts.map(fact => fact.id)).toEqual(order.slice(0, 50));
      for (const fact of page.facts) expect(fact).toMatchObject({ data: { run: `run:${originals.get(fact.id)}` } });
      const acknowledged = page.facts.map(fact => fact.id);
      for (const accepted of await Promise.all([ack(acknowledged), ack([...acknowledged, ...acknowledged.slice(0, 5)])])) {
        expect([...accepted.acknowledged].sort()).toEqual(acknowledged);
      }
      for (const value of [...writes, ...repeats]) await write(value, "later");
      const settled = page.facts[0]!;
      if (settled.type !== "notice") throw new Error("Expected a generated notice");
      expect((await write(Number(settled.data.key.slice(4)), "later")).id).toBe(settled.id);
      const next = await read();
      expect(next.facts.map(fact => fact.id)).toEqual(order.slice(50));
      for (const fact of next.facts) expect(fact).toMatchObject({ data: { run: `run:${originals.get(fact.id)}` } });
      expect([...(await ack(next.facts.map(fact => fact.id))).acknowledged].sort()).toEqual(order.slice(50));
      expect(await read()).toEqual({ revision, facts: [] });
    } finally {
      await db.workspace.delete({ where: { id: workspace.id } });
    }
  }), { numRuns: 10 });
});

test("[KERNEL-201] aged ACKs and withdrawals survive compaction, while unacknowledged facts can still be delivered", async () => {
  const f = await factIntegrationFixture(cleanups), first = await f.app("first-consumer"), second = await f.app("second-consumer");
  const { revision } = await f.select(first.row.id);
  const saved = await recordKernelFact(f.db, f.workspaceId, providerNotice.data.key, providerNotice, f.ports.now());
  const withdrawn = await recordWithdrawal(f.db, f.workspaceId, providerNotice.data.key, f.ports.now());
  const pending = await recordKernelFact(f.db, f.workspaceId, pausedLifecycle.data.key, pausedLifecycle, f.ports.now());
  expect(await f.ack(first.origin, revision, [saved.id, withdrawn.id])).toEqual({ acknowledged: expect.arrayContaining([saved.id, withdrawn.id]) });
  const { consumedAt } = await f.db.kernelFact.findUniqueOrThrow({ where: { id: saved.id } });
  const afterRetention = new Date(consumedAt!.getTime() + 8 * 24 * 3_600_000);
  expect(await pruneHistory(f.db, afterRetention)).toMatchObject({ facts: 2 });
  await f.reopen();
  expect(await pruneHistory(f.db, afterRetention)).toMatchObject({ facts: 0 });
  expect(await f.ack(first.origin, revision, [saved.id])).toEqual({ acknowledged: [saved.id] });
  const duplicate = await recordKernelFact(f.db, f.workspaceId, providerNotice.data.key, providerNotice, f.ports.now());
  expect(duplicate).toMatchObject({ id: saved.id, consumedBy: first.row.id, payload: {} });
  await f.db.module.update({ where: { id: first.row.id }, data: { status: "paused" } });
  const next = await f.select(second.row.id);
  expect(await f.withdrawals(second.origin, next.revision, [providerNotice.data.key])).toEqual({ withdrawn: [providerNotice.data.key] });
  expect(await f.ack(second.origin, next.revision, [saved.id])).toEqual({ acknowledged: [] });
  expect(await f.facts(second.origin)).toEqual({ revision: next.revision, facts: [{ id: pending.id, at: f.ports.now().toISOString(), ...pausedLifecycle }] });
  expect(await f.ack(second.origin, next.revision, [pending.id])).toEqual({ acknowledged: [pending.id] });
});
