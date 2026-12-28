import { moduleContext } from "../modules/module-context";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { activateIn } from "../modules/module-generation";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createModuleRuntimePorts } from "../../../host/src/runtime/module-runtime";
import { seedTestGeneration, installTestModuleVersion, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { openScenarioDatabase, scenarioProviderId, scenarioProviderManifest, scenarioProviderSource, scenarioTool, untilScenario } from "../__testing__/scenario-provider.fixture";
import { callSync, kernelOrigin } from "../modules/module-calls";
import { moduleSupervisor } from "../modules/module-supervisor";
import { createStewardService } from "../runtime/service";

const parent = `import { spawn } from "node:child_process";
import { rename, writeFile } from "node:fs/promises";
const path = process.argv[1];
const script = 'console.log(process.pid); setInterval(() => {}, 1000);';
const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", async () => {
  await writeFile(path + ".tmp", JSON.stringify({ parent: process.pid, descendant: child.pid }));
  await rename(path + ".tmp", path);
});
setInterval(() => {}, 1000);`;

const toolSource = `import { chrona, on } from "chrona";
import { spawnSupervised } from "chrona/process";
import { join } from "node:path";
let task;
on("tool", async event => {
  if (event.id === "stop") {
    task.stop();
    return { result: { stop: (await task.exited).stop } };
  }
  const path = join(chrona.paths.data, "processes.json");
  task = spawnSupervised(process.execPath, ["-e", ${JSON.stringify(parent)}, "--", path], { timeoutMs: 15_000 });
  await task.ready;
  if (event.args.loseEvidence) task.process.stdio[4].destroy();
  const { stop } = await task.exited;
  return { result: { stop, value: "old tool output" } };
});`;

const concurrentTurn = `import { join } from "node:path";
const marker = name => join(chrona.paths.data, name);
async function turn(args, signal) {
  if (!args.tools?.length) {
    await raw(args, { chunk: "independent" });
    return { outcome: "finished", sessionId: null, error: null };
  }
  await Bun.write(marker("old-callback"), args.callbacks);
  await Bun.write(marker("old-provider-pid"), String(process.pid));
  await raw(args, { chunk: "first" });
  const work = invoke(args, { loseEvidence: args.prompt === "missing evidence" }, "run-child");
  const observed = work.then(result => ({ result }), error => ({ error: error.code }));
  await raw(args, { chunk: "second" });
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  await raw(args, { chunk: "late epoch" });
  await emit(args, { kind: "progress", value: { phase: "writing", tool: "late-progress" } });
  await Bun.write(marker("late-sent"), "sent");
  while (!await Bun.file(marker("release-stop")).exists()) await Bun.sleep(15);
  const { stop } = await chrona.call({ moduleId: chrona.dependencies["child-tool"], tool: "stop" });
  await Bun.write(marker("child-stop.json"), JSON.stringify(stop));
  await observed;
  if (stop.state !== "stopped" || !stop.treeClean) throw new Error("Child stop evidence was lost");
  return { outcome: "failed", sessionId: null, error: "Cancelled after verified descendant stop" };
}`;

const replacementTurn = `import { join } from "node:path";
async function turn(args) {
  const stale = await Bun.file(join(chrona.paths.data, "old-callback")).text();
  let oldCallback = "accepted";
  try {
    await chrona.call("runtime-callback.event", { callbackId: stale, event: { kind: "raw", value: { chunk: "late generation" } } });
  } catch (error) {
    oldCallback = error.code;
  }
  await raw(args, { chunk: "replacement", oldCallback, hash: chrona.self.hash });
  return { outcome: "finished", sessionId: null, error: null };
}`;

type Run = { runId: string; contextId: string; status: string; active: boolean };
type ReadRun = { run: Run; ended: boolean; items: { kind: string; payload: { value: Record<string, unknown> } }[] };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); }, 15_000);

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-drain-hotswap-"));
  const db = openScenarioDatabase(`file:${join(dataDir, "chrona.db")}`);
  const ports = createModuleRuntimePorts(db, { dataDir });
  const service = createStewardService(ports), supervisor = moduleSupervisor(ports);
  const { id: workspaceId } = await db.workspace.create({ data: { name: "Concurrent drain" } });
  const makeApp = (name: string) => db.module.create({ data: { workspaceId, name } });
  const entry = await makeApp("drain-entry");
  const hash = await installTestModuleVersion(ports, entry, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: entry.name, entry: "index.ts", tools: [scenarioTool("unused")], uses: ["agent.providers", "agent.run", "agent.read", "agent.stop", "child-tool.run"] }));
  const tool = await makeApp("child-tool");
  const toolHash = await installTestModuleVersion(ports, tool, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: tool.name, entry: "index.ts", keepAlive: true, tools: [
    scenarioTool("run", { loseEvidence: { type: "boolean" } }), scenarioTool("stop"),
  ] }), "child", toolSource);
  const backend = await db.module.create({ data: { workspaceId, name: scenarioProviderId, dataSchema: scenarioProviderManifest.data.schema } });
  const manifest = { ...scenarioProviderManifest, uses: [...scenarioProviderManifest.uses, "child-tool.stop"] };
  const originalHash = await installTestModuleVersion(ports, backend, manifest, "original", scenarioProviderSource(concurrentTurn));
  await seedTestGeneration(ports, workspaceId, [entry.name, tool.name, backend.name]);
  const folder = join(dataDir, "platform/data", backend.id);
  const file = (name: string) => Bun.file(join(folder, name));
  const release = () => writeFile(join(folder, "release-stop"), "release");
  cleanup.push(async () => {
    try { await release(); } finally {
      try { await supervisor.stop(); await service.tick.settled({ includeRuns: true }); }
      finally { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); }
    }
  });
  const origin = { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: entry.name, moduleId: entry.id, hash } };
  const command = async <T>(target: string, args: Record<string, unknown> = {}, key?: string) => (await callSync(ports, origin, target, args, { key })).output as T;
  const tick = async () => { const report = await service.tick(); expect(report.failures).toEqual([]); };
  const providerReady = (hash = originalHash) => untilScenario("registered Provider version", async () => {
    await supervisor.reconcile();
    return command<{ items: { id: string; hash: string; available: boolean }[] }>("agent.providers");
  }, page => page.items.some(item => item.id === scenarioProviderId && item.hash === hash && item.available));
  await providerReady();
  const start = (prompt: string, key: string, extra: Record<string, unknown> = {}) => command<Run>("agent.run", { providerId: scenarioProviderId, prompt, ...extra }, key);
  const read = (run: Run, view: "native" | "normalized" = "normalized") => command<ReadRun>("agent.read", { runId: run.runId, view });
  const stop = (run: Run) => command("agent.stop", { runId: run.runId }, "stop-run");
  async function replacement() {
    const hash = await storeTestModuleMaterial(join(dataDir, "platform"), manifest, "replacement", scenarioProviderSource(replacementTurn));
    await db.moduleVersion.create({ data: { moduleId: backend.id, hash, manifest, source: "user", status: "approved", intent: {}, report: {} } });
    return { hash, switchVersion: async () => {
      await db.$transaction(tx => activateIn(moduleContext(ports, workspaceId), tx, { moduleId: backend.id, hash, reason: "activate" }));
      await supervisor.reconcile();
      return db.module.findUniqueOrThrow({ where: { id: backend.id } });
    } };
  }
  return { file, release, tick, providerReady, originalHash, start, read, stop, replacement, toolHash,
    checkToolIdle: () => db.$transaction(tx => assertExecutionModuleIdle(tx, tool.id)),
    launchChild: (prompt: string) => start(prompt, "original-run", { tools: [{ moduleId: tool.id, tool: "run" }] }),
    pids: () => Bun.file(join(dataDir, "platform/data", tool.id, "processes.json")),
  };
}

