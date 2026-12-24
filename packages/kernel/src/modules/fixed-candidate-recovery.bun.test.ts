import { ensureVersionMaterial } from "./module-source";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { activateIn } from "./module-generation";
import { onApproved } from "./module-activation";
import { createApprovals } from "../approvals";
import { StewardError } from "../errors";
import type { StewardPorts } from "../ports";
import type { Caller } from "./module-calls";
import { admitCandidates, checkCandidates, submitCandidates } from "./module-candidates";
import { moduleContext } from "./module-context";
import { buildPending } from "./module-build";
import { storeVersionMaterial } from "./module-artifacts";
import { seedTestGeneration, seedTestModuleRelease, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testModuleSandbox } from "../__testing__/module-test-process";
import { createRuns, liveRuns } from "../execution/runs";
import { testDb } from "../__testing__/test-db";
import { assertInterleavedSettlementConverges } from "../__testing__/state-machine-invariants";
import { propose } from "./module-proposal";

const closes: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
const manifest = (name: string, admin = false, migration = false) => moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], admin, uses: admin ? ["modules.*"] : [], data: { schema: migration ? 2 : 1, ...(migration ? { migrate: "migrate.ts" } : {}) } });
async function fixture(migration = false, capability = true, hasData = migration) {
  const db = testDb(), dataDir = await mkdtemp(join(tmpdir(), "chrona-fixed-recovery-"));
  closes.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "fixed recovery" } });
  const authorHash = await storeTestModuleMaterial(join(dataDir, "platform"), manifest("author", true));
  const author = await db.module.create({ data: { workspaceId: workspace.id, name: "author", activeHash: authorHash } });
  await db.moduleVersion.create({ data: { moduleId: author.id, hash: authorHash, manifest: manifest("author", true), intent: {}, report: {}, source: "user", status: "approved" } });
  const caller: Caller = { kind: "module", module: "author", moduleId: author.id, hash: authorHash };
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date("2026-11-08T12:00:00Z"), sandbox: testModuleSandbox(async () => ({ status: "succeeded", exitCode: 0, output: "{}", error: null })) };
  const context = moduleContext(ports, workspace.id);
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "alpha", dataSchema: 1 } });
  const baselineFiles = [{ path: "module.json", bytes: Buffer.from(JSON.stringify(manifest("alpha"))) }, { path: "index.ts", bytes: Buffer.from("export {};") }];
  baselineFiles.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: baselineFiles.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "host" } })) });
  const baselineHash = await storeVersionMaterial(context.platform, baselineFiles);
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: baselineHash, manifest: manifest("alpha"), intent: { changes: ["baseline"] }, report: {}, source: "user", status: "approved" } });
  await db.module.update({ where: { id: module.id }, data: { activeHash: baselineHash } });
  await ensureVersionMaterial(context, await db.moduleVersion.findFirstOrThrow({ where: { moduleId: module.id, hash: baselineHash } }));
  await seedTestGeneration(ports, workspace.id, ["author", "alpha"]);
  const dir = join(context.platform, "content", author.id, "alpha");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "module.json"), JSON.stringify(manifest("alpha", capability, migration)));
  await writeFile(join(dir, "index.ts"), "export const candidate = true;");
  await writeFile(join(dir, "test.ts"), "throw new Error('application test must not run');");
  if (migration) await writeFile(join(dir, "migrate.ts"), "export {};");
  if (hasData) {
    await mkdir(join(context.platform, "data", module.id), { recursive: true });
    await writeFile(join(context.platform, "data", module.id, "state"), "original");
  }
  await seedTestModuleRelease(join(context.platform, "content", author.id), "alpha");
  const admission = await admitCandidates(ports, workspace.id, caller, { requestKey: "admit", submitter: { moduleId: author.id, hash: authorHash }, target: { name: "alpha", moduleId: module.id, expectedActiveHash: baselineHash } });
  const receipt = await submitCandidates(ports, workspace.id, caller, { admissionId: admission.admissionId, requestKey: "submit", item: { name: "alpha", dir: "alpha", intent: { changes: ["fixed change"], preserves: [] } } });
  const check = () => checkCandidates(ports, workspace.id, caller, { receiptId: receipt.receiptId });
  return { db, ports, workspace, author, caller, context, module, baselineHash, receipt, check };
}

