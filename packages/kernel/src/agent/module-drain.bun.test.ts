import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { createTestAgentContext } from "../__testing__/test-provider";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { createRuns, liveRuns } from "../execution/runs";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { fenceAgentModule, fenceAgentModuleIn } from "./module-drain";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-agent-drain-"));
  cleanups.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspaceId = (await db.workspace.create({ data: { name: "Agent drain" } })).id;
  const ports: StewardPorts = { db, dataDir, now: () => new Date("2026-11-17T00:00:00Z"), publicUrl: null };
  const caller = await db.module.create({ data: { workspaceId, name: "caller" } });
  const provider = await db.module.create({ data: { workspaceId, name: "provider" } });
  for (const module of [caller, provider]) module.activeHash = await installTestModuleVersion(ports, module, {
    manifestVersion: 1, version: "1.0.0", name: module.name, entry: "index.ts", keepAlive: true, tests: ["test.ts"], effects: [],
  });
  const independent = await createTestAgentContext(ports, workspaceId);
  const session = await db.agentContext.create({ data: { workspaceId, ownerId: "owner", moduleId: caller.id, hash: caller.activeHash! } });
  const runs = createRuns(ports, workspaceId);
  const queued = await runs.enqueue({ sessionId: session.id, lane: "background", trigger: "source", prompt: "Work" });
  await db.agentRunAdmission.create({ data: { runId: queued.id, moduleId: caller.id, hash: caller.activeHash!, targets: [], attachments: [] } });
  let aborted = 0;
  async function bind(kind: "conversation" | "completion") {
    await db.agentRunProvider.create({ data: { runId: queued.id, providerId: "fixed", moduleId: provider.id, hash: provider.activeHash!, revision: "fixed-revision", declaration: {}, providerOptions: {}, kind } });
  }
  async function launch(kind: "conversation" | "completion") {
    const run = (await runs.claimNext("background"))!;
    await bind(kind);
    await db.providerLaunch.create({ data: { runId: run.id, digest: "fixed-launch" } });
    liveRuns.set(run.id, { done: new Promise(() => {}), async inject() {}, async abort() { aborted++; } });
    cleanups.push(async () => { liveRuns.delete(run.id); });
    return run;
  }
  const idle = (moduleId: string) => db.$transaction(tx => assertExecutionModuleIdle(tx, moduleId));
  return { db, ports, workspaceId, caller, provider, session, independent, runs, queued, bind, launch, idle, aborted: () => aborted };
}

test("[CONFIG-003] service restart aborts live work before switching", async () => {
  const { withRestart } = await import("../modules/config-restart");
  const f = await fixture(), run = await f.launch("conversation");
  const active = liveRuns.get(run.id)!;
  active.abort = async () => {
    await f.runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
  };
  await withRestart(f.ports, f.workspaceId, null, async () => {
    expect(await f.db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
  });
});

test("[CONFIG-003] Apply cancels only affected tasks and fences admission until restart completes", async () => {
  const { restartImpact, withRestart } = await import("../modules/config-restart");
  const f = await fixture();
  const enqueue = (sessionId: string) => f.runs.enqueue({ sessionId, lane: "background", trigger: "source", prompt: "Next" });
  const other = await enqueue(f.independent.id);
  expect((await restartImpact(f.ports, f.workspaceId, ["caller"])).tasks).toEqual([f.queued.id]);
  await withRestart(f.ports, f.workspaceId, ["caller"], async () => {
    await expect(enqueue(f.session.id)).rejects.toMatchObject({ code: "conflict" });
    expect(await f.db.run.findUniqueOrThrow({ where: { id: f.queued.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
  });
  const next = await enqueue(f.session.id);
  expect((await restartImpact(f.ports, f.workspaceId, null)).tasks.sort()).toEqual([other.id, next.id].sort());
});

for (const kind of ["conversation", "completion"] as const) for (const owner of ["caller", "provider"] as const) {
  test.each(["running", "unknown"] as const)(`[KERNEL-182] ${kind} ${owner} drain holds its context after %s until actual Provider exit`, async stage => {
    const f = await fixture(), run = await f.launch(kind);
    if (stage === "unknown") await f.db.$transaction(tx => f.runs.finishRunIn(tx, run.id, { outcome: "failed", sessionId: null, error: "Observer lost" }, f.ports.now()));
    await fenceAgentModule(f.ports, f.workspaceId, f[owner].id);
    expect(f.aborted()).toBe(1);
    await expect(f.runs.authenticate(run.token)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.idle(f[owner].id)).rejects.toMatchObject({ code: "conflict" });
    const enqueue = (sessionId: string) => f.runs.enqueue({ sessionId, lane: "background", trigger: "source", prompt: "Next" });
    let waitingId: string | undefined;
    if (owner === "caller") await expect(enqueue(f.session.id)).rejects.toMatchObject({ code: "forbidden" });
    else waitingId = (await enqueue(f.session.id)).id;
    const tail = await enqueue(f.independent.id);
    expect((await f.runs.claimNext("background"))?.id).toBe(tail.id);
    expect(await f.runs.claimNext("background")).toBeNull();
    await f.runs.finish(run.id, { outcome: "finished", sessionId: null, error: null }, { stopEvidence: "provider_exited" });
    expect(await f.db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
    await f.idle(f[owner].id);
    expect((await f.runs.claimNext("background"))?.id).toBe(waitingId);
  });
}

test.each(["caller", "provider"] as const)("%s explicit drain cancels an unlaunched Run", async owner => {
  const f = await fixture();
  await f.bind("conversation");
  expect((await f.db.module.findUniqueOrThrow({ where: { id: f[owner].id } })).executionFenceAt).toBeNull();
  await f.db.$transaction(tx => fenceAgentModuleIn(f.ports, tx, f.workspaceId, f[owner].id));
  await f.idle(f[owner].id);
  expect(await f.db.run.findUniqueOrThrow({ where: { id: f.queued.id } })).toMatchObject({ status: "cancelled", stopStatus: "confirmed" });
  expect(await f.runs.claimNext("background")).toBeNull();
});