type Scenario = Awaited<ReturnType<typeof fixture>>;
async function activeChild(f: Scenario, prompt: string) {
  const run = await f.launchChild(prompt);
  await f.tick();
  await untilScenario("stream and child tree", async () => ({ items: (await f.read(run, "native")).items.length, spawned: await f.pids().exists() }),
    state => state.spawned && state.items === 2);
  expect((await f.read(run, "native")).items.map(item => item.payload.value)).toEqual([{ chunk: "first" }, { chunk: "second" }]);
  const { parent, descendant } = await f.pids().json() as { parent: number; descendant: number };
  for (const pid of [parent, descendant]) expect(process.kill(pid, 0)).toBe(true);
  return { run, parent, descendant };
}
async function assertFence(f: Scenario, run: Run) {
  await untilScenario("late Provider callbacks sent", () => f.file("late-sent").exists(), Boolean);
  expect((await f.read(run, "native")).items.map(item => item.payload.value)).toEqual([{ chunk: "first" }, { chunk: "second" }]);
  expect((await f.read(run)).items.some(item => item.payload.value.tool === "late-progress")).toBe(false);
}

const withoutNativeDescendantProof = process.platform !== "linux";

test.skipIf(withoutNativeDescendantProof)("[KERNEL-182] drains a live stream and child tree, fences old output, then routes to the replacement", async () => {
  const f = await fixture();
  const { run, parent, descendant } = await activeChild(f, "verified evidence");
  const replacement = await f.replacement();
  await expect(f.checkToolIdle()).rejects.toThrow("工具仍由未结算");
  await expect(replacement.switchVersion()).rejects.toMatchObject({ code: "conflict" });
  expect((await f.read(run)).run).toMatchObject({ status: "running", active: true });
  expect(await f.file("late-sent").exists()).toBe(false);
  expect(await f.stop(run)).toMatchObject({ status: "running", active: true, stopConfirmed: false });
  await expect(replacement.switchVersion()).rejects.toMatchObject({ code: "conflict" });
  await assertFence(f, run);
  expect(process.kill(descendant, 0)).toBe(true);
  await f.release();
  const stopped = await untilScenario("confirmed Run stop", () => f.read(run), state => state.ended);
  expect(stopped.run).toMatchObject({ status: "cancelled", active: false });
  expect(await f.file("child-stop.json").json()).toMatchObject({ state: "stopped", scope: "descendants", treeClean: true });
  for (const pid of [parent, descendant]) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  await f.checkToolIdle();
  expect(stopped.items.filter(item => item.kind === "tool-result").map(item => item.payload.value)).toMatchObject([
    { callId: expect.any(String), hash: f.toolHash, status: "succeeded", output: { value: "old tool output", stop: { treeClean: true } } },
  ]);

  expect(await replacement.switchVersion()).toMatchObject({ status: "active", activeHash: replacement.hash });
  expect(replacement.hash).not.toBe(f.originalHash);
  await f.providerReady(replacement.hash);
  const oldProvider = Number(await f.file("old-provider-pid").text());
  expect(oldProvider).toBeGreaterThan(1);
  expect(() => process.kill(oldProvider, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  const next = await f.start("replacement turn", "new-generation");
  await f.tick();
  const completed = await untilScenario("replacement Run", () => f.read(next, "native"), state => state.ended);
  expect(completed.run).toMatchObject({ status: "finished", contextId: next.contextId });
  expect(completed.items.map(item => item.payload.value)).toEqual([{ chunk: "replacement", oldCallback: "not_found", hash: replacement.hash }]);
  await assertFence(f, run);
}, 30_000);

test.skipIf(withoutNativeDescendantProof)("[KERNEL-182] missing descendant evidence retains only the affected context while independent work settles", async () => {
  const f = await fixture();
  const { run } = await activeChild(f, "missing evidence");
  expect(await f.stop(run)).toMatchObject({ status: "running", stopConfirmed: false });
  await assertFence(f, run);
  await f.release();
  await untilScenario("missing child stop receipt", () => f.file("child-stop.json").exists(), Boolean);
  expect(await f.file("child-stop.json").json()).toMatchObject({ state: "unknown", scope: "descendants", treeClean: false });
  await expect(f.start("same context", "blocked", { contextId: run.contextId })).rejects.toMatchObject({ code: "conflict" });
  const next = await f.start("other context", "independent");
  await f.tick();
  const completed = await untilScenario("independent Run", () => f.read(next), state => state.ended);
  expect(completed.run).toMatchObject({ status: "finished", active: false });
  expect(next.contextId).not.toBe(run.contextId);
  expect((await untilScenario("unconfirmed Run stop", () => f.read(run), state => state.run.status === "unknown")).run).toMatchObject({ active: true });
}, 30_000);