async function approvalFixture(migration = false) {
  const f = await fixture(migration);
  await buildPending(f.context);
  const receipt = await f.check();
  expect(receipt.state).toBe("pending_approval");
  const approval = await f.db.approval.findUniqueOrThrow({ where: { id: receipt.approvalId! } });
  const approvals = createApprovals(f.context, action => onApproved(f.context, action));
  return { ...f, approval, approvals };
}

test("[KERNEL-180] review during a running task resumes the approved receipt after settlement", async () => {
  const f = await approvalFixture();
  expect(f.approval).toMatchObject({ moduleId: f.module.id, payload: { kind: "activate_module", moduleId: f.module.id, hash: f.receipt.member.hash } });
  const provider = await localProvider(f);
  await expect(f.approvals.resolve(f.approval.id, { decision: "approve" }, "test")).rejects.toMatchObject({ code: "conflict" });
  await buildPending(f.context);
  expect(provider.aborts()).toBe(0);
  expect(await f.approvals.list()).toMatchObject([{ id: f.approval.id, status: "approved" }]);
  expect(await f.check()).toMatchObject({ approvalId: f.approval.id, member: { selected: false, status: "pending_review" } });
  await provider.exit();
  await buildPending(f.context);
  expect(await f.check()).toMatchObject({ receiptId: f.receipt.receiptId, approvalId: f.approval.id, state: "approved", member: { selected: true } });
  await buildPending(f.context);
  expect((await f.check()).member.selected).toBe(true);
});

test.each(["baseline", "submitter", "issuer", "digest"])("approval rechecks fixed facts after review (%s)", async kind => {
  const f = await approvalFixture();
  if (kind === "baseline") await f.db.module.update({ where: { id: f.module.id }, data: { activeHash: "changed" } });
  if (kind === "submitter") await f.db.module.update({ where: { id: f.author.id }, data: { activeHash: "changed" } });
  if (kind === "issuer") await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: f.author.id, hash: f.author.activeHash! } }, data: { manifest: manifest("author") } });
  if (kind === "digest") {
    const { status: _status, selected: _selected, ...member } = f.receipt.member;
    await f.db.candidateReceipt.update({ where: { id: f.receipt.receiptId }, data: { members: [{ ...member, materialDigest: "0".repeat(64) }] } });
  }
  await expect(f.approvals.resolve(f.approval.id, { decision: "approve" }, "test")).rejects.toMatchObject({ code: "conflict" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).not.toBe(f.receipt.member.hash);
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).executionFenceAt).toBeNull();
});

test("a different approval cannot consume the fixed receipt", async () => {
  const f = await approvalFixture();
  const other = await f.approvals.create({ moduleId: f.module.id, action: "activate_module", title: "Other", detail: "", preview: "", payload: f.approval.payload });
  await expect(f.approvals.resolve(other.id, { decision: "approve" }, "test")).rejects.toMatchObject({ code: "conflict" });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).toBe(f.baselineHash);
});

test.each(["deny", "expire"] as const)("denied or expired fixed approval remains terminal (%s)", async kind => {
  const f = await approvalFixture();
  if (kind === "deny") await f.approvals.resolve(f.approval.id, { decision: "deny" }, "test");
  else await f.db.approval.update({ where: { id: f.approval.id }, data: { status: "expired" } });
  await buildPending(f.context);
  expect(await f.check()).toMatchObject({ state: "rejected", member: { selected: false } });
  await buildPending(f.context);
  expect(await f.db.approval.count()).toBe(1);
});

test("fixed migration runs only after approval and retains original data until then", async () => {
  const f = await approvalFixture(true), entries: string[] = [];
  f.ports.sandbox = { ...f.ports.sandbox!, runModule: async input => { entries.push(String(input.entry)); return { status: "succeeded", exitCode: 0, output: "{}", error: null }; } };
  const live = join(f.context.platform, "data", f.module.id, "state");
  expect(await readFile(live, "utf8")).toBe("original");
  await f.approvals.resolve(f.approval.id, { decision: "approve" }, "test");
  await buildPending(f.context);
  expect(entries).toEqual(["migrate.ts"]);
  expect(await f.check()).toMatchObject({ state: "approved", member: { selected: true } });
});

test("a fixed data schema upgrade is reviewed even when the old version has not written data yet", async () => {
  const f = await fixture(true, false, false);
  const entries: string[] = [];
  f.ports.sandbox = { ...f.ports.sandbox!, runModule: async input => {
    entries.push(String(input.entry));
    return { status: "succeeded", exitCode: 0, output: "{}", error: null };
  } };
  await buildPending(f.context);
  const receipt = await f.check();
  expect(receipt).toMatchObject({ state: "pending_approval", member: { selected: false } });
  expect(typeof receipt.approvalId).toBe("string");
  const approvals = createApprovals(f.context, action => onApproved(f.context, action));
  const data = join(f.context.platform, "data", f.module.id);
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state"), "written while awaiting approval");
  expect(entries).toEqual([]);
  await approvals.resolve(receipt.approvalId!, { decision: "approve" }, "test");
  expect(entries).toEqual(["migrate.ts"]);
  expect(await f.check()).toMatchObject({ state: "approved", member: { selected: true } });
});

test("automatic fixed activation waits for unknown Agent stop and resumes the same receipt after actual stop", async () => {
  const f = await fixture(false, false);
  const session = await f.db.agentContext.create({ data: { workspaceId: f.workspace.id, ownerId: "owner", moduleId: f.module.id, hash: f.baselineHash } });

  const run = await f.db.run.create({ data: { workspaceId: f.workspace.id, sessionId: session.id, lane: "background", trigger: "module", provider: "fixture", tokenHash: crypto.randomUUID(), prompt: "offline", cwd: f.ports.dataDir, status: "running", startedAt: f.ports.now() } });
  const runs = createRuns(f.ports, f.workspace.id);
  await f.db.providerLaunch.create({ data: { runId: run.id, digest: "lost-observer-launch" } });
  await runs.finish(run.id, { outcome: "failed", sessionId: null, error: null });
  await buildPending(f.context);
  expect(await f.check()).toMatchObject({ state: "submitted", member: { status: "pending_review", selected: false } });
  expect((await f.db.run.findUniqueOrThrow({ where: { id: run.id } })).stopStatus).toBe("unknown");
  await runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  await buildPending(f.context);
  expect(await f.check()).toMatchObject({ state: "approved", member: { selected: true } });
});

test("switching the active version expires the outstanding fixed-candidate approval", async () => {
  const f = await approvalFixture();
  const pending = await f.check();
  const starts: string[] = [];
  const sandbox = f.ports.sandbox!;
  f.ports.sandbox = { ...sandbox, startModule: input => {
    starts.push(input.identity!.hash);
    return sandbox.startModule!(input);
  } };
  const dir = join(f.ports.dataDir, "replacement", "alpha");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "module.json"), JSON.stringify(manifest("alpha")));
  await writeFile(join(dir, "index.ts"), "export const replacement = true;");
  await writeFile(join(dir, "test.ts"), "export {};");
  const root = join(f.ports.dataDir, "replacement");
  await seedTestModuleRelease(root, "alpha");
  const replacement = await propose(f.context, { root, dir: "alpha", intent: { changes: ["Replace active version"] } }, "user");
  await buildPending(f.context);
  expect(starts).toEqual([replacement.hash]);
  expect(await f.approvals.list()).toEqual([expect.objectContaining({ id: pending.approvalId, status: "expired" })]);
  await expect(f.approvals.resolve(f.approval.id, { decision: "approve" }, "test")).rejects.toMatchObject({ code: "conflict" });
  await buildPending(f.context);
  expect(await f.check()).toEqual({ ...pending, state: "rejected", member: { ...pending.member, status: "rejected" } });
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f.module.id } })).activeHash).toBe(replacement.hash);
  expect(starts).toEqual([replacement.hash]);
});

type FixedFixture = Awaited<ReturnType<typeof fixture>>;
const providerFinished = { outcome: "finished", sessionId: null, error: null } as const;

async function localProvider(f: FixedFixture) {
  const session = await f.db.agentContext.create({ data: { workspaceId: f.workspace.id, ownerId: "owner", moduleId: f.module.id, hash: f.baselineHash } });
  const run = await f.db.run.create({ data: { workspaceId: f.workspace.id, sessionId: session.id, lane: "background", trigger: "module", provider: "fixture", tokenHash: crypto.randomUUID(), prompt: "offline", cwd: f.ports.dataDir, status: "running", startedAt: f.ports.now() } });
  await f.db.providerLaunch.create({ data: { runId: run.id, digest: "local-provider-launch" } });
  const runs = createRuns(f.ports, f.workspace.id);
  const reportExit = () => runs.finish(run.id, providerFinished, { stopEvidence: "provider_exited" });
  const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  closes.push(async () => { liveRuns.delete(run.id); child.kill(); await child.exited; });
  let aborts = 0;
  liveRuns.set(run.id, { abort: async () => { aborts++; }, inject: async () => { throw new Error("Unexpected Provider input"); },
    done: child.exited.then(() => providerFinished) });
  async function exit() {
    child.stdin.end();
    expect(await child.exited).toBe(0);
    await reportExit();
  }
  return { run, child, exit, reportExit, aborts: () => aborts };
}

test("[KERNEL-180] a fixed upgrade lets the running Provider finish and resumes the same receipt", async () => {
  await assertInterleavedSettlementConverges({
    async beginRequest() {
      const f = await fixture(false, false);
      const provider = await localProvider(f);
      let checks = 0;
      const sandbox = f.ports.sandbox!;
      f.ports.sandbox = { ...sandbox, startModule: input => { checks++; return sandbox.startModule!(input); } };
      await buildPending(f.context);
      const pending = await f.check();
      expect(pending).toMatchObject({ receiptId: f.receipt.receiptId, state: "submitted", approvalId: null, member: { status: "pending_review", selected: false } });
      expect(provider.child.exitCode).toBeNull();
      expect(provider.aborts()).toBe(0);
      expect(await f.db.run.findUniqueOrThrow({ where: { id: provider.run.id } })).toMatchObject({ status: "running", cancelRequestedAt: null });
      return { ...f, ...provider, pending, checks: () => checks };
    },
    async enterWaiting(f, scenario) {
      await buildPending(f.context);
      if (scenario === "ordered") {
        expect(await f.check()).toEqual(f.pending);
        expect(f.child.exitCode).toBeNull();
      }
      expect(f.aborts()).toBe(0);
    },
    resolveExternally: f => f.exit(),
    async readFinalState(f) {
      await buildPending(f.context);
      const receipt = await f.check();
      expect(receipt).toEqual({ ...f.pending, state: "approved", member: { ...f.pending.member, status: "approved", selected: true } });
      expect(await f.db.run.findUniqueOrThrow({ where: { id: f.run.id } })).toMatchObject({ status: "finished", cancelRequestedAt: null });
      await f.reportExit();
      await buildPending(f.context);
      expect(await f.check()).toEqual(receipt);
      expect(f.checks()).toBe(1);
      return { state: receipt.state, selected: receipt.member.selected };
    },
    isStuckWaiting: state => state.state !== "approved" || !state.selected,
  });
}, 30_000);

async function rollbackFixture() {
  const f = await fixture(false, false);
  const olderManifest = manifest("alpha");
  const olderHash = await storeTestModuleMaterial(f.context.platform, olderManifest, "older approved version");
  await f.db.moduleVersion.create({ data: { moduleId: f.module.id, hash: olderHash, manifest: olderManifest, intent: {}, report: {}, source: "user", status: "approved" } });
  const readActivation = () => f.db.module.findUniqueOrThrow({ where: { id: f.module.id },
    select: { activeHash: true, activationId: true, executionFenceAt: true } });
  async function switchAwayAndBack() {
    for (const hash of [olderHash, f.baselineHash]) {
      await ensureVersionMaterial(f.context, await f.db.moduleVersion.findFirstOrThrow({ where: { moduleId: f.module.id, hash } }));
      await f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash, reason: "activate" }));
      expect((await readActivation()).activeHash).toBe(hash);
    }
    const current = await readActivation();
    expect(current.activationId).not.toBe(f.module.activationId);
    expect(current.executionFenceAt).toBeNull();
    return current;
  }
  return { ...f, olderHash, readActivation, switchAwayAndBack };
}

async function recoverWithNewFence() {
  const f = await rollbackFixture();
  const oldProvider = await localProvider(f);
  await buildPending(f.context);
  const pending = await f.check();
  expect(pending).toMatchObject({ receiptId: f.receipt.receiptId, state: "submitted", member: { status: "pending_review", selected: false } });
  expect(await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.module.id, hash: pending.member.hash } } }))
    .toMatchObject({ report: { checkedActivation: { activeHash: f.baselineHash, activationId: f.module.activationId } } });
  await oldProvider.exit();
  const current = await f.switchAwayAndBack();

  const newProvider = await localProvider(f);
  await expect(f.db.$transaction(tx => activateIn(f.context, tx, { moduleId: f.module.id, hash: f.olderHash, reason: "activate" })))
    .rejects.toMatchObject({ code: "conflict" });
  const fenced = await f.readActivation();
  expect(fenced).toEqual(current);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: newProvider.run.id } })).toMatchObject({ status: "running", cancelRequestedAt: null });
  await newProvider.exit();
  expect(await f.db.run.findUniqueOrThrow({ where: { id: newProvider.run.id } })).toMatchObject({ stopStatus: "confirmed" });

  await buildPending(f.context);
  return { pending, receipt: await f.check(), active: await f.readActivation(), fenced };
}

test("a new run cannot resume a fixed candidate waiting on the old activation", async () => {
  const { pending, receipt, active, fenced } = await recoverWithNewFence();
  expect(active).toEqual(fenced);
  expect(receipt).toMatchObject({ receiptId: pending.receiptId, member: { hash: pending.member.hash, selected: false } });
});

test("[KERNEL-180] a fixed candidate waiting for stop becomes terminal after a switch away and back", async () => {
  const { pending, receipt } = await recoverWithNewFence();
  expect(receipt).toEqual({ ...pending, state: "rejected", member: { ...pending.member, status: "rejected" } });
});

test("[KERNEL-180] Provider exit after the first idle check cannot let an old fixed candidate replace a newer activation", async () => {
  const f = await rollbackFixture();
  const provider = await localProvider(f);
  let switchConflict: StewardError | undefined;
  const db = new Proxy(f.db, { get(target, property, receiver) {
    if (property !== "$transaction") return Reflect.get(target, property, receiver);
    return async (...args: Parameters<typeof target.$transaction>) => {
      try { return await target.$transaction(...args); }
      catch (error) {
        if (switchConflict || !(error instanceof StewardError) || error.code !== "conflict") throw error;
        switchConflict = error;
        // Finish after rollback but before the caller receives the conflict.
        expect(await f.db.run.findUniqueOrThrow({ where: { id: provider.run.id } })).toMatchObject({ status: "running", cancelRequestedAt: null });
        expect(provider.child.exitCode).toBeNull();
        await provider.exit();
        expect(await f.db.run.findUniqueOrThrow({ where: { id: provider.run.id } })).toMatchObject({ stopStatus: "confirmed" });
        throw error;
      }
    };
  } });
  try { await buildPending({ ...f.context, db }); }
  catch (error) { if (error !== switchConflict) throw error; }
  expect(switchConflict).toBeDefined();
  expect(provider.aborts()).toBe(0);
  expect(await f.readActivation()).toMatchObject({ activeHash: f.baselineHash, activationId: f.module.activationId });

  const current = await f.switchAwayAndBack();
  await buildPending(f.context);
  expect({ receipt: await f.check(), active: await f.readActivation() }).toMatchObject({
    receipt: { receiptId: f.receipt.receiptId, state: "rejected", member: { hash: f.receipt.member.hash, status: "rejected", selected: false } },
    active: current,
  });
});
